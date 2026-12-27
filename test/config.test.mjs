import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseConfig,
  formatConfig,
  loadConfig,
  compileConfig,
  compileFile,
  ConfigError,
} from "../dist/config.js";
import {
  selectServer,
  selectLocation,
  normalizePath,
} from "../dist/routing.js";
import { Pool } from "../dist/upstream.js";

const site = (body) =>
  `events {} http { server { listen 127.0.0.1:0; ${body} } }`;
test("syntax round trip preserves literal text, escapes, empty strings and regular expressions", () => {
  const ast = parseConfig(
    String.raw`# comment
 http { server { location ~* "\.jpg$" { set $a ''; return 200 "a; # {b}\n\"ok\""; } } }`,
    "site.conf",
  );
  const strip = (tree) =>
    tree.map(({ name, args, children }) => [
      name,
      args,
      children && strip(children),
    ]);
  const loc = ast[0].children[0].children[0];
  assert.equal(loc.line, 2);
  assert.deepEqual(loc.args, ["~*", String.raw`\.jpg$`]);
  assert.equal(loc.children[0].args[1], "");
  assert.equal(loc.children[1].args[1], 'a; # {b}\n"ok"');
  assert.deepEqual(strip(parseConfig(formatConfig(ast))), strip(ast));
  assert.equal(parseConfig("return 200 ${host}/x;")[0].args[1], "${host}/x");
});
test("errors include the exact file and source location", () => {
  for (const source of [
    "}",
    ";",
    "http {",
    "a",
    "a 'b",
    'a "b',
    "x { y }",
    "x ${host;",
  ]) {
    assert.throws(
      () => parseConfig(source, "a.conf"),
      (err) => err instanceof ConfigError && /^a.conf:1:\d+:/.test(err.message),
    );
  }
});
test("file includes expand lexically and preserve origin", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nginx-includes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, body) => writeFileSync(join(dir, path), body);
  mkdirSync(join(dir, "conf.d"));
  write(
    "nginx.conf",
    "events{} http {include conf.d/*.conf; include missing/*.conf;}",
  );
  write("conf.d/b.conf", "server { listen 1234; server_name b; }");
  write(
    "conf.d/a.conf",
    "server { listen 1234; server_name a; include nested; }",
  );
  write("nested", "location / { return 200 ok; }");
  const file = join(dir, "nginx.conf");
  assert.equal(compileFile(file).listeners[0].defaultServer.name, "a");
  assert.equal(
    loadConfig(file)[1].children[0].children[2].file,
    join(dir, "nested"),
  );
  write("nested", "include nginx.conf;");
  assert.throws(() => loadConfig(file), /Recursive include/);
  write("nested", "include missing.conf;");
  assert.throws(() => loadConfig(file), /nested:1:1: Cannot load/);
});
test("settings inherit by context and arrays replace parent values", () => {
  const host = compileConfig(
    site(
      `client_max_body_size 10; add_header X-A a; gzip on; location / { add_header X-B b; client_max_body_size 2k; }`,
    ),
  ).listeners[0].defaultServer;
  assert.equal(host.settings.maxBody, 10);
  assert.equal(host.locations[0].settings.maxBody, 2048);
  assert.equal(host.locations[0].settings.gzip, true);
  assert.deepEqual(
    host.locations[0].settings.headers.map((h) => h.name),
    ["X-B"],
  );
});
test("invalid or misplaced directives fail at compile time", () => {
  for (const source of [
    "x on;",
    "root a; root b;",
    "gzip yes;",
    "listen 66666;",
    "listen 444 ssl;",
    "location / {} location / {}",
    "location ~ [ {}",
    "location ~ abc { proxy_pass http://backend/path; }",
    "server_name a*b;",
    "location / { proxy_pass file:///a; }",
    "location / { alias /a; root /b; }",
    "client_max_body_size -1;",
    "add_header X value sometimes;",
    "proxy_read_timeout 2x;",
    "location / { listen 80; }",
    "location / { return 1000; }",
    "location / { proxy_set_header Bad: header; }",
  ]) {
    assert.throws(() => compileConfig(site(source)), ConfigError, source);
  }
  assert.throws(
    () =>
      compileConfig(
        "http {server {listen 10 default_server;} server { listen 10 default_server;}}",
      ),
    /duplicate default/,
  );
});
test("host and path precedence follow nginx's ordered matches", () => {
  const listener = compileConfig(String.raw`http {
   server { listen 81; server_name ~^.+\.test$; }
   server { listen 81; server_name *.test; }
   server { listen 81; server_name .dev.test; }
   server { listen 81; server_name api.dev.test; }
   server { listen 81 default_server; server_name _; location / {} location /img {} location ^~ /assets/ {} location ~* \.jpg$ {} location = /img/a.jpg {} }
 }`).listeners[0];
  for (const [host, name] of [
    ["dev.test", "dev.test"],
    ["foo.dev.test", "dev.test"],
    ["api.dev.test", "api.dev.test"],
    ["other.test", "*.test"],
    ["other", "_"],
  ]) {
    assert.equal(selectServer(listener, host).value.name, name);
  }
  for (const [path, modifier] of [
    ["/img/a.jpg", "="],
    ["/img/a.JPG", "~*"],
    ["/assets/a.jpg", "^~"],
    ["/img", ""],
  ]) {
    assert.equal(
      selectLocation(listener.defaultServer.locations, path).value.modifier,
      modifier,
    );
  }
  assert.equal(normalizePath("/a//b/%2e%2e/c%20d/"), "/a/c d/");
  assert.equal(normalizePath("/a//b", false), "/a//b");
  assert.throws(() => normalizePath("/%2e%2e/file"), /400/);
  assert.throws(() => normalizePath("/%zz"), /400/);
});
test("weighted selection, passive failure recovery and backup capacity", () => {
  const config = compileConfig(
    `http { upstream app { server a weight=2; server b; server c backup; } server {} }`,
  );
  const pool = new Pool(config.upstreams.get("app"));
  const order = Array.from({ length: 6 }, () => {
    const peer = pool.acquire(new Set(), 0);
    pool.release(peer, false, 0);
    return peer.host;
  });
  assert.deepEqual(order, ["a", "b", "a", "a", "b", "a"]);
  for (let i = 0; i < 2; i++) pool.release(pool.acquire(new Set(), 1), true, 1);
  assert.equal(pool.acquire(new Set(), 2).host, "c");
  assert.equal(pool.acquire(new Set(), 10001).backup, false);
});

test("least connections keeps weighted ties and considers backups after eligible primaries", () => {
  const config = compileConfig(`http {
    upstream app {
      least_conn;
      server fallback backup;
      server busy;
      server large weight=2;
      server small;
      server spare backup;
    }
    server {}
  }`);
  const pool = new Pool(config.upstreams.get("app"));
  const [fallback, busy, large, small] = pool.members;
  busy.active = 9;
  large.active = 2;
  small.active = 1;
  fallback.active = 0;
  const order = Array.from({ length: 3 }, () => {
    const peer = pool.acquire(new Set());
    pool.release(peer, false);
    return peer.host;
  });
  assert.deepEqual(order, ["large", "small", "large"]);
  const tried = new Set([large, small]);
  assert.equal(pool.acquire(tried).host, "busy");
  assert.equal(pool.acquire(tried).host, "fallback");
  assert.equal(pool.acquire(tried).host, "spare");
  assert.equal(pool.acquire(tried), undefined);
});
