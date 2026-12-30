import http, { type ClientRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import type { Duplex } from "node:stream";
import type { NginxConfig, Settings } from "./config.js";
import type { Context, Fields, Reply } from "./context.js";
import { escapePath, HttpError } from "./routing.js";
import { applyHeaders, prepareGzip } from "./response.js";
import { precondition } from "./preconditions.js";
import { Pool, type Target, type Member } from "./upstream.js";

export interface Upgrade {
  socket: Duplex;
  head: Buffer;
}

function connectionFields(input: string) {
  return new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    ...input.toLowerCase().split(/\s*,\s*/),
  ]);
}
function requestHeaders(ctx: Context, buffer?: Buffer) {
  const headers: Fields = Object.create(null);
  const omit = connectionFields(ctx.header("connection"));
  if (ctx.settings.proxyPassRequestHeaders) {
    for (const [name, value] of Object.entries(ctx.req.headers)) {
      if (
        value !== undefined &&
        !name.startsWith(":") &&
        !omit.has(name) &&
        !["host", "content-length", "expect"].includes(name)
      )
        headers[name] = value;
    }
  }
  headers.host = ctx.proxyHost;
  headers.connection = "close";
  if (buffer && (buffer.length || ctx.header("content-length")))
    headers["content-length"] = String(buffer.length);
  else if (!buffer && ctx.header("content-length"))
    headers["content-length"] = ctx.header("content-length");
  for (const entry of ctx.settings.proxyHeaders) {
    const name = entry.name.toLowerCase(),
      value = ctx.expand(entry.value);
    if (value) headers[name] = value;
    else delete headers[name];
  }
  return headers;
}
function requestPath(ctx: Context, t: Target) {
  if (t.uri.includes("$")) {
    const uri = ctx.expand(t.uri);
    if (!uri.startsWith("/")) throw new HttpError(500);
    return uri;
  }
  if (
    t.uri &&
    ctx.location &&
    !ctx.location.pattern &&
    ctx.uri.startsWith(ctx.location.path) &&
    !ctx.locationRewritten
  ) {
    return (
      t.uri + escapePath(ctx.uri.slice(ctx.location.path.length)) + ctx.query
    );
  }
  return ctx.changed ? escapePath(ctx.uri) + ctx.query : ctx.raw;
}

function responseFields(
  ctx: Context,
  response: IncomingMessage,
  trailers = false,
) {
  const headers: Fields = Object.create(null);
  const s = ctx.settings;
  const omit = connectionFields(response.headers.connection ?? "");
  // Read trailers after the last body chunk, preserving repeated field values.
  const fields = trailers ? response.trailersDistinct : response.headers;
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || omit.has(name)) continue;
    if (trailers && (name === "content-length" || name === "host")) continue;
    if (
      (["server", "date", "x-pad"].includes(name) ||
        name.startsWith("x-accel-") ||
        s.hideHeaders.includes(name)) &&
      !s.passHeaders.includes(name)
    )
      continue;
    headers[name] = value;
  }
  return headers;
}

function responseHeaders(
  ctx: Context,
  response: IncomingMessage,
  upgrade = false,
) {
  const headers = responseFields(ctx, response);
  const s = ctx.settings;
  if (upgrade) {
    headers.connection = "Upgrade";
    headers.upgrade = response.headers.upgrade ?? "websocket";
  }
  const t = s.proxy!;
  if (
    typeof headers.location === "string" &&
    s.proxyRedirect !== false &&
    (s.proxyRedirect || !t.uri.includes("$"))
  ) {
    const [from, to] = s.proxyRedirect ?? [
      `${t.tls ? "https" : "http"}://${t.authority}${t.uri || "/"}`,
      t.uri ? (ctx.location?.path ?? "/") : "/",
    ];
    const prefix = ctx.expand(from);
    if (headers.location.startsWith(prefix))
      headers.location = ctx.absolute(
        ctx.expand(to) + headers.location.slice(prefix.length),
      );
  }
  return headers;
}

function watchUpload(
  ctx: Context,
  fail: (error: Error) => void,
  collect?: (chunk: Buffer) => void,
) {
  const req = ctx.req;
  const { maxBody, bodyTimeout } = ctx.settings;
  let size = 0;
  const timer = bodyTimeout
    ? setTimeout(() => reject(new HttpError(408)), bodyTimeout)
    : undefined;
  function cleanup() {
    clearTimeout(timer);
    req.off("data", data);
    req.off("error", reject);
    req.off("end", cleanup);
    ctx.signal.removeEventListener("abort", cancel);
  }
  function cancel() {
    reject(new HttpError(499));
  }
  function reject(error: Error) {
    cleanup();
    fail(error);
  }
  function data(chunk: Buffer) {
    timer?.refresh();
    size += chunk.length;
    if (maxBody && size > maxBody) {
      reject(new HttpError(413));
      return;
    }
    collect?.(chunk);
  }
  req.once("error", reject);
  req.once("end", cleanup);
  ctx.signal.addEventListener("abort", cancel, { once: true });
  req.on("data", data);
  if (ctx.signal.aborted) cancel();
  return cleanup;
}

async function readBody(ctx: Context) {
  if (ctx.bufferedBody) return ctx.bufferedBody;
  if (ctx.req.readableEnded) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const done = () => resolve();
    ctx.req.once("end", done);
    watchUpload(
      ctx,
      (error) => {
        ctx.req.off("end", done);
        reject(error);
      },
      (chunk) => chunks.push(chunk),
    );
  });
  return (ctx.bufferedBody = Buffer.concat(chunks));
}

interface Handshake {
  response: IncomingMessage;
  socket?: Duplex;
  head?: Buffer;
}
function exchange(
  ctx: Context,
  request: ClientRequest,
  buffer: Buffer | undefined,
  upgrade: boolean,
): Promise<Handshake> {
  const s = ctx.settings;
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const clear = () => clearTimeout(timer);
    function timeout() {
      request.destroy(new HttpError(504));
    }
    if (s.proxyConnectTimeout)
      timer = setTimeout(timeout, s.proxyConnectTimeout);
    request.once("socket", (socket) => {
      const ready = () => {
        clear();
        if (s.proxySendTimeout) request.setTimeout(s.proxySendTimeout, timeout);
      };
      if (!socket.connecting) ready();
      else socket.once(s.proxy!.tls ? "secureConnect" : "connect", ready);
    });
    request.once("finish", () => {
      request.removeListener("timeout", timeout);
      request.setTimeout(s.proxyReadTimeout, timeout);
    });
    request.once("error", (error) => {
      clear();
      reject(error);
    });
    request.once("response", (response) => {
      clear();
      response.on("error", () => {});
      response.setTimeout(s.proxyReadTimeout, () =>
        response.destroy(new HttpError(504)),
      );
      resolve({ response });
    });
    request.once("upgrade", (response, socket, head) => {
      clear();
      if (!upgrade) {
        socket.destroy();
        reject(new HttpError(502));
        return;
      }
      resolve({ response, socket, head });
    });
    if (buffer || upgrade) request.end(buffer);
    else {
      const cleanup = watchUpload(ctx, (error) => {
        ctx.req.unpipe(request);
        request.destroy(error);
      });
      request.once("close", () => {
        cleanup();
        ctx.req.unpipe(request);
      });
      ctx.req.pipe(request);
    }
  });
}

function tunnel(
  ctx: Context,
  client: Upgrade,
  upstream: Duplex,
  head: Buffer,
  response: IncomingMessage,
) {
  const headers = responseHeaders(ctx, response, true);
  ctx.status = 101;
  applyHeaders(ctx, headers);
  const lines = ["HTTP/1.1 101 Switching Protocols"];
  for (const [name, values] of Object.entries(headers)) {
    for (const value of Array.isArray(values) ? values : [values])
      lines.push(`${name}: ${value}`);
  }
  const close = () => {
    client.socket.destroy();
    upstream.destroy();
  };
  for (const socket of [client.socket, upstream]) {
    socket.once("error", close);
    socket.once("close", close);
  }
  response.socket.setTimeout(ctx.settings.proxyReadTimeout, close);
  client.socket.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
  if (head.length) client.socket.write(head);
  if (client.head.length) upstream.write(client.head);
  upstream.pipe(client.socket).pipe(upstream);
}

export class ProxyRuntime {
  private readonly pools = new Map<string, Pool>();
  private readonly agents = new Map<string, http.Agent | https.Agent>();
  private readonly certificates = new Map<string, Buffer>();
  constructor(config: NginxConfig) {
    for (const [name, upstream] of config.upstreams)
      this.pools.set(name, new Pool(upstream));
  }
  prepare(settings: Settings) {
    const ca = settings.proxyCa;
    if (ca && !this.certificates.has(ca))
      this.certificates.set(ca, readFileSync(ca));
  }
  close() {
    for (const agent of this.agents.values()) agent.destroy();
  }
  private agent(pool: Pool | undefined, t: Target) {
    if (!pool?.config.keepalive) return false;
    const key = (t.tls ? "https:" : "http:") + t.authority;
    let agent = this.agents.get(key);
    if (!agent) {
      const Agent = t.tls ? https.Agent : http.Agent;
      agent = new Agent({
        keepAlive: true,
        maxFreeSockets: pool.config.keepalive,
      });
      this.agents.set(key, agent);
    }
    return agent;
  }
  async forward(ctx: Context, upgrade?: Upgrade): Promise<Reply> {
    const s = ctx.settings,
      t = s.proxy!;
    const pool = this.pools.get(t.authority.toLowerCase());
    const buffer = upgrade
      ? Buffer.alloc(0)
      : s.proxyRequestBuffering
        ? await readBody(ctx)
        : undefined;
    const headers = requestHeaders(ctx, buffer);
    if (
      upgrade &&
      (!headers.upgrade ||
        !String(headers.connection).toLowerCase().includes("upgrade"))
    )
      return { status: 400 };
    const tried = new Set<Member>();
    const canReplay =
      !!buffer &&
      (!["POST", "PATCH", "LOCK"].includes(ctx.method) ||
        s.proxyNext.includes("non_idempotent"));
    let member = pool?.acquire(tried);
    if (pool && !member) return { status: 502 };
    const next = () =>
      canReplay && (!s.proxyTries || tried.size < s.proxyTries)
        ? pool?.acquire(tried)
        : undefined;
    for (;;) {
      const peer = member ?? t;
      const active = member;
      let released = false;
      const release = (failed: boolean) => {
        if (!released && active) pool!.release(active, failed);
        released = true;
      };
      ctx.upstreamAddresses.push(`${peer.host}:${peer.port}`);
      let handshake: Handshake;
      try {
        const servername = s.proxySslName
          ? ctx.expand(s.proxySslName)
          : isIP(t.host)
            ? ""
            : t.host;
        const request = (t.tls ? https : http).request({
          hostname: peer.host,
          port: peer.port,
          method: ctx.method,
          path: requestPath(ctx, t),
          headers,
          agent: this.agent(pool, t),
          signal: ctx.signal,
          ...(t.tls
            ? {
                servername,
                rejectUnauthorized: s.proxySslVerify,
                ca: s.proxyCa ? this.certificates.get(s.proxyCa) : undefined,
              }
            : {}),
        });
        handshake = await exchange(ctx, request, buffer, !!upgrade);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 502;
        ctx.upstreamStatuses.push(status);
        release(!ctx.signal.aborted && status >= 502);
        const reason =
          status === 504
            ? "timeout"
            : String((error as NodeJS.ErrnoException).code).startsWith("HPE_")
              ? "invalid_header"
              : "error";
        if (
          !ctx.signal.aborted &&
          status >= 502 &&
          s.proxyNext.includes(reason) &&
          (member = next())
        )
          continue;
        return { status };
      }
      const { response, socket, head } = handshake;
      const status = response.statusCode ?? 502;
      ctx.upstreamStatuses.push(status);
      if (socket && upgrade) {
        socket.once("close", () => release(false));
        try {
          tunnel(ctx, upgrade, socket, head!, response);
        } catch (error) {
          socket.destroy();
          throw error;
        }
        return { status: 101 };
      }
      const retry = s.proxyNext.includes("http_" + status);
      const failed = retry && status !== 403 && status !== 404;
      if (retry && (member = next())) {
        release(failed);
        response.destroy();
        continue;
      }
      response.once("close", () =>
        release(failed || (!response.complete && !ctx.signal.aborted)),
      );
      const forwarded = responseHeaders(ctx, response);
      if (
        (status === 200 || status === 206) &&
        (ctx.method === "GET" || ctx.method === "HEAD")
      ) {
        const tag = forwarded.etag;
        const modified = forwarded["last-modified"];
        const conditional = precondition(
          ctx,
          typeof tag === "string" ? tag : undefined,
          typeof modified === "string" ? modified : undefined,
        );
        if (conditional) {
          // Stopping the origin stream here is a successful local decision.
          // Keep fully received responses eligible for connection reuse.
          release(false);
          if (response.complete) response.resume();
          else response.destroy();
          if (conditional === 412) return { status: 412 };
          prepareGzip(ctx, status, forwarded);
          delete forwarded["content-range"];
          delete forwarded["content-digest"];
          return { status: 304, upstream: true, headers: forwarded };
        }
      }
      return {
        status,
        upstream: true,
        headers: forwarded,
        trailers: s.proxyPassTrailers
          ? () => responseFields(ctx, response, true)
          : undefined,
        body: response,
      };
    }
  }
}
