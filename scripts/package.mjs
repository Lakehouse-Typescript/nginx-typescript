import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "nginx-ts-consumer-"));
const run = (cmd, args, dir = cwd) =>
  execFileSync(cmd, args, {
    cwd: dir,
    encoding: "utf8",
    timeout: 90000,
    stdio: ["ignore", "pipe", "inherit"],
  });
try {
  const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  run("npm", ["pack", "--pack-destination", cwd, "--silent"], root);
  const archive = join(cwd, source.name + "-" + source.version + ".tgz");
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  run("npm", [
    "install",
    "--prefer-offline",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    archive,
  ]);
  const installed = join(cwd, "node_modules", source.name);
  for (const entry of [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/config.js",
    "dist/cli.js",
    "examples/nginx.conf",
    "examples/public/index.html",
    "LICENSE",
    "README.md",
    "FEATURES.md",
  ]) {
    assert.ok(existsSync(join(installed, entry)), entry);
  }
  for (const command of Object.keys(source.bin)) {
    const bin = join(cwd, "node_modules/.bin", command);
    assert.equal(
      run(bin, ["--version"]).trim(),
      source.name + "/" + source.version,
    );
    run(bin, ["-tq", "-p", join(installed, "examples")]);
  }
  writeFileSync(
    join(cwd, "check.ts"),
    `
   import {createNginx, type AccessLog, type BoundAddress} from "nginx-typescript";
   import {parseConfig,compileConfig,formatConfig} from "nginx-typescript/config";
   import assert from "node:assert/strict";
   const tree=parseConfig('events {} http { server { listen 127.0.0.1:0; return 200 "hello $host"; } }');
   assert.equal(compileConfig(formatConfig(tree)).listeners.length,1);
   const logs:AccessLog[]=[];
   const app=createNginx(tree,{onAccess:event=>logs.push(event)});
   const addresses:BoundAddress[]=await app.listen();
   try {
     const reply=await fetch("http://127.0.0.1:"+addresses[0].port+"/");
     assert.equal(await reply.text(),"hello 127.0.0.1");
     assert.equal(logs[0].status,200);
   }finally{await app.close();}
 `,
  );
  run(join(root, "node_modules/.bin/tsc"), [
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "--strict",
    "--types",
    "node",
    "check.ts",
  ]);
  run(process.execPath, ["check.js"]);
  console.log(
    "Packed CLI commands, example configuration, declarations, exports and HTTP request passed.",
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
