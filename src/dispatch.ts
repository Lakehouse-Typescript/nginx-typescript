import type { TrafficLimits } from "./limits.js";
import type { Context, Result, Reply } from "./context.js";
import { executeRules } from "./context.js";
import {
  HttpError,
  normalizePath,
  selectLocation,
  splitUri,
  escapePath,
} from "./routing.js";
import { serveStatic, tryFiles } from "./static.js";
import type { ProxyRuntime, Upgrade } from "./proxy.js";
import { discard } from "./response.js";

function allowed(ctx: Context) {
  for (const { allow, addresses } of ctx.settings.access) {
    if (
      !addresses ||
      addresses.check(ctx.remote, ctx.remote.includes(":") ? "ipv6" : "ipv4")
    )
      return allow;
  }
  return true;
}
async function route(
  ctx: Context,
  proxy: ProxyRuntime,
  limits: TrafficLimits,
  named: string | undefined,
  runServer: boolean,
  upgrade?: Upgrade,
): Promise<Result | "last"> {
  ctx.settings = ctx.server.settings;
  ctx.location = undefined;
  if (runServer) {
    const action = executeRules(ctx, ctx.settings.rules);
    if (typeof action === "object") return action;
  }
  if (named) {
    ctx.location = ctx.server.locations.find(
      (loc) => loc.modifier === "@" && loc.path === named,
    );
    if (!ctx.location) return { status: 500 };
  } else {
    const match = selectLocation(ctx.server.locations, ctx.uri);
    ctx.location = match?.value;
    if (match?.redirect)
      return ctx.redirect(escapePath(match.value.path) + ctx.query);
    ctx.capture(match?.captures);
  }
  ctx.locationRewritten = false;
  if (ctx.location) ctx.settings = ctx.location.settings;
  const s = ctx.settings;
  if (s.internal && !ctx.internal) return { status: 404 };
  if (s.maxBody && Number(ctx.header("content-length")) > s.maxBody)
    return { status: 413 };
  if (ctx.location) {
    const action = executeRules(ctx, s.rules);
    if (action && action !== "break") return action;
  }
  const rejected = await limits.enter(ctx);
  if (rejected) return { status: rejected };
  if (!allowed(ctx)) return { status: 403 };
  if (s.tryFiles) {
    const result = await tryFiles(ctx, s.tryFiles);
    if (result) return result;
  }
  if (s.proxy) return proxy.forward(ctx, upgrade);
  if (upgrade) return { status: 400 };
  return serveStatic(ctx);
}

export async function dispatch(
  ctx: Context,
  proxy: ProxyRuntime,
  limits: TrafficLimits,
  upgrade?: Upgrade,
): Promise<Reply> {
  let named: string | undefined, override: number | undefined;
  let runServer = true;
  for (let redirects = 0; redirects <= 10; redirects++) {
    let result: Result | "last";
    try {
      result = await route(ctx, proxy, limits, named, runServer, upgrade);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      result = { status: error.status };
    }
    if (result === "last") {
      runServer = false;
      named = undefined;
      continue;
    }
    if ("status" in result) {
      const page = ctx.settings.errors.get(result.status);
      const canIntercept =
        !result.upstream || ctx.settings.proxyInterceptErrors;
      if (
        !page ||
        override !== undefined ||
        !canIntercept ||
        typeof result.body === "string"
      ) {
        if (override && result.status < 400) result.status = override;
        return result;
      }
      discard(result);
      const uri = ctx.expand(page.uri);
      if (/^https?:\/\//.test(uri))
        return ctx.redirect(uri, page.status || 302);
      override = page.status ?? result.status;
      if (uri.startsWith("@")) result = { internal: uri, named: true };
      else {
        if (ctx.method !== "HEAD") ctx.method = "GET";
        const [internal, args] = splitUri(uri);
        result = { internal, args };
      }
    }
    named = result.named ? result.internal : undefined;
    runServer = !named;
    ctx.internal = true;
    if (!named) {
      ctx.uri = normalizePath(
        result.internal,
        ctx.server.settings.mergeSlashes,
        false,
      );
      ctx.args = result.args ?? "";
      ctx.changed = true;
    }
  }
  return { status: 500 };
}
