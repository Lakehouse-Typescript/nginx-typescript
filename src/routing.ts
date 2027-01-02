import type { Listener, Location, VirtualHost } from "./config.js";

export interface Selection<T> {
  value: T;
  captures?: RegExpExecArray;
}

export function selectServer(
  listener: Listener,
  host: string,
): Selection<VirtualHost> {
  let leading: VirtualHost | undefined, trailing: VirtualHost | undefined;
  let leadingLength = 0,
    trailingLength = 0;
  for (const server of listener.servers) {
    for (const name of server.names) {
      if (typeof name !== "string") continue;
      if (name === host) return { value: server };
      if (name.startsWith("*.") || name.startsWith(".")) {
        const suffix = name.replace(/^\*/, "");
        if (
          (host.endsWith(suffix) ||
            (name.startsWith(".") && host === suffix.slice(1))) &&
          suffix.length > leadingLength
        ) {
          leading = server;
          leadingLength = suffix.length;
        }
      } else if (
        name.endsWith(".*") &&
        host.startsWith(name.slice(0, -1)) &&
        name.length > trailingLength
      ) {
        trailing = server;
        trailingLength = name.length;
      }
    }
  }
  if (leading || trailing) return { value: (leading ?? trailing)! };
  for (const server of listener.servers) {
    for (const name of server.names) {
      if (typeof name === "string") continue;
      const captures = name.exec(host);
      if (captures) return { value: server, captures };
    }
  }
  return { value: listener.defaultServer };
}

export interface Match extends Selection<Location> {
  redirect?: boolean;
  terminal?: boolean;
}
export function selectLocation(
  locations: Location[],
  uri: string,
): Match | undefined {
  let prefix: Location | undefined, redirect: Location | undefined;
  for (const loc of locations) {
    if (loc.pattern || loc.modifier === "@") continue;
    if (loc.modifier === "=") {
      if (loc.path === uri) return { value: loc, terminal: true };
      continue;
    }
    if (loc.settings.proxy && loc.path === uri + "/") redirect = loc;
    if (
      uri.startsWith(loc.path) &&
      (!prefix || prefix.path.length < loc.path.length)
    )
      prefix = loc;
  }
  if (redirect && (!prefix || prefix.path !== uri))
    return { value: redirect, redirect: true, terminal: true };
  const nested = prefix && selectLocation(prefix.children, uri);
  if (nested?.terminal) return nested;
  if (prefix?.modifier !== "^~") {
    for (const loc of locations) {
      const captures = loc.pattern?.exec(uri);
      if (captures) {
        const child = selectLocation(loc.children, uri);
        return {
          value: child?.value ?? loc,
          captures: child?.captures ?? captures,
          redirect: child?.redirect,
          terminal: true,
        };
      }
    }
  }
  return nested ?? (prefix ? { value: prefix } : undefined);
}

export class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}
export function normalizePath(
  path: string,
  merge = true,
  decode = true,
): string {
  if (decode) {
    try {
      path = decodeURIComponent(path);
    } catch {
      throw new HttpError(400);
    }
  }
  if (!path.startsWith("/") || /[\0\r\n\\]/.test(path))
    throw new HttpError(400);
  const segments = path.split("/");
  const result: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    const part = segments[i]!;
    if (part === "..") {
      if (result.pop() === undefined) throw new HttpError(400);
    } else if (part !== "." && (part || !merge)) result.push(part);
  }
  if (
    result.length &&
    (path.endsWith("/.") ||
      path.endsWith("/..") ||
      (merge && path.endsWith("/")))
  )
    result.push("");
  return "/" + result.join("/");
}

export function splitUri(uri: string): [string, string] {
  const q = uri.indexOf("?");
  return q < 0 ? [uri, ""] : [uri.slice(0, q), uri.slice(q + 1)];
}
export function escapePath(path: string): string {
  return encodeURI(path).replace(/\?/g, "%3F").replace(/#/g, "%23");
}
export function hostname(authority: string) {
  if (!authority) return "";
  const m = /^(\[[0-9a-f:.]+\]|[^:/\\\s?#@,]+)(?::\d*)?$/i.exec(authority);
  if (!m || m[1]!.includes("..")) throw new HttpError(400);
  return m[1]!.toLowerCase().replace(/\.$/, "");
}

export function isHttpError<Value extends HttpError["status"]>(
  error: unknown, status: Value, ...others: Value[]
): error is HttpError & { readonly status: Value };
export function isHttpError(error: unknown, ...statuses: HttpError["status"][]): error is HttpError;
export function isHttpError(error: unknown, ...statuses: HttpError["status"][]): error is HttpError {
  return error instanceof HttpError &&
    (statuses.length === 0 || statuses.includes(error.status));
}
