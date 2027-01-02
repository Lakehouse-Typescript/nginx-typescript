/// <reference lib="esnext.disposable" preserve="true" />
import http from "node:http";
import https from "node:https";
import http2 from "node:http2";
import { type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { SecureContext } from "node:tls";
import {
  compileConfig,
  compileFile,
  type ConfigOptions,
  type ConfigSource,
  type Listener,
  type NginxConfig,
} from "./config.js";
import { Runtime, type Hooks } from "./runtime.js";
import type { Request, Response } from "./context.js";

export interface ServerOptions extends ConfigOptions, Hooks {
  /** Time allowed for open requests and upgraded sockets to finish on shutdown. */
  shutdownTimeout?: number;
}
export interface BoundAddress extends AddressInfo {
  tls: boolean;
  http2: boolean;
}

function identity(listener: Listener) {
  return JSON.stringify([listener.host, listener.port]);
}
type Server = http.Server | https.Server | http2.Http2SecureServer;

class Binding {
  readonly server: Server;
  private readonly sockets = new Set<Duplex>();
  private readonly sessions = new Set<http2.ServerHttp2Session>();
  private ready = false;
  constructor(
    private listener: Listener,
    private runtime: Runtime,
  ) {
    const handle = (req: Request, res: Response) => {
      if (!this.ready) {
        res.statusCode = 503;
        res.end();
        return;
      }
      void this.runtime.handle(this.listener, req, res);
    };
    if (listener.tls) {
      const options = {
        ...runtime.tls.get(listener.defaultServer)!.options,
        SNICallback: (
          name: string,
          done: (err: Error | null, context?: SecureContext) => void,
        ) => done(null, this.runtime.sni(this.listener, name)),
      };
      if (listener.http2) {
        const server = http2.createSecureServer(
          { ...options, allowHTTP1: true },
          handle,
        );
        server.on("session", (session) => {
          this.sessions.add(session);
          session.once("close", () => this.sessions.delete(session));
          session.on("error", () => {});
        });
        this.server = server;
      } else this.server = https.createServer(options, handle);
    } else this.server = http.createServer(handle);
    this.server.on("connection", (socket: Socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server.on(
      "upgrade",
      (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
        if (!this.ready) {
          socket.destroy();
          return;
        }
        socket.on("error", () => socket.destroy());
        const response = new http.ServerResponse(req);
        response.assignSocket(socket as Socket);
        response.once("finish", () => socket.end());
        void this.runtime.handle(this.listener, req, response, {
          socket,
          head,
        });
      },
    );
  }
  bind() {
    return new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(
        { host: this.listener.host, port: this.listener.port },
        () => {
          this.server.off("error", reject);
          this.server.on("error", (error: Error) => this.runtime.report(error));
          resolve();
        },
      );
    });
  }
  validate(next: Listener) {
    if (next.tls !== this.listener.tls || next.http2 !== this.listener.http2)
      throw new Error("Changing listener protocols requires a restart");
  }
  activate(listener: Listener, runtime: Runtime) {
    if (listener.tls && this.runtime !== runtime) {
      (this.server as https.Server).setSecureContext(
        runtime.tls.get(listener.defaultServer)!.options,
      );
    }
    this.listener = listener;
    this.runtime = runtime;
    this.server.maxConnections = runtime.config.maxConnections || Infinity;
    if ("keepAliveTimeout" in this.server) {
      this.server.keepAliveTimeout =
        listener.defaultServer.settings.keepaliveTimeout;
      this.server.requestTimeout = listener.defaultServer.settings.bodyTimeout;
    }
    this.ready = true;
  }
  address(): BoundAddress {
    return {
      ...(this.server.address() as AddressInfo),
      tls: this.listener.tls,
      http2: this.listener.http2,
    };
  }
  close(timeout: number) {
    this.ready = false;
    if (!this.server.listening) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const force = () => {
        for (const session of this.sessions) session.destroy();
        for (const socket of this.sockets) socket.destroy();
      };
      const timer = setTimeout(force, timeout);
      timer.unref();
      this.server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const session of this.sessions) session.close();
      if ("closeIdleConnections" in this.server)
        this.server.closeIdleConnections();
      if (timeout === 0) force();
    });
  }
}

export class Nginx {
  private bindings = new Map<string, Binding>();
  private runtime?: Runtime;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly draining = new Set<Promise<void>>();
  constructor(
    private load: () => NginxConfig,
    private readonly options: ServerOptions = {},
  ) {}
  get addresses(): BoundAddress[] {
    return [...this.bindings.values()].map((item) => item.address());
  }
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const operation = this.pending.then(fn);
    this.pending = operation.catch(() => {});
    return operation;
  }
  listen(): Promise<BoundAddress[]> {
    return this.serialize(async () => {
      if (this.runtime) throw new Error("Already listening");
      return this.replace(this.load);
    });
  }
  reload(source?: ConfigSource): Promise<BoundAddress[]> {
    return this.serialize(async () => {
      if (!this.runtime) throw new Error("Start the server before reloading");
      return this.replace(
        source === undefined
          ? this.load
          : () => compileConfig(source, this.options),
      );
    });
  }
  private track(done: Promise<void>) {
    this.draining.add(done);
    void done.then(() => this.draining.delete(done));
  }
  private async replace(load: () => NginxConfig) {
    const config = load();
    const runtime = new Runtime(
      config,
      this.options,
      false,
      this.runtime?.limits,
    );
    const next = new Map<string, Binding>();
    const staged: Binding[] = [];
    try {
      for (const listener of config.listeners) {
        const key = identity(listener);
        let binding = this.bindings.get(key);
        if (binding) binding.validate(listener);
        else {
          binding = new Binding(listener, runtime);
          staged.push(binding);
          await binding.bind();
        }
        next.set(key, binding);
      }
      // Publish every route in one event-loop turn after all new ports are available.
      for (const listener of config.listeners)
        next.get(identity(listener))!.activate(listener, runtime);
    } catch (error) {
      await Promise.all(staged.map((binding) => binding.close(0)));
      runtime.retire();
      throw error;
    }
    for (const [key, binding] of this.bindings) {
      if (next.has(key)) continue;
      this.track(binding.close(this.options.shutdownTimeout ?? 10000));
    }
    this.bindings = next;
    if (this.runtime) this.track(this.runtime.retire());
    this.runtime = runtime;
    this.load = load;
    return this.addresses;
  }
  close(timeout = this.options.shutdownTimeout ?? 10000): Promise<void> {
    return this.serialize(async () => {
      await Promise.all([
        ...this.draining,
        ...Array.from(this.bindings.values(), (item) => item.close(timeout)),
      ]);
      this.bindings.clear();
      await this.runtime?.retire();
      this.runtime = undefined;
    });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

export function createNginx(
  source: ConfigSource,
  options: ServerOptions = {},
): Nginx {
  return new Nginx(() => compileConfig(source, options), options);
}
export function createNginxFromFile(
  filename: string,
  options: ServerOptions = {},
): Nginx {
  return new Nginx(() => compileFile(filename, options), options);
}
/** Check certificates and upstream trust files without binding any ports. */
export function validateConfig(config: NginxConfig): void {
  new Runtime(config, {}, true).retire();
}
