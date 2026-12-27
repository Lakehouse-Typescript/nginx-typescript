import { createServer } from "node:http";

const server = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      message: "Hello, " + (url.searchParams.get("name") || "world") + "!",
      path: url.pathname,
      client: request.headers["x-real-ip"],
    }) + "\n",
  );
});
server.listen(9000, "127.0.0.1", () =>
  console.log("Upstream listening on http://127.0.0.1:9000"),
);
