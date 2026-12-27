import { acceptsGzip } from "./response.js";
import { Readable } from "node:stream";
import {
  open,
  readdir,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Context, Fields, Reply, Result } from "./context.js";
import { escapePath, HttpError, splitUri } from "./routing.js";

function contained(base: string, path: string) {
  const rel = relative(base, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw new HttpError(403);
}
function fileError(error: unknown): never {
  switch ((error as NodeJS.ErrnoException).code) {
    case "EACCES":
    case "EPERM":
    case "ELOOP":
      throw new HttpError(403);
    case "ENOENT":
    case "ENOTDIR":
    case "ENAMETOOLONG":
      throw new HttpError(404);
    default:
      throw error;
  }
}

async function lookup(ctx: Context, uri: string) {
  const { root, alias } = ctx.settings;
  if (alias && ctx.location && uri.startsWith(ctx.location.path))
    uri = uri.slice(ctx.location.path.length);
  if (uri.includes("\0") || uri.includes("\\")) throw new HttpError(400);
  const path = resolve(root, "./" + uri);
  contained(root, path);
  try {
    const [base, actual] = await Promise.all([realpath(root), realpath(path)]);
    contained(base, actual);
    return { path: actual, base, info: await stat(actual) };
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return;
    fileError(error);
  }
}

export async function tryFiles(
  ctx: Context,
  files: string[],
): Promise<Result | undefined> {
  for (const file of files.slice(0, -1)) {
    const isDirectory = file.endsWith("/");
    const path = ctx.expand(isDirectory ? file.slice(0, -1) : file);
    const found = await lookup(ctx, path);
    if (
      !found ||
      (isDirectory ? !found.info.isDirectory() : !found.info.isFile())
    )
      continue;
    if (path !== ctx.uri) {
      ctx.uri = path;
      ctx.changed = true;
    }
    return;
  }
  const fallback = ctx.expand(files.at(-1)!);
  if (fallback.startsWith("=")) return { status: Number(fallback.slice(1)) };
  if (fallback.startsWith("@")) return { internal: fallback, named: true };
  const [internal, args] = splitUri(fallback);
  return { internal, args };
}

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
async function listing(ctx: Context, path: string): Promise<Reply> {
  const entries = (await readdir(path, { withFileTypes: true }))
    .filter(
      (entry) =>
        !entry.name.startsWith(".") && (entry.isFile() || entry.isDirectory()),
    )
    .map((entry) => ({
      name: entry.name,
      directory: entry.isDirectory(),
      bytes: Buffer.from(entry.name),
    }))
    .sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        Buffer.compare(a.bytes, b.bytes),
    );
  const title = "Index of " + escapeHtml(ctx.uri);
  const lines = entries.map((entry) => {
    const slash = entry.directory ? "/" : "";
    return `<a href="${encodeURIComponent(entry.name)}${slash}">${escapeHtml(entry.name)}${slash}</a>`;
  });
  return {
    status: 200,
    headers: { "content-type": "text/html" },
    body: `<html><head><title>${title}</title></head><body><h1>${title}</h1><hr><pre><a href="../">../</a>\n${lines.join("\n")}\n</pre><hr></body></html>\n`,
  };
}

function precondition(ctx: Context, tag: string | undefined, modified: number) {
  const match = ctx.header("if-match"),
    none = ctx.header("if-none-match");
  function matches(list: string, weak: boolean) {
    return list.split(",").some((item) => {
      const value = item.trim();
      return (
        value === "*" || (weak ? value.replace(/^W\//, "") : value) === tag
      );
    });
  }
  const unmodified = Date.parse(ctx.header("if-unmodified-since"));
  if (match ? !matches(match, false) : unmodified < modified) return 412;
  const since = Date.parse(ctx.header("if-modified-since"));
  if (none ? matches(none, true) : since === modified) return 304;
}

interface Range {
  start: number;
  end: number;
}
function ranges(value: string, size: number): Range[] | undefined {
  if (!/^bytes=/i.test(value)) return;
  const parts = value.slice(6).split(",");
  if (parts.length > 16) return;
  const result: Range[] = [];
  let total = 0;
  for (const part of parts) {
    const match = /^(\d*)-(\d*)$/.exec(part.trim());
    if (!match || (!match[1] && !match[2])) return [];
    const start = match[1]
      ? Number(match[1])
      : Math.max(0, size - Number(match[2]));
    const end =
      match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (start > end) continue;
    total += end - start + 1;
    if (total > size) return;
    result.push({ start, end });
  }
  return result;
}

async function fileReply(ctx: Context, handle: FileHandle): Promise<Reply> {
  let owned = true;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new HttpError(404);
    const size = info.size;
    const mtime = Math.floor(info.mtimeMs / 1000);
    const modified = new Date(mtime * 1000).toUTCString();
    const tag = ctx.settings.etag
      ? `"${mtime.toString(16)}-${size.toString(16)}"`
      : undefined;
    const headers: Fields = {
      "last-modified": modified,
      "accept-ranges": "bytes",
      "content-type": ctx.type,
    };
    if (tag) headers.etag = tag;
    const status = precondition(ctx, tag, mtime * 1000);
    if (status)
      return { status, headers: status === 304 ? headers : undefined };
    const ifRange = ctx.header("if-range");
    const selected =
      !ifRange || ifRange === tag || ifRange === modified
        ? ranges(ctx.header("range"), size)
        : undefined;
    if (selected && !selected.length)
      return {
        status: 416,
        rangeProcessed: true,
        headers: { "content-range": "bytes */" + size },
      };
    const head = ctx.method === "HEAD";
    if (selected && selected.length > 1) {
      const boundary = ctx.variable("request_id");
      const segments = selected.map(({ start, end }) => ({
        start,
        end,
        label: `\r\n--${boundary}\r\nContent-Type: ${ctx.type}\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`,
      }));
      const tail = `\r\n--${boundary}--\r\n`;
      headers["content-type"] = `multipart/byteranges; boundary=${boundary}`;
      headers["content-length"] = String(
        segments.reduce(
          (n, p) => n + Buffer.byteLength(p.label) + p.end - p.start + 1,
          Buffer.byteLength(tail),
        ),
      );
      if (head) return { status: 206, rangeProcessed: true, headers };
      const body = Readable.from(
        (async function* () {
          for (const { start, end, label } of segments) {
            yield Buffer.from(label);
            yield* handle.createReadStream({ start, end, autoClose: false });
          }
          yield Buffer.from(tail);
        })(),
      );
      body.once("close", () => {
        void handle.close();
      });
      owned = false;
      return { status: 206, rangeProcessed: true, headers, body };
    }
    const start = selected?.[0]?.start ?? 0,
      end = selected?.[0]?.end ?? size - 1;
    if (selected) headers["content-range"] = `bytes ${start}-${end}/${size}`;
    headers["content-length"] = String(end - start + 1);
    const body =
      head || !size ? undefined : handle.createReadStream({ start, end });
    owned = !body;
    return {
      status: selected ? 206 : 200,
      rangeProcessed: !!selected,
      headers,
      body,
    };
  } finally {
    if (owned) await handle.close();
  }
}

export async function serveStatic(ctx: Context): Promise<Result> {
  if (!["GET", "HEAD", "POST"].includes(ctx.method)) return { status: 405 };
  try {
    const mode = ctx.settings.gzipStatic;
    const checkCompressed =
      mode && mode !== "off" && ctx.method !== "POST" && !ctx.uri.endsWith("/");
    const compressed = checkCompressed
      ? await lookup(ctx, ctx.uri + ".gz")
      : undefined;
    const useCompressed =
      compressed?.info.isFile() &&
      (mode === "always" || acceptsGzip(ctx.header("accept-encoding")));
    const found = useCompressed ? compressed : await lookup(ctx, ctx.uri);
    if (!found) return { status: 404 };
    if (found.info.isDirectory()) {
      if (!ctx.uri.endsWith("/"))
        return ctx.redirect(escapePath(ctx.uri) + "/" + ctx.query);
      for (const name of ctx.settings.index) {
        const index = ctx.expand(name);
        if (index.startsWith("/")) return { internal: index, args: ctx.args };
        const path = ctx.uri + index;
        const candidate = await lookup(ctx, path);
        if (candidate?.info.isFile()) return { internal: path, args: ctx.args };
      }
      if (ctx.settings.autoindex && ctx.method !== "POST")
        return await listing(ctx, found.path);
      return { status: 403 };
    }
    if (!found.info.isFile() || ctx.uri.endsWith("/")) return { status: 404 };
    if (ctx.method === "POST") return { status: 405 };
    const handle = await open(found.path, "r");
    if (process.platform === "linux") {
      try {
        contained(found.base, await realpath("/proc/self/fd/" + handle.fd));
      } catch (error) {
        await handle.close();
        throw error;
      }
    }
    const reply = await fileReply(ctx, handle);
    if (reply.headers && [200, 206, 304].includes(reply.status)) {
      if (useCompressed) reply.headers["content-encoding"] = "gzip";
      if (compressed?.info.isFile() && mode === "on" && ctx.settings.gzipVary)
        reply.headers.vary = "Accept-Encoding";
    }
    return reply;
  } catch (error) {
    fileError(error);
  }
}
