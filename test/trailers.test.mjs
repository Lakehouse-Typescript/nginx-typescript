import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { get } from "node:http";
import { connect } from "node:http2";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { backend, temporary, cert, site, launch } from "./helpers.mjs";

function read(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = get(
      {
        host: "127.0.0.1",
        port,
        path,
        headers,
        signal: AbortSignal.timeout(5000),
      },
      async (res) => {
        try {
          const data = Buffer.concat(await Array.fromAsync(res));
          resolve({
            data,
            headers: res.headers,
            status: res.statusCode,
            fields: res.trailersDistinct,
          });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
  });
}

const stream = (req, res) => {
  res.setHeader("Content-Type", "text/plain");
  res.setHeader("Trailer", "Server-Timing, X-Note, X-Phase");
  if (req.url === "/retry") res.statusCode = 503;
  if (req.url !== "/empty") {
    res.write("final ");
    res.write("price");
  }
  res.addTrailers({
    "Server-Timing": ["fare;dur=0.125", "total;dur=2.75"],
    "X-Note": "inherited",
    "X-Phase": "end",
  });
  res.end();
};

test("upstream trailers are opt-in and follow response field filters", async (t) => {
  const { port } = await backend(t, stream);
  const pass = `proxy_pass http://127.0.0.1:${port};`;
  const { port: local } = await launch(
    t,
    site(`
      proxy_hide_header X-Note;
      proxy_hide_header X-Phase;
      location / { ${pass} }
      location /retry {
        ${pass}
        proxy_pass_trailers on;
        proxy_pass_header X-Phase;
      }`),
  );
  assert.equal(Object.keys((await read(local, "/")).fields).length, 0);
  const reply = await read(local, "/retry");
  assert.equal(reply.status, 503);
  assert.equal(reply.data.toString(), "final price");
  assert.equal(reply.headers["server-timing"], undefined);
  assert.equal(reply.fields["x-note"], undefined);
  assert.deepEqual(reply.fields["x-phase"], ["end"]);
  assert.deepEqual(reply.fields["server-timing"], [
    "fare;dur=0.125",
    "total;dur=2.75",
  ]);
});

test("empty, compressed and plain streams preserve the final fields and keepalive boundaries", async (t) => {
  const { port } = await backend(t, stream);
  const pass = `proxy_pass http://127.0.0.1:${port};`;
  const { port: local } = await launch(
    t,
    site(
      `
      gzip on; gzip_types text/plain; gzip_min_length 1;
      location / { ${pass} }
      location /off { proxy_pass_trailers off; ${pass} }`,
      "proxy_pass_trailers on;",
    ),
  );
  const empty = await read(local, "/empty");
  assert.equal(empty.data.length, 0);
  assert.deepEqual(empty.fields["x-phase"], ["end"]);
  const compressed = await read(local, "/gzip", { "accept-encoding": "gzip" });
  assert.equal(gunzipSync(compressed.data).toString(), "final price");
  assert.deepEqual(compressed.fields["x-phase"], ["end"]);
  assert.equal(Object.keys((await read(local, "/off")).fields).length, 0);
  const plain = await read(local, "/");
  assert.equal(plain.data.toString(), "final price");
  assert.deepEqual(plain.fields["x-phase"], ["end"]);
});

test("a downstream HTTP/2 stream receives its own trailers", async (t) => {
  const origin = await backend(t, stream);
  const pair = cert(temporary(t));
  const { port } = await launch(
    t,
    `http { server {
      listen 127.0.0.1:0 ssl; http2 on;
      ssl_certificate ${pair.cert}; ssl_certificate_key ${pair.key};
      proxy_pass_trailers on;
      location / { proxy_pass http://127.0.0.1:${origin.port}; }
    } }`,
  );
  const client = connect(`https://127.0.0.1:${port}`, {
    servername: "localhost",
    ca: readFileSync(pair.cert),
  });
  try {
    await once(client, "connect");
    for (const path of ["/quote", "/empty"]) {
      const req = client.request({ ":path": path });
      let fields;
      req.on("trailers", (value) => {
        fields = value;
      });
      req.end();
      const body = Buffer.concat(await Array.fromAsync(req));
      assert.equal(body.toString(), path === "/quote" ? "final price" : "");
      assert.equal(fields["x-phase"], "end");
    }
  } finally {
    client.close();
  }
});
