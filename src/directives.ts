import { validateHeaderName } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Directive } from "./parser.js";
import { check, fail, integer } from "./validation.js";

export interface Header {
  name: string;
  value: string;
  always: boolean;
}

export function acl(node: Directive) {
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

export function header(node: Directive): Header {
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

export const switches = {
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

export const timeouts = {
  keepalive_timeout: "keepaliveTimeout",
  client_body_timeout: "bodyTimeout",
  proxy_connect_timeout: "proxyConnectTimeout",
  proxy_read_timeout: "proxyReadTimeout",
  proxy_send_timeout: "proxySendTimeout",
} as const;

export const multi = new Set([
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

export const serverOnly = new Set([
  "ssl_certificate",
  "ssl_certificate_key",
  "http2",
  "merge_slashes",
]);

export const allowedNext = new Set([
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
