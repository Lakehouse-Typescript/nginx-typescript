# NGINX TypeScript — HTTP server and reverse proxy

Run an HTTP server and reverse proxy from an `nginx.conf` file, or embed it in a Node.js application. The same configuration drives virtual hosts, static files, upstream groups, TLS, and graceful reloads. The runtime uses only Node.js built-ins.

Node.js 22+ · [Quick start](#quick-start) · [Library](#use-the-library) · [CLI](#run-the-cli) · [Features](FEATURES.md) · [Examples](examples) · [Development](#development) · [License](#license)

## Quick start

From the project directory, install the development tools and build the package.
The `-t` command checks [nginx.conf](examples/nginx.conf) with `examples` as
the prefix for relative paths, including [mime.types](examples/mime.types).

```sh
npm ci
npm run build
node dist/cli.js -p examples -t
```

After validation succeeds, run `npm start` to launch the server in the foreground. Open [the example page](http://127.0.0.1:8080/) or use a second terminal.

```sh
curl -i http://127.0.0.1:8080/
curl -i http://127.0.0.1:8080/health
```

The home page comes from [examples/public/index.html](examples/public/index.html). The health route returns `{"status":"ok"}` directly from [examples/nginx.conf](examples/nginx.conf).

To try the reverse proxy, run the [example upstream](examples/upstream.mjs) in another terminal.

```sh
node examples/upstream.mjs
```

```sh
curl 'http://127.0.0.1:8080/api/hello?name=Sam'
```

The upstream receives `/hello?name=Sam` and replies with `{"message":"Hello, Sam!","path":"/hello","client":"127.0.0.1"}`. Press Ctrl+C in each server terminal to shut down.

## Use the library

Run `npm install /path/to/nginx-typescript` from a consumer project after building this checkout. TypeScript applications use the Node.js type declarations from `@types/node` and the `NodeNext` module settings.

```ts
import { createNginx } from "nginx-typescript";

const server = createNginx(`
  events {}
  http {
    server {
      listen 127.0.0.1:0;
      location = /hello { return 200 "Hello, $arg_name!"; }
      location / { return 404; }
    }
  }
`, {
  onAccess({ method, uri, status }) {
    console.log(method, uri, status);
  },
  onError: console.error,
});

const [address] = await server.listen();
try {
  const response = await fetch(`http://127.0.0.1:${address.port}/hello?name=Sam`);
  console.log(await response.text());
} finally {
  await server.close();
}
```

Use port `0` for an operating-system-assigned port. Each address contains `address`, `family`, `port`, `tls`, and `http2`. Serve on loopback for local use. A bare port such as `listen 8080;` binds all IPv4 interfaces.

### Load and reload a file

```ts
import { createNginxFromFile } from "nginx-typescript";

const server = createNginxFromFile("nginx.conf", {
  prefix: "./examples",
  shutdownTimeout: 10_000,
  onError: console.error,
});

await server.listen();
process.on("SIGHUP", () => void server.reload().catch(console.error));
process.once("SIGINT", () => void server.close().catch(console.error));
```

`reload()` rereads the main file and its includes. `reload(source)` promotes new inline text or a syntax tree to the active source. Each reload checks the replacement configuration, reads TLS material, and binds added ports before publishing routes. Requests already in flight finish with their original settings. The current configuration stays active until the replacement passes every check. Change listener protocols with a restart.

`close()` stops accepting connections and allows ten seconds for outstanding work by default. Pass a timeout in milliseconds to `close(timeout)`, or use `close(0)` for immediate shutdown.

### Inspect configuration

```ts
import { compileConfig, formatConfig, loadConfig, parseConfig } from "nginx-typescript/config";
import { validateConfig } from "nginx-typescript";

const tree = loadConfig("examples/nginx.conf");
console.log(formatConfig(tree));
const config = compileConfig(tree, { prefix: "examples" });
validateConfig(config);
console.log(config.listeners.map(({ host, port }) => ({ host, port })));

const [directive] = parseConfig("return 200 ready;", "routes.conf");
console.log(directive.name, directive.args, directive.line);
```

`parseConfig` preserves directive names, arguments, nesting, and source locations. `formatConfig` writes canonical syntax. `loadConfig` expands file and glob includes in lexical order. `compileFile` combines loading and compilation. `ConfigError` carries the file, line, and column in its `location` property.

## Run the CLI

The package installs `nginx-ts` and `nginx-typescript`. Both run in the foreground.

| Command | Action |
| --- | --- |
| `nginx-ts -c nginx.conf -p ./site` | Use the site directory as the prefix and start the server |
| `nginx-ts -t` | Check configuration and TLS material |
| `nginx-ts -T` | Validate and print expanded configuration |
| `nginx-ts -tq` | Show diagnostics only |
| `nginx-ts -g 'daemon off;'` | Add main-context settings |
| `nginx-ts -s reload` | Read the configured PID and send SIGHUP |
| `nginx-ts -s quit` | Drain active work with SIGQUIT |
| `nginx-ts -s stop` | Stop immediately with SIGTERM |

For signal commands, configure a dedicated `pid` file in a private, writable directory and use the same `-c` and `-p` options for each invocation. The process creates its PID file exclusively and removes it on clean exit. SIGINT also drains open requests.

The prefix defaults to the working directory. Relative roots, aliases, access logs, and PID files use the prefix. Includes and certificate files resolve from the directory containing the main configuration.

## Development

```sh
npm run typecheck
npm test
npm run test:package
npm run test:concurrency
NGINX_BIN=/usr/sbin/nginx npm run test:parity
```

The integration suite uses loopback sockets and OpenSSL for temporary test certificates. The package check installs a fresh tarball, compiles a strict TypeScript consumer, and exercises the installed commands and library. The parity check runs a local native NGINX executable on a temporary port and compares HTTP results with the TypeScript runtime.

See [FEATURES.md](FEATURES.md) for the supported configuration surface and runtime choices.

## License

[Apache License 2.0](LICENSE)
