import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNginx } from "../dist/index.js";
import { once } from "node:events";
import { execFileSync } from "node:child_process";

export function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "nginx-ts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export function cert(dir, name = "localhost") {
  const key = join(dir, name + ".key"),
    cert = join(dir, name + ".crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "2",
      "-subj",
      "/CN=" + name,
      "-addext",
      "subjectAltName=DNS:" + name,
    ],
    { stdio: "ignore" },
  );
  return { key, cert };
}
export async function backend(t, handler, server = createServer(handler)) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return { server, port: server.address().port };
}
export const site = (body, shared = "") =>
  `events {} http { ${shared} server { listen 127.0.0.1:0; ${body} } }`;
export function send(port, path = "/", options = {}) {
  return new Promise((resolve, reject) => {
    const { body, chunks, ...opts } = options;
    const req = request(
      { host: "127.0.0.1", port, path, agent: false, timeout: 4000, ...opts },
      (res) => {
        const buffers = [];
        res.on("data", (chunk) => buffers.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const data = Buffer.concat(buffers);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: data.toString(),
            data,
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (chunks) for (const part of chunks) req.write(part);
    req.end(body);
  });
}
export async function launch(t, source, options = {}) {
  const errors = [];
  const app = createNginx(source, {
    onError: (e) => errors.push(e),
    shutdownTimeout: 350,
    ...options,
  });
  const [{ port }] = await app.listen();
  t.after(async () => {
    await app.close();
    if (errors.length) throw errors[0];
  });
  return { app, port, get: (path, opts) => send(port, path, opts) };
}
