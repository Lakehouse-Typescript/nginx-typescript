import { compileZone, rateLimit, type Zone } from "./limits.js";
import { validateVariables } from "./variables.js";
import { resolve, dirname } from "node:path";
import {
  parseConfig,
  loadConfig,
  ConfigError,
  type Directive,
} from "./parser.js";
import { compileMap, type VariableMap } from "./rules.js";
import { defaults, settings, type Settings } from "./settings.js";
import { compileUpstream, type Upstream } from "./upstream.js";
import {
  check,
  endpoint,
  fail,
  flag,
  integer,
  once,
  regex,
} from "./validation.js";

export * from "./parser.js";
export type { Settings, Upstream, VariableMap };
export interface ConfigOptions {
  /** Directory for root, alias and log paths. Defaults to the working directory. */
  prefix?: string;
  /** Directory for certificate paths. File-based configurations use the main file's directory. */
  configDir?: string;
}
export interface Location {
  modifier: "" | "=" | "^~" | "~" | "~*" | "@";
  path: string;
  pattern?: RegExp;
  settings: Settings;
  children: Location[];
}
export interface VirtualHost {
  names: (string | RegExp)[];
  name: string;
  settings: Settings;
  locations: Location[];
}
export interface Listener {
  host: string;
  port: number;
  tls: boolean;
  http2: boolean;
  servers: VirtualHost[];
  defaultServer: VirtualHost;
}
export interface NginxConfig {
  prefix: string;
  listeners: Listener[];
  upstreams: Map<string, Upstream>;
  maps: Map<string, VariableMap>;
  logFormats: Map<string, string>;
  zones: Map<string, Zone>;
  maxConnections: number;
  pid?: string;
}
export type ConfigSource = string | readonly Directive[];

function locations(
  nodes: Directive[],
  parent: Settings,
  prefix: string,
  confDir: string,
  outer?: Location,
): Location[] {
  const result: Location[] = [];
  const seen = new Set<string>();
  for (const d of nodes.filter((d) => d.name === "location")) {
    check(d, 1, 2, true);
    let path = d.args.at(-1)!;
    let raw = d.args.length === 2 ? d.args[0]! : "";
    if (!raw) {
      const match = /^(=|\^~|~\*?)(.+)$/.exec(path);
      if (match) {
        raw = match[1]!;
        path = match[2]!;
      } else if (path.startsWith("@")) raw = "@";
    }
    if (!["", "=", "^~", "~", "~*", "@"].includes(raw) || !path)
      fail(d, "invalid location modifier or path");
    const modifier = raw as Location["modifier"];
    const pattern = modifier.startsWith("~")
      ? regex(d, path, modifier === "~*")
      : undefined;
    if (!pattern) {
      if (!path.startsWith("/") && modifier !== "@")
        fail(d, "expected a path beginning with /");
      const id = (modifier === "=" ? "=" : "") + path;
      if (seen.has(id)) fail(d, "duplicate location");
      seen.add(id);
    }
    if (
      outer &&
      (outer.modifier === "=" ||
        outer.modifier === "@" ||
        modifier === "@" ||
        (!pattern && !outer.pattern && !path.startsWith(outer.path)))
    )
      fail(d, "invalid nested location");
    const s = settings(d.children!, parent, "location", prefix, confDir);
    if (
      (pattern || modifier === "@") &&
      s.proxy?.uri &&
      !s.proxy.uri.includes("$")
    )
      fail(d, "proxy_pass with a URI requires a prefix or exact location");
    if (
      s.alias &&
      (pattern || modifier === "@" || outer?.settings.alias === s.alias)
    )
      fail(d, "alias requires a plain prefix or exact location");
    const location: Location = {
      modifier,
      path,
      pattern,
      settings: s,
      children: [],
    };
    location.children = locations(d.children!, s, prefix, confDir, location);
    result.push(location);
  }
  return result;
}

function names(node: Directive) {
  check(node, 1, Infinity);
  return node.args.map((name) => {
    if (name.startsWith("~"))
      return regex(node, name.slice(1), /[A-Z]/.test(name));
    if (name.includes("*") && !/^(\*\.[^*]+|[^*]+\.\*)$/.test(name))
      fail(node, "invalid wildcard name");
    return name.toLowerCase();
  });
}

function addServers(
  config: NginxConfig,
  http: Directive,
  parent: Settings,
  confDir: string,
) {
  const defaults = new Set<string>();
  const listeners = new Map<string, Listener>();
  for (const node of http.children!.filter((d) => d.name === "server")) {
    check(node, 0, 0, true);
    const nodes = node.children!;
    const s = settings(nodes, parent, "server", config.prefix, confDir);
    const serverNames = nodes
      .filter((d) => d.name === "server_name")
      .flatMap(names);
    const server: VirtualHost = {
      name:
        node
          .children!.find((d) => d.name === "server_name")
          ?.args[0]?.replace(/^\./, "") ?? "",
      names: serverNames.length ? serverNames : [""],
      settings: s,
      locations: locations(nodes, s, config.prefix, confDir),
    };
    const listens = nodes.filter((d) => d.name === "listen");
    if (!listens.length)
      listens.push({
        ...node,
        name: "listen",
        args: ["80"],
        children: undefined,
      });
    for (const d of listens) {
      check(d, 1, Infinity);
      const { host, port } = endpoint(d, d.args[0]!, 80, true);
      const options = d.args.slice(1);
      if (
        options.some(
          (opt) => !["ssl", "http2", "default_server", "default"].includes(opt),
        )
      )
        fail(d, "unsupported listen parameter");
      const key = JSON.stringify([host, port]);
      const tls = options.includes("ssl"),
        http2 = s.http2 || options.includes("http2");
      if (tls && (!s.cert || !s.key))
        fail(d, "ssl requires ssl_certificate and ssl_certificate_key");
      if (http2 && !tls) fail(d, "HTTP/2 requires an SSL listener");
      const listener = listeners.get(key) ?? {
        host,
        port,
        tls,
        http2,
        servers: [] as VirtualHost[],
        defaultServer: server,
      };
      if (listener.servers.includes(server))
        fail(d, "duplicate listen address");
      if (listener.tls !== tls || listener.http2 !== http2)
        fail(d, "conflicting protocols for this listener");
      if (options.includes("default_server") || options.includes("default")) {
        if (defaults.has(key)) fail(d, "duplicate default server");
        defaults.add(key);
        listener.defaultServer = server;
      }
      listener.servers.push(server);
      listeners.set(key, listener);
    }
  }
  config.listeners = [...listeners.values()];
}

export function compileConfig(
  source: ConfigSource,
  options: ConfigOptions = {},
): NginxConfig {
  const nodes = typeof source === "string" ? parseConfig(source) : source;
  const prefix = resolve(options.prefix ?? ".");
  const confDir = resolve(options.configDir ?? prefix);
  const config: NginxConfig = {
    prefix,
    listeners: [],
    zones: new Map(),
    upstreams: new Map(),
    maps: new Map(),
    maxConnections: 0,
    logFormats: new Map([
      [
        "combined",
        '$remote_addr - - [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent"',
      ],
    ]),
  };
  const seen = new Set<string>();
  let http: Directive | undefined;
  for (const d of nodes) {
    once(seen, d);
    switch (d.name) {
      case "http":
        check(d, 0, 0, true);
        http = d;
        break;
      case "events": {
        check(d, 0, 0, true);
        const eventNames = new Set<string>();
        for (const item of d.children!) {
          once(eventNames, item);
          if (item.name !== "worker_connections")
            fail(item, "unsupported events directive");
          check(item);
          config.maxConnections = integer(item, item.args[0], 1);
        }
        break;
      }
      case "daemon":
      case "master_process":
        if (flag(d)) fail(d, "use off for foreground operation");
        break;
      case "worker_processes":
        check(d);
        if (!["auto", "1"].includes(d.args[0]!))
          fail(d, "use 1 or auto for the Node.js process");
        break;
      case "pid":
        check(d);
        config.pid = resolve(prefix, d.args[0]!);
        break;
      case "error_log":
        check(d, 1, 2);
        if (d.args[0] !== "stderr") fail(d, "use stderr for diagnostics");
        break;
      case "include":
        fail(d, "use loadConfig or compileFile to resolve includes");
      default:
        fail(d, "unsupported main directive");
    }
  }
  if (!http)
    throw new ConfigError(
      "Expected an http block",
      nodes[0] ?? { file: "<config>", line: 1, column: 1 },
    );
  const children = http.children!;
  for (const d of children) {
    if (d.name === "limit_req_zone" || d.name === "limit_conn_zone") {
      const zone = compileZone(d);
      if (config.zones.has(zone.name)) fail(d, "duplicate zone");
      config.zones.set(zone.name, zone);
    } else if (d.name === "upstream") {
      const upstream = compileUpstream(d);
      const name = d.args[0]!.toLowerCase();
      if (config.upstreams.has(name)) fail(d, "duplicate upstream");
      config.upstreams.set(name, upstream);
    } else if (d.name === "map") {
      const { name, map } = compileMap(d);
      if (config.maps.has(name)) fail(d, "duplicate map variable");
      config.maps.set(name, map);
    } else if (d.name === "log_format") {
      check(d, 2, Infinity);
      if (config.logFormats.has(d.args[0]!)) fail(d, "duplicate log format");
      config.logFormats.set(d.args[0]!, d.args.slice(1).join(""));
    }
  }
  function checkReferences(nodes: Directive[]) {
    for (const d of nodes) {
      if (d.name === "limit_req" || d.name === "limit_conn") {
        const rate = d.name === "limit_req";
        const name = rate ? rateLimit(d).zone : d.args[0]!;
        const zone = config.zones.get(name);
        if (!zone || rate !== (zone.interval !== undefined))
          fail(d, "unknown or incompatible zone");
      }
      if (
        d.name === "access_log" &&
        d.args[1] &&
        !config.logFormats.has(d.args[1])
      )
        fail(d, "unknown log format");
      if ((d.name === "server" || d.name === "location") && d.children)
        checkReferences(d.children);
    }
  }
  checkReferences(children);
  const parent = settings(children, defaults(prefix), "http", prefix, confDir);
  addServers(config, http, parent, confDir);
  validateVariables(http);
  if (!config.listeners.length)
    fail(http, "expected at least one server block");
  return config;
}

export function compileFile(
  filename: string,
  options: ConfigOptions = {},
): NginxConfig {
  const path = resolve(options.prefix ?? ".", filename);
  return compileConfig(loadConfig(path), {
    ...options,
    configDir: options.configDir ?? dirname(path),
  });
}
