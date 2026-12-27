import type { Directive } from "./parser.js";
import { fail } from "./validation.js";

const builtin = new Set([
  "uri",
  "document_uri",
  "document_root",
  "request_filename",
  "request_uri",
  "request_method",
  "request",
  "request_id",
  "request_time",
  "time_local",
  "time_iso8601",
  "args",
  "query_string",
  "is_args",
  "host",
  "scheme",
  "https",
  "server_name",
  "server_port",
  "server_addr",
  "server_protocol",
  "remote_addr",
  "binary_remote_addr",
  "remote_port",
  "content_length",
  "content_type",
  "status",
  "body_bytes_sent",
  "upstream_addr",
  "upstream_status",
  "proxy_host",
  "proxy_port",
  "proxy_add_x_forwarded_for",
  "limit_req_status",
  "limit_conn_status",
]);
const expandable: Record<string, number> = {
  set: 1,
  return: 0,
  rewrite: 1,
  proxy_set_header: 1,
  add_header: 1,
  log_format: 1,
  index: 0,
  try_files: 0,
  proxy_ssl_name: 0,
  proxy_redirect: 0,
  error_page: 1,
  limit_req_zone: 0,
  limit_conn_zone: 0,
  proxy_pass: 0,
};
const reference = /\$(?:\{(\w+)\}|([1-9]|[a-zA-Z_]\w*))/g;

export function validateVariables(http: Directive) {
  const names = new Set(builtin);
  const uses: { node: Directive; text: string }[] = [];
  function walk(parent: Directive) {
    for (const node of parent.children ?? []) {
      const { name, args } = node;
      if (parent.name === "types" || parent.name === "upstream") continue;
      if (parent.name === "map") {
        uses.push({ node, text: args[0]! });
      } else if (name === "map") {
        names.add(args[1]!.slice(1).toLowerCase());
        uses.push({ node, text: args[0]! });
      } else if (name === "if") {
        for (const arg of args)
          if (!arg.startsWith("^")) uses.push({ node, text: arg });
      } else if (Object.hasOwn(expandable, name)) {
        if (name === "set") names.add(args[0]!.slice(1).toLowerCase());
        for (const text of args.slice(expandable[name]))
          uses.push({ node, text });
      }
      for (const word of [name, ...args]) {
        for (const m of word.matchAll(/\(\?<(\w+)>/g))
          names.add(m[1]!.toLowerCase());
      }
      walk(node);
    }
  }
  walk(http);
  for (const { node, text } of uses) {
    for (const m of text.matchAll(reference)) {
      const name = (m[1] ?? m[2]!).toLowerCase();
      if (
        !names.has(name) &&
        !/^(?:[1-9]$|(?:arg|http|sent_http|cookie)_.)/.test(name)
      )
        fail(node, `unknown variable "$${name}"`);
    }
  }
}
