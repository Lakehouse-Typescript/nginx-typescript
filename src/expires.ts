import type { Fields } from "./context.js";
import type { Directive } from "./parser.js";
import { check, fail } from "./validation.js";

export type Expiration =
  "epoch" | "max" | { modified: boolean; seconds: number };

export function expiration(node: Directive): Expiration | undefined {
  check(node, 1, 2);
  const value = node.args.at(-1)!;
  const modified = node.args.length === 2;
  if (modified && node.args[0] !== "modified") fail(node, "expected modified");
  if (!modified && value === "off") return;
  if (!modified && (value === "max" || value === "epoch")) return value;
  const match = /^([+-]?\d+)([smhdwMy]?)$/.exec(value);
  if (!match) fail(node, "expected an expiry interval, epoch, max or off");
  const units: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 604800,
    M: 2592000,
    y: 31536000,
  };
  const seconds = Number(match[1]) * units[match[2] || "s"]!;
  if (!Number.isSafeInteger(seconds) || Math.abs(seconds) > 2147483647)
    fail(node, "expiry interval out of range");
  return { modified, seconds };
}

export function expire(headers: Fields, setting: Expiration) {
  if (setting === "epoch") {
    headers.expires = "Thu, 01 Jan 1970 00:00:01 GMT";
    headers["cache-control"] = "no-cache";
  } else if (setting === "max") {
    headers.expires = "Thu, 31 Dec 2037 23:55:55 GMT";
    headers["cache-control"] = "max-age=315360000";
  } else {
    const now = Math.floor(Date.now() / 1000);
    const modified = Date.parse(String(headers["last-modified"])) / 1000;
    const base = setting.modified && Number.isFinite(modified) ? modified : now;
    const date = base + setting.seconds;
    headers.expires = new Date(date * 1000).toUTCString();
    headers["cache-control"] =
      date < now ? "no-cache" : "max-age=" + (date - now);
  }
}
