import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { temporary, site, launch } from "./helpers.mjs";

function files(t) {
  const dir = temporary(t);
  mkdirSync(join(dir, "public/sub"), { recursive: true });
  mkdirSync(join(dir, "public/empty"));
  writeFileSync(join(dir, "public/index.html"), "welcome");
  writeFileSync(join(dir, "public/file.txt"), "0123456789");
  writeFileSync(join(dir, "public/sub/index.html"), "nested");
  writeFileSync(join(dir, "public/empty/a&b.txt"), "a");
  writeFileSync(join(dir, "public/empty/.hidden"), "b");
  writeFileSync(join(dir, "private.txt"), "private");
  symlinkSync(join(dir, "private.txt"), join(dir, "public/link"));
  return dir;
}

test("live virtual hosts, captures, map precedence and ordered rewrites", async (t) => {
  const { get } = await launch(
    t,
    String.raw`events{} http{
 map $request_method $kind { default other; GET read; ~^P write; }
 server {listen 127.0.0.1:0; server_name fallback; return 200 default;}
 server {listen 127.0.0.1:0; server_name ~^(?<tenant>[^.]+)\.example$;
 set $prefix "$tenant:$kind";
 location = /health { return 204; }
 location ~ ^/item/(\d+)$ {return 200 "$prefix:$1:$arg_q:$http_x_value:$cookie_id"; }
 location /old/ {rewrite ^/old/(.*)$ /item/$1?q=new last;}
 location /loop {rewrite ^ /loop last;}
 location /go {return 308 /target$is_args$args;}
 location / {if ($request_method = POST) { return 201 $prefix; } return 404;}
 }}`,
  );
  const headers = {
    host: "ACME.example:80",
    "x-value": "demo",
    cookie: "foo=a; id=42",
  };
  assert.equal((await get("/")).body, "default");
  assert.equal((await get("/health", { headers })).status, 204);
  assert.equal(
    (await get("/item/7?q=ok", { headers })).body,
    "acme:read:7:ok:demo:42",
  );
  assert.equal(
    (await get("/old/9?q=old", { headers })).body,
    "acme:read:9:new:demo:42",
  );
  assert.equal((await get("/loop", { headers })).status, 500);
  assert.match(
    (await get("/go?x=1", { headers })).headers.location,
    /^http:\/\/acme.example:\d+\/target\?x=1$/,
  );
  assert.equal(
    (await get("/", { method: "POST", headers })).body,
    "acme:write",
  );
});

test("index redirects rematch locations, alias and autoindex stay in the root", async (t) => {
  const { get, port } = await launch(
    t,
    site(`root public; location = /index.html {add_header X-Index yes;}
 location /files/ {alias public/sub/;} location /empty/ {autoindex on;}
 location /locked {deny all;} location /file.txt {allow 127.0.0.0/8; deny all;}`),
    { prefix: files(t) },
  );
  const first = await get("/");
  assert.equal(first.body, "welcome");
  assert.equal(first.headers["x-index"], "yes");
  assert.equal(first.headers["content-type"], "text/html");
  assert.equal((await get("/files/")).body, "nested");
  assert.equal(
    (await get("/sub?a=1")).headers.location,
    `http://127.0.0.1:${port}/sub/?a=1`,
  );
  assert.equal((await get("/sub//./index.html")).body, "nested");
  const list = await get("/empty/");
  assert.match(list.body, /a%26b.txt">a&amp;b/);
  assert.doesNotMatch(list.body, /hidden/);
  assert.equal((await get("/locked")).status, 403);
  assert.equal((await get("/file.txt")).status, 200);
  assert.equal((await get("/link")).status, 403);
  for (const path of ["/%2e%2e/private.txt", "/%00", "/%ZZ", "/.."]) {
    assert.equal((await get(path)).status, 400, path);
  }
  assert.equal((await get("/file.txt", { method: "PUT" })).status, 405);
});

test("autoindex lists directories first and sorts file names by UTF-8 bytes", async (t) => {
  const prefix = files(t);
  const folder = join(prefix, "public/empty");
  mkdirSync(join(folder, "z"));
  for (const name of ["🦆", "\uE000", "b"])
    writeFileSync(join(folder, name), "");
  const { get } = await launch(t, site("root public; autoindex on;"), {
    prefix,
  });
  const list = await get("/empty/");
  assert.equal(list.status, 200);
  assert.deepEqual(
    [...list.body.matchAll(/href="([^"]+)"/g)].map((m) =>
      decodeURIComponent(m[1]),
    ),
    ["../", "z/", "a&b.txt", "b", "\uE000", "🦆"],
  );
});

test("try_files, internal error pages, named fallbacks and header inheritance", async (t) => {
  const { get } = await launch(
    t,
    site(`root public; add_header X-Main true always; error_page 404 /lost;
 location / { try_files $uri $uri/ =404; }
 location /named { try_files $uri @app; }
 location @app { return 200 "$uri:$args"; }
 location /spa {try_files $uri /index.html;}
 location = /lost {internal; add_header X-Error yes always; add_header X-Success ok; return 200 "lost $request_uri";}`),
    { prefix: files(t) },
  );
  assert.equal((await get("/file.txt")).body, "0123456789");
  assert.equal((await get("/spa/user")).body, "welcome");
  assert.equal((await get("/named?x=1")).body, "/named:x=1");
  const r = await get("/x?key=a");
  assert.equal(r.status, 404);
  assert.equal(r.body, "lost /x?key=a");
  assert.equal(r.headers["x-error"], "yes");
  assert.equal(r.headers["x-main"], undefined);
  assert.equal(r.headers["x-success"], undefined);
  assert.equal((await get("/lost")).status, 404);
});
test("single, suffix, multipart and unsatisfied ranges, HEAD and preconditions", async (t) => {
  const { get } = await launch(t, site("root public;"), { prefix: files(t) });
  const file = (headers, method = "GET") =>
    get("/file.txt", { headers, method });
  const { headers } = await file({});
  const tag = headers.etag;
  assert.match(tag, /^"[a-f0-9]+-a"$/);
  assert.equal((await file({ "if-none-match": "W/" + tag })).status, 304);
  assert.equal(
    (await file({ "if-modified-since": headers["last-modified"] })).status,
    304,
  );
  assert.equal((await file({ "if-match": '"zzz"' })).status, 412);
  const head = await file({}, "HEAD");
  assert.equal(head.body, "");
  assert.equal(head.headers["content-length"], "10");
  const range = await file({ range: "bytes=2-5" });
  assert.equal(range.status, 206);
  assert.equal(range.body, "2345");
  assert.equal(range.headers["content-range"], "bytes 2-5/10");
  assert.equal((await file({ range: "bytes=-3" })).body, "789");
  assert.equal((await file({ range: "bytes=7-" })).body, "789");
  assert.equal((await file({ range: "bytes=10-" })).status, 416);
  assert.equal(
    (await file({ range: "bytes=2-3", "if-range": '"old"' })).status,
    200,
  );
  const multi = await file({ range: "bytes=0-1,8-9" });
  assert.equal(multi.status, 206);
  assert.match(multi.headers["content-type"], /^multipart/);
  assert.match(multi.body, /0-1\/10\r\n\r\n01/);
  assert.match(multi.body, /8-9\/10\r\n\r\n89/);
  assert.equal(Number(multi.headers["content-length"]), multi.data.length);
});

test("gzip negotiation, MIME overrides, weak validators and access logging", async (t) => {
  const dir = files(t),
    logs = [];
  const { get } = await launch(
    t,
    site(
      `root public; types { text/custom txt; }
 gzip on; gzip_types text/custom; gzip_vary on; gzip_min_length 1;
 access_log access.log main;`,
      'log_format main "$status $uri $body_bytes_sent";',
    ),
    { prefix: dir, onAccess: (entry) => logs.push(entry) },
  );
  const r = await get("/file.txt", {
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(gunzipSync(r.data).toString(), "0123456789");
  assert.equal(r.headers["content-type"], "text/custom");
  assert.match(r.headers.etag, /^W\//);
  assert.equal(r.headers.vary, "Accept-Encoding");
  assert.equal(
    (await get("/file.txt", { headers: { "accept-encoding": "gzip;q=0" } }))
      .body,
    "0123456789",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(logs.length, 2);
  assert.equal(logs[0].bytesSent, r.data.length);
  assert.match(
    readFileSync(join(dir, "access.log"), "utf8"),
    /200 \/file.txt 10/,
  );
});

test("precompressed variants, client cache lifetimes and range filter ordering", async (t) => {
  const { gzipSync } = await import("node:zlib");
  const prefix = files(t);
  const packed = gzipSync("compressed text");
  writeFileSync(join(prefix, "public/file.txt.gz"), packed);
  const { get } = await launch(
    t,
    site(`root public; gzip_static on; gzip_vary on; expires 30d;
 location /sub/ {expires epoch;}
 location /range/ {alias public/; add_header X-Status $status always; add_header X-Original $status; }
 location /index.html {expires max;}`),
    { prefix },
  );
  const file = await get("/file.txt", {
    headers: { "accept-encoding": "gzip" },
  });
  assert.deepEqual(file.data, packed);
  assert.equal(file.headers["cache-control"], "max-age=2592000");
  assert.equal(file.headers["content-encoding"], "gzip");
  assert.equal(file.headers.vary, "Accept-Encoding");
  assert.equal((await get("/file.txt")).body, "0123456789");
  assert.equal((await get("/sub/")).headers["cache-control"], "no-cache");
  assert.equal((await get("/")).headers["cache-control"], "max-age=315360000");
  const rejected = await get("/range/file.txt", {
    headers: { range: "bytes=99-" },
  });
  assert.equal(rejected.headers["x-status"], "200, 416");
  assert.equal(rejected.headers["x-original"], "200");
});
test("rewrites retain query strings, nested location priority and named captures", async (t) => {
  const { get } = await launch(
    t,
    site(String.raw`location /assets/ {
   location = /assets/one {return 200 exact;}
   location ~* \.svg$ {return 200 nested;}
 }
 location ~* \.svg$ {return 200 outer;}
 location /q/ {rewrite ^/q/(.*)$ /assets/$1 last;}
 location /file {return 200 "$request_filename";}`),
  );
  assert.equal((await get("/assets/x.svg")).body, "nested");
  assert.equal((await get("/x.svg")).body, "outer");
  assert.equal((await get("/q/one?a=1")).body, "exact");
  assert.equal((await get("/file")).body, join(process.cwd(), "html/file"));
});
