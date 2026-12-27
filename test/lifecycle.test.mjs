import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import http2 from "node:http2";
import https from "node:https";
import { setTimeout as sleep } from "node:timers/promises";
import { createNginx, createNginxFromFile } from "../dist/index.js";
import { backend, temporary, cert, site, launch, send } from "./helpers.mjs";

test("reload preserves a working listener through syntax, certificate and bind failures", async (t) => {
  const { app, port, get } = await launch(t, site("return 200 one;"));
  await assert.rejects(app.reload("http {"), /Unclosed block/);
  const taken = await backend(t, (_, res) => res.end("taken"));
  await assert.rejects(
    app.reload(
      `http { server {listen 127.0.0.1:0; return 200 two;} server {listen 127.0.0.1:${taken.port};} }`,
    ),
    { code: "EADDRINUSE" },
  );
  await assert.rejects(
    app.reload(
      `http {server {listen 127.0.0.1:0 ssl; ssl_certificate missing.crt; ssl_certificate_key missing.key;}}`,
    ),
    /ENOENT/,
  );
  assert.equal((await get("/")).body, "one");
  const [address] = await app.reload(site("return 200 two;"));
  assert.equal(address.port, port);
  assert.equal((await get("/")).body, "two");
  await Promise.all([
    app.reload(site("return 200 three;")),
    app.reload(site("return 200 four;")),
  ]);
  assert.equal((await get("/")).body, "four");
  await app.close();
  await app.close();
  assert.deepEqual(app.addresses, []);
  await assert.rejects(app.reload(), /Start/);
  const [newAddress] = await app.listen();
  assert.equal((await send(newAddress.port)).body, "four");
});

test("a pending upstream completes on the old configuration during reload", async (t) => {
  let signal, finish;
  const started = new Promise((resolve) => (signal = resolve));
  const backendServer = await backend(t, (_, res) => {
    finish = () => res.end("old");
    signal();
  });
  const { get, app } = await launch(
    t,
    site(`location / {proxy_pass http://127.0.0.1:${backendServer.port};}`),
  );
  const first = get("/");
  await started;
  await app.reload(site("return 200 new;"));
  try {
    assert.equal((await get("/")).body, "new");
  } finally {
    finish();
  }
  assert.equal((await first).body, "old");
});
test("close drains work and stops accepting new requests", async (t) => {
  let signal, finish;
  const started = new Promise((resolve) => (signal = resolve));
  const upstream = await backend(t, (_, res) => {
    finish = () => res.end("done");
    signal();
  });
  const { app, get } = await launch(
    t,
    site(`location / {proxy_pass http://127.0.0.1:${upstream.port};}`),
  );
  const first = get("/");
  await started;
  const closing = app.close(2000);
  await sleep(10);
  try {
    await assert.rejects(get("/"), /ECONNREFUSED/);
  } finally {
    finish();
  }
  assert.equal((await first).body, "done");
  await closing;
});
test("file-backed reload resolves changed includes", async (t) => {
  const dir = temporary(t);
  const root = join(dir, "nginx.conf"),
    fragment = join(dir, "site.conf");
  writeFileSync(root, site("include site.conf;"));
  writeFileSync(fragment, "return 200 before;");
  const app = createNginxFromFile(root);
  t.after(() => app.close());
  const [{ port }] = await app.listen();
  writeFileSync(fragment, "return 200 after;");
  assert.equal((await send(port)).body, "before");
  await app.reload();
  assert.equal((await send(port)).body, "after");
});
test("HTTPS SNI and HTTP/2 with HTTP/1.1 fallback and route reload", async (t) => {
  const dir = temporary(t);
  const a = cert(dir, "a.test"),
    b = cert(dir, "b.test");
  const server = (
    name,
    pair,
    text,
  ) => `server {listen 127.0.0.1:0 ssl;http2 on; server_name ${name};
 ssl_certificate ${pair.cert}; ssl_certificate_key ${pair.key}; return 200 "${text} $scheme $server_protocol";}`;
  const config = (value) =>
    `http{${server("a.test", a, "a")} ${server("b.test", b, value)}}`;
  const { app, port } = await launch(t, config("b"));
  const request = () =>
    new Promise((resolve, reject) => {
      https
        .get(
          {
            host: "127.0.0.1",
            port,
            headers: { host: "a.test" },
            servername: "a.test",
            ca: readFileSync(a.cert),
            agent: false,
          },
          (res) => {
            let result = "";
            res.on("data", (data) => (result += data));
            res.on("end", () => resolve(result));
          },
        )
        .on("error", reject);
    });
  assert.equal(await request(), "a https HTTP/1.1");
  const conn = http2.connect(`https://127.0.0.1:${port}`, {
    servername: "b.test",
    ca: readFileSync(b.cert),
  });
  try {
    await once(conn, "connect");
    const read = async () => {
      const stream = conn.request({ ":authority": "b.test", ":path": "/" });
      stream.end();
      let result = "";
      for await (const data of stream) result += data;
      return result;
    };
    assert.equal(await read(), "b https HTTP/2.0");
    await app.reload(config("updated"));
    assert.equal(await read(), "updated https HTTP/2.0");
  } finally {
    conn.close();
  }
});

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const run = (dir, ...args) =>
  spawnSync(process.execPath, [cli, "-p", dir, ...args], {
    encoding: "utf8",
    timeout: 5000,
  });
test("CLI validates and dumps includes, reports source locations and honors quiet mode", (t) => {
  const dir = temporary(t);
  writeFileSync(join(dir, "nginx.conf"), site("include routes;"));
  writeFileSync(join(dir, "routes"), "return 200 demo;");
  assert.equal(run(dir, "-tq").stderr, "");
  assert.match(run(dir, "-T").stdout, /return 200 demo;/);
  assert.match(run(dir, "-t", "-g", "daemon off;").stderr, /successful/);
  writeFileSync(join(dir, "routes"), "unknown 5;");
  const bad = run(dir, "-t");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /routes:1:1: unknown/);
  assert.equal(run(dir, "-h").status, 0);
  assert.match(run(dir, "-v").stdout, /nginx-typescript\//);
});
test(
  "CLI reload and quit signals use the running instance's pid file",
  { timeout: 10000 },
  async (t) => {
    const dir = temporary(t);
    const write = (value) =>
      writeFileSync(
        join(dir, "nginx.conf"),
        "pid app.pid;\n" + site("return 200 " + value + ";"),
      );
    write("one");
    const child = spawn(process.execPath, [cli, "-p", dir], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    });
    let logs = "";
    child.stderr.on("data", (chunk) => (logs += chunk));
    async function waitFor(pattern) {
      for (let i = 0; i < 200; i++) {
        if (pattern.test(logs)) return;
        if (child.exitCode !== null) break;
        await sleep(15);
      }
      throw new Error("CLI did not reach expected state. " + logs);
    }
    await waitFor(/listening on/);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(logs)[1]);
    assert.equal((await send(port)).body, "one");
    write("two");
    assert.equal(run(dir, "-s", "reload").status, 0);
    await waitFor(/configuration reloaded/);
    assert.equal((await send(port)).body, "two");
    const ended = once(child, "exit");
    assert.equal(run(dir, "-s", "quit").status, 0);
    assert.deepEqual(await ended, [0, null]);
    assert.equal(existsSync(join(dir, "app.pid")), false);
  },
);
test("library validates before binding", async () => {
  const app = createNginx("upstream backend {}");
  await assert.rejects(app.listen(), /unsupported main directive/);
  assert.deepEqual(app.addresses, []);
});
