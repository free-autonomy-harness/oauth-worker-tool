# oauth-worker-tool

A minimal server-side [Cloudflare Worker](https://workers.cloudflare.com/) that
exchanges a GitHub OAuth `code` for an access token. It is plain JavaScript: no
Vite, bundler, framework, or runtime dependencies.

## API

### `GET /health` (alias: `GET /healthz`)

Returns `200` with `{"status":"ok"}`. `/healthz` is an alias of `/health`.

### `POST /exchange` (alias: `POST /token`)

`/token` is an alias of `/exchange`. A trailing slash is normalised, so
`/exchange/` and `/token/` are accepted as well. The request contract is the
same on every alias: JSON or form-encoded, as described below.

Request body — either JSON:

```json
{
  "code": "github-oauth-code",
  "redirect_uri": "https://free-autonomy-harness.github.io/fah-console/"
}
```

— or form-encoded (`application/x-www-form-urlencoded`), as sent by the
console with `new URLSearchParams({ code, redirect_uri })`:

```
code=github-oauth-code&redirect_uri=https%3A%2F%2Ffree-autonomy-harness.github.io%2Ffah-console%2F
```

The request must send an `Origin` header that exactly matches
`ALLOWED_ORIGIN`: a missing header is `403 {"error":"origin_required"}` and any
other value - including `Origin: null` - is
`403 {"error":"origin_not_allowed"}`. A foreign Origin is `403`, and the per-IP
limit can be `429`, before the body is read: a foreign Origin never consumes
rate-limit quota, and a `429` is returned before the body or `Content-Type`
are touched. A request with no `Origin` is rate limited the same way (a `429`
without CORS headers) and is otherwise rejected `403 origin_required`.

`Content-Type` is required and must be exactly `application/json`,
`application/x-www-form-urlencoded`, or an `application/*+json` type (parameters
such as `; charset=utf-8` are ignored). Anything else is rejected with `415`.
The body may be at most 8192 bytes; the limit is enforced from
`Content-Length` and again while streaming the body, so a missing or lying
`Content-Length` cannot bypass it.

Both fields are required. `code` must be 1-256 printable ASCII characters
without spaces or control characters and is forwarded to GitHub exactly as
sent (never trimmed). `redirect_uri` must be an absolute `http(s)` URL of at
most 2048 characters without userinfo, fragment, spaces or control characters;
plain `http` is accepted only for the `localhost`, `127.0.0.1` and `[::1]`
development hosts. Repeated form parameters are rejected (`400`). JSON is
parsed with `JSON.parse`, so duplicate JSON keys are not detectable: the last
occurrence wins. This is a known limitation, not a guarantee.

On success, the Worker returns GitHub's access token:

```json
{
  "access_token": "gho_...",
  "token_type": "bearer",
  "scope": ""
}
```

All token-endpoint responses — success and errors alike, on `/exchange` and
`/token` — carry `Cache-Control: no-store`.

Invalid input returns `400`. Missing Worker configuration returns `500`, and an
unavailable or malformed GitHub response returns `502`. If GitHub itself
returns an OAuth error, its `error` and `error_description` are passed through
unchanged (`400` when GitHub's token response carries the error, `502` when
GitHub's response itself failed), with a Worker-supplied `error_description`
if GitHub did not provide a usable one. The Worker's own errors likewise always
include both an `error` code and a human-readable `error_description`, for
example:

```json
{
  "error": "code_and_redirect_uri_required",
  "error_description": "code and redirect_uri are required."
}
```

The Worker's own error codes:

| Status | `error` | Meaning |
|---|---|---|
| `400` | `invalid_json` | Body is not valid JSON. |
| `400` | `invalid_request_body` | JSON is not an object. |
| `400` | `duplicate_parameter` | A form parameter was repeated. |
| `400` | `code_and_redirect_uri_required` | `code` or `redirect_uri` is missing. |
| `400` | `invalid_code` | `code` is not 1-256 printable ASCII characters. |
| `400` | `invalid_redirect_uri` | `redirect_uri` is not an acceptable absolute URL. |
| `400` | `invalid_content_length` | `Content-Length` is not a non-negative integer. |
| `403` | `origin_required` | No `Origin` header. |
| `403` | `origin_not_allowed` | `Origin` does not exactly match `ALLOWED_ORIGIN` (or is `null`). |
| `413` | `payload_too_large` | Body exceeds 8192 bytes. |
| `415` | `unsupported_media_type` | `Content-Type` is not allowlisted. |
| `429` | `rate_limited` | Too many requests: per-IP limit exceeded on a `POST` token path. Carries `Retry-After: 60`. |
| `500` | `server_misconfigured` | `ALLOWED_ORIGIN` is invalid, or GitHub credentials are missing. |
| `502` | `github_unavailable` / `github_invalid_response` / `github_upstream_error` | GitHub could not be reached or answered unusably. |

Rate limiting applies only to `POST` requests on the token paths
(`/exchange`, `/exchange/`, `/token`, `/token/`), after the foreign-Origin
check and before credentials, the body, and `Content-Type` are read; `GET`,
`OPTIONS`, health, and unknown routes are never limited. The key is the
`cf-connecting-ip` header (the only trusted source; forwarded headers are
ignored): an IPv4 address as-is, or an IPv6 `/64` prefix (`v6:<h0>:<h1>:<h2>:<h3>/64`),
with IPv4-mapped forms folded into the same `::/64` bucket and zone ids
(`%eth0`) dropped. A missing or unparseable address has no key: the limiter
is not called and the request proceeds (fail-open). The nominal limit
is 20 requests per 60 seconds per key; the Cloudflare counter is approximate
and per-location, so the point at which `429` starts can be slightly above
or below 20. The limiter also fails open: with no `RATE_LIMITER` binding, or
if the limiter throws or returns anything other than `{success: false}`, the
request proceeds.

Clients that sent no `Origin` header, or relied on the old fallback parsing of
unrecognised `Content-Type`s, are now rejected (`403` / `415`): this hardening
is intentionally breaking for such clients.

A GitHub response whose `access_token` is missing, not a string, or an empty
or whitespace-only string is treated as malformed and returns
`502 {"error":"github_invalid_response", ...}`.

Requests to unknown routes return `404 {"error":"not_found", ...}`. When the
request `Origin` matches `ALLOWED_ORIGIN`, that `404` response includes the
CORS headers, so a browser caller can read it.

### CORS

`ALLOWED_ORIGIN` must contain exactly one canonical origin - `https://host`
with an optional port, and nothing else: no path, query, fragment, credentials,
trailing slash, wildcard or comma-separated list, and never the literal
`null`. `http://localhost:5173` (any `http` origin on `localhost`) is accepted
for local development only. An invalid value makes the token endpoints return
`500 {"error":"server_misconfigured"}`; `GET /health` always stays `200`.

Every `POST` and `OPTIONS` on `/exchange`, `/token`, and their trailing-slash
variants must send `Origin` exactly equal to `ALLOWED_ORIGIN`; anything else is
`403` before the body is read. Preflight requests are accepted only when the
request `Origin` matches exactly. `POST` responses from an allowed browser
origin include the matching `Access-Control-Allow-Origin` header - including
error responses (`400`, `413`, `415`, `429`, `500`, `502`) - as do `404` responses for
unknown routes when the origin is allowed. `403` origin errors never carry CORS
headers. A `429` for the exact allowed origin additionally carries
`Access-Control-Expose-Headers: Retry-After`, so browser JavaScript can read
`Retry-After`; a `429` for a request without `Origin` carries no CORS headers
at all. Every `429` carries `Vary: Origin`, `Cache-Control: no-store`, and
`Retry-After: 60`.

## Configuration

The Worker needs three environment values and one rate-limit binding. Only
one of the environment values is plain text:

| Variable | Set via | Notes |
|---|---|---|
| `GITHUB_CLIENT_ID` | Worker secret (`wrangler secret put`) | GitHub OAuth App client ID. Never commit it. |
| `GITHUB_CLIENT_SECRET` | Worker secret (`wrangler secret put`) | GitHub OAuth App client secret. Never commit it. |
| `ALLOWED_ORIGIN` | `[vars]` in `wrangler.toml` | The exact browser origin allowed to call the Worker: one canonical `https` origin (or an `http://localhost` origin in local development), no path, trailing slash, wildcard or comma list. |
| `RATE_LIMITER` | `[[ratelimits]]` in `wrangler.toml` | Simple rate limiter: nominally 20 requests per 60 seconds per key (IPv4 address or IPv6 `/64`), approximate and per-location. Fails open when the binding is missing or broken, or when `cf-connecting-ip` is missing/unparseable (no key, limiter not called). |

The committed `namespace_id` in the `[[ratelimits]]` block is a provisional
placeholder in valid format (a positive safe integer, not the documentation
example `1001`): namespaces are shared across the whole Cloudflare account,
so before deploying, the owner must replace it with a checked unique value
(for example by confirming it appears in no other Worker's `wrangler.toml`
in the account); a collision would silently share one counter with another
Worker.

`wrangler.toml` commits the production origin
`ALLOWED_ORIGIN = "https://free-autonomy-harness.github.io"` (not a secret).
Browser calls from any other origin are rejected with
`403 {"error":"origin_not_allowed"}`; calls without an `Origin` header get
`403 {"error":"origin_required"}`. For the `fah-console` Pages deployment,
the browser origin is `https://free-autonomy-harness.github.io`, while the OAuth
callback/`redirect_uri` is the full Pages path
`https://free-autonomy-harness.github.io/fah-console/`. `ALLOWED_ORIGIN` stores
only the origin, so it must not include `/fah-console/`. `[vars]` values are
applied only by `wrangler deploy` (a change takes effect on the next deploy);
Worker secrets take effect immediately when set.

Missing or empty GitHub credentials fail closed: `POST /exchange` returns
`500 {"error":"server_misconfigured"}` and never calls GitHub.

### Local development

For `npx wrangler dev`, create a local `.dev.vars` file (it is gitignored —
never commit it) with dummy or local-development values:

```text
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
ALLOWED_ORIGIN=http://localhost:5173
```

(`http` is acceptable for a localhost origin in local development only;
production origins must be `https`.)

The offline tests do not need `.dev.vars` or Wrangler; they inject test
environment values directly.

## Tests

The tests are fully offline. They use Node's built-in test runner and replace
`fetch` with a local mock; they never call GitHub and need no installed
dependencies. `test/config.test.js` additionally pins the shape of
`wrangler.toml`: the `worker.js` entry point, a valid pinned
`compatibility_date`, `workers_dev`, exactly one `[vars]` entry
(`ALLOWED_ORIGIN` pinned to the production origin
`https://free-autonomy-harness.github.io` and validated as a single `https`
origin), exactly one `RATE_LIMITER` ratelimits block after `[vars]` with a
positive safe-integer `namespace_id` (not the documentation example `1001`)
and numeric `limit = 20` / `period = 60`, no secret assignments, and
`.gitignore` coverage for `.dev.vars` / `.wrangler/`.

```sh
npm test
node --check worker.js
node --check test/worker.test.js
node --check test/config.test.js
```

## Deploy

Deploy is an operator-run step (this repository never deploys itself and
contains no production secrets). Run every command below from the repository
root. Wrangler is invoked via `npx` — no dependency is added to
`package.json`; the first run may download it. Requires Node.js >= 20,
Wrangler >= 4.36.0 (check with `npx wrangler --version`; the ratelimits
binding needs it), and a Cloudflare account allowed to manage Workers.

1. Authenticate Wrangler (interactive browser login; do not paste tokens
   into shell history or commit them):

   ```sh
   npx wrangler login
   ```

2. Verify the checkout offline:

   ```sh
   npm test
   node --check worker.js
   ```

3. Confirm `ALLOWED_ORIGIN` in `wrangler.toml` is the exact production
   origin (no trailing slash, no wildcard), and replace the provisional
   ratelimits `namespace_id` placeholder with the checked owner-chosen
   value (see Configuration) before deploying:

   ```toml
   [vars]
   ALLOWED_ORIGIN = "https://free-autonomy-harness.github.io"
   ```

   In the GitHub OAuth App settings, set the Authorization callback URL to
   exactly the `redirect_uri` your application sends. For `fah-console` this is
   `https://free-autonomy-harness.github.io/fah-console/`; the values must
   match byte-for-byte.

4. Optionally validate the bundle and configuration without publishing:

   ```sh
   npx wrangler deploy --dry-run
   ```

5. Deploy. `workers_dev = true` is pinned in `wrangler.toml`, so Wrangler
   prints a `https://oauth-worker-tool.<account-subdomain>.workers.dev` URL;
   copy it as `<worker-host>` for the checks below. (If you later attach a
   custom domain or routes, revisit `workers_dev`.)

   ```sh
   npx wrangler deploy
   ```

6. Set both GitHub values as Worker secrets. Enter each value at the prompt
   Wrangler shows — never pass it as a command-line argument, and never put
   it in `wrangler.toml` or a committed file:

   ```sh
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret list   # lists secret names only, never values
   ```

   No redeploy is needed after setting secrets. Until both are set,
   `POST /exchange` returns `500 server_misconfigured` by design, while
   `GET /health` keeps returning `200`.

7. Smoke-check the deployment (substitute your `<worker-host>` and
   `<app-origin>`). The `POST` below sends an empty JSON object, so it
   proves routing, CORS, and secret wiring without consuming a one-time
   OAuth code or calling GitHub:

   ```sh
   curl --fail --show-error https://<worker-host>/health
   # expect: 200 {"status":"ok"}

   curl -i -X POST https://<worker-host>/exchange \
     -H "Origin: https://<app-origin>" \
     -H "Content-Type: application/json" \
     -d '{}'
   # expect: 400 {"error":"code_and_redirect_uri_required"}
   # 500 server_misconfigured = a secret from step 6 is missing
   # 403 origin_not_allowed   = ALLOWED_ORIGIN does not match <app-origin>

   curl -i -X OPTIONS https://<worker-host>/exchange \
     -H "Origin: https://<app-origin>" \
     -H "Access-Control-Request-Method: POST"
   # expect: 204 with Access-Control-Allow-Origin: https://<app-origin>
   ```

8. Confirm once end-to-end through the real browser OAuth flow of your
   application. Do not test with a real authorization code via `curl`:
   codes are short-lived and single-use.

### Rotation and rollback

- Rotate a credential by re-running the matching
  `npx wrangler secret put <name>` from step 6; it takes effect without a
  redeploy.
- Change `ALLOWED_ORIGIN` in `wrangler.toml` and re-run
  `npx wrangler deploy` — `[vars]` changes require a redeploy.
- Roll back a bad deployment with `npx wrangler deployments list` followed
  by `npx wrangler rollback <version-id>`.

The Worker sends the client ID and secret only to GitHub's OAuth token
endpoint. It does not log credentials, OAuth codes, or access tokens. A `429`
response and the logs contain no client IP, rate-limit key, OAuth code,
access token, or client secret; a successful exchange returns the access
token to the caller by contract.
