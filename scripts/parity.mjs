import { gzipSync } from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { createNginx, compileConfig, ConfigError } from "../dist/index.js";
import { send } from "../test/helpers.mjs";

const binary = process.env.NGINX_BIN || "nginx";
const version = spawnSync(binary, ["-v"], { encoding: "utf8" });
if (version.error)
  throw new Error("Set NGINX_BIN to a local nginx executable.", {
    cause: version.error,
  });
console.log(version.stderr.trim());
const prefix = mkdtempSync(join(tmpdir(), "nginx-parity-"));
const origin = createServer(async (req, res) => {
  const chunks = [];
  for await (const part of req) chunks.push(part);
  res.setHeader("content-type", "text/plain");
  res.end(
    [
      req.method,
      req.url,
      req.headers.host,
      req.headers["x-client"],
      Buffer.concat(chunks),
    ].join("|"),
  );
});
const reservation = createServer();
let child,
  app,
  diagnostics = "";
try {
  for (const server of [origin, reservation]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  const nativePort = reservation.address().port;
  const upstreamPort = origin.address().port;
  mkdirSync(join(prefix, "www/dir"), { recursive: true });
  mkdirSync(join(prefix, "www/empty"));
  const file = (name, content) => writeFileSync(join(prefix, name), content);
  file("www/index.html", "home");
  file("www/dir/index.html", "nested");
  file("www/data.txt", "abcdefghijklmnopqrstuvwxyz");
  file("www/sp ace.txt", "space");
  file("www/foo.css", "body {color: red}");
  file("www/zero", "");
  file("www/packed.txt", "original");
  file("www/packed.txt.gz", gzipSync("compressed"));
  for (const item of ["max", "epoch", "day", "past", "off"])
    file("www/" + item, "cached");
  const nativePaths = ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"]
    .map((key) => key + "_temp_path " + prefix + "/" + key + ";")
    .join("\n");
  const config = (port, native) => String.raw`
    daemon off;
    master_process off;
    pid ${prefix}/nginx.pid;
    error_log stderr;
    events {worker_connections 128;}
    http {
      ${native ? nativePaths : ""}
      access_log off;
      absolute_redirect off;
      server_tokens off;
      root ${prefix}/www;
      types {text/plain txt; text/html html; text/css css;}
      default_type application/octet-stream;
      map $request_method $kind { default unknown; GET read; POST write; }
      upstream service {server 127.0.0.1:${upstreamPort};}
      limit_req_zone $arg_user zone=clients:1m rate=1r/m;
      server {
        listen 127.0.0.1:${port} default_server;
        server_name local;
        add_header X-Route main always;
        location = /packed.txt {gzip_static on; gzip_vary on;}
        location = /max {expires max;}
        location = /epoch {expires epoch;}
        location = /day {expires 1d;}
        location = /past {expires -1;}
        location = /off {expires off;}
        location = /limited {limit_req zone=clients burst=1 nodelay; limit_req_status 429;
            add_header X-Rate $limit_req_status always; try_files /data.txt =404;}
        location /second/ {rewrite ^/second/(.*)$ /api/$1 last;}
        location /variable/ {proxy_pass http://service$request_uri;proxy_http_version 1.1;}
        location /nest/ {location /nest/inner/ {return 200 nested;} location ~ \.jpeg$ {return 200 picture;} return 200 outer;}
        location ~ \.jpeg$ {return 200 generic;}
        location /again/ {rewrite ^/again/(.*)$ /a/$1 permanent;}
        location /vars/ {default_type text/plain;return 200 "$host|$server_name|$request_method|$uri|$args|$is_args|$arg_a|$cookie_id|$http_x_test";}
        location = /status {return 204;}
        location = /info {default_type text/plain; return 200 "$uri|$request_uri|$args|$arg_key|$host|$kind";}
        location = /jump {return 308 /new$is_args$args;}
        location = /custom {return 403 "no"; }
        location /old/ {rewrite ^/old/(.*)$ /echo/$1?from=old last;}
        location /drop/ {rewrite ^/drop/(.*)$ /echo/$1? last;}
        location /echo/ {default_type text/plain; return 200 "$uri|$args";}
        location ^~ /images/ {return 200 prefix;}
        location ~* \.jpg$ {return 200 regex;}
        location = /images/exact.jpg {return 200 exact;}
        location /alias/ {alias ${prefix}/www/dir/;}
        location /private/ {deny all;}
        location /named/ {try_files $uri @fallback;}
        location @fallback { return 200 "named $uri $args"; }
        location /app/ {try_files $uri $uri/ /index.html;}
        location /try/ {try_files $uri =404;}
        location /fallback/ {error_page 404 /index.html;}
        location /data.txt {add_header X-Route $status always; add_header X-Child $status; gzip on; gzip_types text/plain;gzip_min_length 1;gzip_vary on;}
        location /api/ {
          proxy_pass http://service/base/;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
          proxy_set_header X-Client $remote_addr;
        }
        location /raw/ {proxy_pass http://service;proxy_http_version 1.1;}
        location /conditional {if ($request_method = POST) {return 201 saved;} return 200 plain;}
        location /child {add_header X-Child child; return 200 "child"; }
      }
      server {listen 127.0.0.1:${port}; server_name *.test; return 200 wildcard;}
      server {listen 127.0.0.1:${port}; server_name api.test; return 200 exact;}
      server {listen 127.0.0.1:${port}; server_name ~^([a-z]+)\.example$; return 200 $1;}
    }`;
  const valid = [
    "root www; index index.html index.htm;",
    "location = / {return 200 'ready';}",
    "location ^~ /api/ {proxy_pass http://127.0.0.1:9000/base/;}",
    "location ~* [.]png$ { expires 1d; }",
    "location / { try_files $uri $uri/ @app; } location @app {return 404;}",
    "location / { alias www/; autoindex on; }",
    "server_name *.example.net localhost; return 200 $host;",
    "client_max_body_size 2m; proxy_read_timeout 800ms;",
    "add_header X-Request $request_id always;",
    "gzip on; gzip_min_length 1k; gzip_comp_level 6;",
    "location / {allow 127.0.0.0/8;deny all;}",
    "error_page 404 =200 /index.html;",
    "location / {set $test_value hello; return 200 $test_value;}",
    "location / {if ($request_method = POST) {return 204;}}",
    "location / {rewrite ^/before/(.*)$ /after/$1 last;}",
    "location / {proxy_set_header Host $host; proxy_pass http://127.0.0.1:9000;}",
  ];
  const invalid = [
    "unknown_setting on;",
    "gzip perhaps;",
    "gzip_comp_level 15;",
    "gzip on; gzip off;",
    "root one; root two;",
    "client_max_body_size wrong;",
    "location / {root one; alias two;}",
    "location / {} location / {}",
    "location ~ [ {return 404;}",
    "location /a/ {location /b/ {return 200;}}",
    "location @app {proxy_pass http://127.0.0.1:9000/base/;}",
    "location ~ files {proxy_pass http://127.0.0.1:9000/base/;}",
    "location / {listen 8081;}",
    "location / {proxy_pass ftp://127.0.0.1;}",
    "location / {return 200 $unknown_value;}",
    "location / {try_files $uri;}",
    "proxy_pass http://127.0.0.1:9000;",
    "proxy_read_timeout soon;",
    "proxy_next_upstream magic;",
    "add_header X nope sometimes;",
    "location / {return 200 missing_semicolon}",
    "location / {rewrite ^ /next wrong;}",
    "location / {deny nowhere;}",
    "limit_req zone=missing;",
  ];
  let mismatch = 0;
  for (const fragment of [...valid, ...invalid]) {
    const text = (
      paths,
    ) => `pid ${prefix}/check.pid; error_log stderr; events {} http {
      ${paths} access_log off; server {listen 127.0.0.1:${nativePort}; ${fragment}}}`;
    file("check.conf", text(nativePaths));
    const result = spawnSync(
      binary,
      [
        "-tq",
        "-e",
        "stderr",
        "-p",
        prefix + "/",
        "-c",
        join(prefix, "check.conf"),
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    if (result.error) throw result.error;
    let accepted = true;
    try {
      compileConfig(text(""), { prefix });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      accepted = false;
    }
    const native = result.status === 0;
    if (native !== accepted || native !== valid.includes(fragment)) {
      mismatch++;
      console.error(fragment, { native, accepted, stderr: result.stderr });
    }
  }
  const total = valid.length + invalid.length;
  console.log(`${total - mismatch}/${total} configuration checks matched`);
  if (mismatch) process.exitCode = 1;
  file("nginx.conf", config(nativePort, true));
  await new Promise((resolve) => reservation.close(resolve));
  child = spawn(
    binary,
    ["-e", "stderr", "-p", prefix + "/", "-c", join(prefix, "nginx.conf")],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  child.stderr.on("data", (data) => (diagnostics += data));
  for (let i = 0; ; i++) {
    try {
      await send(nativePort, "/status");
      break;
    } catch {
      if (i > 200 || child.exitCode !== null)
        throw new Error("Native startup failed. " + diagnostics);
      await sleep(15);
    }
  }
  app = createNginx(config(0, false), { prefix, onError: console.error });
  const [{ port }] = await app.listen();
  const cases = [];
  const add = (path, headers = {}, method = "GET", body) =>
    cases.push({ path, headers: { host: "local", ...headers }, method, body });
  for (const path of [
    "/",
    "/index.html",
    "/dir",
    "/dir?q=1",
    "/dir/",
    "/dir/index.html",
    "/dir//index.html",
    "/dir/../index.html",
    "/dir/%2e%2e/index.html",
    "/sp%20ace.txt",
    "/empty/",
    "/missing",
    "/zero",
    "/foo.css",
    "/data.txt",
    "/status",
    "/info?key=Hi%20there&key=2",
    "/jump?k=v",
    "/custom",
    "/old/x?b=2",
    "/drop/abc?old=1",
    "/a.JPG",
    "/images/x.jpg",
    "/images/exact.jpg",
    "/alias/",
    "/alias/index.html",
    "/private/a",
    "/named/x?a=1",
    "/app/foo",
    "/try/foo",
    "/fallback/foo",
    "/conditional",
    "/child",
    "/api",
    "/api/",
    "/api//a%20b?q=%2F",
    "/raw//a%2Fb?x=3",
  ])
    add(path);
  for (const path of [
    "/max",
    "/epoch",
    "/day",
    "/past",
    "/off",
    "/packed.txt",
    "/variable//a%2Fb?x=1",
    "/second/hello?name=a",
    "/nest/",
    "/nest/inner/foo",
    "/nest/x.jpeg",
    "/generic.jpeg",
    "/again/example?name=old",
    "/echo/foo//",
    "/echo/./t",
    "/echo/a/../b",
    "/echo/a%2Fb",
    "/echo/a%3Fb",
    "/echo/%23foo",
    "/echo/a+b",
    "/info?KEY=1",
    "/images/EXACT.JPG",
    "/api/v1?q=a+b",
    "/api/%C3%A9",
    "/api/a+b",
    "/api/a%3Fb",
    "/raw/index?a=1&a=2",
  ])
    add(path);
  for (const user of ["one", "one", "one", "two", "two", "two"])
    add("/limited?user=" + user);
  for (const path of ["/vars/", "/vars/t?a=v&a=x", "/vars/x?A=Hi%20there"])
    add(path, { cookie: "a=1; id=42", "x-test": "value" });
  add("/packed.txt", { "accept-encoding": "gzip" });
  add("/packed.txt", { "accept-encoding": "gzip" }, "HEAD");
  add("/api/upload", { "content-type": "text/plain" }, "PUT", "a body");
  for (const host of [
    "api.test",
    "API.TEST.:80",
    "app.test",
    "xyz.example",
    "other.invalid",
  ])
    add("/", { host });
  for (const path of ["/", "/data.txt", "/missing", "/status", "/info"])
    add(path, {}, "HEAD");
  for (const path of ["/info", "/conditional", "/api/post", "/data.txt"])
    add(path, {}, "POST", "payload");
  for (const range of [
    "bytes=0-0",
    "bytes=4-",
    "bytes=-3",
    "bytes=12-80",
    "bytes=30-31",
    "bytes=0-25",
    "bytes=0-0,3-4",
    "bytes=-0",
    "bytes=bad",
  ])
    add("/data.txt", { range });
  for (const encoding of ["gzip", "gzip;q=0", "identity"])
    add("/data.txt", { "accept-encoding": encoding });
  const { headers } = await send(nativePort, "/data.txt");
  add("/data.txt", { "if-modified-since": headers["last-modified"] });
  add("/data.txt", { "if-none-match": headers.etag });
  add("/data.txt", { "if-none-match": "W/" + headers.etag });
  add("/data.txt", { "if-match": '"different"' });
  add("/data.txt", { "if-range": headers.etag, range: "bytes=1-4" });
  add("/data.txt", { "if-range": '"different"', range: "bytes=1-4" });
  function summarize(r, method) {
    const { status, headers } = r;
    const result = { status };
    for (const key of [
      "location",
      "x-route",
      "x-child",
      "x-rate",
      "cache-control",
      "content-encoding",
      "content-range",
      "content-type",
      "etag",
      "last-modified",
    ]) {
      if (headers[key] !== undefined)
        result[key] = headers[key].replace(
          /boundary=[^;]+/,
          "boundary=BOUNDARY",
        );
    }
    if (method === "HEAD" && status < 300)
      result.length = headers["content-length"];
    if (
      method !== "HEAD" &&
      (status < 300 ||
        (status >= 400 && headers["content-type"] !== "text/html"))
    ) {
      let body = (
        headers["content-encoding"] === "gzip" ? gunzipSync(r.data) : r.data
      ).toString();
      const boundary = /boundary=([^;]+)/.exec(
        headers["content-type"] ?? "",
      )?.[1];
      if (boundary) body = body.replaceAll(boundary, "BOUNDARY");
      result.body = body;
    }
    return result;
  }
  let failures = 0;
  for (const { path, ...options } of cases) {
    const [a, b] = await Promise.all([
      send(nativePort, path, options),
      send(port, path, options),
    ]);
    const expected = summarize(a, options.method),
      actual = summarize(b, options.method);
    if (!isDeepStrictEqual(expected, actual)) {
      failures++;
      console.error(options.method, path, options.headers, {
        expected,
        actual,
      });
    }
  }
  console.log(
    `${cases.length - failures}/${cases.length} HTTP comparisons matched`,
  );
  if (failures) process.exitCode = 1;
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  await app?.close(0);
  origin.closeAllConnections();
  origin.close();
  reservation.close();
  rmSync(prefix, { recursive: true, force: true });
}
