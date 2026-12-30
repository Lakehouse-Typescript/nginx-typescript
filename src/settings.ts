import { expiration, type Expiration } from "./expires.js";
import { rateLimit, type RateLimit, type ConnectionLimit } from "./limits.js";
import { validateHeaderName } from "node:http";
import { BlockList, isIP } from "node:net";
import { resolve } from "node:path";
import type { Directive } from "./parser.js";
import { compileRule, type Rule } from "./rules.js";
import { target, type Target } from "./upstream.js";
import {
  bytes,
  check,
  duration,
  fail,
  flag,
  integer,
  once,
} from "./validation.js";

interface Header {
  name: string;
  value: string;
  always: boolean;
}
interface ErrorPage {
  uri: string;
  status?: number;
}
export interface Settings {
  root: string;
  alias?: string;
  index: string[];
  autoindex: boolean;
  internal: boolean;
  defaultType: string;
  types: Map<string, string>;
  etag: boolean;
  maxBody: number;
  rateLimits: RateLimit[];
  connectionLimits: ConnectionLimit[];
  rateStatus: number;
  connectionStatus: number;
  rateDryRun: boolean;
  connectionDryRun: boolean;
  keepaliveTimeout: number;
  bodyTimeout: number;
  expires?: Expiration;
  gzipStatic?: "on" | "off" | "always";
  gzip: boolean;
  gzipTypes: string[];
  gzipMin: number;
  gzipLevel: number;
  gzipVary: boolean;
  headers: Header[];
  rules: Rule[];
  tryFiles?: string[];
  errors: Map<number, ErrorPage>;
  access: { allow: boolean; addresses?: BlockList }[];
  accessLog?: { path: string; format: string };
  absoluteRedirect: boolean;
  portInRedirect: boolean;
  serverNameInRedirect: boolean;
  serverTokens: boolean;
  mergeSlashes: boolean;
  proxy?: Target;
  proxyHeaders: Header[];
  hideHeaders: string[];
  passHeaders: string[];
  proxyRedirect?: [string, string] | false;
  proxyNext: string[];
  proxyTries: number;
  proxyConnectTimeout: number;
  proxyReadTimeout: number;
  proxySendTimeout: number;
  proxyRequestBuffering: boolean;
  proxyPassRequestHeaders: boolean;
  proxyPassTrailers: boolean;
  proxyInterceptErrors: boolean;
  proxySslVerify: boolean;
  proxySslName?: string;
  proxyCa?: string;
  cert?: string;
  key?: string;
  http2: boolean;
}

export function defaults(prefix: string): Settings {
  return {
    root: resolve(prefix, "html"),
    index: ["index.html"],
    autoindex: false,
    internal: false,
    defaultType: "text/plain",
    types: new Map([
      ["html", "text/html"],
      ["gif", "image/gif"],
      ["jpg", "image/jpeg"],
    ]),
    rateLimits: [],
    connectionLimits: [],
    rateStatus: 503,
    connectionStatus: 503,
    rateDryRun: false,
    connectionDryRun: false,
    etag: true,
    maxBody: 1024 * 1024,
    keepaliveTimeout: 75000,
    bodyTimeout: 60000,
    gzip: false,
    gzipTypes: ["text/html"],
    gzipMin: 20,
    gzipLevel: 1,
    gzipVary: false,
    headers: [],
    rules: [],
    errors: new Map(),
    access: [],
    absoluteRedirect: true,
    portInRedirect: true,
    serverNameInRedirect: false,
    serverTokens: true,
    mergeSlashes: true,
    proxyHeaders: [],
    hideHeaders: [],
    passHeaders: [],
    proxyNext: ["error", "timeout"],
    proxyTries: 0,
    proxyConnectTimeout: 60000,
    proxyReadTimeout: 60000,
    proxySendTimeout: 60000,
    proxyRequestBuffering: true,
    proxyPassRequestHeaders: true,
    proxyPassTrailers: false,
    proxyInterceptErrors: false,
    proxySslVerify: true,
    http2: false,
  };
}

function acl(node: Directive) {
  check(node);
  const allow = node.name === "allow";
  if (node.args[0] === "all") return { allow };
  const [address, mask, extra] = node.args[0]!.split("/");
  const version = isIP(address!);
  if (!version || extra !== undefined)
    fail(node, "expected an IP address, CIDR or all");
  const addresses = new BlockList();
  const family = version === 4 ? "ipv4" : "ipv6";
  if (mask === undefined) addresses.addAddress(address!, family);
  else
    addresses.addSubnet(
      address!,
      integer(node, mask, 0, version === 4 ? 32 : 128),
      family,
    );
  return { allow, addresses };
}

function header(node: Directive): Header {
  const response = node.name === "add_header";
  check(node, 2, response ? 3 : 2);
  const [name, value, modifier] = node.args;
  try {
    validateHeaderName(name!);
  } catch {
    fail(node, "invalid header name");
  }
  if (/[\r\n\0]/.test(value!)) fail(node, "invalid header value");
  if (modifier !== undefined && modifier !== "always")
    fail(node, "expected always");
  if (/^(?:content-length|transfer-encoding)$/i.test(name!))
    fail(node, "message framing is managed by the HTTP transport");
  return { name: name!, value: value!, always: !!modifier };
}

const switches = {
  limit_req_dry_run: "rateDryRun",
  limit_conn_dry_run: "connectionDryRun",
  autoindex: "autoindex",
  etag: "etag",
  gzip: "gzip",
  gzip_vary: "gzipVary",
  absolute_redirect: "absoluteRedirect",
  port_in_redirect: "portInRedirect",
  server_name_in_redirect: "serverNameInRedirect",
  server_tokens: "serverTokens",
  merge_slashes: "mergeSlashes",
  http2: "http2",
  proxy_request_buffering: "proxyRequestBuffering",
  proxy_pass_request_headers: "proxyPassRequestHeaders",
  proxy_pass_trailers: "proxyPassTrailers",
  proxy_intercept_errors: "proxyInterceptErrors",
  proxy_ssl_verify: "proxySslVerify",
} as const;
const timeouts = {
  keepalive_timeout: "keepaliveTimeout",
  client_body_timeout: "bodyTimeout",
  proxy_connect_timeout: "proxyConnectTimeout",
  proxy_read_timeout: "proxyReadTimeout",
  proxy_send_timeout: "proxySendTimeout",
} as const;
const multi = new Set([
  "limit_req",
  "limit_conn",
  "add_header",
  "proxy_set_header",
  "proxy_hide_header",
  "proxy_pass_header",
  "allow",
  "deny",
  "error_page",
  "return",
  "if",
  "set",
  "rewrite",
  "break",
  "types",
]);
const onlyLocation = new Set(["alias", "internal", "proxy_pass"]);
const serverOnly = new Set([
  "ssl_certificate",
  "ssl_certificate_key",
  "http2",
  "merge_slashes",
]);
const allowedNext = new Set([
  "off",
  "error",
  "timeout",
  "invalid_header",
  "non_idempotent",
  "http_500",
  "http_502",
  "http_503",
  "http_504",
  "http_403",
  "http_404",
  "http_429",
]);

export function settings(
  nodes: Directive[],
  parent: Settings,
  scope: "http" | "server" | "location",
  prefix: string,
  confDir: string,
): Settings {
  const s: Settings = { ...parent, rules: [], tryFiles: undefined };
  const seen = new Set<string>();
  for (const d of nodes) {
    const { name, args } = d;
    const a = args[0]!;
    if (
      scope === "http" &&
      [
        "server",
        "upstream",
        "map",
        "log_format",
        "limit_req_zone",
        "limit_conn_zone",
      ].includes(name)
    )
      continue;
    if (
      scope === "server" &&
      ["location", "listen", "server_name"].includes(name)
    )
      continue;
    if (scope === "location" && name === "location") continue;
    if (scope !== "location" && onlyLocation.has(name))
      fail(d, "expected location context");
    if (scope === "location" && serverOnly.has(name))
      fail(d, "expected http or server context");
    if (!multi.has(name)) once(seen, d);
    if (Object.hasOwn(switches, name)) {
      s[switches[name as keyof typeof switches]] = flag(d);
      continue;
    }
    if (Object.hasOwn(timeouts, name)) {
      check(d);
      s[timeouts[name as keyof typeof timeouts]] = duration(d);
      continue;
    }
    switch (name) {
      case "alias":
      case "root":
        check(d);
        if (seen.has(name === "alias" ? "root" : "alias"))
          fail(d, "root and alias conflict");
        if (a.includes("$") || !a) fail(d, "expected a static directory path");
        s.root = resolve(prefix, a);
        s.alias = name === "alias" ? s.root : undefined;
        break;
      case "index":
        check(d, 1, Infinity);
        s.index = args;
        break;
      case "internal":
        check(d, 0);
        s.internal = true;
        break;
      case "types":
        check(d, 0, 0, true);
        if (s.types === parent.types) s.types = new Map();
        for (const item of d.children!) {
          check(item, 1, Infinity);
          for (const ext of item.args)
            s.types.set(ext.toLowerCase(), item.name);
        }
        break;
      case "default_type":
        check(d);
        s.defaultType = a;
        break;
      case "limit_req": {
        const rule = rateLimit(d);
        if (s.rateLimits === parent.rateLimits) s.rateLimits = [];
        if (s.rateLimits.some((item) => item.zone === rule.zone))
          fail(d, "duplicate request limit for zone");
        s.rateLimits.push(rule);
        break;
      }
      case "limit_conn":
        check(d, 2);
        if (s.connectionLimits === parent.connectionLimits)
          s.connectionLimits = [];
        if (s.connectionLimits.some((item) => item.zone === a))
          fail(d, "duplicate connection limit for zone");
        s.connectionLimits.push({
          zone: a,
          count: integer(d, args[1], 1, 65535),
        });
        break;
      case "limit_conn_status":
        check(d);
        s.connectionStatus = integer(d, a, 400, 599);
        break;
      case "limit_req_status":
        check(d);
        s.rateStatus = integer(d, a, 400, 599);
        break;
      case "client_max_body_size":
        s.maxBody = bytes(d);
        break;
      case "expires":
        s.expires = expiration(d);
        break;
      case "gzip_static":
        check(d);
        if (a !== "on" && a !== "off" && a !== "always")
          fail(d, "expected on, off or always");
        s.gzipStatic = a;
        break;
      case "gzip_min_length":
        s.gzipMin = bytes(d);
        break;
      case "gzip_comp_level":
        check(d);
        s.gzipLevel = integer(d, a, 1, 9);
        break;
      case "gzip_types":
        check(d, 1, Infinity);
        s.gzipTypes = ["text/html", ...args];
        break;
      case "add_header":
      case "proxy_set_header": {
        const key = name === "add_header" ? "headers" : "proxyHeaders";
        if (s[key] === parent[key]) s[key] = [];
        s[key].push(header(d));
        break;
      }
      case "return":
      case "rewrite":
      case "if":
      case "set":
      case "break":
        if (scope === "http") fail(d, "expected server or location context");
        s.rules.push(compileRule(d));
        break;
      case "try_files":
        if (scope === "http") fail(d, "expected server or location context");
        check(d, 2, Infinity);
        if (args.at(-1)!.startsWith("="))
          integer(d, args.at(-1)!.slice(1), 200, 599);
        s.tryFiles = args;
        break;
      case "allow":
      case "deny":
        if (s.access === parent.access) s.access = [];
        s.access.push(acl(d));
        break;
      case "access_log":
        check(d, 1, 2);
        if (a === "off" && args.length === 2)
          fail(d, "unexpected format after off");
        s.accessLog =
          a === "off"
            ? undefined
            : {
                path: a === "stdout" || a === "stderr" ? a : resolve(prefix, a),
                format: args[1] ?? "combined",
              };
        break;
      case "error_page": {
        check(d, 2, Infinity);
        const codes = args.slice(0, -1),
          uri = args.at(-1)!;
        const override = codes.at(-1)!.startsWith("=")
          ? codes.pop()!.slice(1)
          : undefined;
        if (!codes.length) fail(d, "expected a response code");
        const status =
          override === undefined
            ? undefined
            : override === ""
              ? 0
              : integer(d, override, 200, 599);
        if (s.errors === parent.errors) s.errors = new Map();
        for (const code of codes)
          s.errors.set(integer(d, code, 300, 599), { uri, status });
        break;
      }
      case "proxy_pass":
        s.proxy = target(d);
        break;
      case "proxy_hide_header":
      case "proxy_pass_header": {
        check(d);
        const key =
          name === "proxy_hide_header" ? "hideHeaders" : "passHeaders";
        if (s[key] === parent[key]) s[key] = [];
        s[key].push(a.toLowerCase());
        break;
      }
      case "proxy_redirect":
        if (a === "off" || a === "default") {
          check(d);
          s.proxyRedirect = a === "off" ? false : undefined;
        } else {
          check(d, 2);
          s.proxyRedirect = [a, args[1]!];
        }
        break;
      case "proxy_next_upstream":
        check(d, 1, Infinity);
        if (
          args.some((arg) => !allowedNext.has(arg)) ||
          (args.includes("off") && args.length > 1)
        )
          fail(d, "invalid retry policy");
        s.proxyNext = args;
        break;
      case "proxy_next_upstream_tries":
        check(d);
        s.proxyTries = integer(d);
        break;
      case "proxy_ssl_name":
        check(d);
        s.proxySslName = a;
        break;
      case "proxy_ssl_trusted_certificate":
        check(d);
        s.proxyCa = resolve(confDir, a);
        break;
      case "proxy_http_version":
        check(d);
        if (a !== "1.1") fail(d, "supported upstream version is 1.1");
        break;
      case "proxy_buffering":
        if (flag(d)) fail(d, "use off for streaming responses");
        break;
      case "ssl_certificate":
        check(d);
        s.cert = resolve(confDir, a);
        break;
      case "ssl_certificate_key":
        check(d);
        s.key = resolve(confDir, a);
        break;
      case "sendfile":
      case "tcp_nopush":
      case "tcp_nodelay":
        flag(d);
        break;
      default:
        fail(d, `unsupported directive in ${scope}`);
    }
  }
  return s;
}
