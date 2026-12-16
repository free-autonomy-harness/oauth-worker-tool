import assert from "node:assert/strict";
import test from "node:test";

import worker from "../worker.js";

const ALLOWED_ORIGIN = "https://app.example.com";
const LOCAL_DEV_ORIGIN = "http://localhost:5173";
const FAH_CONSOLE_CALLBACK_URL =
  "https://free-autonomy-harness.github.io/fah-console/";
const CLIENT_ID = "test-client-id";
const CLIENT_SECRET = "test-client-secret-do-not-log";

function environment(overrides = {}) {
  return {
    ALLOWED_ORIGIN,
    GITHUB_CLIENT_ID: CLIENT_ID,
    GITHUB_CLIENT_SECRET: CLIENT_SECRET,
    ...overrides,
  };
}

// Offline RATE_LIMITER mock: records every limit() input, optionally throws,
// and otherwise returns the given result (or result(input) for a function).
function rateLimiter(result, { throws = false } = {}) {
  const calls = [];
  return {
    calls,
    binding: {
      async limit(input) {
        calls.push(input);
        if (throws) {
          throw new Error("limiter down");
        }
        return typeof result === "function" ? result(input) : result;
      },
    },
  };
}

function rateLimitedEnvironment(binding, overrides = {}) {
  return environment({ RATE_LIMITER: binding, ...overrides });
}

// POST for the rate-limit tests, with a cf-connecting-ip header (pass
// ip: null to omit it, origin: null to omit Origin).
function rateLimitRequest({
  origin = ALLOWED_ORIGIN,
  ip = "203.0.113.7",
  path = "/exchange",
  contentType = "application/json",
  body = "{}",
} = {}) {
  const headers = {};
  if (origin !== null) {
    headers.Origin = origin;
  }
  if (ip !== null) {
    headers["cf-connecting-ip"] = ip;
  }
  if (contentType !== null) {
    headers["Content-Type"] = contentType;
  }
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers,
    body,
  });
}

const RATE_LIMITED_BODY = {
  error: "rate_limited",
  error_description: "Too many requests.",
};

function exchangeRequest(
  body,
  origin = ALLOWED_ORIGIN,
  path = "/exchange",
  contentType = "application/json",
) {
  const headers = {};
  if (origin !== null) {
    headers.Origin = origin;
  }
  if (contentType !== null) {
    headers["Content-Type"] = contentType;
  }
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function formExchangeRequest(
  body,
  origin = ALLOWED_ORIGIN,
  path = "/exchange",
) {
  // Mirrors the console: fetch(..., { body: new URLSearchParams({...}) })
  // sends application/x-www-form-urlencoded.
  return exchangeRequest(
    typeof body === "string" ? body : new URLSearchParams(body).toString(),
    origin,
    path,
    "application/x-www-form-urlencoded;charset=UTF-8",
  );
}

// A streamed POST body: Node sends no Content-Length unless one is forced
// through the headers, which is exactly what these tests need.
function streamRequest(
  chunks,
  {
    origin = ALLOWED_ORIGIN,
    contentType = "application/json",
    headers = {},
  } = {},
) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(
          typeof chunk === "string" ? encoder.encode(chunk) : chunk,
        );
      }
      controller.close();
    },
  });
  const requestHeaders = { "Content-Type": contentType, ...headers };
  if (origin !== null) {
    requestHeaders.Origin = origin;
  }
  return new Request("https://worker.test/exchange", {
    method: "POST",
    headers: requestHeaders,
    body: stream,
    duplex: "half",
  });
}

// A valid exchange body padded with an ignored field to an exact byte size.
function jsonBodyOfSize(totalBytes) {
  const base = {
    code: "boundary-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    pad: "",
  };
  const padLength = totalBytes - Buffer.byteLength(JSON.stringify(base));
  assert.ok(padLength >= 0, `cannot build a ${totalBytes}-byte body`);
  return JSON.stringify({ ...base, pad: "a".repeat(padLength) });
}

function splitBytes(text, chunkSize) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.slice(offset, offset + chunkSize));
  }
  return chunks;
}

function mockFetch(response) {
  const calls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (response instanceof Error) {
      throw response;
    }
    // A factory returns a fresh Response per call (a body can be read once).
    return typeof response === "function" ? response(url, options) : response;
  };

  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function assertNoStore(response) {
  assert.equal(response.headers.get("Cache-Control"), "no-store");
}

function assertCors(response, origin = ALLOWED_ORIGIN) {
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
  assert.equal(response.headers.get("Vary"), "Origin");
}

function assertNoCors(response) {
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
}

function assertErrorDescription(body) {
  assert.equal(typeof body.error_description, "string");
  assert.notEqual(body.error_description.trim(), "");
}

async function assertTokenError(response, status, error) {
  assert.equal(response.status, status);
  assertNoStore(response);
  const body = await response.json();
  assert.equal(body.error, error);
  assertErrorDescription(body);
  return body;
}

test("POST /exchange exchanges a code for a GitHub access token", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_test_access_token",
      token_type: "bearer",
      scope: "read:user",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "oauth-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_test_access_token",
    token_type: "bearer",
    scope: "read:user",
  });
  assertNoStore(response);
  assertCors(response);
  assert.equal(fetchMock.calls.length, 1);

  const [call] = fetchMock.calls;
  assert.equal(call.url, "https://github.com/login/oauth/access_token");
  assert.equal(call.options.method, "POST");
  assert.equal(call.options.headers.Accept, "application/json");

  const body = new URLSearchParams(call.options.body);
  assert.equal(body.get("client_id"), CLIENT_ID);
  assert.equal(body.get("client_secret"), CLIENT_SECRET);
  assert.equal(body.get("code"), "oauth-code");
  assert.equal(body.get("redirect_uri"), FAH_CONSOLE_CALLBACK_URL);
});

test("POST /exchange accepts form-encoded code and redirect_uri", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_form_access_token",
      token_type: "bearer",
      scope: "read:user",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    formExchangeRequest({
      code: "form-oauth-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_form_access_token",
    token_type: "bearer",
    scope: "read:user",
  });
  assertNoStore(response);
  assertCors(response);
  assert.equal(fetchMock.calls.length, 1);

  const [call] = fetchMock.calls;
  assert.equal(call.url, "https://github.com/login/oauth/access_token");
  const body = new URLSearchParams(call.options.body);
  assert.equal(body.get("client_id"), CLIENT_ID);
  assert.equal(body.get("client_secret"), CLIENT_SECRET);
  assert.equal(body.get("code"), "form-oauth-code");
  assert.equal(body.get("redirect_uri"), FAH_CONSOLE_CALLBACK_URL);
});

test("POST /exchange rejects a bad code sent form-encoded", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    formExchangeRequest({
      code: "expired-form-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange still accepts JSON (regression)", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_json_regression_token",
      token_type: "bearer",
      scope: "",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "json-oauth-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_json_regression_token",
    token_type: "bearer",
    scope: "",
  });
  assert.equal(fetchMock.calls.length, 1);
  const body = new URLSearchParams(fetchMock.calls[0].options.body);
  assert.equal(body.get("code"), "json-oauth-code");
  assert.equal(body.get("redirect_uri"), FAH_CONSOLE_CALLBACK_URL);

  const invalidJson = await worker.fetch(
    exchangeRequest("{not json"),
    environment(),
  );
  assert.equal(invalidJson.status, 400);
  assert.deepEqual(await invalidJson.json(), {
    error: "invalid_json",
    error_description: "Request body is not valid JSON.",
  });
  assertNoStore(invalidJson);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange rejects unsupported Content-Types with 415", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
  };
  const cases = [
    ["no Content-Type", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", null)],
    ["empty Content-Type", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "")],
    ["text/plain", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "text/plain")],
    ["application/xml", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "application/xml")],
    ["application/jsonx", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "application/jsonx")],
    ["application/json text", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "application/json, text/plain")],
    ["multipart/form-data", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "multipart/form-data; boundary=x")],
    ["text/json", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "text/json")],
  ];

  for (const [name, request] of cases) {
    const response = await worker.fetch(request, environment());
    assert.equal(response.status, 415, name);
    assertNoStore(response);
    assertCors(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "unsupported_media_type",
        error_description:
          "Content-Type must be application/json, application/x-www-form-urlencoded or application/*+json.",
      },
      name,
    );
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("POST /exchange accepts allowlisted media types with parameters", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_media_type_token" }),
  );
  t.after(() => fetchMock.restore());

  const cases = [
    [
      "application/json; charset=utf-8",
      exchangeRequest(
        { code: "media-code", redirect_uri: FAH_CONSOLE_CALLBACK_URL },
        ALLOWED_ORIGIN,
        "/exchange",
        "application/json; charset=utf-8",
      ),
    ],
    [
      "application/x-www-form-urlencoded;charset=UTF-8",
      formExchangeRequest({
        code: "media-code",
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      }),
    ],
    [
      "application/vnd.api+json",
      exchangeRequest(
        { code: "media-code", redirect_uri: FAH_CONSOLE_CALLBACK_URL },
        ALLOWED_ORIGIN,
        "/exchange",
        "application/vnd.api+json",
      ),
    ],
  ];

  for (const [name, request] of cases) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(request, environment());
    assert.equal(response.status, 200, name);
    assert.equal(fetchMock.calls.length, 1, name);
    const body = new URLSearchParams(fetchMock.calls[0].options.body);
    assert.equal(body.get("code"), "media-code", name);
  }
});

test("POST /exchange rejects missing code or redirect_uri", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const cases = [
    ["form without redirect_uri", formExchangeRequest({ code: "abc" })],
    [
      "form without code",
      formExchangeRequest({ redirect_uri: FAH_CONSOLE_CALLBACK_URL }),
    ],
    [
      "JSON without code",
      exchangeRequest({ redirect_uri: FAH_CONSOLE_CALLBACK_URL }),
    ],
    ["JSON without redirect_uri", exchangeRequest({ code: "abc" })],
    ["JSON empty object", exchangeRequest({})],
    ["empty form body", formExchangeRequest("")],
    ["JSON null code", exchangeRequest({ code: null, redirect_uri: FAH_CONSOLE_CALLBACK_URL })],
    ["JSON null redirect_uri", exchangeRequest({ code: "abc", redirect_uri: null })],
  ];

  for (const [name, request] of cases) {
    const response = await worker.fetch(request, environment());
    assert.equal(response.status, 400, name);
    assert.deepEqual(
      await response.json(),
      {
        error: "code_and_redirect_uri_required",
        error_description: "code and redirect_uri are required.",
      },
      name,
    );
    assertNoStore(response);
    assertCors(response);
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("POST /exchange rejects invalid code values without trimming", async (t) => {
  let handler = () => jsonResponse({ access_token: "unexpected" });
  const fetchMock = mockFetch(() => handler());
  t.after(() => fetchMock.restore());

  const invalidCodes = [
    ["empty", ""],
    ["space", " "],
    ["leading space", " abc"],
    ["trailing space", "abc "],
    ["inner space", "ab c"],
    ["tab", "ab\tc"],
    ["newline", "abc\n"],
    ["non-ASCII", "café"],
    ["257 characters", "a".repeat(257)],
    ["number", 42],
    ["array", ["abc"]],
    ["object", { value: "abc" }],
    ["boolean", true],
  ];

  for (const [name, code] of invalidCodes) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest({ code, redirect_uri: FAH_CONSOLE_CALLBACK_URL }),
      environment(),
    );
    assert.equal(response.status, 400, name);
    assertNoStore(response);
    assertCors(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "invalid_code",
        error_description:
          "code must be 1-256 printable ASCII characters without spaces.",
      },
      name,
    );
    assert.equal(fetchMock.calls.length, 0, name);
  }

  // The same rules apply to form-encoded input.
  for (const [name, body] of [
    ["form empty code", { code: "", redirect_uri: FAH_CONSOLE_CALLBACK_URL }],
    ["form blank code", { code: "  ", redirect_uri: FAH_CONSOLE_CALLBACK_URL }],
  ]) {
    const response = await worker.fetch(
      formExchangeRequest(body),
      environment(),
    );
    assert.equal(response.status, 400, name);
    assert.deepEqual(
      (await response.json()).error,
      "invalid_code",
      name,
    );
  }

  // A 256-character printable code is still accepted.
  handler = () => jsonResponse({ access_token: "gho_long_code_token" });
  fetchMock.calls.length = 0;
  const response = await worker.fetch(
    exchangeRequest({
      code: "a".repeat(256),
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );
  assert.equal(response.status, 200);
  assert.equal(
    new URLSearchParams(fetchMock.calls[0].options.body).get("code"),
    "a".repeat(256),
  );
});

test("POST /exchange rejects invalid redirect_uri values", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const tooLong = `https://example.com/${"a".repeat(2049 - "https://example.com/".length)}`;
  const invalidRedirects = [
    ["empty", ""],
    ["relative path", "/callback"],
    ["bare host", "example.com/callback"],
    ["ftp", "ftp://example.com/callback"],
    ["javascript", "javascript:alert(1)"],
    ["data", "data:text/html,<h1>x</h1>"],
    ["userinfo", "https://user:pass@example.com/callback"],
    ["at-sign userinfo", "https://user@example.com/callback"],
    ["fragment", "https://example.com/callback#frag"],
    ["empty fragment marker", "https://example.com/callback#"],
    ["http non-loopback", "http://evil.example.com/callback"],
    ["space", "https://exa mple.com/callback"],
    ["control", "https://example.com/ca\nllback"],
    ["2049 characters", tooLong],
    ["number", 42],
    ["array", ["https://example.com/"]],
  ];

  for (const [name, redirectUri] of invalidRedirects) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest({ code: "oauth-code", redirect_uri: redirectUri }),
      environment(),
    );
    assert.equal(response.status, 400, name);
    assertNoStore(response);
    assertCors(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "invalid_redirect_uri",
        error_description:
          "redirect_uri must be an absolute http(s) URL of at most 2048 characters without userinfo, fragment, spaces or control characters.",
      },
      name,
    );
    assert.equal(fetchMock.calls.length, 0, name);
  }
});

test("POST /exchange accepts loopback http and https console redirect_uris", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_redirect_token" }),
  );
  t.after(() => fetchMock.restore());

  const accepted = [
    "http://localhost:8787/callback",
    "http://127.0.0.1:8787/",
    "http://[::1]:8787/",
    FAH_CONSOLE_CALLBACK_URL,
    "https://free-autonomy-harness.github.io/fah-console/?code=1&state=x",
    "https://example.com/callback?query=ok",
    // Exactly the 2048-character limit is still accepted.
    `https://example.com/${"a".repeat(2048 - "https://example.com/".length)}`,
  ];

  for (const redirectUri of accepted) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest({ code: "oauth-code", redirect_uri: redirectUri }),
      environment(),
    );
    assert.equal(response.status, 200, redirectUri);
    const body = new URLSearchParams(fetchMock.calls[0].options.body);
    assert.equal(body.get("redirect_uri"), redirectUri);
  }
});

test("POST /exchange rejects duplicate form parameters", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const cases = [
    [
      "duplicate code",
      `code=first&code=second&redirect_uri=${encodeURIComponent(FAH_CONSOLE_CALLBACK_URL)}`,
      "code",
    ],
    [
      "duplicate redirect_uri",
      `code=abc&redirect_uri=${encodeURIComponent(FAH_CONSOLE_CALLBACK_URL)}&redirect_uri=${encodeURIComponent(FAH_CONSOLE_CALLBACK_URL)}`,
      "redirect_uri",
    ],
  ];

  for (const [name, body, duplicate] of cases) {
    const response = await worker.fetch(
      formExchangeRequest(body),
      environment(),
    );
    assert.equal(response.status, 400, name);
    assertNoStore(response);
    assertCors(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "duplicate_parameter",
        error_description: `Duplicate parameter: ${duplicate}.`,
      },
      name,
    );
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("POST /exchange rejects JSON bodies that are not objects", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const cases = [
    ["array", "[]"],
    ["array with fields", '["code","redirect_uri"]'],
    ["string", '"code=abc"'],
    ["number", "42"],
    ["boolean", "true"],
    ["null", "null"],
  ];

  for (const [name, body] of cases) {
    const response = await worker.fetch(
      exchangeRequest(body),
      environment(),
    );
    assert.equal(response.status, 400, name);
    assertNoStore(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "invalid_request_body",
        error_description: "Request body must be a JSON object.",
      },
      name,
    );
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("POST /exchange rejects a bad GitHub authorization code", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "expired-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange fails closed when client credentials are missing", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  for (const overrides of [
    { GITHUB_CLIENT_SECRET: undefined },
    { GITHUB_CLIENT_ID: undefined },
    { GITHUB_CLIENT_ID: "" },
  ]) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest({
        code: "oauth-code",
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      }),
      environment(overrides),
    );

    assert.equal(response.status, 500, JSON.stringify(overrides));
    assert.deepEqual(await response.json(), {
      error: "server_misconfigured",
      error_description: "Server is not configured.",
    });
    assertNoStore(response);
    assert.equal(fetchMock.calls.length, 0);
  }
});

test("POST /exchange requires an exact allowed Origin", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
  };

  const missing = await worker.fetch(
    exchangeRequest(validBody, null),
    environment(),
  );
  await assertTokenError(missing, 403, "origin_required");
  assertNoCors(missing);

  const cases = [
    ["literal null", "null"],
    ["foreign origin", "https://attacker.example.com"],
    ["trailing slash", `${ALLOWED_ORIGIN}/`],
    ["path", `${ALLOWED_ORIGIN}/path`],
    ["case mismatch", ALLOWED_ORIGIN.toUpperCase()],
    ["two origins", `${ALLOWED_ORIGIN}, https://attacker.example.com`],
  ];
  for (const [name, origin] of cases) {
    const response = await worker.fetch(
      exchangeRequest(validBody, origin),
      environment(),
    );
    await assertTokenError(response, 403, "origin_not_allowed");
    assertNoCors(response);
    assert.equal(fetchMock.calls.length, 0, name);
  }

  // OPTIONS follows the same Origin rules.
  const optionsMissing = await worker.fetch(
    new Request("https://worker.test/exchange", { method: "OPTIONS" }),
    environment(),
  );
  await assertTokenError(optionsMissing, 403, "origin_required");

  const optionsForeign = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: "https://attacker.example.com" },
    }),
    environment(),
  );
  await assertTokenError(optionsForeign, 403, "origin_not_allowed");
});

test("an invalid ALLOWED_ORIGIN is a 500 server_misconfigured", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
  };
  const invalidOrigins = [
    ["missing", undefined],
    ["empty", ""],
    ["wildcard", "*"],
    ["trailing slash", `${ALLOWED_ORIGIN}/`],
    ["path", `${ALLOWED_ORIGIN}/fah-console/`],
    ["http non-localhost", "http://app.example.com"],
    ["literal null", "null"],
    ["two origins", `${ALLOWED_ORIGIN},https://other.example.com`],
    ["credentials", "https://user:pass@app.example.com"],
    ["query", `${ALLOWED_ORIGIN}?x=1`],
    ["fragment", `${ALLOWED_ORIGIN}#frag`],
    ["non-http scheme", "ws://app.example.com"],
    ["not a url", "app.example.com"],
  ];

  for (const [name, value] of invalidOrigins) {
    const response = await worker.fetch(
      exchangeRequest(validBody, ALLOWED_ORIGIN),
      environment({ ALLOWED_ORIGIN: value }),
    );
    assert.equal(response.status, 500, name);
    assertNoStore(response);
    assertNoCors(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "server_misconfigured",
        error_description: "Server is not configured.",
      },
      name,
    );
  }

  // Preflight fails closed on a broken configuration too.
  const options = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment({ ALLOWED_ORIGIN: `${ALLOWED_ORIGIN}/` }),
  );
  await assertTokenError(options, 500, "server_misconfigured");
  assert.equal(fetchMock.calls.length, 0);
});

test("a localhost http ALLOWED_ORIGIN is accepted for local development", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({ access_token: "gho_local_dev_token" }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest(
      { code: "local-code", redirect_uri: "http://localhost:5173/callback" },
      LOCAL_DEV_ORIGIN,
    ),
    environment({ ALLOWED_ORIGIN: LOCAL_DEV_ORIGIN }),
  );
  assert.equal(response.status, 200);
  assertCors(response, LOCAL_DEV_ORIGIN);

  const preflight = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: LOCAL_DEV_ORIGIN },
    }),
    environment({ ALLOWED_ORIGIN: LOCAL_DEV_ORIGIN }),
  );
  assert.equal(preflight.status, 204);
  assertCors(preflight, LOCAL_DEV_ORIGIN);
});

test("GET /health stays 200 when ALLOWED_ORIGIN is invalid", async () => {
  const response = await worker.fetch(
    new Request("https://worker.test/health"),
    environment({ ALLOWED_ORIGIN: `${ALLOWED_ORIGIN}/` }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("CORS preflight allows only the exact configured origin", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const allowed = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment(),
  );

  assert.equal(allowed.status, 204);
  assertNoStore(allowed);
  assertCors(allowed);

  const rejected = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: { Origin: "https://attacker.example.com" },
    }),
    environment(),
  );

  assert.equal(rejected.status, 403);
  assertNoCors(rejected);
  assert.deepEqual(await rejected.json(), {
    error: "origin_not_allowed",
    error_description: "Origin is not allowed.",
  });
  assertNoStore(rejected);

  const postFromRejectedOrigin = await worker.fetch(
    exchangeRequest(
      {
        code: "oauth-code",
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      },
      "https://attacker.example.com",
    ),
    environment(),
  );

  assert.equal(postFromRejectedOrigin.status, 403);
  assertNoCors(postFromRejectedOrigin);
  assert.equal(fetchMock.calls.length, 0);
});

test("GET /health does not call GitHub", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    new Request("https://worker.test/health"),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
  assert.equal(fetchMock.calls.length, 0);
});

test("the Worker never logs codes, tokens or secrets", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({
      access_token: "gho_token_that_must_never_be_logged",
      token_type: "bearer",
    }),
  );
  t.after(() => fetchMock.restore());

  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const logged = [];
  for (const level of Object.keys(originalConsole)) {
    console[level] = (...args) => logged.push(args);
  }
  t.after(() => {
    for (const [level, original] of Object.entries(originalConsole)) {
      console[level] = original;
    }
  });

  const secretCode = "oauth-code-that-must-never-be-logged";
  const success = await worker.fetch(
    exchangeRequest({
      code: secretCode,
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );
  const successText = await success.text();
  assert.equal(success.status, 200);
  assert.equal(successText.includes(CLIENT_SECRET), false);
  assert.equal(successText.includes(secretCode), false);
  assert.equal(
    successText.includes("gho_token_that_must_never_be_logged"),
    true,
    "the token itself is returned to the caller",
  );

  await worker.fetch(
    exchangeRequest(
      { code: "bad code", redirect_uri: FAH_CONSOLE_CALLBACK_URL },
      ALLOWED_ORIGIN,
    ),
    environment(),
  );
  await worker.fetch(
    exchangeRequest({
      code: "oauth-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment({ GITHUB_CLIENT_SECRET: undefined }),
  );

  const loggedText = JSON.stringify(logged);
  assert.equal(loggedText.includes(CLIENT_SECRET), false);
  assert.equal(loggedText.includes(secretCode), false);
  assert.equal(
    loggedText.includes("gho_token_that_must_never_be_logged"),
    false,
  );
  assert.deepEqual(logged, []);
});

test("POST /token and trailing-slash variants alias /exchange", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({
      access_token: "gho_alias_token",
      token_type: "bearer",
      scope: "read:user",
    }),
  );
  t.after(() => fetchMock.restore());

  for (const path of ["/token", "/token/", "/exchange/", "/exchange"]) {
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest(
        {
          code: "alias-code",
          redirect_uri: FAH_CONSOLE_CALLBACK_URL,
        },
        ALLOWED_ORIGIN,
        path,
      ),
      environment(),
    );

    assert.equal(response.status, 200, path);
    assert.deepEqual(
      await response.json(),
      {
        access_token: "gho_alias_token",
        token_type: "bearer",
        scope: "read:user",
      },
      path,
    );
    assertNoStore(response);
    assertCors(response);
    assert.equal(fetchMock.calls.length, 1, path);
    const body = new URLSearchParams(fetchMock.calls[0].options.body);
    assert.equal(body.get("code"), "alias-code", path);
  }
});

test("POST /token accepts form-encoded code and redirect_uri (alias)", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_token_form_token" }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    formExchangeRequest(
      {
        code: "token-form-code",
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      },
      ALLOWED_ORIGIN,
      "/token/",
    ),
    environment(),
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    access_token: "gho_token_form_token",
  });
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
  const body = new URLSearchParams(fetchMock.calls[0].options.body);
  assert.equal(body.get("code"), "token-form-code");
});

test("OPTIONS preflight works on the /token alias and trailing slash", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  for (const path of ["/token", "/token/", "/exchange/"]) {
    const response = await worker.fetch(
      new Request(`https://worker.test${path}`, {
        method: "OPTIONS",
        headers: { Origin: ALLOWED_ORIGIN },
      }),
      environment(),
    );

    assert.equal(response.status, 204, path);
    assertNoStore(response);
    assertCors(response);
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("unknown routes return 404 with CORS only for the allowed origin", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const allowed = await worker.fetch(
    new Request("https://worker.test/unknown", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment(),
  );
  assert.equal(allowed.status, 404);
  assert.deepEqual(await allowed.json(), {
    error: "not_found",
    error_description: "Not found.",
  });
  assertCors(allowed);

  const rejected = await worker.fetch(
    new Request("https://worker.test/unknown", {
      method: "POST",
      headers: { Origin: "https://attacker.example.com" },
    }),
    environment(),
  );
  assert.equal(rejected.status, 404);
  assertNoCors(rejected);
  assert.deepEqual(await rejected.json(), {
    error: "not_found",
    error_description: "Not found.",
  });

  const noOrigin = await worker.fetch(
    new Request("https://worker.test/tokn"),
    environment(),
  );
  assert.equal(noOrigin.status, 404);
  assertNoCors(noOrigin);

  // Routing comes before configuration: an unknown path is still a 404
  // when ALLOWED_ORIGIN is invalid.
  const badConfig = await worker.fetch(
    new Request("https://worker.test/unknown", {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment({ ALLOWED_ORIGIN: `${ALLOWED_ORIGIN}/` }),
  );
  assert.equal(badConfig.status, 404);
  assertNoCors(badConfig);
  assert.equal(fetchMock.calls.length, 0);
});

test("GET /healthz aliases GET /health", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  for (const path of ["/health", "/healthz"]) {
    const response = await worker.fetch(
      new Request(`https://worker.test${path}`),
      environment(),
    );
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), { status: "ok" }, path);
  }

  const wrongMethod = await worker.fetch(
    new Request("https://worker.test/healthz", { method: "POST" }),
    environment(),
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "GET");
  assert.deepEqual(await wrongMethod.json(), {
    error: "method_not_allowed",
    error_description: "Method not allowed.",
  });
  assert.equal(fetchMock.calls.length, 0);
});

test("GitHub error and error_description are passed through on /token", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({
      error: "bad_verification_code",
      error_description: "The code passed is incorrect or expired.",
      error_uri: "https://docs.github.com/example",
    }),
  );
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest(
      {
        code: "expired-code",
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      },
      ALLOWED_ORIGIN,
      "/token",
    ),
    environment(),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "bad_verification_code",
    error_description: "The code passed is incorrect or expired.",
  });
  assertNoStore(response);
  assertCors(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("a GitHub error without error_description gets our own description", async (t) => {
  const fetchMock = mockFetch(() => jsonResponse({ error: "access_denied" }));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    exchangeRequest({
      code: "denied-code",
      redirect_uri: FAH_CONSOLE_CALLBACK_URL,
    }),
    environment(),
  );

  assert.equal(response.status, 400);
  const body = await response.json();
  assert.deepEqual(body, {
    error: "access_denied",
    error_description: "GitHub OAuth exchange failed.",
  });
  assertErrorDescription(body);
  assertNoStore(response);
  assert.equal(fetchMock.calls.length, 1);
});

test("an empty or non-string access_token from GitHub is a 502", async (t) => {
  let upstreamPayload;
  const fetchMock = mockFetch(() => jsonResponse(upstreamPayload));
  t.after(() => fetchMock.restore());

  const payloads = [
    ["empty string token", { access_token: "" }],
    ["whitespace token", { access_token: "   " }],
    ["missing token", {}],
    ["null token", { access_token: null }],
    ["numeric token", { access_token: 42 }],
  ];

  for (const [name, payload] of payloads) {
    upstreamPayload = payload;
    fetchMock.calls.length = 0;
    const response = await worker.fetch(
      exchangeRequest(
        {
          code: "oauth-code",
          redirect_uri: FAH_CONSOLE_CALLBACK_URL,
        },
        ALLOWED_ORIGIN,
        "/token",
      ),
      environment(),
    );

    assert.equal(response.status, 502, name);
    assert.deepEqual(
      await response.json(),
      {
        error: "github_invalid_response",
        error_description: "GitHub returned an invalid response.",
      },
      name,
    );
    assertNoStore(response);
    assert.equal(fetchMock.calls.length, 1, name);
  }
});

test("token endpoint success and own errors carry no-store and error_description", async (t) => {
  let handler = () => jsonResponse({ access_token: "gho_no_store_token" });
  const fetchMock = mockFetch(() => handler());
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
  };

  // Success.
  let response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 200);
  assertNoStore(response);
  assert.deepEqual(await response.json(), {
    access_token: "gho_no_store_token",
  });

  // Invalid JSON (own error).
  response = await worker.fetch(
    exchangeRequest("{not json", ALLOWED_ORIGIN, "/token/"),
    environment(),
  );
  assert.equal(response.status, 400);
  assertNoStore(response);
  let body = await response.json();
  assert.equal(body.error, "invalid_json");
  assertErrorDescription(body);

  // Missing fields (own error).
  response = await worker.fetch(
    exchangeRequest({}, ALLOWED_ORIGIN, "/exchange/"),
    environment(),
  );
  assert.equal(response.status, 400);
  assertNoStore(response);
  body = await response.json();
  assert.equal(body.error, "code_and_redirect_uri_required");
  assertErrorDescription(body);

  // Disallowed origin (own error).
  response = await worker.fetch(
    exchangeRequest(validBody, "https://attacker.example.com", "/token"),
    environment(),
  );
  assert.equal(response.status, 403);
  assertNoStore(response);
  body = await response.json();
  assert.equal(body.error, "origin_not_allowed");
  assertErrorDescription(body);

  // Misconfigured server (own error).
  response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment({ GITHUB_CLIENT_SECRET: undefined }),
  );
  assert.equal(response.status, 500);
  assertNoStore(response);
  body = await response.json();
  assert.equal(body.error, "server_misconfigured");
  assertErrorDescription(body);

  // GitHub unavailable (own error).
  handler = () => {
    throw new Error("upstream down");
  };
  response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 502);
  assertNoStore(response);
  body = await response.json();
  assert.deepEqual(body, {
    error: "github_unavailable",
    error_description: "GitHub is unavailable.",
  });
});

test("a failed GitHub response still passes through its error fields as 502", async (t) => {
  let handler = () =>
    jsonResponse(
      {
        error: "server_error",
        error_description: "GitHub had a problem.",
      },
      500,
    );
  const fetchMock = mockFetch(() => handler());
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
  };

  let response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "server_error",
    error_description: "GitHub had a problem.",
  });
  assertNoStore(response);

  handler = () => jsonResponse({}, 500);
  response = await worker.fetch(
    exchangeRequest(validBody, ALLOWED_ORIGIN, "/token"),
    environment(),
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "github_upstream_error",
    error_description: "GitHub returned an unexpected error.",
  });
  assertNoStore(response);
});

test("non-POST methods on the /token alias are 405 with CORS and no-store", async (t) => {
  const fetchMock = mockFetch(jsonResponse({}));
  t.after(() => fetchMock.restore());

  const response = await worker.fetch(
    new Request("https://worker.test/token/", {
      method: "GET",
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment(),
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST, OPTIONS");
  assertCors(response);
  assertNoStore(response);
  assert.deepEqual(await response.json(), {
    error: "method_not_allowed",
    error_description: "Method not allowed.",
  });
  assert.equal(fetchMock.calls.length, 0);

  // Method routing comes before configuration and Origin checks.
  const badConfig = await worker.fetch(
    new Request("https://worker.test/token/", {
      method: "GET",
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    environment({ ALLOWED_ORIGIN: `${ALLOWED_ORIGIN}/` }),
  );
  assert.equal(badConfig.status, 405);
  assertNoCors(badConfig);
  assertNoStore(badConfig);
});

test("POST /exchange rejects oversized bodies from Content-Length", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_size_token" }),
  );
  t.after(() => fetchMock.restore());

  const oversized = jsonBodyOfSize(8193);
  const response = await worker.fetch(
    exchangeRequest(oversized),
    environment(),
  );
  assert.equal(response.status, 413);
  assertNoStore(response);
  assertCors(response);
  assert.deepEqual(await response.json(), {
    error: "payload_too_large",
    error_description: "Request body must not exceed 8192 bytes.",
  });
  assert.equal(fetchMock.calls.length, 0);

  // Exactly 8192 bytes is allowed.
  const boundary = jsonBodyOfSize(8192);
  assert.equal(Buffer.byteLength(boundary), 8192);
  const allowed = await worker.fetch(
    exchangeRequest(boundary),
    environment(),
  );
  assert.equal(allowed.status, 200);
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange enforces the body limit while streaming", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_stream_token" }),
  );
  t.after(() => fetchMock.restore());

  // No Content-Length at all: the running total must reject 8193 bytes.
  const oversized = await worker.fetch(
    streamRequest(splitBytes(jsonBodyOfSize(8193), 1024)),
    environment(),
  );
  assert.equal(oversized.status, 413);
  assertNoStore(oversized);
  assertCors(oversized);
  assert.deepEqual(await oversized.json(), {
    error: "payload_too_large",
    error_description: "Request body must not exceed 8192 bytes.",
  });
  assert.equal(fetchMock.calls.length, 0);

  // Exactly 8192 bytes streams through.
  const boundary = jsonBodyOfSize(8192);
  const allowed = await worker.fetch(
    streamRequest(splitBytes(boundary, 1000)),
    environment(),
  );
  assert.equal(allowed.status, 200);
  assert.equal(fetchMock.calls.length, 1);

  // A Content-Length below the real size does not bypass the running total.
  const lying = await worker.fetch(
    streamRequest(splitBytes(jsonBodyOfSize(8193), 1024), {
      headers: { "Content-Length": "10" },
    }),
    environment(),
  );
  assert.equal(lying.status, 413);
  assert.deepEqual(await lying.json(), {
    error: "payload_too_large",
    error_description: "Request body must not exceed 8192 bytes.",
  });
  assert.equal(fetchMock.calls.length, 1);
});

test("POST /exchange rejects an invalid Content-Length", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  for (const value of ["abc", "-1", "1.5", "8192abc"]) {
    const response = await worker.fetch(
      new Request("https://worker.test/exchange", {
        method: "POST",
        headers: {
          Origin: ALLOWED_ORIGIN,
          "Content-Type": "application/json",
          "Content-Length": value,
        },
        body: "{}",
      }),
      environment(),
    );
    assert.equal(response.status, 400, value);
    assertNoStore(response);
    assert.deepEqual(
      await response.json(),
      {
        error: "invalid_content_length",
        error_description: "Content-Length must be a non-negative integer.",
      },
      value,
    );
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("error responses from an allowed origin keep CORS headers", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const validBody = {
    code: "oauth-code",
    redirect_uri: FAH_CONSOLE_CALLBACK_URL,
  };
  const cases = [
    ["415", exchangeRequest(validBody, ALLOWED_ORIGIN, "/exchange", "text/plain")],
    ["413 from Content-Length", exchangeRequest(jsonBodyOfSize(8193))],
    ["413 from stream", streamRequest(splitBytes(jsonBodyOfSize(8193), 1024))],
    ["400 invalid JSON", exchangeRequest("{not json")],
    ["400 invalid code", exchangeRequest({ code: "bad code", redirect_uri: FAH_CONSOLE_CALLBACK_URL })],
    ["400 invalid redirect_uri", exchangeRequest({ code: "abc", redirect_uri: "/relative" })],
    [
      "400 duplicate parameter",
      formExchangeRequest(
        `code=a&code=b&redirect_uri=${encodeURIComponent(FAH_CONSOLE_CALLBACK_URL)}`,
      ),
    ],
  ];

  for (const [name, request] of cases) {
    const response = await worker.fetch(request, environment());
    assert.notEqual(response.status, 200, name);
    assertCors(response, ALLOWED_ORIGIN);
    assertNoStore(response);
  }
});

test("rate limit T1-T3: missing, throwing, and non-denying bindings fail open", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const missingFields = {
    error: "code_and_redirect_uri_required",
    error_description: "code and redirect_uri are required.",
  };

  // T1: no RATE_LIMITER binding at all -> the request proceeds (400, not 429/500).
  let response = await worker.fetch(rateLimitRequest(), environment());
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), missingFields);

  // A binding without a limit() function also fails open.
  response = await worker.fetch(
    rateLimitRequest(),
    environment({ RATE_LIMITER: {} }),
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), missingFields);

  // T2: the binding throws -> fail-open, after exactly one attempted call.
  const throwing = rateLimiter(null, { throws: true });
  response = await worker.fetch(
    rateLimitRequest(),
    rateLimitedEnvironment(throwing.binding),
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), missingFields);
  assert.deepEqual(throwing.calls, [{ key: "v4:203.0.113.7" }]);

  // T3: only an explicit { success: false } blocks.
  for (const result of [undefined, { success: "no" }, { success: true }]) {
    const limiter = rateLimiter(result);
    response = await worker.fetch(
      rateLimitRequest(),
      rateLimitedEnvironment(limiter.binding),
    );
    assert.equal(response.status, 400, JSON.stringify(result));
    assert.deepEqual(await response.json(), missingFields);
    assert.deepEqual(limiter.calls, [{ key: "v4:203.0.113.7" }]);
  }

  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T4: a denying limiter rejects before the body or Content-Type is read", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const denying = rateLimiter({ success: false });
  let pulls = 0;
  // One chunk is buffered up front, so pull() only fires if something
  // actually reads the body (Node's Request construction alone must not).
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{}"));
    },
    pull() {
      pulls += 1;
      throw new Error("body must not be read");
    },
  });
  // No Content-Type at all: a 429 here proves the limiter runs before both
  // the media-type check and any body read.
  const streamed = new Request("https://worker.test/exchange", {
    method: "POST",
    headers: { Origin: ALLOWED_ORIGIN, "cf-connecting-ip": "203.0.113.7" },
    body: stream,
    duplex: "half",
  });

  const response = await worker.fetch(
    streamed,
    rateLimitedEnvironment(denying.binding),
  );
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), RATE_LIMITED_BODY);
  assert.equal(pulls, 0);
  assert.deepEqual(denying.calls, [{ key: "v4:203.0.113.7" }]);
  assert.equal(fetchMock.calls.length, 0);

  // An allowing limiter lets the request reach the Content-Type check (415),
  // having consumed exactly one unit of quota.
  const allowing = rateLimiter({ success: true });
  const unsupported = await worker.fetch(
    rateLimitRequest({ contentType: "text/plain" }),
    rateLimitedEnvironment(allowing.binding),
  );
  assert.equal(unsupported.status, 415);
  assert.deepEqual(allowing.calls, [{ key: "v4:203.0.113.7" }]);
  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T5/T9: a foreign Origin is 403 and never reaches the limiter", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  for (const result of [{ success: true }, { success: false }]) {
    const limiter = rateLimiter(result);
    const response = await worker.fetch(
      rateLimitRequest({ origin: "https://attacker.example.com" }),
      rateLimitedEnvironment(limiter.binding),
    );
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      error: "origin_not_allowed",
      error_description: "Origin is not allowed.",
    });
    assertNoStore(response);
    assertNoCors(response);
    assert.equal(response.headers.get("Retry-After"), null);
    assert.deepEqual(limiter.calls, []);
  }

  // A broken ALLOWED_ORIGIN still fails closed (500) before the limiter.
  const denying = rateLimiter({ success: false });
  const misconfigured = await worker.fetch(
    rateLimitRequest(),
    rateLimitedEnvironment(denying.binding, { ALLOWED_ORIGIN: "*" }),
  );
  assert.equal(misconfigured.status, 500);
  assert.deepEqual(denying.calls, []);

  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T6/T22: an allowing limiter is called exactly once, before credentials", async (t) => {
  const fetchMock = mockFetch(() =>
    jsonResponse({ access_token: "gho_rate_limit_token" }),
  );
  t.after(() => fetchMock.restore());

  const limiter = rateLimiter({ success: true });
  const response = await worker.fetch(
    rateLimitRequest({
      body: JSON.stringify({
        code: "oauth-code",
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      }),
    }),
    rateLimitedEnvironment(limiter.binding),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(limiter.calls, [{ key: "v4:203.0.113.7" }]);
  assert.equal(fetchMock.calls.length, 1);

  // The limiter runs before the GitHub-credentials check: an allowing
  // limiter with a missing secret still ends at 500, with one call made,
  // and a denying limiter answers 429 instead of 500.
  const allowing = rateLimiter({ success: true });
  const noSecret = await worker.fetch(
    rateLimitRequest(),
    rateLimitedEnvironment(allowing.binding, {
      GITHUB_CLIENT_SECRET: undefined,
    }),
  );
  assert.equal(noSecret.status, 500);
  assert.deepEqual(allowing.calls, [{ key: "v4:203.0.113.7" }]);

  const denying = rateLimiter({ success: false });
  const deniedFirst = await worker.fetch(
    rateLimitRequest(),
    rateLimitedEnvironment(denying.binding, {
      GITHUB_CLIENT_SECRET: undefined,
    }),
  );
  assert.equal(deniedFirst.status, 429);
  assert.deepEqual(denying.calls, [{ key: "v4:203.0.113.7" }]);
  assert.equal(fetchMock.calls.length, 1);
});

test("rate limit T7: denying with the exact Origin returns the exact 429 contract", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const denying = rateLimiter({ success: false });
  const response = await worker.fetch(
    rateLimitRequest(),
    rateLimitedEnvironment(denying.binding),
  );

  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), RATE_LIMITED_BODY);
  assert.deepEqual(Object.fromEntries(response.headers), {
    "access-control-allow-origin": ALLOWED_ORIGIN,
    "access-control-expose-headers": "Retry-After",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "retry-after": "60",
    vary: "Origin",
  });
  assert.deepEqual(denying.calls, [{ key: "v4:203.0.113.7" }]);
  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T8: denying without Origin returns 429 without CORS; allowing keeps origin_required", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const denying = rateLimiter({ success: false });
  const denied = await worker.fetch(
    rateLimitRequest({ origin: null }),
    rateLimitedEnvironment(denying.binding),
  );
  assert.equal(denied.status, 429);
  assert.deepEqual(await denied.json(), RATE_LIMITED_BODY);
  assert.deepEqual(Object.fromEntries(denied.headers), {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "retry-after": "60",
    vary: "Origin",
  });
  assert.deepEqual(denying.calls, [{ key: "v4:203.0.113.7" }]);

  // Not rate limited: the PR A missing-Origin rejection still applies,
  // after exactly one limiter call and with no CORS headers.
  const allowing = rateLimiter({ success: true });
  const allowed = await worker.fetch(
    rateLimitRequest({ origin: null }),
    rateLimitedEnvironment(allowing.binding),
  );
  assert.equal(allowed.status, 403);
  assert.deepEqual(await allowed.json(), {
    error: "origin_required",
    error_description: "Origin header is required.",
  });
  assertNoCors(allowed);
  assert.equal(allowed.headers.get("Retry-After"), null);
  assert.deepEqual(allowing.calls, [{ key: "v4:203.0.113.7" }]);

  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T10-T13: non-POST token routes, health, and unknown paths are not limited", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const denying = rateLimiter({ success: false });
  const env = rateLimitedEnvironment(denying.binding);
  const ipHeaders = {
    Origin: ALLOWED_ORIGIN,
    "cf-connecting-ip": "203.0.113.7",
  };

  // T10: GET on a token path -> 405.
  const method = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "GET",
      headers: ipHeaders,
    }),
    env,
  );
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("Allow"), "POST, OPTIONS");

  // T11: OPTIONS preflight -> 204.
  const preflight = await worker.fetch(
    new Request("https://worker.test/exchange", {
      method: "OPTIONS",
      headers: ipHeaders,
    }),
    env,
  );
  assert.equal(preflight.status, 204);

  // T12: health endpoints -> 200.
  for (const path of ["/health", "/healthz"]) {
    const health = await worker.fetch(
      new Request(`https://worker.test${path}`, {
        headers: { "cf-connecting-ip": "203.0.113.7" },
      }),
      env,
    );
    assert.equal(health.status, 200, path);
  }

  // T13: unknown path -> 404.
  const unknown = await worker.fetch(
    rateLimitRequest({ path: "/nope" }),
    env,
  );
  assert.equal(unknown.status, 404);

  assert.deepEqual(denying.calls, []);
  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T14: strict IPv6/IPv4 parsing and /64 bucket keys", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  // [cf-connecting-ip, expected limiter key]. A null key means the value
  // is missing/unparseable: the limiter must not be called at all and the
  // request proceeds fail-open (see T15/T16).
  const cases = [
    ["203.0.113.7", "v4:203.0.113.7"],
    ["203.0.113.007", null],
    ["2001:DB8:0:1:aaaa:bbbb:cccc:dddd", "v6:2001:db8:0:1/64"],
    ["2001:db8:0:1::1", "v6:2001:db8:0:1/64"],
    ["2001:0db8:0000:0001::", "v6:2001:db8:0:1/64"],
    ["2001:db8::1", "v6:2001:db8:0:0/64"],
    ["::1", "v6:0:0:0:0/64"],
    ["::", "v6:0:0:0:0/64"],
    ["::192.0.2.1", "v6:0:0:0:0/64"],
    ["::ffff:192.0.2.1", "v6:0:0:0:0/64"],
    ["::ffff:0:192.0.2.1", "v6:0:0:0:0/64"],
    ["fe80::1%eth0", "v6:fe80:0:0:0/64"],
    ["fe80::1%eth1", "v6:fe80:0:0:0/64"],
    ["[2001:db8::1]", "v6:2001:db8:0:0/64"],
    ["[2001:db8::1", null],
    ["2001:db8::1]", null],
    ["2001:db8::1::2", null],
    ["2001:db8:::1", null],
    [":::", null],
    ["1:2:3:4:5:6:7", null],
    ["1:2:3:4:5:6:7:8:9", null],
    ["1:2:3:4:5:6:192.0.2.1", "v6:1:2:3:4/64"],
    ["1:2:3:4:5:6:192.0.2.1:7", null],
    ["192.0.2.1::", null],
    ["2001:db8::g", null],
    ["[]", null],
    ["not-an-ip", null],
    ["", null],
    [null, null],
  ];

  for (const [ip, expectedKey] of cases) {
    const allowing = rateLimiter({ success: true });
    const response = await worker.fetch(
      rateLimitRequest({ ip }),
      rateLimitedEnvironment(allowing.binding),
    );
    assert.equal(response.status, 400, String(ip));
    assert.deepEqual(
      allowing.calls,
      expectedKey === null ? [] : [{ key: expectedKey }],
      String(ip),
    );
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T15/T16: invalid or missing IPs fail open without calling the limiter", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const missingFields = {
    error: "code_and_redirect_uri_required",
    error_description: "code and redirect_uri are required.",
  };

  // Allowing limiter: with no usable key the limiter is never called and
  // the request proceeds to normal validation (400 here, not 429).
  for (const ip of ["203.0.113.007", "garbage", null]) {
    const allowing = rateLimiter({ success: true });
    const response = await worker.fetch(
      rateLimitRequest({ ip }),
      rateLimitedEnvironment(allowing.binding),
    );
    assert.equal(response.status, 400, String(ip));
    assert.deepEqual(await response.json(), missingFields, String(ip));
    assert.deepEqual(allowing.calls, [], String(ip));
  }

  // Denying limiter: a missing/unparseable cf-connecting-ip has no key, so
  // the limiter is not called and the request still passes through (400).
  for (const ip of ["203.0.113.007", "garbage", null]) {
    const denying = rateLimiter({ success: false });
    const response = await worker.fetch(
      rateLimitRequest({ ip }),
      rateLimitedEnvironment(denying.binding),
    );
    assert.equal(response.status, 400, String(ip));
    assert.deepEqual(await response.json(), missingFields, String(ip));
    assert.deepEqual(denying.calls, [], String(ip));
  }

  // With no binding at all the limiter likewise stays fail-open (T1).
  const noBinding = await worker.fetch(
    rateLimitRequest({ ip: null }),
    environment(),
  );
  assert.equal(noBinding.status, 400);

  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T17-T19: zone ids, case/leading zeros, and mapped forms share a key", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const groups = [
    {
      expected: "v6:fe80:0:0:0/64",
      ips: ["fe80::1%eth0", "fe80::1%eth1", "fe80::1"],
    },
    {
      expected: "v6:2001:db8:0:1/64",
      ips: [
        "2001:DB8:0:1:aaaa:bbbb:cccc:dddd",
        "2001:0db8:0000:0001::",
        "2001:db8:0:1::1",
      ],
    },
    {
      expected: "v6:0:0:0:0/64",
      ips: ["::ffff:0:192.0.2.1", "::192.0.2.1", "::ffff:192.0.2.1"],
    },
  ];

  for (const { expected, ips } of groups) {
    for (const ip of ips) {
      const allowing = rateLimiter({ success: true });
      const response = await worker.fetch(
        rateLimitRequest({ ip }),
        rateLimitedEnvironment(allowing.binding),
      );
      assert.equal(response.status, 400, ip);
      assert.deepEqual(allowing.calls, [{ key: expected }], ip);
    }
  }
  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T20: the 429 response and logs contain no IP, key, code, token, or secret", async (t) => {
  const fetchMock = mockFetch(
    jsonResponse({ access_token: "gho_token_that_must_never_appear" }),
  );
  t.after(() => fetchMock.restore());

  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const logged = [];
  for (const level of Object.keys(originalConsole)) {
    console[level] = (...args) => logged.push(args);
  }
  t.after(() => {
    for (const [level, original] of Object.entries(originalConsole)) {
      console[level] = original;
    }
  });

  const secretCode = "oauth-code-that-must-never-be-logged";
  const denying = rateLimiter({ success: false });
  const response = await worker.fetch(
    rateLimitRequest({
      ip: "203.0.113.7",
      body: JSON.stringify({
        code: secretCode,
        redirect_uri: FAH_CONSOLE_CALLBACK_URL,
      }),
    }),
    rateLimitedEnvironment(denying.binding),
  );

  assert.equal(response.status, 429);
  const text = await response.text();
  const headerText = JSON.stringify(Object.fromEntries(response.headers));
  const loggedText = JSON.stringify(logged);
  for (const needle of [
    "203.0.113.7",
    "v4:203.0.113.7",
    secretCode,
    CLIENT_SECRET,
    "gho_token_that_must_never_appear",
  ]) {
    assert.equal(text.includes(needle), false, needle);
    assert.equal(headerText.includes(needle), false, needle);
    assert.equal(loggedText.includes(needle), false, needle);
  }
  assert.deepEqual(logged, []);
  assert.equal(fetchMock.calls.length, 0);
});

test("rate limit T21: the limit applies on every token-path alias", async (t) => {
  const fetchMock = mockFetch(jsonResponse({ access_token: "unexpected" }));
  t.after(() => fetchMock.restore());

  const denying = rateLimiter({ success: false });
  for (const path of ["/exchange", "/exchange/", "/token", "/token/"]) {
    denying.calls.length = 0;
    const response = await worker.fetch(
      rateLimitRequest({ path }),
      rateLimitedEnvironment(denying.binding),
    );
    assert.equal(response.status, 429, path);
    assert.deepEqual(await response.json(), RATE_LIMITED_BODY);
    assert.deepEqual(denying.calls, [{ key: "v4:203.0.113.7" }], path);
  }
  assert.equal(fetchMock.calls.length, 0);
});
