#!/usr/bin/env node
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { product } from "./version.js";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  compileConfig,
  formatConfig,
  loadConfig,
  parseConfig,
  Nginx,
  validateConfig,
  type NginxConfig,
} from "./index.js";

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === "nginx-typescript" ? invokedName : "nginx-ts";

const usage = `Usage: ${cliName} [-tTq] [-p prefix] [-c filename] [-g directives] [-s signal]
  -c, --config FILE    Configuration file (default nginx.conf)
  -p, --prefix DIR     Base directory for relative paths (default cwd)
  -g, --global TEXT    Add main-context directives
  -t, --test           Validate configuration and TLS files
  -T, --dump           Validate and print expanded configuration
  -q, --quiet          Suppress informational messages
  -s, --signal NAME    Send reload, quit or stop using the configured pid file
  -v, --version        Print the installed version
  -h, --help           Show this help

Example:
  ${cliName} -t -c ./nginx.conf

Run in the foreground. Send SIGHUP to reload, SIGINT or SIGQUIT to drain, and SIGTERM to stop.`;

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string", short: "c", default: "nginx.conf" },
      prefix: { type: "string", short: "p", default: "." },
      global: { type: "string", short: "g" },
      signal: { type: "string", short: "s" },
      test: { type: "boolean", short: "t" },
      dump: { type: "boolean", short: "T" },
      quiet: { type: "boolean", short: "q" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.version) {
    console.log(product);
    return;
  }
  const prefix = resolve(values.prefix);
  const filename = resolve(prefix, values.config);
  const read = () => [
    ...parseConfig(values.global ?? "", "<command line>"),
    ...loadConfig(filename),
  ];
  const options = { prefix, configDir: dirname(filename) };
  const info = (message: string) => {
    if (!values.quiet) {
      console.error(`${cliName}: ${message}`);
    }
  };
  const report = (error: unknown) =>
    console.error(`${cliName}:`, error instanceof Error ? error.message : error);
  const nodes = read();
  const initial = compileConfig(nodes, options);
  if (values.test || values.dump) {
    validateConfig(initial);
    if (values.dump) process.stdout.write(formatConfig(nodes));
    info(`configuration file ${filename} test is successful`);
    return;
  }
  const pidFile = initial.pid;
  if (values.signal) {
    const signals = new Map<string, NodeJS.Signals>([
      ["reload", "SIGHUP"],
      ["quit", "SIGQUIT"],
      ["stop", "SIGTERM"],
    ]);
    const signal = signals.get(values.signal);
    if (!signal) throw new Error("Expected reload, quit or stop");
    if (!pidFile) throw new Error("Configure a pid file to use -s");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (!Number.isSafeInteger(pid) || pid <= 1)
      throw new Error("Invalid pid file");
    process.kill(pid, signal);
    return;
  }
  let first: NginxConfig | undefined = initial;
  const app = new Nginx(
    () => {
      const config = first ?? compileConfig(read(), options);
      first = undefined;
      if (config.pid !== pidFile)
        throw new Error("Changing the pid path requires a restart");
      return config;
    },
    { onError: report },
  );
  const addresses = await app.listen();
  try {
    if (pidFile) writeFileSync(pidFile, process.pid + "\n", { flag: "wx" });
  } catch (error) {
    await app.close(0);
    throw error;
  }
  let stopping = false;
  const shutdown = async (fast: boolean) => {
    if (stopping) return;
    stopping = true;
    try {
      await app.close(fast ? 0 : undefined);
      if (
        pidFile &&
        readFileSync(pidFile, "utf8").trim() === String(process.pid)
      )
        unlinkSync(pidFile);
    } catch (error) {
      report(error);
      process.exitCode = 1;
    }
  };
  process.on("SIGINT", () => void shutdown(false));
  process.on("SIGQUIT", () => void shutdown(false));
  process.on("SIGTERM", () => void shutdown(true));
  process.on("SIGHUP", () => {
    if (!stopping)
      void app.reload().then(() => info("configuration reloaded"), report);
  });
  for (const address of addresses) {
    const host =
      address.family === "IPv6" ? "[" + address.address + "]" : address.address;
    info(
      `listening on ${address.tls ? "https" : "http"}://${host}:${address.port}`,
    );
  }
}
main().catch((error: unknown) => {
  console.error(`${cliName}:`, error instanceof Error ? error.message : error);
  if (
    error instanceof Error &&
    "code" in error &&
    String(error.code).startsWith("ERR_PARSE_ARGS_")
  ) {
    console.error(`Run ${cliName} --help for usage.`);
  }
  process.exitCode = 1;
});
