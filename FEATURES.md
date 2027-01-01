# HTTP compatibility

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

[Example site](examples/nginx.conf) · [Reference checks](#reference-checks)

The runtime targets the HTTP configuration model of NGINX Open Source. The reference suite uses NGINX 1.28.3. The table describes the executable subset. Syntax inspection also works with directives from other modules.

## Configuration and listeners

| Context | Directives and behavior |
| --- | --- |
| Main | `events`, `http`, `worker_processes 1` or `auto`, `daemon off`, `master_process off`, `error_log stderr`, `pid` |
| Files | `include` with files and glob patterns, quoted tokens, escapes, comments, recursive include diagnostics |
| Events | `worker_connections` controls simultaneous downstream sockets per listener |
| HTTP | `server`, `upstream`, `map`, `log_format`, `limit_req_zone`, `limit_conn_zone` |
| Listeners | `listen` with host, port, bracketed IPv6, `default_server`, `ssl`, and `http2` |
| HTTPS | `ssl_certificate`, `ssl_certificate_key`, SNI virtual hosts, `http2 on` with HTTP/1.1 fallback |
| Virtual hosts | `server_name` with exact names, leading and trailing wildcards, dotted names, and ordered regular expressions |
| Logging | `access_log` with combined or custom formats, a file, `stdout`, `stderr`, or `off`. The library also offers `onAccess` and `onError` hooks. |

Node.js runs one foreground event loop. The process accepts `sendfile`, `tcp_nopush`, and `tcp_nodelay` as compatibility settings and uses Node.js streams and socket defaults for transport. Each HTTP/1 listener uses the default server’s connection and request timeout settings. The active location’s `client_body_timeout` also limits idle time between proxy upload chunks.

## Routing and content

| Purpose | Supported behavior |
| --- | --- |
| Route matching | `location` with exact, prefix, `^~`, `~`, `~*`, named and nested locations, plus `merge_slashes` and `internal` |
| Rewrites | `return`, `set`, `break`, `rewrite` with `last`, `break`, `redirect` and `permanent`. `if` accepts variable truth tests, equality and regular expressions with rewrite actions. |
| Fallbacks | `try_files` with file, directory, URI, named and status fallbacks. `error_page` supports internal URIs, named locations, external redirects and status overrides. |
| Paths | `root` and `alias` use static filesystem paths. Use `alias` with a prefix or exact location. Real paths stay within the selected directory tree. |
| Static files | `index`, `autoindex`, `types`, `default_type`, `etag`, HEAD, conditional responses, single and multipart byte ranges |
| Response headers | `add_header` and `always`, `expires` with a fixed interval, `modified`, `epoch`, `max` or `off`, plus `server_tokens` |
| Compression | `gzip`, `gzip_types`, `gzip_min_length`, `gzip_comp_level`, `gzip_vary`, `gzip_static on` and `always` |
| Redirects | `absolute_redirect`, `server_name_in_redirect`, `port_in_redirect` |
| Access | Ordered IPv4 and IPv6 `allow` and `deny` rules with addresses, CIDRs and `all` |
| Limits | `client_max_body_size`, `limit_req` with burst and delay settings, `limit_conn`, custom rejection statuses, and dry runs |

Regular expressions use JavaScript syntax. Rewrite actions run before access controls, matching the [NGINX rewrite phases](https://nginx.org/en/docs/http/ngx_http_rewrite_module.html). Use regular file or proxy handlers for routes governed by access and traffic limits. A direct `return` completes during rewriting.

Limit zones live in the Node.js process. A compatible reload keeps the active counters. Zone sizes determine entry capacity, using 128 bytes per rate key and 64 bytes per connection key as sizing estimates. JavaScript heap usage varies with the key. Both address variables use the canonical textual client address for keys.

## Reverse proxy

| Purpose | Directives and behavior |
| --- | --- |
| Destinations | `proxy_pass` with a static HTTP or HTTPS authority, an optional URI prefix or an explicit variable-based URI |
| Balancing | `upstream`, `server`, smooth weighted round robin, `least_conn`, `weight`, `max_conns`, `max_fails`, `fail_timeout`, `backup`, `down`, and `keepalive` |
| Headers | `proxy_set_header`, `proxy_pass_request_headers`, `proxy_hide_header`, `proxy_pass_header`, and `proxy_redirect` with literal prefix replacement, `default` or `off` |
| Response trailers | `proxy_pass_trailers on` forwards upstream trailers after the streamed body, including repeated values. The default is `off`. |
| Conditional reads | GET and HEAD compare client validators with upstream ETag and Last-Modified headers before streaming a 200 or 206 response. Matching cache validators yield 304, and failed preconditions yield 412. |
| Transport | HTTP/1.1 to upstreams, `proxy_http_version 1.1`, streaming responses, `proxy_buffering off`, and `proxy_request_buffering on` or `off` |
| Timeouts and retries | `proxy_connect_timeout`, `proxy_send_timeout`, `proxy_read_timeout`, `proxy_next_upstream`, `proxy_next_upstream_tries`, `proxy_intercept_errors` |
| Upstream TLS | Certificate verification enabled by default, `proxy_ssl_verify`, `proxy_ssl_name`, and `proxy_ssl_trusted_certificate` |
| Upgrades | HTTP/1.1 WebSocket tunnels with explicit Upgrade and Connection forwarding |

Buffered uploads use memory up to the configured body limit, which defaults to 1 MiB. Use `proxy_request_buffering off` for streaming uploads. Retries use replayable buffered requests. POST, PATCH and LOCK require explicit `non_idempotent` retry selection. Clear the Connection header for reusable upstream sockets as in the [example configuration](examples/nginx.conf).

### Forward WebSocket traffic

```nginx
events {}
http {
    map $http_upgrade $connection_upgrade {
        default upgrade;
        ''      close;
    }
    server {
        listen 127.0.0.1:8080;
        location /chat/ {
            proxy_pass http://127.0.0.1:9000;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
        }
    }
}
```

## Variables

Use `$name` or `${name}` in values. Maps match strings case-insensitively, then ordered regular expressions, then the default entry. Captures include `$1` through `$9` and named groups.

- Request fields include `$request`, `$request_method`, `$request_uri`, `$uri`, `$document_uri`, `$args`, `$is_args`, `$query_string`, `$arg_*`, `$http_*`, `$cookie_*`, `$content_length`, and `$content_type`.
- Listener fields include `$host`, `$scheme`, `$https`, `$server_name`, `$server_protocol`, `$server_addr`, `$server_port`, `$remote_addr`, `$binary_remote_addr`, and `$remote_port`.
- File and proxy fields include `$document_root`, `$request_filename`, `$proxy_host`, `$proxy_port`, `$proxy_add_x_forwarded_for`, `$upstream_addr`, and `$upstream_status`.
- Logging fields include `$request_id`, `$request_time`, `$time_local`, `$time_iso8601`, `$status`, `$body_bytes_sent`, `$sent_http_*`, `$limit_req_status`, and `$limit_conn_status`.

## Reference checks

The local suite compares acceptance and rejection of configuration samples with `nginx -t`. It starts both servers on loopback with matching configuration and an isolated document root. It compares statuses, selected headers, redirects, decoded response bodies, and upstream request details. Temporary ports, multipart boundaries, transport framing, and generated error page styling are handled separately from response semantics.

Reference material includes [request processing](https://nginx.org/en/docs/http/request_processing.html), [core HTTP directives](https://nginx.org/en/docs/http/ngx_http_core_module.html), [proxy behavior](https://nginx.org/en/docs/http/ngx_http_proxy_module.html), [upstream selection](https://nginx.org/en/docs/http/ngx_http_upstream_module.html), and [command-line switches](https://nginx.org/en/docs/switches.html).
