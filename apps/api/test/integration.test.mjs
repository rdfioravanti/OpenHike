import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import "dotenv/config";
import pg from "pg";

const port = Number(process.env.API_PORT ?? 3101);
const baseUrl = `http://127.0.0.1:${port}`;
const databaseUrl = process.env.DATABASE_URL;
const ownerToken = `${randomUUID()}${randomUUID()}`;
const ownerTokenHash = createHash("sha256").update(ownerToken).digest("hex");
const trailId = randomUUID();
const db = databaseUrl ? new pg.Pool({ connectionString: databaseUrl }) : null;
let apiProcess;
let apiOutput = "";

function request(path, { token, ...options } = {}) {
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (options.body) headers.set("Content-Type", "application/json");
  return fetch(`${baseUrl}${path}`, { ...options, headers });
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

before(async () => {
  assert.ok(databaseUrl, "DATABASE_URL is required for API integration tests.");
  assert.ok(db, "Database test pool was not initialized.");
  await db.query(
    `INSERT INTO trails (id, name, description, difficulty, source, source_url, source_license, geom)
     VALUES ($1, 'Integration Test Trail', 'Test fixture', 'easy', 'integration-test',
             NULL, 'CC0-1.0',
             ST_Multi(ST_GeomFromText('LINESTRING(-71 42, -71.01 42.01)', 4326)))`,
    [trailId]
  );

  apiProcess = spawn(
    process.execPath,
    ["apps/api/dist/server.js"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        API_PORT: String(port),
        WEB_ORIGIN: process.env.WEB_ORIGIN ?? "http://localhost:5173"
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
    await db.end();
  }
  if (apiProcess && apiProcess.exitCode === null) {
    apiProcess.kill();
    await Promise.race([
      new Promise((resolve) => apiProcess.once("exit", resolve)),
      delay(5_000)
    ]);
  }
});

test("API validates requests and persists trails and shareable plans", async () => {
  const health = await request("/healthz");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok", database: "ok" });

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
  assert.equal(trail.geometry.type, "MultiLineString");

  const waypointId = randomUUID();
  const privatePlan = {
    name: "Private test hike",
    isPublic: false,
    trailIds: [trailId],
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

  const privateWithoutToken = await request(`/api/plans/${createdPrivate.id}`);
  assert.equal(privateWithoutToken.status, 404);
  const privateWithToken = await request(`/api/plans/${createdPrivate.id}`, { token: ownerToken });
  assert.equal(privateWithToken.status, 200);
  const savedPrivate = await privateWithToken.json();
  assert.deepEqual(savedPrivate.selectedTrails, [{ id: trailId, name: "Integration Test Trail" }]);
  assert.equal(savedPrivate.waypoints[0].id, waypointId);

  const publicPlan = {
    name: "Public test hike",
    isPublic: true,
    trailIds: [],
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
  assert.equal((await publicWithoutToken.json()).name, publicPlan.name);

  const invalidPlan = await request("/api/plans", {
    method: "POST",
    token: ownerToken,
    body: JSON.stringify({ ...publicPlan, name: "" })
  });
  assert.equal(invalidPlan.status, 400);
});
