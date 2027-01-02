# NGINX TypeScript - Serve files and proxy HTTP traffic in Node.js

Use `nginx.conf` to serve static files and proxy HTTP requests from Node.js. The CLI and embedded server share the same settings for virtual hosts, upstream groups and TLS.

Node.js 22.0+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/nginx-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/nginx-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Serve a local page and check the health response. Build from the repository root and validate [nginx.conf](examples/nginx.conf). The `-p examples` flag tells the server where to find [mime.types](examples/mime.types) and other relative paths.

```sh
npm ci
npm run build
node dist/cli.js -p examples -t
```

Start the server with `npm start`. Open [the example page](http://127.0.0.1:8080/) or try these requests in a second terminal.

```sh
curl -i http://127.0.0.1:8080/
curl -i http://127.0.0.1:8080/health
```

The server reads `/` from [examples/public/index.html](examples/public/index.html). For `/health`, it returns `{"status":"ok"}` straight from [examples/nginx.conf](examples/nginx.conf).

## Try the reverse proxy

In another terminal, start the [example upstream](examples/upstream.mjs) on port `9000`.

```sh
node examples/upstream.mjs
```

Now send a request to the proxy on port `8080`.

```sh
curl 'http://127.0.0.1:8080/api/hello?name=Sam'
```

The proxy removes the `/api` prefix. The upstream receives `/hello?name=Sam` and replies with `{"message":"Hello, Sam!","path":"/hello","client":"127.0.0.1"}`.

Press Ctrl+C in each server terminal to shut down.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `nginx-ts`.

Use `node dist/cli.js -p examples -T` to inspect the expanded configuration, including files loaded with `include`. Lowercase `-t` checks the configuration and prints a short status.

[Embed a server](GUIDE.md#use-the-library) · [Reload configuration](GUIDE.md#load-and-reload-a-file) · [CLI options](GUIDE.md#run-the-cli)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `nginx-ts`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `nginx-ts` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/nginx-ts" --version
```
