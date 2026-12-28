# NGINX TypeScript — HTTP server and reverse proxy for Node.js

Serve static files and proxy HTTP requests from an `nginx.conf` file. The same configuration controls virtual hosts, upstream groups, TLS and graceful reloads in the CLI and the embedded server.

Node.js 22.0+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/nginx-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/nginx-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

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

[Embed a server](GUIDE.md#use-the-library) · [Reload configuration](GUIDE.md#load-and-reload-a-file) · [CLI options](GUIDE.md#run-the-cli)
