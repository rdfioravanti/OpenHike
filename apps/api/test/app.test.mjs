import assert from "node:assert/strict";
import { test } from "node:test";

// Importing the app module must not start a listener or open database
// connections; only the explicit entrypoint (dist/server.js) may do that.
const { buildApp, capabilityHash, requireTrailEditor } = await import("../dist/app.js");

test("buildApp is exported and returns a configured Fastify instance", async () => {
  assert.equal(typeof buildApp, "function");
  const app = await buildApp();
  try {
    assert.equal(typeof app.inject, "function", "app should support in-memory injection");
    // printRoutes renders a tree diagram; collect the registered paths.
    const rendered = app.printRoutes({ commonPrefix: false });
    const routes = new Set(
      [...rendered.matchAll(/[├└]── (\S+)/g)].map((match) => match[1])
    );
    for (const path of [
      "/healthz",
      "/api/status",
      "/api/auth/me",
      "/api/logbook",
      "/api/trails",
      "/api/geocoding/search",
      "/api/routes/preview",
      "/api/weather",
      "/api/plans"
    ]) {
      assert.ok(routes.has(path), `expected route ${path} to be registered`);
    }
  } finally {
    await app.close();
  }
});

test("capabilityHash extracts bearer tokens within the allowed length range", () => {
  const request = (authorization) => ({ headers: { authorization } });
  assert.equal(capabilityHash(request(undefined)), null);
  assert.equal(capabilityHash(request("Basic abcdefghijklmnopqrst")), null);
  assert.equal(capabilityHash(request("Bearer short")), null);
  assert.equal(
    capabilityHash(request(`Bearer ${"a".repeat(201)}`)),
    null,
    "tokens over 200 characters are rejected"
  );
  const hash = capabilityHash(request(`Bearer ${"a".repeat(20)}`));
  assert.match(hash ?? "", /^[0-9a-f]{64}$/, "valid tokens hash to sha256 hex");
  assert.equal(
    capabilityHash(request(`Bearer   ${"b".repeat(32)}  `)),
    capabilityHash(request(`Bearer ${"b".repeat(32)}`)),
    "surrounding whitespace is trimmed before hashing"
  );
});

test("requireTrailEditor reports disabled authoring without a token configured", async () => {
  // In this unit-test environment TRAIL_EDITOR_TOKEN is not set (the integration
  // suite supplies its own via a subprocess), so the guard must answer 503 rather
  // than leaking any comparison behavior. Verify both the direct guard and the wired
  // route agree on that response.
  assert.equal(typeof requireTrailEditor, "function");

  // Direct invocation with a mock reply: no token configured -> 503, returns false.
  let sentCode = null;
  let sentBody = null;
  const reply = {
    code(code) { sentCode = code; return this; },
    send(body) { sentBody = body; return this; }
  };
  const allowed = requireTrailEditor({ headers: {} }, reply);
  assert.equal(allowed, false, "guard denies when authoring is disabled");
  assert.equal(sentCode, 503);
  assert.match(sentBody.error, /disabled/i);

  // The same request through the real route must also yield 503 (no DB needed: the
  // guard runs before any query).
  const app = await buildApp();
  try {
    const response = await app.inject({ method: "POST", url: "/api/trails", payload: {} });
    assert.equal(response.statusCode, 503);
    assert.match(response.json().error, /disabled/i);
  } finally {
    await app.close();
  }
});