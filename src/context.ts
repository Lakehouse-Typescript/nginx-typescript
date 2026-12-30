import { resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Http2ServerRequest, Http2ServerResponse } from "node:http2";
import type { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import type {
  Listener,
  Location,
  NginxConfig,
  Settings,
  VirtualHost,
} from "./config.js";
import type { Rule } from "./rules.js";
import {
  hostname,
  HttpError,
  normalizePath,
  selectServer,
  splitUri,
} from "./routing.js";

export type Request = IncomingMessage | Http2ServerRequest;
export type Response = ServerResponse | Http2ServerResponse;
export type Fields = Record<string, string | string[]>;
export interface Reply {
  status: number;
  rangeProcessed?: boolean;
  upstream?: boolean;
  headers?: Fields;
  trailers?: () => Fields;
  body?: string | Buffer | Readable;
}
export interface Redirect {
  internal: string;
  args?: string;
  named?: boolean;
}
export type Result = Reply | Redirect;

function localTime() {
  const t = new Date();
  const offset = -t.getTimezoneOffset();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(t.getDate())}/${t.toString().slice(4, 7)}/${t.getFullYear()}:${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())} ${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
}

export class Context {
  readonly started = performance.now();
  readonly server: VirtualHost;
  readonly host: string;
  readonly raw: string;
  readonly remote: string;
  readonly remotePort: number;
  readonly port: number;
  readonly address: string;
  readonly scheme: string;
  readonly vars = new Map<string, string>();
  readonly resolving = new Set<string>();
  readonly upstreamAddresses: string[] = [];
  readonly upstreamStatuses: number[] = [];
  settings: Settings;
  location?: Location;
  uri: string;
  args: string;
  method: string;
  changed = false;
  locationRewritten = false;
  internal = false;
  status = 0;
  sent = 0;
  requestId?: string;
  bufferedBody?: Buffer;
  sentHeaders: Fields = {};
  constructor(
    readonly config: NginxConfig,
    readonly listener: Listener,
    readonly req: Request,
    readonly signal: AbortSignal,
  ) {
    const host = hostname(
      String(req.headers[":authority"] ?? req.headers.host ?? ""),
    );
    const selected = selectServer(listener, host);
    this.server = selected.value;
    this.settings = this.server.settings;
    this.host = host || this.server.name;
    this.scheme = listener.tls ? "https" : "http";
    this.remote = req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "";
    this.remotePort = req.socket.remotePort ?? 0;
    this.port = req.socket.localPort ?? listener.port;
    this.address = req.socket.localAddress ?? listener.host;
    this.method = req.method ?? "GET";
    this.raw = req.url ?? "/";
    const [path, args] = splitUri(this.raw);
    this.uri = normalizePath(path, this.settings.mergeSlashes);
    this.args = args;
    this.capture(selected.captures);
  }
  capture(match?: RegExpExecArray) {
    if (!match) return;
    for (let i = 1; i <= 9; i++) this.vars.set(String(i), match[i] ?? "");
    for (const [name, value] of Object.entries(match.groups ?? {}))
      this.vars.set(name.toLowerCase(), value ?? "");
  }
  header(name: string) {
    const header =
      this.req.headers[name] ??
      (name === "host" ? this.req.headers[":authority"] : undefined);
    return Array.isArray(header) ? header.join(", ") : (header ?? "");
  }
  get query() {
    return this.args ? "?" + this.args : "";
  }
  get type() {
    return (
      this.settings.types.get(extname(this.uri).slice(1).toLowerCase()) ??
      this.settings.defaultType
    );
  }
  get proxyHost() {
    const t = this.settings.proxy;
    return t?.authority.replace(t.tls ? /:443$/ : /:80$/, "") ?? "";
  }
  variable(name: string): string {
    name = name.toLowerCase();
    if (this.vars.has(name)) return this.vars.get(name)!;
    if (name.startsWith("http_"))
      return this.header(name.slice(5).replaceAll("_", "-"));
    if (name.startsWith("sent_http_"))
      return String(
        this.sentHeaders[name.slice(10).replaceAll("_", "-")] ?? "",
      );
    if (name.startsWith("arg_")) {
      const key = name.slice(4);
      for (const item of this.args.split("&")) {
        const eq = item.indexOf("=");
        if (eq > 0 && item.slice(0, eq).toLowerCase() === key)
          return item.slice(eq + 1);
      }
      return "";
    }
    if (name.startsWith("cookie_")) {
      const key = name.slice(7) + "=";
      return (
        this.header("cookie")
          .split(/;\s*/)
          .find((s) => s.toLowerCase().startsWith(key))
          ?.slice(key.length) ?? ""
      );
    }
    switch (name) {
      case "uri":
      case "document_uri":
        return this.uri;
      case "document_root":
        return this.settings.root;
      case "request_filename": {
        const path =
          this.settings.alias && this.location
            ? this.uri.slice(this.location.path.length)
            : this.uri;
        return resolve(this.settings.root, "./" + path);
      }
      case "request_uri":
        return this.raw;
      case "request_method":
        return this.method;
      case "request":
        return `${this.req.method} ${this.raw} HTTP/${this.req.httpVersion}`;
      case "request_id":
        return (this.requestId ??= randomUUID().replaceAll("-", ""));
      case "request_time":
        return ((performance.now() - this.started) / 1000).toFixed(3);
      case "time_local":
        return localTime();
      case "time_iso8601":
        return new Date().toISOString();
      case "args":
      case "query_string":
        return this.args;
      case "is_args":
        return this.args ? "?" : "";
      case "host":
        return this.host;
      case "scheme":
        return this.scheme;
      case "https":
        return this.listener.tls ? "on" : "";
      case "server_name":
        return this.server.name;
      case "server_port":
        return String(this.port);
      case "server_addr":
        return this.address;
      case "server_protocol":
        return "HTTP/" + this.req.httpVersion;
      case "binary_remote_addr":
      case "remote_addr":
        return this.remote;
      case "remote_port":
        return String(this.remotePort);
      case "content_length":
        return this.header("content-length");
      case "content_type":
        return this.header("content-type");
      case "status":
        return String(this.status);
      case "body_bytes_sent":
        return String(this.sent);
      case "upstream_addr":
        return this.upstreamAddresses.join(", ");
      case "upstream_status":
        return this.upstreamStatuses.join(", ");
      case "proxy_host":
        return this.proxyHost;
      case "proxy_port":
        return String(this.settings.proxy?.port ?? "");
      case "proxy_add_x_forwarded_for":
        return [this.header("x-forwarded-for"), this.remote]
          .filter(Boolean)
          .join(", ");
    }
    const map = this.config.maps.get(name);
    if (!map) return "";
    if (this.resolving.has(name)) throw new HttpError(500);
    this.resolving.add(name);
    try {
      const source = this.expand(map.source);
      let result = map.strings.get(source.toLowerCase());
      if (result === undefined) {
        for (const item of map.patterns) {
          const match = item.pattern.exec(source);
          if (match) {
            this.capture(match);
            result = item.value;
            break;
          }
        }
      }
      const expanded = this.expand(result ?? map.fallback);
      this.vars.set(name, expanded);
      return expanded;
    } finally {
      this.resolving.delete(name);
    }
  }
  expand(value: string, log = false) {
    return value.replace(
      /\$(?:\{(\w+)\}|([1-9]|[a-zA-Z_]\w*))/g,
      (_, braced: string, plain: string) => {
        const text = this.variable(braced ?? plain);
        if (!log) return text;
        return text
          ? text.replace(
              /["\\\x00-\x1f\x7f]/g,
              (c) =>
                "\\x" +
                c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase(),
            )
          : "-";
      },
    );
  }
  absolute(uri: string) {
    if (!uri.startsWith("/") || !this.settings.absoluteRedirect) return uri;
    const host =
      (this.settings.serverNameInRedirect ? this.server.name : this.host) ||
      this.address;
    const port =
      this.settings.portInRedirect &&
      this.port !== (this.listener.tls ? 443 : 80)
        ? ":" + this.port
        : "";
    return `${this.scheme}://${host}${port}${uri}`;
  }
  redirect(uri: string, status = 301): Reply {
    return { status, headers: { location: this.absolute(uri) } };
  }
}

function condition(ctx: Context, rule: Extract<Rule, { kind: "if" }>) {
  const actual = ctx.variable(rule.variable);
  if (!rule.operator) return actual !== "" && actual !== "0";
  if (rule.pattern) {
    const match = rule.pattern.exec(actual);
    if (match) ctx.capture(match);
    return rule.operator.startsWith("!") ? !match : !!match;
  }
  return (actual === ctx.expand(rule.value!)) === (rule.operator === "=");
}

export function executeRules(
  ctx: Context,
  rules: Rule[],
): Reply | "last" | "break" | undefined {
  let rewritten = false;
  for (const rule of rules) {
    switch (rule.kind) {
      case "set":
        ctx.vars.set(rule.name, ctx.expand(rule.value));
        break;
      case "break":
        return "break";
      case "if": {
        if (condition(ctx, rule)) {
          const action = executeRules(ctx, rule.rules);
          if (action) return action;
        }
        break;
      }
      case "return": {
        const status = rule.status;
        if (rule.value === undefined)
          return status < 400 ? { status, body: "" } : { status };
        const value = ctx.expand(rule.value);
        return [301, 302, 303, 307, 308].includes(status)
          ? ctx.redirect(value, status)
          : { status, body: value };
      }
      case "rewrite": {
        const match = rule.pattern.exec(ctx.uri);
        if (!match) continue;
        ctx.capture(match);
        const replacement = ctx.expand(rule.replacement);
        const discard = replacement.endsWith("?");
        const target = discard ? replacement.slice(0, -1) : replacement;
        const [path, args] = splitUri(target);
        const query = [args, discard ? "" : ctx.args].filter(Boolean).join("&");
        if (
          rule.flag === "redirect" ||
          rule.flag === "permanent" ||
          /^https?:\/\//.test(path)
        )
          return ctx.redirect(
            path + (query ? "?" + query : ""),
            rule.flag === "permanent" ? 301 : 302,
          );
        ctx.uri = normalizePath(path, ctx.settings.mergeSlashes, false);
        ctx.args = query;
        ctx.changed = true;
        ctx.locationRewritten = true;
        ctx.internal = true;
        rewritten = true;
        if (rule.flag === "break" || rule.flag === "last") return rule.flag;
      }
    }
  }
  if (rewritten) return "last";
}
