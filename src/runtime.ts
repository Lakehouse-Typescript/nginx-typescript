import { TrafficLimits } from "./limits.js";
import { readFileSync, openSync, closeSync, write } from "node:fs";
import { createSecureContext, type SecureContext } from "node:tls";
import type {
  Listener,
  Location,
  NginxConfig,
  Settings,
  VirtualHost,
} from "./config.js";
import { Context, type Request, type Response } from "./context.js";
import { dispatch } from "./dispatch.js";
import { HttpError, selectServer } from "./routing.js";
import { ProxyRuntime, type Upgrade } from "./proxy.js";
import { discard, respond } from "./response.js";

export interface AccessLog {
  method: string;
  uri: string;
  host: string;
  remoteAddress: string;
  status: number;
  bytesSent: number;
  durationMs: number;
  upstreamAddresses: readonly string[];
  upstreamStatuses: readonly number[];
}
export interface Hooks {
  onAccess?: (record: AccessLog) => void;
  onError?: (error: Error) => void;
}

function credentials(server: VirtualHost) {
  const options = {
    cert: readFileSync(server.settings.cert!),
    key: readFileSync(server.settings.key!),
  };
  return { options, context: createSecureContext(options) };
}
export type Credentials = ReturnType<typeof credentials>;

export class Runtime {
  readonly proxy: ProxyRuntime;
  readonly limits: TrafficLimits;
  readonly tls = new Map<VirtualHost, Credentials>();
  private readonly logs = new Map<string, number>();
  private running = 0;
  private retired = false;
  private finishRetirement!: () => void;
  private readonly drained = new Promise<void>((resolve) => {
    this.finishRetirement = resolve;
  });
  constructor(
    readonly config: NginxConfig,
    readonly hooks: Hooks,
    checkOnly = false,
    previous?: TrafficLimits,
  ) {
    this.limits = new TrafficLimits(config.zones, previous);
    this.proxy = new ProxyRuntime(config);
    const prepare = (s: Settings) => {
      this.proxy.prepare(s);
      const log = s.accessLog?.path;
      if (log && !this.logs.has(log) && !checkOnly) {
        this.logs.set(
          log,
          log === "stdout" ? 1 : log === "stderr" ? 2 : openSync(log, "a"),
        );
      }
    };
    const visit = (loc: Location) => {
      prepare(loc.settings);
      loc.children.forEach(visit);
    };
    try {
      for (const listener of config.listeners) {
        for (const server of listener.servers) {
          if (listener.tls && !this.tls.has(server))
            this.tls.set(server, credentials(server));
          prepare(server.settings);
          server.locations.forEach(visit);
        }
      }
    } catch (error) {
      this.retire();
      throw error;
    }
  }
  sni(listener: Listener, name: string): SecureContext {
    return this.tls.get(selectServer(listener, name.toLowerCase()).value)!
      .context;
  }
  retire() {
    this.retired = true;
    if (this.running) return this.drained;
    this.proxy.close();
    for (const fd of this.logs.values()) if (fd > 2) closeSync(fd);
    this.logs.clear();
    this.finishRetirement();
    return this.drained;
  }
  report(error: unknown) {
    try {
      this.hooks.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    } catch {}
  }
  private log(ctx: Context) {
    try {
      const log = ctx.settings.accessLog;
      if (log) {
        const format = this.config.logFormats.get(log.format)!;
        const line = ctx.expand(format, true) + "\n";
        this.running++;
        write(this.logs.get(log.path)!, line, (error) => {
          if (error) this.report(error);
          this.running--;
          if (this.retired && this.running === 0) this.retire();
        });
      }
      this.hooks.onAccess?.({
        method: ctx.req.method ?? "",
        uri: ctx.raw,
        host: ctx.host,
        remoteAddress: ctx.remote,
        status: ctx.status || 499,
        bytesSent: ctx.sent,
        durationMs: performance.now() - ctx.started,
        upstreamAddresses: ctx.upstreamAddresses,
        upstreamStatuses: ctx.upstreamStatuses,
      });
    } catch (error) {
      this.report(error);
    }
  }
  async handle(
    listener: Listener,
    req: Request,
    res: Response,
    upgrade?: Upgrade,
  ) {
    this.running++;
    const abort = new AbortController();
    let ctx: Context | undefined;
    const cancel = () => abort.abort();
    const client = upgrade?.socket ?? res;
    client.once("close", cancel);
    req.on("error", cancel);
    try {
      ctx = new Context(this.config, listener, req, abort.signal);
      const reply = await dispatch(ctx, this.proxy, this.limits, upgrade);
      if (abort.signal.aborted) {
        discard(reply);
        return;
      }
      if (reply.status === 101 && upgrade) {
        await new Promise<void>((resolve) =>
          upgrade.socket.once("close", () => resolve()),
        );
        return;
      }
      if (!req.complete || !req.readableEnded) req.resume();
      if (upgrade) res.setHeader("connection", "close");
      if (
        (reply.status === 413 ||
          reply.status === 408 ||
          !ctx.settings.keepaliveTimeout) &&
        req.httpVersionMajor === 1
      )
        res.setHeader("connection", "close");
      await respond(ctx, res, reply);
    } catch (error) {
      if (abort.signal.aborted || res.destroyed) return;
      const status = error instanceof HttpError ? error.status : 500;
      if (!(error instanceof HttpError)) this.report(error);
      if (ctx) ctx.status = status;
      if (res.headersSent) res.destroy();
      else {
        for (const name of res.getHeaderNames()) res.removeHeader(name);
        res.statusCode = status;
        res.end();
      }
    } finally {
      client.off("close", cancel);
      if (ctx) {
        this.limits.leave(ctx);
        this.log(ctx);
      }
      this.running--;
      if (this.retired && !this.running) this.retire();
    }
  }
}
