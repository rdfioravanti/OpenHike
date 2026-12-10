import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, afterEach, before, test } from "node:test";
import "dotenv/config";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { databaseConnectionOptions } from "../dist/db/ssl.js";

// The integration suite spawns its own API instance, so it must not inherit API_PORT from
// .env (that value targets the dev/production server and would collide with a running dev
// server, causing tests to silently exercise the wrong instance). A free port is chosen at
// runtime in before() instead, so the suite never collides with anything already listening.
let port = 0;
let baseUrl = "";

// Ask the OS for an unused TCP port by binding a throwaway listener to port 0 and reading
// back the assigned number. There is an inherent race between closing this listener and the
// spawned API claiming the port, but it is negligible for a test harness: the window is
// microseconds and nothing else in this environment is racing for ephemeral ports.
async function getFreePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not determine a free port for the test API server.");
  }
  const { port: freePort } = address;
  await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
  return freePort;
}
const databaseUrl = process.env.DATABASE_URL;
const ownerToken = `${randomUUID()}${randomUUID()}`;
const ownerTokenHash = createHash("sha256").update(ownerToken).digest("hex");
const trailId = randomUUID();
const routeTrailId = randomUUID();
// A pool of extra trails so one plan can carry many selected trails through the
// batched multi-row insert path at a scale the single-trail fixtures never reach.
const bulkTrailIds = Array.from({ length: 30 }, () => randomUUID());
const editorToken = "integration-editor-token-long-enough-123";
const createdTrailIds = [];
const createdUserIds = [];
const today = new Date().toISOString().slice(0, 10);
const db = databaseUrl ? new pg.Pool({ connectionString: databaseUrl }) : null;
let apiProcess;
let providerServer;
let providerBaseUrl;
let apiOutput = "";
let valhallaRouteVerified = false;
let valhallaLoopRouteVerified = false;
let valhallaTraceVerified = false;
let valhallaRestrictedRouteVerified = false;
let valhallaHeightVerified = false;
let lastValhallaDifficulty = null;
let lastValhallaRouteExclusions = [];
let valhallaTraceCalls = 0;
let valhallaMockRoadClass = "trunk";
let valhallaMockRoadUse = "road";
let valhallaMockRoadDetourAvailable = true;
let valhallaMockHeightSamples = null;
let valhallaMockRouteError = null;
let valhallaMockRouteDelayMs = 0;
let valhallaMockMalformedRouteResponse = false;
let geocodingMockResponseMode = "normal";
let weatherMockResponseMode = "normal";
let weatherMockTimezone = "UTC";
let oidcDiscoveryMockResponseMode = "normal";
let signingKey;
let signingJwk;

afterEach(() => {
  valhallaMockRoadClass = "trunk";
  valhallaMockRoadUse = "road";
  valhallaMockRoadDetourAvailable = true;
  valhallaMockHeightSamples = null;
  valhallaMockRouteError = null;
  valhallaMockRouteDelayMs = 0;
  valhallaMockMalformedRouteResponse = false;
  geocodingMockResponseMode = "normal";
  weatherMockResponseMode = "normal";
  weatherMockTimezone = "UTC";
  oidcDiscoveryMockResponseMode = "normal";
});

function encodePolyline6(coordinates) {
  let previousLatitude = 0;
  let previousLongitude = 0;
  let encoded = "";
  const encodeDelta = (delta) => {
    let value = delta < 0 ? ~(delta << 1) : delta << 1;
    while (value >= 0x20) {
      encoded += String.fromCharCode((0x20 | (value & 0x1f)) + 63);
      value >>= 5;
    }
    encoded += String.fromCharCode(value + 63);
  };

  for (const [longitude, latitude] of coordinates) {
    const scaledLatitude = Math.round(latitude * 1_000_000);
    const scaledLongitude = Math.round(longitude * 1_000_000);
    encodeDelta(scaledLatitude - previousLatitude);
    encodeDelta(scaledLongitude - previousLongitude);
    previousLatitude = scaledLatitude;
    previousLongitude = scaledLongitude;
  }
  return encoded;
}

async function readJsonBody(incoming) {
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

function request(path, { token, ...options } = {}) {
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (options.body) headers.set("Content-Type", "application/json");
  return fetch(`${baseUrl}${path}`, { ...options, headers });
}

async function createLoopRouteFixture() {
  const response = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      loop: true,
      trailIds: [routeTrailId]
    })
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function issueAccessToken(subject, audience = "openhike-api", options = {}) {
  assert.ok(signingKey);
  return new SignJWT({
    email: "integration@example.test",
    email_verified: true,
    name: "Integration Hiker"
  })
    .setProtectedHeader({ alg: "RS256", kid: "openhike-test-key", typ: "JWT" })
    .setIssuer(options.issuer ?? providerBaseUrl)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime(options.expirationTime ?? "5m")
    .sign(options.signingKey ?? signingKey);
}

async function createAuthenticatedUser(subject) {
  const accessToken = await issueAccessToken(subject);
  const accountResponse = await request("/api/auth/me", { token: accessToken });
  assert.equal(accountResponse.status, 200);
  const account = await accountResponse.json();
  createdUserIds.push(account.id);
  return { accessToken, account, accountResponse };
}

async function waitForApi() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (apiProcess.exitCode !== null) {
      throw new Error(`API exited before becoming healthy.\n${apiOutput}`);
    }
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) return;
    } catch {
      await delay(200);
      continue;
    }
    await delay(200);
  }
  throw new Error(`API did not become healthy in time.\n${apiOutput}`);
}

test("database URL options cannot weaken required TLS verification", () => {
  const options = databaseConnectionOptions(
    "postgres://openhike:secret@localhost:5432/openhike?sslmode=disable&sslrootcert=%2Ftmp%2Fattacker.pem",
    "verify-full"
  );
  const connectionUrl = new URL(options.connectionString);
  assert.equal(connectionUrl.searchParams.has("sslmode"), false);
  assert.equal(connectionUrl.searchParams.has("sslrootcert"), false);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });

  const insecure = databaseConnectionOptions(
    "postgres://openhike:secret@localhost:5432/openhike?sslmode=no-verify",
    "verify-full"
  );
  assert.deepEqual(insecure.ssl, { rejectUnauthorized: true });
  assert.equal(new URL(insecure.connectionString).searchParams.has("sslmode"), false);
});

before(async () => {
  assert.ok(databaseUrl, "DATABASE_URL is required for API integration tests.");
  assert.ok(db, "Database test pool was not initialized.");

  // Pick the API port before anything else: the spawned server and every request() call
  // below depend on it. Tests only run after this hook completes, so baseUrl is always
  // set by the time any fetch happens.
  port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  await db.query(
    `INSERT INTO trails (id, name, description, difficulty, source, source_url, source_license, geom)
     VALUES ($1, 'Integration Test Trail', 'Test fixture', 'easy', 'integration-test',
             NULL, 'CC0-1.0',
             ST_Multi(ST_GeomFromText('LINESTRING(-71 42, -71.01 42.01)', 4326)))`,
    [trailId]
  );
  await db.query(
    `INSERT INTO trails (id, name, description, difficulty, source, source_url, source_license, geom)
     VALUES ($1, 'Route Coverage Fixture', 'Route comparison fixture', 'easy', 'integration-test',
             NULL, 'CC0-1.0',
             ST_Multi(ST_GeomFromText('LINESTRING(0 0, 0.01 0)', 4326)))`,
    [routeTrailId]
  );
  await db.query(
    `INSERT INTO trails (id, name, description, difficulty, source, source_url, source_license, geom)
     SELECT id, 'Bulk Fixture Trail ' || n, NULL, 'easy', 'integration-test', NULL, 'CC0-1.0',
            ST_Multi(ST_GeomFromText('LINESTRING(-71 42, -71.01 42.01)', 4326))
     FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, n)`,
    [bulkTrailIds]
  );

  const generatedKeys = await generateKeyPair("RS256");
  signingKey = generatedKeys.privateKey;
  signingJwk = await exportJWK(generatedKeys.publicKey);
  Object.assign(signingJwk, {
    kid: "openhike-test-key",
    use: "sig",
    alg: "RS256"
  });

  providerServer = createServer(async (incoming, outgoing) => {
    if (incoming.method === "GET" && incoming.url === "/.well-known/openid-configuration") {
      if (oidcDiscoveryMockResponseMode === "invalid-json") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end("{");
        return;
      }
      if (oidcDiscoveryMockResponseMode === "http-error") {
        outgoing.writeHead(503, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: "temporarily unavailable" }));
        return;
      }
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({
        issuer: providerBaseUrl,
        jwks_uri: `${providerBaseUrl}/jwks`
      }));
      return;
    }
    if (incoming.method === "GET" && incoming.url === "/jwks") {
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ keys: [signingJwk] }));
      return;
    }
    if (incoming.method === "GET" && incoming.url === "/status") {
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ status: "ready" }));
      return;
    }
    if (incoming.method === "GET" && incoming.url?.startsWith("/v1/search?")) {
      if (geocodingMockResponseMode === "invalid-json") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end("{");
        return;
      }
      if (geocodingMockResponseMode === "http-error") {
        outgoing.writeHead(503, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: "temporarily unavailable" }));
        return;
      }
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({
        results: [{
          id: 123,
          name: "Mount Example",
          latitude: 42.1,
          longitude: -71.2,
          country: "United States",
          country_code: "US",
          admin1: "Massachusetts",
          feature_code: "MT"
        }]
      }));
      return;
    }
    if (incoming.method === "POST" && incoming.url === "/route") {
      if (valhallaMockRouteDelayMs > 0) await delay(valhallaMockRouteDelayMs);
      if (outgoing.destroyed) return;
      const body = await readJsonBody(incoming);
      lastValhallaDifficulty = body.costing_options?.pedestrian?.max_hiking_difficulty;
      lastValhallaRouteExclusions = body.exclude_locations ?? [];
      if (valhallaMockRouteError) {
        const error = valhallaMockRouteError;
        valhallaMockRouteError = null;
        outgoing.writeHead(400, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error, status_code: 400 }));
        return;
      }
      if (valhallaMockMalformedRouteResponse) {
        valhallaMockMalformedRouteResponse = false;
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end("{");
        return;
      }
      const firstLocation = body.locations[0];
      const lastLocation = body.locations.at(-1);
      valhallaLoopRouteVerified = valhallaLoopRouteVerified || (
        body.locations.length === 3 &&
        firstLocation?.lat === lastLocation?.lat &&
        firstLocation?.lon === lastLocation?.lon
      );
      valhallaRestrictedRouteVerified = valhallaRestrictedRouteVerified ||
        lastValhallaRouteExclusions.length > 0;
      valhallaRouteVerified = valhallaRouteVerified || (
        body.costing === "pedestrian" &&
        body.shape_format === "polyline6" && body.locations.length === 2 &&
        body.locations.every((location) => location.radius === 500) &&
        body.costing_options?.pedestrian?.max_hiking_difficulty === 6
      );
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({
        trip: {
          summary: { length: 1.112, time: 240 },
          locations: [
            { lat: 0, lon: 0 },
            { lat: 0, lon: 0.01 }
          ],
          legs: [{
            shape: encodePolyline6([[0, 0], [0.01, 0]]),
            maneuvers: [{
              instruction: "Walk along Example Trail.",
              length: 1.112,
              time: 240
            }]
          }]
        }
      }));
      return;
    }
    if (incoming.method === "POST" && incoming.url === "/trace_attributes") {
      const body = await readJsonBody(incoming);
      valhallaTraceCalls += 1;
      valhallaTraceVerified = body.shape_match === "map_snap" &&
        body.shape.length >= 2 &&
        body.filters?.attributes?.includes("edge.road_class") &&
        body.filters?.attributes?.includes("edge.use");
      const useDetour = lastValhallaRouteExclusions.length > 0 &&
        valhallaMockRoadDetourAvailable;
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({
        edges: [{
          road_class: useDetour
            ? "service_other"
            : valhallaMockRoadClass,
          use: useDetour
            ? "path"
            : valhallaMockRoadUse,
          begin_shape_index: 0,
          end_shape_index: 1
        }]
      }));
      return;
    }
    if (incoming.method === "POST" && incoming.url === "/height") {
      const body = await readJsonBody(incoming);
      valhallaHeightVerified = body.range === true &&
        body.resample_distance === 100 && body.shape.length >= 2;
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({
        range_height: valhallaMockHeightSamples ?? [[0, 100], [1112, 145]]
      }));
      return;
    }
    if (incoming.method === "GET" && incoming.url?.startsWith("/v1/forecast?")) {
      if (weatherMockResponseMode === "invalid-json") {
        outgoing.writeHead(200, { "Content-Type": "application/json" });
        outgoing.end("{");
        return;
      }
      if (weatherMockResponseMode === "http-error") {
        outgoing.writeHead(503, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ error: "temporarily unavailable" }));
        return;
      }
      const hours = Array.from({ length: 24 }, (_, hour) =>
        `${today}T${String(hour).padStart(2, "0")}:00`
      );
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({
        timezone: weatherMockTimezone,
        daily: {
          time: [today],
          sunrise: [`${today}T06:05`],
          sunset: [`${today}T19:45`]
        },
        hourly: {
          time: hours,
          temperature_2m: hours.map(() => 18),
          apparent_temperature: hours.map(() => 17),
          precipitation_probability: hours.map(() => 20),
          precipitation: hours.map(() => 0.1),
          wind_speed_10m: hours.map(() => 12),
          weather_code: hours.map(() => 2)
        }
      }));
      return;
    }
    outgoing.writeHead(404);
    outgoing.end();
  });
  await new Promise((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
  const providerAddress = providerServer.address();
  assert.ok(providerAddress && typeof providerAddress !== "string");
  providerBaseUrl = `http://127.0.0.1:${providerAddress.port}`;

  apiProcess = spawn(
    process.execPath,
    ["apps/api/dist/server.js"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        API_PORT: String(port),
        NODE_ENV: "test",
        WEB_ORIGIN: process.env.WEB_ORIGIN ?? "http://localhost:5173",
        TRAIL_EDITOR_TOKEN: editorToken,
        ROUTING_PROVIDER: "valhalla",
        VALHALLA_API_BASE_URL: providerBaseUrl,
        VALHALLA_TILE_URL: "https://routing.test/region.osm.pbf",
        OIDC_ISSUER_URL: providerBaseUrl,
        OIDC_AUDIENCE: "openhike-api",
        VALHALLA_REQUEST_TIMEOUT_MS: "250",
        USER_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        WEATHER_API_BASE_URL: `${providerBaseUrl}/v1/forecast`,
        GEOCODING_API_BASE_URL: `${providerBaseUrl}/v1/search`
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  apiProcess.stdout.on("data", (chunk) => { apiOutput += chunk.toString(); });
  apiProcess.stderr.on("data", (chunk) => { apiOutput += chunk.toString(); });
  await waitForApi();
});

after(async () => {
  if (db) {
    await db.query("DELETE FROM plans WHERE owner_token_hash = $1", [ownerTokenHash]);
    await db.query("DELETE FROM trails WHERE id = $1", [trailId]);
    await db.query("DELETE FROM trails WHERE id = $1", [routeTrailId]);
    await db.query("DELETE FROM trails WHERE id = ANY($1::uuid[])", [bulkTrailIds]);
    if (createdTrailIds.length) {
      await db.query("DELETE FROM trails WHERE id = ANY($1::uuid[])", [createdTrailIds]);
    }
    if (createdUserIds.length) {
      await db.query("DELETE FROM app_users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
    await db.end();
  }
  if (apiProcess && apiProcess.exitCode === null) {
    apiProcess.kill();
    await Promise.race([
      new Promise((resolve) => apiProcess.once("exit", resolve)),
      delay(5_000)
    ]);
  }
  if (providerServer?.listening) {
    await new Promise((resolve, reject) => providerServer.close((error) =>
      error ? reject(error) : resolve()
    ));
  }
});

test("health, trail discovery, geocoding, and trail authoring", async () => {
  const health = await request("/healthz");
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await health.json(), { status: "ok", database: "ok" });

  const apiStatus = await request("/api/status");
  assert.equal((await apiStatus.json()).routing.ready, true);

  const unauthorized = await request("/api/plans");
  assert.equal(unauthorized.status, 401);

  const invalidBounds = await request("/api/trails?bbox=not-a-bounds");
  assert.equal(invalidBounds.status, 400);

  const trailsResponse = await request("/api/trails?bbox=-72,41,-70,43");
  assert.equal(trailsResponse.status, 200);
  const trails = await trailsResponse.json();
  const trail = trails.features.find((feature) => feature.id === trailId);
  assert.ok(trail, "the spatial query should return the matching trail");
  assert.equal(trail.properties.sourceLicense, "CC0-1.0");
  assert.equal(trail.properties.accessNotice, null);
  assert.equal(trail.geometry.type, "MultiLineString");
  const filteredTrailsResponse = await request(
    "/api/trails?bbox=-72,41,-70,43&query=Integration&difficulty=easy&access=unknown&maxDistanceMeters=5000"
  );
  assert.equal(filteredTrailsResponse.status, 200);
  assert.deepEqual(
    (await filteredTrailsResponse.json()).features.map((feature) => feature.id),
    [trailId]
  );
  assert.equal((await request("/api/trails?difficulty=impossible")).status, 400);

  const placeSearch = await request("/api/geocoding/search?q=Mount%20Example");
  assert.equal(placeSearch.status, 200);
  const places = await placeSearch.json();
  assert.equal(places.results[0].name, "Mount Example");
  assert.equal(places.results[0].region, "Massachusetts");
  assert.equal((await request("/api/geocoding/search?q=x")).status, 400);

  const trailInput = {
    name: "Editor-created trail",
    description: "A hand-drawn integration fixture",
    difficulty: "moderate",
    surface: "Dirt",
    access: "public",
    accessNotice: "Seasonal access; verify before travel.",
    sourceUrl: null,
    sourceLicense: "CC-BY-4.0",
    coordinates: [[-71.1, 42.1], [-71.11, 42.11]]
  };
  const deniedTrail = await request("/api/trails", {
    method: "POST",
    body: JSON.stringify(trailInput)
  });
  assert.equal(deniedTrail.status, 401);
  const createTrail = await request("/api/trails", {
    method: "POST",
    token: editorToken,
    body: JSON.stringify(trailInput)
  });
  assert.equal(createTrail.status, 201);
  const createdTrail = await createTrail.json();
  createdTrailIds.push(createdTrail.id);
  const createdTrailSearch = await request("/api/trails?query=Editor-created");
  const createdTrailFeature = (await createdTrailSearch.json()).features
    .find((feature) => feature.id === createdTrail.id);
  assert.equal(createdTrailFeature.properties.accessNotice, "Seasonal access; verify before travel.");

});

// Regression: LIKE is case-sensitive in Postgres, so lowercasing only the column
// (lower(name)) while passing the user's term through unchanged makes every query
// containing an uppercase letter match nothing. The pattern must be lowercased too.
test("trail search matches names regardless of query casing", async () => {
  const idsFor = async (query) => {
    const response = await request(`/api/trails?bbox=-72,41,-70,43&query=${encodeURIComponent(query)}`);
    assert.equal(response.status, 200);
    return (await response.json()).features.map((feature) => feature.id);
  };

  // The fixture is named "Integration Test Trail"; each spelling must find it.
  for (const query of ["Integration", "integration", "INTEGRATION", "iNtEgRaTiOn"]) {
    assert.deepEqual(await idsFor(query), [trailId], `query=${query} should match`);
  }

  // A term that only appears in the middle, with mixed casing.
  assert.deepEqual(await idsFor("Test Trail"), [trailId]);

  // Casing must not change results when combined with the other filters.
  const upper = await request(
    "/api/trails?bbox=-72,41,-70,43&query=INTEGRATION&difficulty=easy&access=unknown"
  );
  assert.deepEqual((await upper.json()).features.map((feature) => feature.id), [trailId]);

  // A query matching nothing still returns an empty collection rather than erroring.
  assert.deepEqual(await idsFor("NoSuchTrailExists"), []);
});

// Regression: user-supplied LIKE wildcards must stay literal. Lowercasing the pattern
// happens before escaping, so this also guards against that ordering being swapped in a
// way that lets "%" or "_" act as a wildcard.
test("trail search treats LIKE wildcards in the query as literal text", async () => {
  const wildcardTrailId = randomUUID();
  await db.query(
    `INSERT INTO trails (id, name, description, difficulty, source, source_url, source_license, geom)
     VALUES ($1, 'Percent Sign Trail', 'Wildcard fixture', 'easy', 'integration-test',
             NULL, 'CC0-1.0',
             ST_Multi(ST_GeomFromText('LINESTRING(-71 42, -71.01 42.01)', 4326)))`,
    [wildcardTrailId]
  );

  const idsFor = async (query) => {
    const response = await request(`/api/trails?bbox=-72,41,-70,43&query=${encodeURIComponent(query)}`);
    assert.equal(response.status, 200);
    return (await response.json()).features.map((feature) => feature.id);
  };

  try {
    // "Percent" is a substring of the name; "%" on its own must not match everything.
    assert.deepEqual(await idsFor("Percent"), [wildcardTrailId]);
    assert.deepEqual(await idsFor("%"), [], "a bare % should be literal, not a wildcard");
    assert.deepEqual(
      await idsFor("Sign Trail"),
      [wildcardTrailId],
      "a multi-word query should still match"
    );
  } finally {
    await db.query("DELETE FROM trails WHERE id = $1", [wildcardTrailId]);
  }
});

test("Valhalla creates routes and enforces loop constraints", async () => {
  const routeResponse = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      trailIds: [routeTrailId]
    })
  });
  assert.equal(routeResponse.status, 200);
  const route = await routeResponse.json();
  assert.equal(route.provider, "Valhalla / OpenStreetMap");
  assert.equal(route.distanceMeters, 1112);
  assert.equal(route.ascentMeters, 45);
  assert.equal(route.descentMeters, 0);
  assert.equal(route.elevationProfile.length, 2);
  assert.deepEqual(route.instructions, [{
    instruction: "Walk along Example Trail.",
    distanceMeters: 1112,
    durationSeconds: 240
  }]);
  assert.deepEqual(route.geometry.coordinates, [[0, 0], [0.01, 0]]);
  assert.ok(valhallaRouteVerified, "the API must request pedestrian routing from Valhalla");
  assert.ok(valhallaTraceVerified, "the API must inspect mapped road types");
  assert.ok(valhallaRestrictedRouteVerified, "the API must reroute around disallowed road segments");
  assert.ok(valhallaHeightVerified, "the API must request an elevation profile from Valhalla");
  assert.equal(lastValhallaDifficulty, 6, "the router should use its full difficulty range without a user limit");
  assert.match(route.warnings[0], /filtered using OpenStreetMap road tags/);
  assert.equal(route.trailCoveragePercent, 100);

  const loopRouteResponse = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      loop: true,
      trailIds: [routeTrailId]
    })
  });
  assert.equal(loopRouteResponse.status, 200);
  const loopRoute = await loopRouteResponse.json();
  assert.equal(loopRoute.isLoop, true);
  assert.ok(valhallaLoopRouteVerified, "loop routing must append the starting waypoint");

  const tooManyLoopStops = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: Array.from({ length: 25 }, (_, index) => ({
        latitude: 0,
        longitude: index / 1000
      })),
      loop: true
    })
  });
  assert.equal(tooManyLoopStops.status, 400);
});

test("Valhalla road restrictions and route errors are surfaced", async () => {
  valhallaMockRouteError = "Exceeded max_distance: 50000.000000";
  const routeTooLong = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ]
    })
  });
  const routeTooLongResult = await routeTooLong.json();
  assert.equal(routeTooLong.status, 502);
  assert.match(routeTooLongResult.error, /exceeds Valhalla's maximum routing distance/i);

  valhallaMockRoadClass = "unclassified";
  valhallaMockRoadUse = "road";
  const localRoadPreference = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      roadPreference: "local_roads"
    })
  });
  assert.equal(localRoadPreference.status, 200);
  assert.equal(lastValhallaRouteExclusions.length, 0);

  valhallaMockRoadClass = "trunk";
  const filteredLocalRoadPreference = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      roadPreference: "local_roads"
    })
  });
  const filteredLocalRoadResult = await filteredLocalRoadPreference.json();
  assert.equal(filteredLocalRoadPreference.status, 200);
  assert.match(filteredLocalRoadResult.warnings[0], /filtered using OpenStreetMap road tags/);

  // Road classes Valhalla has added in newer releases (or that this app's enum has
  // never seen) must not break routing: an unknown class is simply not a local road.
  valhallaMockRoadClass = "motorway_link";
  const unknownRoadClass = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      roadPreference: "local_roads"
    })
  });
  assert.equal(unknownRoadClass.status, 200);
  const unknownRoadClassResult = await unknownRoadClass.json();
  assert.match(unknownRoadClassResult.warnings[0], /filtered using OpenStreetMap road tags/);

  // Partial elevation coverage: null samples where the DEM has no data are skipped,
  // so the profile and climb totals still come from the known samples.
  valhallaMockHeightSamples = [[0, 100], [370, null], [742, 160], [1112, null]];
  const partialElevationRoute = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ]
    })
  });
  assert.equal(partialElevationRoute.status, 200);
  const partialElevation = await partialElevationRoute.json();
  assert.deepEqual(partialElevation.elevationProfile, [
    { distanceMeters: 0, elevationMeters: 100 },
    { distanceMeters: 742, elevationMeters: 160 }
  ]);
  assert.equal(partialElevation.ascentMeters, 60);
  assert.equal(partialElevation.descentMeters, 0);

  // Elevation data that is entirely missing keeps the null ascent/descent contract.
  valhallaMockHeightSamples = [[0, null], [556, null], [1112, null]];
  const noElevationRoute = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ]
    })
  });
  assert.equal(noElevationRoute.status, 200);
  const noElevation = await noElevationRoute.json();
  assert.deepEqual(noElevation.elevationProfile, []);
  assert.equal(noElevation.ascentMeters, null);
  assert.equal(noElevation.descentMeters, null);

  const traceCallsBeforeHighways = valhallaTraceCalls;
  const highwaysPreference = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      roadPreference: "highways"
    })
  });
  assert.equal(highwaysPreference.status, 200);
  assert.equal(valhallaTraceCalls, traceCallsBeforeHighways);

  valhallaMockRoadDetourAvailable = false;
  const noPathPreference = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      roadPreference: "paths"
    })
  });
  const noPathResult = await noPathPreference.json();
  assert.equal(noPathPreference.status, 502);
  assert.match(noPathResult.error, /No route using only mapped trails and pedestrian paths/);
  valhallaMockRoadDetourAvailable = true;

  const lowTrailCoverage = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ],
      trailIds: [trailId]
    })
  });
  const lowTrailCoverageResult = await lowTrailCoverage.json();
  assert.equal(lowTrailCoverageResult.trailCoveragePercent, 0);
  assert.ok(lowTrailCoverageResult.warnings.some((warning) => /not constrained to selected trails/.test(warning)));

  const snapWarningResponse = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0.002, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ]
    })
  });
  assert.equal(snapWarningResponse.status, 200);
  assert.match((await snapWarningResponse.json()).warnings[0], /Waypoint 1 snapped about 222 m/);

  const invalidRoute = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({ stops: [{ latitude: 200, longitude: 0 }] })
  });
  assert.equal(invalidRoute.status, 400);
});

test("weather endpoint validates dates and returns forecast values", async () => {
  const invalidWeatherDate = await request(
    "/api/weather?latitude=42&longitude=-71&date=2026-02-31"
  );
  assert.equal(invalidWeatherDate.status, 400);

  const weatherResponse = await request(
    `/api/weather?latitude=42&longitude=-71&date=${today}&time=08%3A30`
  );
  assert.equal(weatherResponse.status, 200);
  const weather = await weatherResponse.json();
  assert.equal(weather.temperatureCelsius, 18);
  assert.equal(weather.weatherCode, 2);
  assert.equal(weather.forecastTime, "08:00");
  assert.equal(weather.sunriseTime, "06:05");
  assert.equal(weather.sunsetTime, "19:45");
  assert.equal((await request(`/api/weather?latitude=42&longitude=-71&date=${today}&time=25%3A00`)).status, 400);
});

test("weather selects the nearest hour using local wall-clock times", async () => {
  // The provider returns hourly timestamps in the location's local timezone;
  // the requested date/time are local wall-clock values. A non-UTC timezone
  // label must not shift which hour is selected.
  weatherMockTimezone = "America/New_York";
  const response = await request(
    `/api/weather?latitude=42&longitude=-71&date=${today}&time=08%3A45`
  );
  assert.equal(response.status, 200);
  const weather = await response.json();
  assert.equal(weather.timezone, "America/New_York");
  assert.equal(weather.forecastTime, "09:00", "08:45 is nearest to the 09:00 local hour");

  const exactResponse = await request(
    `/api/weather?latitude=42.5&longitude=-71.5&date=${today}&time=14%3A00`
  );
  assert.equal(exactResponse.status, 200);
  const exactWeather = await exactResponse.json();
  assert.equal(exactWeather.forecastTime, "14:00");
});

test("weather and geocoding map upstream failures to API errors", async () => {
  geocodingMockResponseMode = "http-error";
  const geocodingUnavailable = await request("/api/geocoding/search?q=Unavailable%20Mountain");
  assert.equal(geocodingUnavailable.status, 502);
  assert.match((await geocodingUnavailable.json()).error, /HTTP 503/);

  geocodingMockResponseMode = "invalid-json";
  const invalidGeocodingResponse = await request("/api/geocoding/search?q=Malformed%20Mountain");
  assert.equal(invalidGeocodingResponse.status, 502);
  assert.match((await invalidGeocodingResponse.json()).error, /invalid JSON/);
  geocodingMockResponseMode = "normal";

  weatherMockResponseMode = "http-error";
  const weatherUnavailable = await request(
    `/api/weather?latitude=43&longitude=-72&date=${today}&time=08%3A00`
  );
  assert.equal(weatherUnavailable.status, 502);
  assert.match((await weatherUnavailable.json()).error, /HTTP 503/);

  weatherMockResponseMode = "invalid-json";
  const invalidWeatherResponse = await request(
    `/api/weather?latitude=43&longitude=-72&date=${today}&time=08%3A00`
  );
  assert.equal(invalidWeatherResponse.status, 502);
  assert.match((await invalidWeatherResponse.json()).error, /invalid JSON/);
  weatherMockResponseMode = "normal";
});

test("Valhalla timeouts and malformed responses fail clearly", async () => {
  valhallaMockRouteDelayMs = 1_000;
  try {
    const timedOutRoute = await request("/api/routes/preview", {
      method: "POST",
      body: JSON.stringify({
        stops: [
          { latitude: 0, longitude: 0 },
          { latitude: 0, longitude: 0.01 }
        ]
      })
    });
    assert.equal(timedOutRoute.status, 502);
    assert.match((await timedOutRoute.json()).error, /router could not be reached/i);
  } finally {
    await delay(800);
    valhallaMockRouteDelayMs = 0;
  }

  valhallaMockMalformedRouteResponse = true;
  const malformedRoute = await request("/api/routes/preview", {
    method: "POST",
    body: JSON.stringify({
      stops: [
        { latitude: 0, longitude: 0 },
        { latitude: 0, longitude: 0.01 }
      ]
    })
  });
  assert.equal(malformedRoute.status, 502);
  assert.match((await malformedRoute.json()).error, /invalid JSON/);
});

test("OIDC validates identity and rejects invalid access tokens", async () => {
  oidcDiscoveryMockResponseMode = "invalid-json";
  const invalidDiscovery = await request("/api/auth/me", {
    token: await issueAccessToken("invalid-discovery")
  });
  assert.equal(invalidDiscovery.status, 503);
  oidcDiscoveryMockResponseMode = "normal";

  const unauthorized = await request("/api/auth/me");
  assert.equal(unauthorized.status, 401);
  const wrongAudience = await request("/api/auth/me", {
    token: await issueAccessToken("wrong-audience", "other-api")
  });
  assert.equal(wrongAudience.status, 401);
  const wrongIssuer = await request("/api/auth/me", {
    token: await issueAccessToken("wrong-issuer", "openhike-api", {
      issuer: "https://identity.invalid.test"
    })
  });
  assert.equal(wrongIssuer.status, 401);
  const expiredToken = await request("/api/auth/me", {
    token: await issueAccessToken("expired-token", "openhike-api", {
      expirationTime: Math.floor(Date.now() / 1000) - 60
    })
  });
  assert.equal(expiredToken.status, 401);
  const otherKey = await generateKeyPair("RS256");
  const invalidSignature = await request("/api/auth/me", {
    token: await issueAccessToken("invalid-signature", "openhike-api", {
      signingKey: otherKey.privateKey
    })
  });
  assert.equal(invalidSignature.status, 401);

  const { accessToken, account, accountResponse } =
    await createAuthenticatedUser("integration-user");
  assert.equal(account.email, "integration@example.test");
  assert.equal(account.displayName, "Integration Hiker");
  assert.equal(accountResponse.headers.get("cache-control"), "no-store");
  const storedAccountData = await db.query(
    "SELECT email_ciphertext, display_name_ciphertext FROM app_users WHERE id = $1",
    [account.id]
  );
  assert.equal(storedAccountData.rows[0].email_ciphertext.includes("integration@example.test"), false);
  assert.equal(storedAccountData.rows[0].display_name_ciphertext.includes("Integration Hiker"), false);
});

test("logbook data is private, encrypted, and safely imported/exported", async () => {
  const { accessToken } = await createAuthenticatedUser("integration-logbook-user");
  const gpx = `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg><trkpt lat="42" lon="-71"></trkpt><trkpt lat="42.01" lon="-71.01"></trkpt></trkseg></trk></gpx>`;
  const createLogEntry = await request("/api/logbook", {
    method: "POST",
    token: accessToken,
    body: JSON.stringify({
      name: "Private test hike",
      hikedOn: today,
      distanceMeters: 1200,
      ascentMeters: 85,
      descentMeters: 82,
      notes: "private logbook note",
      gpx
    })
  });
  assert.equal(createLogEntry.status, 201);
  const logEntry = await createLogEntry.json();
  assert.equal(logEntry.name, "Private test hike");
  const storedPrivateData = await db.query(
    `SELECT private_payload_ciphertext,
            to_jsonb(hike_log_entries) - 'private_payload_ciphertext' AS plaintext_columns
     FROM hike_log_entries WHERE id = $1`,
    [logEntry.id]
  );
  assert.deepEqual(
    Object.keys(storedPrivateData.rows[0].plaintext_columns).sort(),
    ["created_at", "id", "updated_at", "user_id"]
  );
  assert.equal(storedPrivateData.rows[0].private_payload_ciphertext.includes("Private test hike"), false);
  assert.equal(storedPrivateData.rows[0].private_payload_ciphertext.includes("private logbook note"), false);
  assert.equal(storedPrivateData.rows[0].private_payload_ciphertext.includes("-71.01"), false);

  const logbookResponse = await request("/api/logbook", { token: accessToken });
  assert.equal(logbookResponse.status, 200);
  const logbook = await logbookResponse.json();
  assert.equal(logbook[0].id, logEntry.id);
  assert.equal(Object.hasOwn(logbook[0], "notes"), false);
  assert.equal(Object.hasOwn(logbook[0], "trackPoints"), false);
  const logDetail = await request(`/api/logbook/${logEntry.id}`, { token: accessToken });
  assert.equal((await logDetail.json()).notes, "private logbook note");
  const exportedGpx = await request(`/api/logbook/${logEntry.id}/gpx`, { token: accessToken });
  assert.equal(exportedGpx.status, 200);
  assert.match(exportedGpx.headers.get("content-type"), /application\/gpx\+xml/);
  assert.match(await exportedGpx.text(), /lat="42.01" lon="-71.01"/);

  const otherToken = await issueAccessToken("other-integration-user");
  const otherAccountResponse = await request("/api/auth/me", { token: otherToken });
  createdUserIds.push((await otherAccountResponse.json()).id);
  const otherUserRead = await request(`/api/logbook/${logEntry.id}`, { token: otherToken });
  assert.equal(otherUserRead.status, 404);
  const rejectedDtd = await request("/api/logbook", {
    method: "POST",
    token: accessToken,
    body: JSON.stringify({
      name: "Unsafe GPX",
      hikedOn: today,
      distanceMeters: null,
      ascentMeters: null,
      descentMeters: null,
      notes: "",
      gpx: '<!DOCTYPE gpx [<!ENTITY x SYSTEM "file:///etc/passwd">]><gpx/>'
    })
  });
  assert.equal(rejectedDtd.status, 400);
  const rejectedDate = await request("/api/logbook", {
    method: "POST",
    token: accessToken,
    body: JSON.stringify({
      name: "Invalid date",
      hikedOn: "2026-02-31",
      distanceMeters: null,
      ascentMeters: null,
      descentMeters: null,
      notes: ""
    })
  });
  assert.equal(rejectedDate.status, 400);
});

test("private and public plans persist and enforce access rules", async () => {
  // Plans from earlier runs of this suite share the owner token hash, so start clean.
  await db.query("DELETE FROM plans WHERE owner_token_hash = $1", [ownerTokenHash]);
  const loopRoute = await createLoopRouteFixture();
  const waypointId = randomUUID();
  const privatePlan = {
    name: "Private test hike",
    isPublic: false,
    trailIds: [trailId],
    route: loopRoute,
    waypoints: [{
      id: waypointId,
      label: "Trailhead",
      notes: null,
      latitude: 42,
      longitude: -71
    }]
  };
  const createPrivate = await request("/api/plans", {
    method: "POST",
    token: ownerToken,
    body: JSON.stringify(privatePlan)
  });
  assert.equal(createPrivate.status, 201);
  const createdPrivate = await createPrivate.json();
  assert.match(createdPrivate.id, /^[0-9a-f-]{36}$/i);
  const privatePlanStorage = await db.query(
    `SELECT name, is_public, route_geom IS NULL AS route_is_null,
            private_payload_ciphertext
     FROM plans WHERE id = $1`,
    [createdPrivate.id]
  );
  assert.equal(privatePlanStorage.rows[0].name, "Private plan");
  assert.equal(privatePlanStorage.rows[0].is_public, false);
  assert.equal(privatePlanStorage.rows[0].route_is_null, true);
  assert.equal(privatePlanStorage.rows[0].private_payload_ciphertext.includes("Private test hike"), false);
  assert.equal(privatePlanStorage.rows[0].private_payload_ciphertext.includes("-71"), false);
  assert.equal((await db.query("SELECT 1 FROM waypoints WHERE plan_id = $1", [createdPrivate.id])).rowCount, 0);
  assert.equal((await db.query("SELECT 1 FROM plan_trails WHERE plan_id = $1", [createdPrivate.id])).rowCount, 0);

  const privateWithoutToken = await request(`/api/plans/${createdPrivate.id}`);
  assert.equal(privateWithoutToken.status, 404);
  const privateWithToken = await request(`/api/plans/${createdPrivate.id}`, { token: ownerToken });
  assert.equal(privateWithToken.status, 200);
  const savedPrivate = await privateWithToken.json();
  assert.equal(savedPrivate.selectedTrails[0].id, trailId);
  assert.equal(savedPrivate.selectedTrails[0].name, "Integration Test Trail");
  assert.equal(savedPrivate.selectedTrails[0].accessNotice, null);
  assert.equal(savedPrivate.waypoints[0].id, waypointId);
  assert.equal(savedPrivate.route.distanceMeters, 1112);
  assert.equal(savedPrivate.route.ascentMeters, 45);
  assert.equal(savedPrivate.route.instructions[0].instruction, "Walk along Example Trail.");
  assert.equal(savedPrivate.route.trailCoveragePercent, 100);
  assert.equal(savedPrivate.route.isLoop, true);
  const privatePlanList = await request("/api/plans", { token: ownerToken });
  assert.equal(privatePlanList.status, 200);
  const privatePlanPage = await privatePlanList.json();
  assert.equal(Array.isArray(privatePlanPage.plans), true);
  assert.equal(privatePlanPage.plans[0].name, privatePlan.name);
  assert.equal(privatePlanPage.nextOffset, null);

  const invalidPagination = await request("/api/plans?limit=0", { token: ownerToken });
  assert.equal(invalidPagination.status, 400);
  const negativeOffset = await request("/api/plans?offset=-1", { token: ownerToken });
  assert.equal(negativeOffset.status, 400);

  // The pagination walk needs more than one plan for this owner, so create a second private plan.
  const extraPrivatePlan = { ...privatePlan, name: "Second private hike" };
  const createExtra = await request("/api/plans", {
    method: "POST",
    token: ownerToken,
    body: JSON.stringify(extraPrivatePlan)
  });
  assert.equal(createExtra.status, 201);
  const createdExtra = await createExtra.json();

  const limitedPage = await request("/api/plans?limit=1&offset=0", { token: ownerToken });
  assert.equal(limitedPage.status, 200);
  const limited = await limitedPage.json();
  assert.equal(limited.plans.length, 1);
  assert.equal(typeof limited.nextOffset, "number");
  const secondPage = await request(`/api/plans?limit=1&offset=${limited.nextOffset}`, { token: ownerToken });
  const second = await secondPage.json();
  assert.equal(second.plans.length, 1);
  assert.notEqual(second.plans[0].id, limited.plans[0].id);

  const updatePrivate = await request(`/api/plans/${createdPrivate.id}`, {
    method: "PUT",
    token: ownerToken,
    body: JSON.stringify({ ...privatePlan, name: "Updated private hike" })
  });
  assert.equal(updatePrivate.status, 200);
  const updatedPrivate = await request(`/api/plans/${createdPrivate.id}`, { token: ownerToken });
  assert.equal((await updatedPrivate.json()).name, "Updated private hike");

  const publicPlan = {
    name: "Public test hike",
    isPublic: true,
    trailIds: [routeTrailId],
    route: loopRoute,
    waypoints: []
  };
  const createPublic = await request("/api/plans", {
    method: "POST",
    token: ownerToken,
    body: JSON.stringify(publicPlan)
  });
  assert.equal(createPublic.status, 201);
  const createdPublic = await createPublic.json();
  assert.match(createdPublic.id, /^[0-9a-f-]{36}$/i);

  const publicWithoutToken = await request(`/api/plans/${createdPublic.id}`);
  assert.equal(publicWithoutToken.status, 200);
  const savedPublic = await publicWithoutToken.json();
  assert.equal(savedPublic.name, publicPlan.name);
  assert.equal(savedPublic.route.trailCoveragePercent, 100);
  assert.equal(savedPublic.route.instructions[0].instruction, "Walk along Example Trail.");
  assert.equal(savedPublic.route.isLoop, true);
  assert.equal(savedPublic.selectedTrails[0].id, routeTrailId);

  const invalidPlan = await request("/api/plans", {
    method: "POST",
    token: ownerToken,
    body: JSON.stringify({ ...publicPlan, name: "" })
  });
  assert.equal(invalidPlan.status, 400);

  const deleteWithoutToken = await request(`/api/plans/${createdPrivate.id}`, { method: "DELETE" });
  assert.equal(deleteWithoutToken.status, 401);
  const deleteWithWrongToken = await request(`/api/plans/${createdPrivate.id}`, {
    method: "DELETE",
    token: randomUUID() + randomUUID()
  });
  assert.equal(deleteWithWrongToken.status, 404);
  const deleteInvalidId = await request("/api/plans/not-a-uuid", {
    method: "DELETE",
    token: ownerToken
  });
  assert.equal(deleteInvalidId.status, 400);

  const deleted = await request(`/api/plans/${createdPrivate.id}`, {
    method: "DELETE",
    token: ownerToken
  });
  assert.equal(deleted.status, 204);
  const afterDelete = await request(`/api/plans/${createdPrivate.id}`, { token: ownerToken });
  assert.equal(afterDelete.status, 404);
  const deletedAgain = await request(`/api/plans/${createdPrivate.id}`, {
    method: "DELETE",
    token: ownerToken
  });
  assert.equal(deletedAgain.status, 404);
  assert.equal((await db.query("SELECT 1 FROM waypoints WHERE plan_id = $1", [createdPrivate.id])).rowCount, 0);

  const deleteExtra = await request(`/api/plans/${createdExtra.id}`, {
    method: "DELETE",
    token: ownerToken
  });
  assert.equal(deleteExtra.status, 204);

  const deletePublicByOwner = await request(`/api/plans/${createdPublic.id}`, {
    method: "DELETE",
    token: ownerToken
  });
  assert.equal(deletePublicByOwner.status, 204);
});

test("plans with many trails and waypoints persist through batched inserts", async () => {
  // Use a dedicated token: the shared owner-token fixture is rate-limited to 10 plan
  // writes per minute by an earlier test, and this suite needs several more creates.
  const bulkToken = `${randomUUID()}${randomUUID()}`;
  await db.query("DELETE FROM plans WHERE owner_token_hash = $1", [
    createHash("sha256").update(bulkToken).digest("hex")
  ]);
  const loopRoute = await createLoopRouteFixture();
  const waypoints = Array.from({ length: 40 }, (_, index) => ({
    id: randomUUID(),
    label: `Waypoint ${index}`,
    notes: index % 2 === 0 ? `Note for waypoint ${index}` : null,
    latitude: 42 + index / 10_000,
    longitude: -71 - index / 10_000
  }));
  const bulkPlan = {
    name: "Bulk insert test hike",
    isPublic: true,
    trailIds: [...bulkTrailIds],
    route: loopRoute,
    waypoints
  };
  const created = await request("/api/plans", {
    method: "POST",
    token: bulkToken,
    body: JSON.stringify(bulkPlan)
  });
  assert.equal(created.status, 201);
  const createdPlan = await created.json();
  // Clean up as we go so a mid-test assertion failure cannot leave fixtures behind.
  try {

  // The stored rows must match the request exactly: positions are sequential from
  // zero in request order, and geometry/labels/notes survive the batched insert.
  const storedTrails = await db.query(
    `SELECT trail_id, position FROM plan_trails WHERE plan_id = $1 ORDER BY position`,
    [createdPlan.id]
  );
  assert.deepEqual(storedTrails.rows.map((row) => row.trail_id), bulkTrailIds);
  assert.deepEqual(storedTrails.rows.map((row) => row.position),
    bulkTrailIds.map((_, position) => position));
  const storedWaypoints = await db.query(
    `SELECT id, label, notes, position,
            ST_Y(geom) AS latitude, ST_X(geom) AS longitude
     FROM waypoints WHERE plan_id = $1 ORDER BY position`,
    [createdPlan.id]
  );
  assert.equal(storedWaypoints.rowCount, waypoints.length);
  storedWaypoints.rows.forEach((row, index) => {
    const expected = waypoints[index];
    assert.equal(row.id, expected.id);
    assert.equal(row.label, expected.label);
    assert.equal(row.notes, expected.notes);
    assert.equal(row.position, index);
    assert.ok(Math.abs(Number(row.latitude) - expected.latitude) < 1e-9);
    assert.ok(Math.abs(Number(row.longitude) - expected.longitude) < 1e-9);
  });

  // The API read path must agree with the stored rows.
  const fetched = await request(`/api/plans/${createdPlan.id}`);
  assert.equal(fetched.status, 200);
  const savedPlan = await fetched.json();
  assert.deepEqual(savedPlan.selectedTrails.map((trail) => trail.id), bulkTrailIds);
  assert.deepEqual(savedPlan.waypoints.map((waypoint) => waypoint.id), waypoints.map((w) => w.id));
  assert.equal(savedPlan.waypoints[39].label, "Waypoint 39");
  assert.equal(savedPlan.waypoints[39].notes, null);
  assert.equal(savedPlan.waypoints[38].notes, "Note for waypoint 38");

  // An update replaces both sets wholesale: a different trail selection and a
  // smaller waypoint list must fully overwrite the batched originals.
  const replacementTrailId = randomUUID();
  await db.query(
    `INSERT INTO trails (id, name, description, difficulty, source, source_url, source_license, geom)
     VALUES ($1, 'Replacement Fixture Trail', NULL, 'easy', 'integration-test', NULL, 'CC0-1.0',
             ST_Multi(ST_GeomFromText('LINESTRING(-71 42, -71.01 42.01)', 4326)))`,
    [replacementTrailId]
  );
  try {
    const updated = await request(`/api/plans/${createdPlan.id}`, {
      method: "PUT",
      token: bulkToken,
      body: JSON.stringify({
        ...bulkPlan,
        name: "Bulk insert test hike (updated)",
        trailIds: [replacementTrailId],
        waypoints: waypoints.slice(0, 5)
      })
    });
    assert.equal(updated.status, 200);
    const refetched = await request(`/api/plans/${createdPlan.id}`);
    const updatedPlan = await refetched.json();
    assert.deepEqual(updatedPlan.selectedTrails.map((trail) => trail.id), [replacementTrailId]);
    assert.deepEqual(updatedPlan.waypoints.map((waypoint) => waypoint.id),
      waypoints.slice(0, 5).map((waypoint) => waypoint.id));
    const remainingWaypoints = await db.query(
      "SELECT 1 FROM waypoints WHERE plan_id = $1",
      [createdPlan.id]
    );
    assert.equal(remainingWaypoints.rowCount, 5);
  } finally {
    await db.query("DELETE FROM trails WHERE id = $1", [replacementTrailId]);
  }

  } finally {
    await db.query("DELETE FROM plans WHERE id = $1", [createdPlan.id]);
    await db.query(
      "DELETE FROM plan_owner_tokens WHERE owner_token_hash = $1",
      [createHash("sha256").update(bulkToken).digest("hex")]
    );
  }
});

test("plan access tokens can be rotated and revoked", async () => {
  // Use a dedicated token so revoking it cannot touch plans from other tests.
  const rotationToken = `${randomUUID()}${randomUUID()}`;
  const rotationTokenHash = createHash("sha256").update(rotationToken).digest("hex");
  await db.query("DELETE FROM plans WHERE owner_token_hash = $1", [rotationTokenHash]);
  await db.query("DELETE FROM plan_owner_tokens WHERE owner_token_hash = $1", [rotationTokenHash]);

  const loopRoute = await createLoopRouteFixture();
  const rotatePlan = {
    name: "Rotation test hike",
    isPublic: false,
    trailIds: [],
    route: loopRoute,
    waypoints: []
  };
  const created = await request("/api/plans", {
    method: "POST",
    token: rotationToken,
    body: JSON.stringify(rotatePlan)
  });
  assert.equal(created.status, 201);
  const createdPlan = await created.json();

  // An unknown token (no plans, no rotation record) cannot migrate: there is nothing
  // recorded for it to take over.
  const migrateUnknown = await request("/api/plans/migrate-token", {
    method: "POST",
    token: randomUUID() + randomUUID(),
    body: JSON.stringify({ newToken: `${randomUUID()}${randomUUID()}` })
  });
  assert.equal(migrateUnknown.status, 401);
  assert.match((await migrateUnknown.json()).error, /no migration record/i);

  // Revoking the current token deletes its plans and records the hash as revoked.
  const revoke = await request("/api/plans/revoke-token", {
    method: "POST",
    token: rotationToken
  });
  assert.equal(revoke.status, 200);
  assert.equal((await revoke.json()).deletedPlans, 1);
  const revokedRow = await db.query(
    "SELECT revoked FROM plan_owner_tokens WHERE owner_token_hash = $1",
    [rotationTokenHash]
  );
  assert.equal(revokedRow.rows[0].revoked, true);

  // The revoked token is denied everywhere: listing, fetching, migrating.
  const listAfterRevoke = await request("/api/plans", { token: rotationToken });
  assert.equal(listAfterRevoke.status, 401);
  assert.match((await listAfterRevoke.json()).error, /revoked/i);
  const migrateRevoked = await request("/api/plans/migrate-token", {
    method: "POST",
    token: rotationToken,
    body: JSON.stringify({ newToken: `${randomUUID()}${randomUUID()}` })
  });
  assert.equal(migrateRevoked.status, 401);
  assert.match((await migrateRevoked.json()).error, /revoked/i);

  // A fresh token with no plans cannot migrate: it has no rotation record, so
  // there is nothing for a second token to take over.
  const brandNewToken = `${randomUUID()}${randomUUID()}`;
  const migrateNoPlans = await request("/api/plans/migrate-token", {
    method: "POST",
    token: brandNewToken,
    body: JSON.stringify({ newToken: `${randomUUID()}${randomUUID()}` })
  });
  assert.equal(migrateNoPlans.status, 401);
  assert.match((await migrateNoPlans.json()).error, /no migration record/i);

  // A fresh token with a private plan can rotate to a second token; the plan moves
  // over intact (re-encrypted under the new hash) and the old one becomes rotated-out.
  const firstToken = `${randomUUID()}${randomUUID()}`;
  const firstTokenHash = createHash("sha256").update(firstToken).digest("hex");
  const secondToken = `${randomUUID()}${randomUUID()}`;
  const createdAgain = await request("/api/plans", {
    method: "POST",
    token: firstToken,
    body: JSON.stringify(rotatePlan)
  });
  assert.equal(createdAgain.status, 201);
  const rotatedPlan = await createdAgain.json();

  const migrate = await request("/api/plans/migrate-token", {
    method: "POST",
    token: firstToken,
    body: JSON.stringify({ newToken: secondToken })
  });
  assert.equal(migrate.status, 200);
  assert.equal((await migrate.json()).migratedPlans, 1);

  // The plan is fully readable under the new token, including its encrypted payload.
  const readWithNew = await request(`/api/plans/${rotatedPlan.id}`, { token: secondToken });
  assert.equal(readWithNew.status, 200);
  assert.equal((await readWithNew.json()).name, rotatePlan.name);
  const listWithNew = await request("/api/plans", { token: secondToken });
  assert.equal((await listWithNew.json()).plans[0].name, rotatePlan.name);

  // The old token no longer owns anything: it is denied for reads and can no longer
  // migrate (its plans belong to the token that took them over).
  const listWithOld = await request("/api/plans", { token: firstToken });
  assert.equal(listWithOld.status, 401);
  assert.match((await listWithOld.json()).error, /rotated/i);
  const readWithOld = await request(`/api/plans/${rotatedPlan.id}`, { token: firstToken });
  assert.equal(readWithOld.status, 404);

  // Migration requires a valid replacement token. Use secondToken, which still owns
  // the migrated plan and is therefore allowed to migrate.
  const migrateBadBody = await request("/api/plans/migrate-token", {
    method: "POST",
    token: secondToken,
    body: JSON.stringify({ newToken: "short" })
  });
  assert.equal(migrateBadBody.status, 400);

  // Revoking the second token deletes the migrated plan. The first token is now
  // rotated-out (it owns no plans), so it can no longer migrate either.
  const revokeSecond = await request("/api/plans/revoke-token", {
    method: "POST",
    token: secondToken
  });
  assert.equal(revokeSecond.status, 200);
  assert.equal((await revokeSecond.json()).deletedPlans, 1);
  const migrateAfterRevoke = await request("/api/plans/migrate-token", {
    method: "POST",
    token: firstToken,
    body: JSON.stringify({ newToken: `${randomUUID()}${randomUUID()}` })
  });
  assert.equal(migrateAfterRevoke.status, 401);

  await db.query("DELETE FROM plan_owner_tokens WHERE owner_token_hash = ANY($1::text[])", [
    [rotationTokenHash, firstTokenHash]
  ]);
});

// Regression: ownerTokenStatus() reports a brand-new token (no plans, no rotation
// record) as "current", which is correct for requireActiveOwnerToken — a first-time
// user must be able to create plans. Migration has to distinguish that case itself by
// checking plan ownership; otherwise a token with nothing to migrate gets a 200.
test("token migration requires the token to actually own a plan", async () => {
  const migrateWith = (token) => request("/api/plans/migrate-token", {
    method: "POST",
    token,
    body: JSON.stringify({ newToken: `${randomUUID()}${randomUUID()}` })
  });

  // A brand-new token is still a valid identity for reading and creating plans...
  const freshToken = `${randomUUID()}${randomUUID()}`;
  const freshHash = createHash("sha256").update(freshToken).digest("hex");
  await db.query("DELETE FROM plans WHERE owner_token_hash = $1", [freshHash]);

  const listFresh = await request("/api/plans", { token: freshToken });
  assert.equal(listFresh.status, 200, "a brand-new token may still list its (empty) plans");

  // ...but it cannot migrate, because there is nothing recorded to take over.
  const migrateFresh = await migrateWith(freshToken);
  assert.equal(migrateFresh.status, 401);
  assert.match((await migrateFresh.json()).error, /no migration record/i);

  // Once that same token owns a plan, migration succeeds — proving the guard keys off
  // plan ownership rather than rejecting every brand-new hash outright.
  const loopRoute = await createLoopRouteFixture();
  const createdPlan = await request("/api/plans", {
    method: "POST",
    token: freshToken,
    body: JSON.stringify({
      name: "Migration ownership fixture",
      isPublic: false,
      trailIds: [],
      route: loopRoute,
      waypoints: []
    })
  });
  assert.equal(createdPlan.status, 201);

  const migrateOwned = await migrateWith(freshToken);
  assert.equal(migrateOwned.status, 200);
  assert.equal((await migrateOwned.json()).migratedPlans, 1);

  // The plan moved off this hash and onto the new one.
  const stillOwned = await db.query(
    "SELECT count(*)::int AS n FROM plans WHERE owner_token_hash = $1", [freshHash]);
  assert.equal(stillOwned.rows[0].n, 0, "the migrated-away token owns no plans");

  const listAfterMigration = await request("/api/plans", { token: freshToken });
  assert.equal(listAfterMigration.status, 401, "the migrated-away token can no longer read plans");
});

test("legacy private plan migration requires encryption and preserves data", async () => {
  const legacyPlanId = randomUUID();
  const legacyWaypointId = randomUUID();
  await db.query(
    `INSERT INTO plans
       (id, name, is_public, owner_token_hash, route_geom, route_distance_m, route_provider)
     VALUES ($1, 'Legacy private hike', false, $2,
             ST_SetSRID(ST_GeomFromText('LINESTRING(-71 42, -71.01 42.01)'), 4326),
             1234, 'Legacy routing')`,
    [legacyPlanId, ownerTokenHash]
  );
  await db.query(
    "INSERT INTO plan_trails (plan_id, trail_id, position) VALUES ($1, $2, 0)",
    [legacyPlanId, trailId]
  );
  await db.query(
    `INSERT INTO waypoints (id, plan_id, label, notes, position, geom)
     VALUES ($1, $2, 'Legacy trailhead', 'private waypoint note', 0,
             ST_SetSRID(ST_MakePoint(-71, 42), 4326))`,
    [legacyWaypointId, legacyPlanId]
  );
  const migrationScript = resolve(process.cwd(), "apps/api/dist/db/migrate.js");
  const apiWorkingDirectory = resolve(process.cwd(), "apps/api");
  const missingKeyMigration = spawnSync(process.execPath, [migrationScript], {
    cwd: apiWorkingDirectory,
    env: { ...process.env, DATABASE_URL: databaseUrl, USER_DATA_ENCRYPTION_KEY: "" },
    encoding: "utf8"
  });
  assert.notEqual(missingKeyMigration.status, 0);
  assert.match(missingKeyMigration.stderr, /USER_DATA_ENCRYPTION_KEY is required/);
  assert.equal((await db.query("SELECT name FROM plans WHERE id = $1", [legacyPlanId])).rows[0].name, "Legacy private hike");
  assert.equal((await db.query("SELECT 1 FROM waypoints WHERE plan_id = $1", [legacyPlanId])).rowCount, 1);

  const migration = spawnSync(process.execPath, [migrationScript], {
    cwd: apiWorkingDirectory,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      USER_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64")
    },
    encoding: "utf8"
  });
  assert.equal(migration.status, 0, migration.stderr);
  const encryptedLegacy = await db.query(
    `SELECT name, route_geom IS NULL AS route_is_null, private_payload_ciphertext
     FROM plans WHERE id = $1`,
    [legacyPlanId]
  );
  assert.equal(encryptedLegacy.rows[0].name, "Private plan");
  assert.equal(encryptedLegacy.rows[0].route_is_null, true);
  assert.equal(encryptedLegacy.rows[0].private_payload_ciphertext.includes("private waypoint note"), false);
  assert.equal((await db.query("SELECT 1 FROM waypoints WHERE plan_id = $1", [legacyPlanId])).rowCount, 0);
  assert.equal((await db.query("SELECT 1 FROM plan_trails WHERE plan_id = $1", [legacyPlanId])).rowCount, 0);
  const migratedPlanResponse = await request(`/api/plans/${legacyPlanId}`, { token: ownerToken });
  assert.equal(migratedPlanResponse.status, 200);
  const migratedPlan = await migratedPlanResponse.json();
  assert.equal(migratedPlan.name, "Legacy private hike");
  assert.equal(migratedPlan.waypoints[0].notes, "private waypoint note");
  assert.equal(migratedPlan.selectedTrails[0].id, trailId);
});

test("plan creation rate-limits repeated write requests", async () => {
  const statuses = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const response = await request("/api/plans", {
      method: "POST",
      token: ownerToken,
      body: JSON.stringify({})
    });
    statuses.push(response.status);
  }
  assert.ok(
    statuses.includes(429),
    `repeated plan writes should eventually be rate-limited; received ${statuses.join(", ")}`
  );
  assert.ok(statuses.every((status) => status === 400 || status === 429));
});

test("production API configuration refuses insecure origins and database transport", () => {
  const configImport = "import('./apps/api/dist/config.js')";
  const baseEnvironment = {
    ...process.env,
    DATABASE_URL: "postgres://openhike:example@localhost:5432/openhike",
    NODE_ENV: "production",
    ROUTING_PROVIDER: "valhalla",
    VALHALLA_API_BASE_URL: "https://router.example.test",
    WEATHER_API_BASE_URL: "https://api.open-meteo.com/v1/forecast",
    OIDC_ISSUER_URL: "https://identity.example.test",
    OIDC_AUDIENCE: "openhike-api",
    USER_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64")
  };
  const unsupportedRouter = spawnSync(process.execPath, ["--input-type=module", "-e", configImport], {
    cwd: process.cwd(),
    env: { ...baseEnvironment, ROUTING_PROVIDER: "openrouteservice" },
    encoding: "utf8"
  });
  assert.notEqual(unsupportedRouter.status, 0);
  assert.match(unsupportedRouter.stderr, /ROUTING_PROVIDER/);

  const insecure = spawnSync(process.execPath, ["--input-type=module", "-e", configImport], {
    cwd: process.cwd(),
    env: { ...baseEnvironment, DATABASE_SSL_MODE: "disable", WEB_ORIGIN: "http://example.test" },
    encoding: "utf8"
  });
  assert.notEqual(insecure.status, 0);
  assert.match(insecure.stderr, /DATABASE_SSL_MODE=verify-full/);

  const insecureOrigin = spawnSync(process.execPath, ["--input-type=module", "-e", configImport], {
    cwd: process.cwd(),
    env: { ...baseEnvironment, DATABASE_SSL_MODE: "verify-full", WEB_ORIGIN: "http://example.test" },
    encoding: "utf8"
  });
  assert.notEqual(insecureOrigin.status, 0);
  assert.match(insecureOrigin.stderr, /WEB_ORIGIN must use HTTPS/);

  const insecureIssuer = spawnSync(process.execPath, ["--input-type=module", "-e", configImport], {
    cwd: process.cwd(),
    env: {
      ...baseEnvironment,
      DATABASE_SSL_MODE: "verify-full",
      WEB_ORIGIN: "https://example.test",
      OIDC_ISSUER_URL: "http://identity.example.test"
    },
    encoding: "utf8"
  });
  assert.notEqual(insecureIssuer.status, 0);
  assert.match(insecureIssuer.stderr, /OIDC_ISSUER_URL must use HTTPS/);

  const secure = spawnSync(process.execPath, ["--input-type=module", "-e", configImport], {
    cwd: process.cwd(),
    env: { ...baseEnvironment, DATABASE_SSL_MODE: "verify-full", WEB_ORIGIN: "https://example.test" },
    encoding: "utf8"
  });
  assert.equal(secure.status, 0, secure.stderr);
});
