import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { createServer, request, Agent } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createNginx } from "../dist/index.js";

const dir = mkdtempSync(join(tmpdir(), "nginx-parallel-"));
const payload = "file".repeat(8192);
writeFileSync(join(dir, "sample.txt"), payload);
const origin = createServer((req, res) =>
  setTimeout(() => res.end(req.url), 2),
);
const client = new Agent({ keepAlive: true, maxSockets: 32 });
const errors = [];
let app;
try {
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const config = (generation) => `events {} http {
    access_log requests.log;
    upstream origin {server 127.0.0.1:${origin.address().port};keepalive 12;}
    server {
      listen 127.0.0.1:0;
      add_header X-Generation ${generation};
      location /api/ {proxy_pass http://origin/;proxy_set_header Connection "";}
      location = /state {return 200 "${generation}";}
      location / {root .;}
    }
  }`;
  app = createNginx(config(0), {
    prefix: dir,
    onError: (error) => errors.push(error),
  });
  const [{ port }] = await app.listen();
  function check(index) {
    const path = ["/api/" + index, "/state", "/sample.txt"][index % 3];
    return new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, agent: client, path, timeout: 8000 },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("error", reject);
          res.on("end", () => {
            try {
              assert.equal(res.statusCode, 200);
              const generation = res.headers["x-generation"];
              assert.ok(Number(generation) >= 0 && Number(generation) <= 20);
              const expected = ["/" + index, generation, payload][index % 3];
              assert.equal(Buffer.concat(chunks).toString(), expected);
              resolve();
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end();
    });
  }
  const workers = Array.from({ length: 32 }, async (_, worker) => {
    for (let i = 0; i < 32; i++) await check(i * 32 + worker);
  });
  const reloads = (async () => {
    for (let n = 1; n <= 20; n++) {
      await sleep(6);
      if (n % 4 === 0)
        await assert.rejects(app.reload("http {"), /Unclosed block/);
      const [next] = await app.reload(config(n));
      assert.equal(next.port, port);
    }
  })();
  await Promise.all([...workers, reloads]);
  client.destroy();
  await app.close();
  const lines = readFileSync(join(dir, "requests.log"), "utf8")
    .trim()
    .split("\n");
  assert.equal(lines.length, 1024);
  assert.deepEqual(errors, []);
  console.log(
    "1,024 responses and access log entries verified across 20 successful reloads and five rejected reloads.",
  );
} finally {
  client.destroy();
  await app?.close(0);
  origin.closeAllConnections();
  origin.close();
  rmSync(dir, { recursive: true, force: true });
}
