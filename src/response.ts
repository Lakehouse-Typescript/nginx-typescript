import { product } from "./version.js";
import { expire } from "./expires.js";
import { STATUS_CODES, validateHeaderValue } from "node:http";
import { createGzip } from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Context, Fields, Reply, Response } from "./context.js";

const headerStatuses = new Set([
  200, 201, 204, 206, 301, 302, 303, 304, 307, 308,
]);
export function acceptsGzip(input: string) {
  return input.split(",").some((encoding) => {
    const [name, ...params] = encoding
      .toLowerCase()
      .trim()
      .split(/\s*;\s*/);
    return (
      name === "gzip" &&
      params.every((p) => !p.startsWith("q=") || Number(p.slice(2)) > 0)
    );
  });
}
function add(headers: Fields, name: string, value: string) {
  const prev = headers[name];
  headers[name] =
    prev === undefined
      ? value
      : Array.isArray(prev)
        ? [...prev, value]
        : [prev, value];
}

export function applyHeaders(ctx: Context, headers: Fields) {
  if (ctx.settings.expires && headerStatuses.has(ctx.status))
    expire(headers, ctx.settings.expires);
  ctx.sentHeaders = headers;
  for (const entry of ctx.settings.headers) {
    if (!entry.always && !headerStatuses.has(ctx.status)) continue;
    const value = ctx.expand(entry.value);
    if (value) add(headers, entry.name.toLowerCase(), value);
  }
  for (const [name, values] of Object.entries(headers)) {
    for (const value of Array.isArray(values) ? values : [values])
      validateHeaderValue(name, value);
  }
}

export function discard(reply: Reply) {
  if (reply.body instanceof Readable) reply.body.destroy();
}

/** Compute the same representation metadata for a body and its revalidation. */
export function prepareGzip(ctx: Context, status: number, headers: Fields) {
  const s = ctx.settings;
  if (!s.gzip || ![200, 403, 404].includes(status)) return false;
  const type = String(headers["content-type"] ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  const canGzip =
    !headers["content-encoding"] &&
    ctx.method !== "HEAD" &&
    (headers["content-length"] === undefined ||
      Number(headers["content-length"]) >= s.gzipMin) &&
    (s.gzipTypes.includes(type) || s.gzipTypes.includes("*"));
  const compress = canGzip && acceptsGzip(ctx.header("accept-encoding"));
  if (canGzip && s.gzipVary && !/accept-encoding/i.test(String(headers.vary)))
    add(headers, "vary", "Accept-Encoding");
  if (compress) {
    delete headers["content-length"];
    delete headers["accept-ranges"];
    headers["content-encoding"] = "gzip";
    if (typeof headers.etag === "string" && !headers.etag.startsWith("W/"))
      headers.etag = "W/" + headers.etag;
  }
  return compress;
}

export async function respond(ctx: Context, res: Response, reply: Reply) {
  const { status } = reply;
  ctx.status = status;
  if (status === 444) {
    res.destroy();
    return;
  }
  const headers: Fields = Object.assign(Object.create(null), reply.headers);
  const s = ctx.settings;
  headers.server ??= s.serverTokens ? product : "nginx";
  let body = reply.body;
  const empty = status === 204 || status === 304;
  if (
    body === undefined &&
    !empty &&
    !headers["content-length"] &&
    (status >= 400 || headers.location)
  ) {
    const title = `${status} ${STATUS_CODES[status] ?? ""}`;
    body = `<html>\r\n<head><title>${title}</title></head>\r\n<body>\r\n<center><h1>${title}</h1></center>\r\n<hr><center>${headers.server}</center>\r\n</body>\r\n</html>\r\n`;
    headers["content-type"] = "text/html";
  }
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    headers["content-type"] ??= ctx.type;
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  if (empty) {
    delete headers["content-length"];
    delete headers["content-type"];
    delete headers["content-encoding"];
  }
  const compress = prepareGzip(ctx, status, headers);
  try {
    // nginx applies add_header before the range filter. A rejected range then
    // passes through the header filter again as a generated error response.
    if (reply.rangeProcessed) {
      ctx.status = 200;
      applyHeaders(ctx, headers);
      ctx.status = status;
    }
    if (!reply.rangeProcessed || status === 416) applyHeaders(ctx, headers);
    if (![200, 206, 304].includes(status)) delete headers["last-modified"];
    res.statusCode = status;
    for (const [name, value] of Object.entries(headers))
      res.setHeader(name, value);
  } catch (error) {
    discard(reply);
    throw error;
  }
  if (empty || ctx.method === "HEAD" || body === undefined) {
    if (body instanceof Readable) body.resume();
    res.end();
    return;
  }
  if (!(body instanceof Readable) && !compress) {
    ctx.sent = Buffer.byteLength(body);
    res.end(body);
    return;
  }
  const input = body instanceof Readable ? body : Readable.from([body]);
  const counter = new Transform({
    transform(chunk, _, done) {
      ctx.sent += chunk.length;
      done(null, chunk);
    },
    flush(done) {
      try {
        if (reply.trailers) {
          const fields = reply.trailers();
          if (Object.keys(fields).length) {
            // An empty HTTP/1.1 body still needs chunked framing for its trailers.
            if (!res.headersSent && "flushHeaders" in res) res.flushHeaders();
            res.addTrailers(fields);
          }
        }
        done();
      } catch (error) {
        done(error as Error);
      }
    },
  });
  if (compress)
    await pipeline(input, createGzip({ level: s.gzipLevel }), counter, res, {
      signal: ctx.signal,
    });
  else await pipeline(input, counter, res, { signal: ctx.signal });
}
