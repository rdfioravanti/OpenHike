import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  planInputSchema,
  type PlanSummary,
  type SavedPlan,
  type TrailFeatureCollection
} from "@openhike/shared";
import { env } from "./config.js";
import { pool } from "./db/pool.js";

const app = Fastify({ logger: true, bodyLimit: 256 * 1024 });
await app.register(cors, { origin: env.WEB_ORIGIN });

function capabilityHash(request: FastifyRequest): string | null {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length).trim();
  if (token.length < 20 || token.length > 200) return null;
  return createHash("sha256").update(token).digest("hex");
}

function requireOwnerToken(request: FastifyRequest, reply: FastifyReply): string | null {
  const hash = capabilityHash(request);
  if (hash) return hash;
  reply.code(401).send({ error: "A valid plan access token is required." });
  return null;
}

app.get("/healthz", async (_request, reply) => {
  try {
    await pool.query("SELECT 1");
    return { status: "ok", database: "ok" };
  } catch (error) {
    app.log.error(error, "Database health check failed");
    return reply.code(503).send({ status: "error", database: "unavailable" });
  }
});

app.get<{ Querystring: { bbox?: string } }>("/api/trails", async (request, reply) => {
  let bounds: [number, number, number, number] | undefined;
  if (request.query.bbox) {
    const values = request.query.bbox.split(",").map(Number);
    if (
      values.length !== 4 ||
      values.some((value) => !Number.isFinite(value)) ||
      values[0] < -180 || values[0] > 180 ||
      values[2] < -180 || values[2] > 180 ||
      values[1] < -90 || values[1] > 90 ||
      values[3] < -90 || values[3] > 90 ||
      values[0] === values[2] || values[1] >= values[3]
    ) {
      return reply.code(400).send({ error: "bbox must be minLon,minLat,maxLon,maxLat." });
    }
    bounds = values as [number, number, number, number];
  }

  const crossesAntimeridian = bounds !== undefined && bounds[0] > bounds[2];
  const result = bounds
    ? await pool.query(
        `SELECT id, name, description, difficulty, source, source_license,
                ST_AsGeoJSON(geom)::json AS geometry
         FROM trails
         WHERE ${
           crossesAntimeridian
             ? `(geom && ST_MakeEnvelope($1, $2, 180, $4, 4326)
                 OR geom && ST_MakeEnvelope(-180, $2, $3, $4, 4326))`
             : "geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)"
         }
         ORDER BY name
         LIMIT 1000`,
        bounds
      )
    : await pool.query(
        `SELECT id, name, description, difficulty, source, source_license,
                ST_AsGeoJSON(geom)::json AS geometry
         FROM trails
         ORDER BY name
         LIMIT 1000`
      );

  const collection: TrailFeatureCollection = {
    type: "FeatureCollection",
    features: result.rows.map((row) => ({
      type: "Feature",
      id: row.id,
      geometry: row.geometry,
      properties: {
        id: row.id,
        name: row.name,
        description: row.description,
        difficulty: row.difficulty,
        source: row.source,
        sourceLicense: row.source_license
      }
    }))
  };
  return collection;
});

app.get("/api/plans", async (request, reply) => {
  const ownerHash = requireOwnerToken(request, reply);
  if (!ownerHash) return;

  const result = await pool.query(
    `SELECT id, name, is_public AS "isPublic", updated_at AS "updatedAt"
     FROM plans WHERE owner_token_hash = $1
     ORDER BY updated_at DESC LIMIT 100`,
    [ownerHash]
  );
  return result.rows as PlanSummary[];
});

app.get<{ Params: { id: string } }>("/api/plans/:id", async (request, reply) => {
  if (!z.string().uuid().safeParse(request.params.id).success) {
    return reply.code(400).send({ error: "Plan ID must be a UUID." });
  }
  const tokenHash = capabilityHash(request);
  const result = await pool.query(
    `SELECT id, name, is_public AS "isPublic", updated_at AS "updatedAt",
            owner_token_hash
     FROM plans WHERE id = $1`,
    [request.params.id]
  );
  const plan = result.rows[0];
  if (!plan) return reply.code(404).send({ error: "Plan not found." });
  if (!plan.isPublic && tokenHash !== plan.owner_token_hash) {
    return reply.code(404).send({ error: "Plan not found." });
  }

  const waypointResult = await pool.query(
    `SELECT id, label, notes, position,
            ST_Y(geom) AS latitude, ST_X(geom) AS longitude
     FROM waypoints WHERE plan_id = $1 ORDER BY position`,
    [request.params.id]
  );
  const trailResult = await pool.query(
    `SELECT t.id, t.name
     FROM plan_trails pt
     JOIN trails t ON t.id = pt.trail_id
     WHERE pt.plan_id = $1
     ORDER BY pt.position`,
    [request.params.id]
  );
  const savedPlan: SavedPlan = {
    id: plan.id,
    name: plan.name,
    isPublic: plan.isPublic,
    updatedAt: new Date(plan.updatedAt).toISOString(),
    selectedTrails: trailResult.rows,
    waypoints: waypointResult.rows.map((row) => ({
      id: row.id,
      label: row.label,
      notes: row.notes,
      latitude: Number(row.latitude),
      longitude: Number(row.longitude)
    }))
  };
  return savedPlan;
});

app.post<{ Body: unknown }>("/api/plans", async (request, reply) => {
  const ownerHash = requireOwnerToken(request, reply);
  if (!ownerHash) return;
  const parsed = planInputSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "Invalid plan.", details: parsed.error.flatten() });
  }

  const planId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO plans (id, name, is_public, owner_token_hash) VALUES ($1, $2, $3, $4)",
      [planId, parsed.data.name, parsed.data.isPublic, ownerHash]
    );
    for (const [position, trailId] of parsed.data.trailIds.entries()) {
      await client.query(
        "INSERT INTO plan_trails (plan_id, trail_id, position) VALUES ($1, $2, $3)",
        [planId, trailId, position]
      );
    }
    for (const [position, waypoint] of parsed.data.waypoints.entries()) {
      await client.query(
        `INSERT INTO waypoints (id, plan_id, label, notes, position, geom)
         VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326))`,
        [
          waypoint.id,
          planId,
          waypoint.label,
          waypoint.notes,
          position,
          waypoint.longitude,
          waypoint.latitude
        ]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return reply.code(201).send({ id: planId });
});

app.put<{ Params: { id: string }; Body: unknown }>("/api/plans/:id", async (request, reply) => {
  const ownerHash = requireOwnerToken(request, reply);
  if (!ownerHash) return;
  if (!z.string().uuid().safeParse(request.params.id).success) {
    return reply.code(400).send({ error: "Plan ID must be a UUID." });
  }
  const parsed = planInputSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "Invalid plan.", details: parsed.error.flatten() });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE plans SET name = $1, is_public = $2, updated_at = now()
       WHERE id = $3 AND owner_token_hash = $4`,
      [parsed.data.name, parsed.data.isPublic, request.params.id, ownerHash]
    );
    if (!updated.rowCount) {
      await client.query("ROLLBACK");
      return reply.code(404).send({ error: "Plan not found." });
    }
    await client.query("DELETE FROM plan_trails WHERE plan_id = $1", [request.params.id]);
    for (const [position, trailId] of parsed.data.trailIds.entries()) {
      await client.query(
        "INSERT INTO plan_trails (plan_id, trail_id, position) VALUES ($1, $2, $3)",
        [request.params.id, trailId, position]
      );
    }
    await client.query("DELETE FROM waypoints WHERE plan_id = $1", [request.params.id]);
    for (const [position, waypoint] of parsed.data.waypoints.entries()) {
      await client.query(
        `INSERT INTO waypoints (id, plan_id, label, notes, position, geom)
         VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326))`,
        [
          waypoint.id,
          request.params.id,
          waypoint.label,
          waypoint.notes,
          position,
          waypoint.longitude,
          waypoint.latitude
        ]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return { id: request.params.id };
});

app.setErrorHandler((error, _request, reply) => {
  app.log.error(error);
  return reply.code(500).send({ error: "An unexpected API error occurred." });
});

try {
  await app.listen({ port: env.API_PORT, host: "0.0.0.0" });
} catch (error) {
  app.log.error(error, "Failed to start API");
  await pool.end();
  process.exitCode = 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await app.close();
    await pool.end();
  });
}
