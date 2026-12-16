import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const toml = readFileSync(new URL("wrangler.toml", root), "utf8");

// Full-line comments may mention secret names as guidance ("never put ...");
// they are not configuration, so strip them before matching assignments.
const activeLines = toml
  .split(/\r?\n/)
  .filter((line) => !line.trimStart().startsWith("#"));
const active = activeLines.join("\n");

function quotedValue(key) {
  const match = active.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m"));
  assert.ok(match, `wrangler.toml must set ${key}`);
  return match[1];
}

// The production browser origin of the fah-console Pages deployment. The
// OAuth redirect_uri is https://free-autonomy-harness.github.io/fah-console/,
// but ALLOWED_ORIGIN stores only the origin, without the path.
const PRODUCTION_ORIGIN = "https://free-autonomy-harness.github.io";
const PLACEHOLDER_ORIGIN = "https://app.example.com";

// Exactly one https origin: no wildcard, credentials, path or trailing
// slash, and never the old app.example.com placeholder.
function isSingleHttpsOrigin(value) {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (value.includes("*") || value === PLACEHOLDER_ORIGIN) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.origin === value
  );
}

test("wrangler.toml declares the worker entry point and a pinned compatibility date", () => {
  assert.equal(quotedValue("name"), "oauth-worker-tool");

  const main = quotedValue("main");
  assert.equal(main, "worker.js");
  assert.ok(existsSync(new URL(main, root)), `${main} must exist`);

  const compatibilityDate = quotedValue("compatibility_date");
  assert.match(compatibilityDate, /^\d{4}-\d{2}-\d{2}$/);
  const parsed = new Date(`${compatibilityDate}T00:00:00Z`);
  assert.equal(parsed.toISOString().slice(0, 10), compatibilityDate);
  assert.ok(
    parsed.getTime() <= Date.now(),
    "compatibility_date must not be in the future",
  );

  // Deployments are reached on the workers.dev URL the README checks.
  assert.match(active, /^workers_dev\s*=\s*true\s*$/m);
});

test("[vars] contains exactly one non-secret variable: the production ALLOWED_ORIGIN", () => {
  const varsIndex = activeLines.findIndex((line) => line.trim() === "[vars]");
  assert.ok(varsIndex >= 0, "wrangler.toml must define a [vars] section");

  const varKeys = [];
  for (const line of activeLines.slice(varsIndex + 1)) {
    if (line.trim().startsWith("[")) {
      break;
    }
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (match) {
      varKeys.push(match[1]);
    }
  }
  assert.deepEqual(varKeys, ["ALLOWED_ORIGIN"]);

  // Pin the exact production origin: any other value (including the old
  // app.example.com placeholder) makes the console's browser requests fail
  // with 403 origin_not_allowed.
  const origin = quotedValue("ALLOWED_ORIGIN");
  assert.equal(origin, PRODUCTION_ORIGIN);

  // And keep the shape strict: one https origin only, no wildcard,
  // credentials, path, trailing slash, http, or placeholder.
  assert.equal(isSingleHttpsOrigin(origin), true);
  for (const rejected of [
    "*",
    "",
    "http://free-autonomy-harness.github.io",
    "https://free-autonomy-harness.github.io/",
    "https://free-autonomy-harness.github.io/fah-console/",
    "https://user:pass@free-autonomy-harness.github.io",
    PLACEHOLDER_ORIGIN,
  ]) {
    assert.equal(
      isSingleHttpsOrigin(rejected),
      false,
      `must reject ALLOWED_ORIGIN ${JSON.stringify(rejected)}`,
    );
  }
});

test("wrangler.toml contains no secret assignments", () => {
  assert.doesNotMatch(active, /GITHUB_CLIENT_(ID|SECRET)\s*=/);
  assert.doesNotMatch(
    active,
    /^\s*[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Za-z0-9_]*\s*=/m,
  );
});

// C1-C5: exactly one RATE_LIMITER ratelimits block, after [vars], with a
// strictly formatted namespace_id and numeric limit/period, and no other
// keys. Only active (non-comment) lines are considered, and headers are
// counted as whole lines, so a comment mentioning the block is not a block.
test("wrangler.toml declares exactly one RATE_LIMITER ratelimits block after [vars]", () => {
  const blockIndexes = activeLines
    .map((line, index) => (line.trim() === "[[ratelimits]]" ? index : -1))
    .filter((index) => index >= 0);

  // C1: exactly one block header, with exactly one RATE_LIMITER name inside.
  assert.equal(blockIndexes.length, 1);
  const blockIndex = blockIndexes[0];

  const region = [];
  for (let index = blockIndex + 1; index < activeLines.length; index++) {
    const trimmed = activeLines[index].trim();
    if (trimmed.startsWith("[") && trimmed !== "[ratelimits.simple]") {
      break;
    }
    region.push(activeLines[index]);
  }
  const regionText = region.join("\n");

  const nameLines = region.filter((line) => /^\s*name\s*=/.test(line));
  assert.equal(nameLines.length, 1);
  assert.match(regionText, /^\s*name\s*=\s*"RATE_LIMITER"\s*$/m);

  // C2: namespace_id (quotes allowed) is a positive safe integer other than
  // the documentation example 1001.
  const namespaceMatch = regionText.match(
    /^\s*namespace_id\s*=\s*"?([0-9]+)"?\s*$/m,
  );
  assert.ok(namespaceMatch, "ratelimits block must set namespace_id");
  const namespaceId = namespaceMatch[1];
  assert.match(namespaceId, /^[1-9]\d*$/);
  assert.ok(Number.isSafeInteger(Number(namespaceId)));
  assert.ok(Number(namespaceId) > 0);
  assert.notEqual(Number(namespaceId), 1001);

  // C3: limit/period are unquoted TOML numbers with the exact pinned values.
  // The leading \s* matters: the canonical block indents these keys.
  for (const [key, expected] of [
    ["limit", "20"],
    ["period", "60"],
  ]) {
    const match = regionText.match(new RegExp(`^\\s*${key}\\s*=\\s*(\\d+)\\s*$`, "m"));
    assert.ok(match, `ratelimits.simple must set ${key} as a number`);
    assert.equal(match[1], expected);
    assert.equal(Number(match[1]), Number(expected));
  }

  // C4: the block sits after ALLOWED_ORIGIN, and [vars] still contains
  // exactly that one variable (no key was swallowed into the block).
  const varsIndex = activeLines.findIndex((line) => line.trim() === "[vars]");
  assert.ok(varsIndex >= 0 && varsIndex < blockIndex);
  const varsKeys = activeLines
    .slice(varsIndex + 1, blockIndex)
    .map((line) => line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/))
    .filter(Boolean)
    .map((match) => match[1]);
  assert.deepEqual(varsKeys, ["ALLOWED_ORIGIN"]);
  assert.ok(blockIndex > varsIndex);

  // C5: allowlist only - the two headers and the four known keys, in order;
  // no secrets or extra settings anywhere in the block.
  const headerLines = [
    "[[ratelimits]]",
    ...region
      .map((line) => line.trim())
      .filter((line) => line.startsWith("[")),
  ];
  assert.deepEqual(headerLines, ["[[ratelimits]]", "[ratelimits.simple]"]);
  const blockKeys = region
    .map((line) => line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/))
    .filter(Boolean)
    .map((match) => match[1]);
  assert.deepEqual(blockKeys, ["name", "namespace_id", "limit", "period"]);
  assert.doesNotMatch(regionText, /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY)/);
});

// C6: the pre-existing pins (production origin, compatibility date,
// workers_dev, gitignore coverage) are unchanged by the ratelimits block.
test("existing wrangler.toml pins remain intact alongside the ratelimits block", () => {
  assert.equal(quotedValue("ALLOWED_ORIGIN"), PRODUCTION_ORIGIN);
  assert.match(quotedValue("compatibility_date"), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(active, /^workers_dev\s*=\s*true\s*$/m);

  const gitignore = readFileSync(new URL(".gitignore", root), "utf8");
  assert.match(gitignore, /^\.dev\.vars\s*$/m);
  assert.match(gitignore, /^\.wrangler\/\s*$/m);
});

test("local secret and Wrangler state files are gitignored", () => {
  const gitignore = readFileSync(new URL(".gitignore", root), "utf8");
  assert.match(gitignore, /^\.dev\.vars\s*$/m);
  assert.match(gitignore, /^\.wrangler\/\s*$/m);
});
