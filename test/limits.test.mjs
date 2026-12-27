import assert from "node:assert/strict";
import { test } from "node:test";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileConfig } from "../dist/index.js";
import { temporary, site, backend, launch } from "./helpers.mjs";

test("request bursts are per key, skip empty keys and persist on reload", async (t) => {
  const prefix = temporary(t);
  writeFileSync(join(prefix, "file"), "ok");
  const source = site(
    `root .; limit_req zone=client burst=1 nodelay; limit_req_status 429; add_header X-Limit $limit_req_status always;`,
    "limit_req_zone $arg_client zone=client:32k rate=1r/m;",
  );
  const { app, get } = await launch(t, source, { prefix });
  assert.equal((await get("/file?client=a")).headers["x-limit"], "PASSED");
  assert.equal((await get("/file?client=a")).status, 200);
  await app.reload(source);
  const denied = await get("/file?client=a");
  assert.equal(denied.status, 429);
  assert.equal(denied.headers["x-limit"], "REJECTED");
  assert.equal((await get("/file?client=b")).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await get("/file")).status, 200);
});
test("delayed bursts and dry runs report their status", async (t) => {
  const { get } = await launch(
    t,
    site(
      `add_header X-Limit $limit_req_status always; limit_req zone=one burst=2;
 location /dry {limit_req zone=two;limit_req_dry_run on;}`,
      "limit_req_zone $binary_remote_addr zone=one:1m rate=4r/s; limit_req_zone $remote_addr zone=two:1m rate=1r/m;",
    ),
  );
  const results = await Promise.all([get("/file"), get("/file")]);
  assert.deepEqual(results.map((r) => r.headers["x-limit"]).sort(), [
    "DELAYED",
    "PASSED",
  ]);
  await get("/dry");
  const r = await get("/dry");
  assert.equal(r.status, 404);
  assert.equal(r.headers["x-limit"], "REJECTED_DRY_RUN");
});
test(
  "connection slots are released when a downstream disconnects",
  { timeout: 5000 },
  async (t) => {
    let signal;
    const started = new Promise((resolve) => (signal = resolve));
    const upstream = await backend(t, (req, res) => {
      if (req.url === "/wait") signal();
      else res.end("ok");
    });
    const { get, app, port } = await launch(
      t,
      site(
        `limit_conn client 1; limit_conn_status 429;
 add_header X-Limit $limit_conn_status always;
 location / { proxy_pass http://127.0.0.1:${upstream.port}; }`,
        "limit_conn_zone $binary_remote_addr zone=client:32k;",
      ),
    );
    const req = request({ port, hostname: "127.0.0.1", path: "/wait" });
    req.on("error", () => {});
    req.end();
    await started;
    await app.reload();
    const r = await get("/next");
    assert.equal(r.status, 429);
    assert.equal(r.headers["x-limit"], "REJECTED");
    const closed = once(req, "close").catch(() => {});
    req.destroy();
    await closed;
    for (let i = 0; i < 30; i++) {
      if ((await get("/next")).body === "ok") return;
      await sleep(10);
    }
    assert.fail("slot was retained after the disconnect");
  },
);
test("compile-time diagnostics cover unknown variables, limit zones and invalid cache settings", () => {
  for (const body of [
    "return 200 $typo;",
    "limit_req zone=missing;",
    "limit_conn missing 1;",
    "expires coffee;",
    "gzip_static maybe;",
    "limit_req_status 200;",
    "limit_req zone=one nodelay delay=1;",
  ]) {
    assert.throws(
      () => compileConfig(site(body)),
      /unknown|expected|duplicate/,
    );
  }
  assert.throws(
    () =>
      compileConfig(
        site("limit_req zone=c;", "limit_conn_zone $remote_addr zone=c:1m;"),
      ),
    /incompatible/,
  );
  assert.throws(
    () => compileConfig(site("", "limit_req_zone $host zone=q:8k rate=1r/s;")),
    /32k/,
  );
});
