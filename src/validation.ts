import { ConfigError, type Directive } from "./parser.js";

export function fail(node: Directive, message: string): never {
  throw new ConfigError(`${node.name}: ${message}`, node);
}
export function check(node: Directive, min = 1, max = min, block = false) {
  if (!!node.children !== block)
    fail(
      node,
      block ? "expected a block" : "expected a directive ending in ';'",
    );
  if (node.args.length < min || node.args.length > max)
    fail(node, "invalid number of arguments");
}
export function flag(node: Directive): boolean {
  check(node);
  if (!["on", "off"].includes(node.args[0]!)) fail(node, "expected on or off");
  return node.args[0] === "on";
}
export function integer(
  node: Directive,
  value = node.args[0]!,
  min = 0,
  max = 2147483647,
): number {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max)
    fail(node, `expected integer in [${min}, ${max}]`);
  return Number(value);
}
export function duration(node: Directive, value = node.args[0]!) {
  const units: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60000,
    h: 3600000,
    d: 86400000,
    w: 604800000,
  };
  const match = /^(\d+)(ms|s|m|h|d|w)?$/.exec(value);
  if (!match) fail(node, `invalid duration "${value}"`);
  const ms = Number(match[1]) * units[match[2] ?? "s"]!;
  if (ms > 2147483647) fail(node, "duration too large");
  return ms;
}
export function bytes(node: Directive) {
  check(node);
  const match = /^(\d+)([kmg]?)$/i.exec(node.args[0]!);
  if (!match) fail(node, "invalid size");
  const units: Record<string, number> = {
    "": 1,
    k: 1024,
    m: 1024 ** 2,
    g: 1024 ** 3,
  };
  const n = Number(match[1]) * units[match[2]!.toLowerCase()]!;
  if (!Number.isSafeInteger(n)) fail(node, "size too large");
  return n;
}
export function regex(node: Directive, pattern: string, insensitive = false) {
  try {
    return new RegExp(pattern, insensitive ? "i" : "");
  } catch (error) {
    fail(node, (error as Error).message);
  }
}
export function endpoint(
  node: Directive,
  input: string,
  defaultPort: number,
  listener = false,
) {
  if (listener && /^\d+$/.test(input)) input = "*:" + input;
  const match = /^(?:\[([a-f\d:.]+)\]|([a-z\d._*-]+))(?::(\d+))?$/i.exec(input);
  if (!match) fail(node, `invalid address "${input}"`);
  const host = (match[1] ?? match[2]!).toLowerCase();
  if (host.includes("*") && (!listener || host !== "*"))
    fail(node, "invalid wildcard address");
  const port = match[3]
    ? integer(node, match[3], listener ? 0 : 1, 65535)
    : defaultPort;
  return { host: host === "*" ? "0.0.0.0" : host, port };
}
export function once(seen: Set<string>, node: Directive) {
  if (seen.has(node.name)) fail(node, "duplicate directive");
  seen.add(node.name);
}
