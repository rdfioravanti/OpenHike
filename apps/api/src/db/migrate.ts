import "../config.js";
import pg from "pg";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { env } from "../config.js";
import { databaseConnectionOptions } from "./ssl.js";
import { encryptUserData } from "../security/user-data.js";
import type { SavedPlan } from "@openhike/shared";

const migrationsDirectory = resolve(process.cwd(), "../../database/migrations");
const client = new pg.Client({
  ...databaseConnectionOptions(env.DATABASE_URL)
});

async function encryptLegacyPrivatePlans(): Promise<void> {
  await client.query("BEGIN");
  try {
    const result = await client.query(
      `SELECT id, name, owner_token_hash,
              ST_AsGeoJSON(route_geom)::json AS route_geometry,
              route_distance_m, route_duration_s, route_ascent_m, route_descent_m,
              elevation_profile, route_provider, route_warnings, route_instructions,
              route_is_loop
       FROM plans
       WHERE NOT is_public AND private_payload_ciphertext IS NULL
       FOR UPDATE`
    );
    if (!result.rowCount) {
      await client.query("COMMIT");
      return;
    }
    if (!env.USER_DATA_ENCRYPTION_KEY) {
      throw new Error(
        "USER_DATA_ENCRYPTION_KEY is required to encrypt existing private plans before migration."
      );
    }

    for (const plan of result.rows) {
      const trailResult = await client.query(
        "SELECT trail_id FROM plan_trails WHERE plan_id = $1 ORDER BY position",
        [plan.id]
      );
      const waypointResult = await client.query(
        `SELECT id, label, notes, ST_Y(geom) AS latitude, ST_X(geom) AS longitude
         FROM waypoints WHERE plan_id = $1 ORDER BY position`,
        [plan.id]
      );
      const route: SavedPlan["route"] = plan.route_geometry
        ? {
            geometry: plan.route_geometry,
            distanceMeters: Number(plan.route_distance_m),
            durationSeconds: plan.route_duration_s === null
              ? null
              : Number(plan.route_duration_s),
            ascentMeters: plan.route_ascent_m === null
              ? null
              : Number(plan.route_ascent_m),
            descentMeters: plan.route_descent_m === null
              ? null
              : Number(plan.route_descent_m),
            elevationProfile: plan.elevation_profile ?? [],
            instructions: plan.route_instructions ?? [],
            warnings: plan.route_warnings ?? [],
            trailCoveragePercent: null,
            isLoop: Boolean(plan.route_is_loop),
            provider: plan.route_provider ?? "Unknown"
          }
        : null;
      const payload = {
        name: plan.name,
        trailIds: trailResult.rows.map((row) => row.trail_id),
        route,
        waypoints: waypointResult.rows.map((waypoint) => ({
          id: waypoint.id,
          label: waypoint.label,
          notes: waypoint.notes,
          latitude: Number(waypoint.latitude),
          longitude: Number(waypoint.longitude)
        }))
      };
      const encrypted = encryptUserData(
        payload,
        `private-plan:${plan.id}:${plan.owner_token_hash}`
      );
      await client.query(
        `UPDATE plans
         SET name = 'Private plan', route_geom = NULL, route_distance_m = NULL,
             route_duration_s = NULL, route_ascent_m = NULL, route_descent_m = NULL,
             elevation_profile = NULL, route_provider = NULL, route_warnings = NULL,
             route_instructions = NULL, route_is_loop = false,
             private_payload_ciphertext = $1
         WHERE id = $2`,
        [encrypted, plan.id]
      );
      await client.query("DELETE FROM plan_trails WHERE plan_id = $1", [plan.id]);
      await client.query("DELETE FROM waypoints WHERE plan_id = $1", [plan.id]);
    }

    await client.query("COMMIT");
    console.log(`Encrypted ${result.rowCount} existing private plan(s).`);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

try {
  await client.connect();
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  const files = (await readdir(migrationsDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const name of files) {
    const alreadyApplied = await client.query(
      "SELECT 1 FROM schema_migrations WHERE name = $1",
      [name]
    );
    if (alreadyApplied.rowCount) continue;

    const sql = await readFile(resolve(migrationsDirectory, name), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
      console.log(`Applied migration ${name}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  await encryptLegacyPrivatePlans();
} catch (error) {
  console.error("Database migration failed:", error);
  process.exitCode = 1;
} finally {
  await client.end();
}
