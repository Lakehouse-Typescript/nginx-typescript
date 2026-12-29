import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "node:http";
import https from "node:https";
import net from "node:net";
import { once } from "node:events";
import { backend, temporary, cert, site, launch } from "./helpers.mjs";

test("proxy revalidates GET, HEAD and partial responses against upstream representation headers", async (t) => {
  const tag = '"9007199254740993,EUR"';
  const modified = "Thu, 29 Feb 2024 12:34:56 GMT";
  const { port } = await backend(t, (req, res) => {
    res.setHeader("etag", req.url === "/weak" ? "W/" + tag : tag);
    res.setHeader("last-modified", modified);
    res.setHeader("cache-control", "public, max-age=60");
    res.setHeader("vary", "Accept-Language");
    if (req.headers.range) {
      res.writeHead(206, {
        "content-range": "bytes 0-1/7",
        "content-length": "2",
      });
      res.end("re");
    } else {
      res.end("receipt");
    }
  });
  const { get } = await launch(
    t,
    site(`
    location / {
      proxy_pass http://127.0.0.1:${port};
      add_header X-Origin $upstream_status always;
    }
  `),
  );
  for (const [path, method, headers] of [
    ["/order", "GET", { "if-none-match": '"old", W/' + tag }],
    ["/weak", "HEAD", { "if-none-match": tag }],
    ["/order", "GET", { "if-modified-since": modified }],
    ["/order", "GET", { range: "bytes=0-1", "if-none-match": tag }],
  ]) {
    const r = await get(path, { method, headers });
    assert.equal(r.status, 304);
    assert.equal(r.headers["x-origin"], headers.range ? "206" : "200");
    assert.equal(r.headers.etag, path === "/weak" ? "W/" + tag : tag);
    assert.equal(r.headers["cache-control"], "public, max-age=60");
    assert.equal(r.headers.vary, "Accept-Language");
    assert.equal(r.headers["content-range"], undefined);
    assert.equal(r.headers["content-length"], undefined);
    assert.equal(r.body, "");
  }
  for (const [path, headers] of [
    ["/weak", { "if-match": "W/" + tag }],
    ["/order", { "if-unmodified-since": "Wed, 28 Feb 2024 12:34:56 GMT" }],
  ]) {
    assert.equal((await get(path, { headers })).status, 412);
  }
  const stale = await get("/order", {
    headers: { "if-none-match": '"other"', "if-modified-since": modified },
  });
  assert.equal(stale.body, "receipt");
  const post = await get("/order", {
    method: "POST",
    headers: { "if-none-match": tag },
  });
  assert.equal(post.status, 200);
  assert.equal(post.body, "receipt");
});

test("local revalidation keeps the negotiated gzip validator and Vary", async (t) => {
  const { port } = await backend(t, (_, res) => {
    res.setHeader("etag", '"EUR"');
    res.setHeader("content-type", "text/plain");
    res.end("receipt");
  });
  const { get } = await launch(
    t,
    site(`
    gzip on; gzip_types text/plain; gzip_min_length 1; gzip_vary on;
    location / { proxy_pass http://127.0.0.1:${port}; }
  `),
  );
  const headers = { "accept-encoding": "gzip" };
  const first = await get("/", { headers });
  assert.equal(first.headers.etag, 'W/"EUR"');
  const cached = await get("/", {
    headers: { ...headers, "if-none-match": first.headers.etag },
  });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.etag, first.headers.etag);
  assert.equal(cached.headers.vary, "Accept-Encoding");
  assert.equal(cached.headers["content-encoding"], undefined);
});

test(
  "early 304 releases a streaming origin without failing its pool member",
  { timeout: 5000 },
  async (t) => {
    const tag = '"v1"';
    let closed;
    const stopped = new Promise((resolve) => {
      closed = resolve;
    });
    const a = await backend(t, (req, res) => {
      if (req.url === "/stream") {
        res.on("close", closed);
        res.writeHead(200, { etag: tag, "content-length": "1000000" });
        res.write("partial");
      } else res.end("still active");
    });
    const { get } = await launch(
      t,
      site(
        "location / { proxy_pass http://docs; }",
        `upstream docs { server 127.0.0.1:${a.port} max_conns=1; server 127.0.0.1:1 down; }`,
      ),
    );
    const response = await get("/stream", {
      headers: { "if-none-match": tag },
    });
    assert.equal(response.status, 304);
    await stopped;
    assert.equal((await get("/next")).body, "still active");
  },
);

test("proxy rewrites URI prefixes, strips connection headers and preserves duplicate cookies", async (t) => {
  const { port } = await backend(t, async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    res.setHeader("connection", "x-internal, close");
    res.setHeader("x-internal", "private");
    res.setHeader("x-hide", "private");
    res.setHeader("set-cookie", ["a=1", "b=2"]);
    res.end(
      JSON.stringify({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(body).toString(),
      }),
    );
  });
  const { get } = await launch(
    t,
    site(`proxy_set_header Host $host;
 proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
 proxy_set_header X-Remove ""; proxy_hide_header X-Hide;
 location /api/ {proxy_pass http://127.0.0.1:${port}/v1/;}
 location /original {proxy_pass http://127.0.0.1:${port};}
 location /rewritten/ {rewrite ^/rewritten/(.*)$ /new/$1 break; proxy_pass http://127.0.0.1:${port}/base/;}`),
  );
  const r = await get("/api//items/a%20b?x=%2F", {
    method: "POST",
    body: "hello",
    headers: {
      host: "site.test:77",
      connection: "X-Hop, close",
      "x-hop": "bad",
      "x-remove": "unused",
      "x-forwarded-for": "192.0.2.1",
    },
  });
  const record = JSON.parse(r.body);
  assert.equal(record.body, "hello");
  assert.equal(record.url, "/v1/items/a%20b?x=%2F");
  assert.equal(record.headers.host, "site.test");
  assert.equal(record.headers["x-real-ip"], "127.0.0.1");
  assert.equal(record.headers["x-forwarded-for"], "192.0.2.1, 127.0.0.1");
  assert.equal(record.headers["x-remove"], undefined);
  assert.equal(record.headers["x-hop"], undefined);
  assert.equal(r.headers["x-internal"], undefined);
  assert.equal(r.headers["x-hide"], undefined);
  assert.deepEqual(r.headers["set-cookie"], ["a=1", "b=2"]);
  assert.equal(
    JSON.parse((await get("/original//a%2fb?k=1")).body).url,
    "/original//a%2fb?k=1",
  );
  assert.equal(
    JSON.parse((await get("/rewritten/data?x=1")).body).url,
    "/new/data?x=1",
  );
  assert.match((await get("/api?q=1")).headers.location, /\/api\/\?q=1$/);
});

test("proxy redirects, interception and derived response headers", async (t) => {
  const { port } = await backend(t, (req, res) => {
    if (req.url === "/base/missing") {
      res.writeHead(404);
      res.end("origin error");
      return;
    }
    res.writeHead(302, { location: `http://127.0.0.1:${port}/base/other` });
    res.end();
  });
  const { get, port: local } = await launch(
    t,
    site(`location /api/ {proxy_pass http://127.0.0.1:${port}/base/;
  proxy_intercept_errors on; error_page 404 = @fallback; }
 location @fallback {add_header X-Backend $upstream_status; return 200 recovered;}`),
  );
  assert.equal(
    (await get("/api/thing")).headers.location,
    `http://127.0.0.1:${local}/api/other`,
  );
  const r = await get("/api/missing");
  assert.equal(r.body, "recovered");
  assert.equal(r.headers["x-backend"], "404");
});

for (const mode of ["on", "off"])
  test("request body size and forwarding with buffering " + mode, async (t) => {
    const { port } = await backend(t, (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => res.end(Buffer.concat(chunks)));
    });
    const { get } = await launch(
      t,
      site(
        `client_max_body_size 5; location / {proxy_request_buffering ${mode}; proxy_pass http://127.0.0.1:${port};}`,
      ),
    );
    assert.equal(
      (await get("/", { method: "POST", chunks: ["ab", "cde"] })).body,
      "abcde",
    );
    assert.equal(
      (await get("/", { method: "POST", chunks: ["abc", "def"] })).status,
      413,
    );
    assert.equal(
      (await get("/", { method: "POST", body: "1234567" })).status,
      413,
    );
  });

test(
  "unbuffered upload and response make progress before the request finishes",
  { timeout: 5000 },
  async (t) => {
    const { port } = await backend(t, (req, res) => {
      req.pipe(res);
    });
    const proxy = await launch(
      t,
      site(
        `location / { proxy_request_buffering off; proxy_buffering off; proxy_pass http://127.0.0.1:${port}; }`,
      ),
    );
    await new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: proxy.port, method: "POST" },
        (res) => {
          let value = "";
          res.once("data", () => req.end("second"));
          res.on("data", (chunk) => (value += chunk));
          res.on("end", () => {
            assert.equal(value, "firstsecond");
            resolve();
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.write("first");
    });
  },
);

test("weighted round robin shares a keepalive pool", async (t) => {
  const sockets = new Set();
  const handler = (name) => (req, res) => {
    sockets.add(req.socket);
    res.end(name);
  };
  const a = await backend(t, handler("a")),
    b = await backend(t, handler("b"));
  const { get } = await launch(
    t,
    site(
      'location / {proxy_pass http://pool; proxy_set_header Connection "";}',
      `upstream pool {server 127.0.0.1:${a.port} weight=2;server 127.0.0.1:${b.port};keepalive 4;}`,
    ),
  );
  const order = [];
  for (let i = 0; i < 6; i++) order.push((await get("/")).body);
  assert.deepEqual(order, ["a", "b", "a", "a", "b", "a"]);
  assert.equal(sockets.size, 2);
});
test("least_conn balances in-flight work and honors max_conns", async (t) => {
  let release, started;
  const start = new Promise((resolve) => (started = resolve));
  const a = await backend(t, (_, res) => {
    release = () => res.end("a");
    started();
  });
  const b = await backend(t, (_, res) => res.end("b"));
  const { get } = await launch(
    t,
    site(
      "location / {proxy_pass http://pool;}",
      `upstream pool { least_conn; server 127.0.0.1:${a.port} weight=4 max_conns=1;server 127.0.0.1:${b.port};}`,
    ),
  );
  const first = get("/");
  await start;
  try {
    assert.equal((await get("/")).body, "b");
  } finally {
    release();
  }
  assert.equal((await first).body, "a");
});
test("status retry, backup failover and non-idempotent methods", async (t) => {
  let failures = 0,
    successes = 0;
  const a = await backend(t, (_, res) => {
    failures++;
    res.writeHead(503);
    res.end("retry");
  });
  const b = await backend(t, (_, res) => {
    successes++;
    res.end("ok");
  });
  const { get } = await launch(
    t,
    site(
      `location / {proxy_pass http://pool; proxy_next_upstream error timeout http_503; add_header X-Attempts $upstream_status always;}`,
      `upstream pool {server 127.0.0.1:${a.port} max_fails=2; server 127.0.0.1:${b.port} backup;}`,
    ),
  );
  const post = await get("/", { method: "POST", body: "change" });
  assert.equal(post.status, 503);
  assert.equal(successes, 0);
  const next = await get("/");
  assert.equal(next.body, "ok");
  assert.equal(next.headers["x-attempts"], "503, 200");
  assert.equal((await get("/")).body, "ok");
  assert.equal(failures, 2);
});
test("read timeouts and refused connections map to gateway statuses", async (t) => {
  const a = await backend(t, () => {});
  const b = await backend(t, () => {});
  await new Promise((resolve) => b.server.close(resolve));
  const { get } = await launch(
    t,
    site(`proxy_read_timeout 50ms;
 location /slow {proxy_pass http://127.0.0.1:${a.port};}
 location /down {proxy_pass http://127.0.0.1:${b.port};}`),
  );
  assert.equal((await get("/slow")).status, 504);
  assert.equal((await get("/down")).status, 502);
});
test("TLS upstream verifies the configured name and local CA", async (t) => {
  const dir = temporary(t);
  const pair = cert(dir);
  const fs = await import("node:fs");
  const server = https.createServer(
    { key: fs.readFileSync(pair.key), cert: fs.readFileSync(pair.cert) },
    (_, res) => res.end("verified"),
  );
  const { port } = await backend(t, null, server);
  const { get } = await launch(
    t,
    site(`proxy_ssl_name localhost;
 location /trusted {proxy_ssl_trusted_certificate ${pair.cert}; proxy_pass https://127.0.0.1:${port};}
 location /unknown {proxy_pass https://127.0.0.1:${port};}`),
  );
  assert.equal((await get("/trusted")).body, "verified");
  assert.equal((await get("/unknown")).status, 502);
});
test(
  "upgrade tunnel forwards handshake head bytes in both directions",
  { timeout: 5000 },
  async (t) => {
    const { server, port } = await backend(t, (_, res) => res.end("normal"));
    server.on("upgrade", (_, socket, head) => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello",
      );
      if (head.length) socket.write(head);
      socket.pipe(socket);
    });
    const proxy = await launch(
      t,
      site(
        `location / {proxy_pass http://127.0.0.1:${port};proxy_http_version 1.1;proxy_set_header Upgrade $http_upgrade;proxy_set_header Connection $up;}`,
        "map $http_upgrade $up {default upgrade; '' close;}",
      ),
    );
    const socket = net.connect(proxy.port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      "GET / HTTP/1.1\r\nHost: test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nearly",
    );
    let text = "";
    try {
      for await (const chunk of socket) {
        text += chunk.toString();
        if (text.includes("helloearly")) break;
      }
      assert.match(text, /^HTTP\/1.1 101/);
      assert.match(text, /\r\n\r\nhelloearly/);
    } finally {
      socket.destroy();
    }
  },
);

test("a rewrite with last selects the new prefix, and explicit URI variables pass through", async (t) => {
  const { port } = await backend(t, (req, res) => res.end(req.url));
  const { get } = await launch(
    t,
    site(`location /before/ { rewrite ^/before/(.*)$ /after/$1 last; }
 location /after/ {proxy_pass http://127.0.0.1:${port}/up/;}
 location /dynamic/ {proxy_pass http://127.0.0.1:${port}$request_uri;}
 location ~ ^/variable/ {proxy_pass http://127.0.0.1:${port}/search$is_args$args;}`),
  );
  assert.equal((await get("/before/1?q=2")).body, "/up/1?q=2");
  assert.equal((await get("/dynamic/a%20b?a=b")).body, "/dynamic/a%20b?a=b");
  assert.equal((await get("/variable/1?a=b")).body, "/search?a=b");
});

for (const mode of ["on", "off"])
  test(
    "client_body_timeout applies between upload chunks with buffering " + mode,
    { timeout: 3000 },
    async (t) => {
      const { port } = await backend(t, (req, res) => {
        req.resume();
        req.on("end", () => res.end("done"));
      });
      const client = await launch(
        t,
        site(
          `location / {client_body_timeout 50ms; proxy_request_buffering ${mode}; proxy_pass http://127.0.0.1:${port};}`,
        ),
      );
      const req = request({
        host: "127.0.0.1",
        port: client.port,
        method: "POST",
      });
      const response = once(req, "response");
      req.write("first part");
      try {
        const [res] = await response;
        res.resume();
        assert.equal(res.statusCode, 408);
        assert.equal(res.headers.connection, "close");
      } finally {
        req.destroy();
      }
    },
  );

test(
  "WebSocket client negotiates through the proxy and receives a frame",
  { timeout: 5000 },
  async (t) => {
    const { createHash } = await import("node:crypto");
    const { server, port } = await backend(t, (_, res) => res.end());
    server.on("upgrade", (req, socket) => {
      const accept = createHash("sha1")
        .update(
          req.headers["sec-websocket-key"] +
            "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
        )
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(Buffer.from([0x81, 0x02, 0x6f, 0x6b]));
      socket.once("data", () => socket.end(Buffer.from([0x88, 0x00])));
    });
    const proxy = await launch(
      t,
      site(
        `location / {proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection upgrade; proxy_pass http://127.0.0.1:${port};}`,
      ),
    );
    const client = new WebSocket(`ws://127.0.0.1:${proxy.port}/chat`);
    const [message] = await once(client, "message");
    assert.equal(message.data, "ok");
    const closed = once(client, "close");
    client.close();
    await closed;
  },
);
