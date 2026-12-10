import Fastify, { type FastifyReply } from "fastify";
import compress from "@fastify/compress";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  hikeLogInputSchema,
  planInputSchema,
  routePreviewSchema,
  trailInputSchema,
  type PlanInput,
  type PlanPage,
  type PlanSummary,
  type SavedPlan,
  type TrailFeatureCollection,
  type RoutePreview
} from "@openhike/shared";
import { env } from "./config.js";
import { pool } from "./db/pool.js";
import { getRoutingReadiness, previewRoute, RoutingProviderError, RoutingUnavailableError } from "./services/routing.js";
import { ForecastUnavailableError, getWeatherReport, WeatherProviderError } from "./services/weather.js";
import { GeocodingProviderError, searchPlaces } from "./services/geocoding.js";
import { createGpx, GpxValidationError, parseGpx } from "./services/gpx.js";
import {
  InvalidAccessTokenError,
  OidcConfigurationError,
  OidcProviderUnavailableError,
  verifyAccessToken
} from "./security/oidc.js";
import { decryptUserData, encryptUserData, hashUserIdentifier } from "./security/user-data.js";

export type AuthorizationRequest = {
  headers: { authorization?: string | string[] };
};

// Bearer tokens are hashed for storage/comparison; OIDC access tokens are opaque
// and must be verified with the provider, so they only get a length sanity check.
function bearerTokenOf(request: AuthorizationRequest): string | null {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return null;
  return authorization.slice("Bearer ".length).trim();
}

export function capabilityHash(request: AuthorizationRequest): string | null {
  const token = bearerTokenOf(request);
  if (!token || token.length < 20 || token.length > 200) return null;
  return createHash("sha256").update(token).digest("hex");
}

// Classification of an owner token hash, resolved in a single round trip:
// - "current": the hash owns at least one plan, or has no record at all (a
//   brand-new token is current by definition).
// - "rotated": the hash was migrated away from; its plans belong to another token.
// - "revoked": the hash was permanently burned and can never read or mutate again.
type OwnerTokenStatus = "current" | "rotated" | "revoked";

async function ownerTokenStatus(ownerHash: string): Promise<OwnerTokenStatus> {
  const result = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM plans WHERE owner_token_hash = $1) AS current,
            (SELECT revoked FROM plan_owner_tokens WHERE owner_token_hash = $1) AS revoked`,
    [ownerHash]
  );
  if (result.rows[0]?.current) return "current";
  const revoked = result.rows[0]?.revoked;
  if (revoked === true) return "revoked";
  if (revoked === false) return "rotated";
  // A hash with no plans and no rotation record is a brand-new token: current.
  return "current";
}

// True when this token hash owns at least one stored plan. Migration needs this to
// tell a brand-new token apart from one that actually has plans to move; both report
// as "current" from ownerTokenStatus().
async function ownerHasPlans(ownerHash: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM plans WHERE owner_token_hash = $1) AS owned`,
    [ownerHash]
  );
  return result.rows[0]?.owned === true;
}

// Resolves the bearer token's hash, or replies 401 and returns null when the
// header is missing or malformed. Shared by every owner-token guard so the
// "no valid token" rejection exists in exactly one place.
function resolveOwnerTokenHash(
  request: AuthorizationRequest,
  reply: FastifyReply
): string | null {
  const hash = capabilityHash(request);
  if (!hash) {
    reply.code(401).send({ error: "A valid plan access token is required." });
    return null;
  }
  return hash;
}

// The migration endpoint accepts a current token so its owner can move stored plans
// to a new one; the old hash is then recorded as rotated-out. Revoked tokens are
// denied, and an already-rotated-out token cannot migrate again (its plans belong to
// whoever took them over). A brand-new token with no plans and no rotation record is
// also rejected: there is nothing recorded for it to take over, so migration would be
// meaningless. Only tokens that own at least one plan may migrate.
async function requireMigratableOwnerToken(
  request: AuthorizationRequest,
  reply: FastifyReply
): Promise<string | null> {
  const hash = resolveOwnerTokenHash(request, reply);
  if (!hash) return null;
  const status = await ownerTokenStatus(hash);
  if (status === "revoked") {
    reply.code(401).send({ error: "This plan access token has been revoked." });
    return null;
  }
  // A rotated-out token owns no plans and cannot migrate: its plans belong to the
  // token that took them over. ownerTokenStatus() reports a brand-new token as
  // "current" (correct for requireActiveOwnerToken, which must let a first-time user
  // create plans), so migration additionally requires that this hash actually owns a
  // plan; otherwise there is nothing recorded to take over.
  if (status !== "current" || !(await ownerHasPlans(hash))) {
    reply.code(401).send({
      error: "This plan access token has no migration record. Rotate it first, then migrate with the old token."
    });
    return null;
  }
  return hash;
}

// Every owner-token endpoint rejects rotated-out and revoked tokens up front, so a
// stale or burned token can never read, list, or mutate plans. A brand-new token
// (no plans yet, no rotation record) is current by definition.
async function requireActiveOwnerToken(
  request: AuthorizationRequest,
  reply: FastifyReply
): Promise<string | null> {
  const hash = resolveOwnerTokenHash(request, reply);
  if (!hash) return null;
  const status = await ownerTokenStatus(hash);
  if (status === "revoked") {
    reply.code(401).send({ error: "This plan access token has been revoked." });
    return null;
  }
  if (status === "rotated") {
    reply.code(401).send({
      error: "This plan access token has been rotated. Migrate your plans to a new token."
    });
    return null;
  }
  return hash;
}

// Records a token hash as current (or re-activates it) so revocation and rotation
// always have a record to work from. Called whenever a plan is created or migrated.
// Passing revoked = true records the hash as permanently denied instead.
async function recordActiveOwnerToken(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  ownerHash: string,
  revoked = false
): Promise<void> {
  await client.query(
    `INSERT INTO plan_owner_tokens (owner_token_hash, revoked) VALUES ($1, $2)
     ON CONFLICT (owner_token_hash) DO UPDATE SET revoked = $2`,
    [ownerHash, revoked]
  );
}

// Inserts a plan's selected trails and waypoints in one statement each instead of
// one round trip per row. Empty lists skip the query entirely, matching the prior
// loop behavior of inserting nothing.
async function insertPlanTrailsAndWaypoints(
  client: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  planId: string,
  trailIds: string[],
  waypoints: PlanInput["waypoints"]
): Promise<void> {
  if (trailIds.length > 0) {
    const values: unknown[] = [];
    const tuples = trailIds.map((_, position) => {
      values.push(planId, trailIds[position], position);
      const offset = position * 3;
      return `($${offset + 1}, $${offset + 2}, $${offset + 3})`;
    });
    await client.query(
      `INSERT INTO plan_trails (plan_id, trail_id, position) VALUES ${tuples.join(", ")}`,
      values
    );
  }
  if (waypoints.length > 0) {
    const values: unknown[] = [];
    const tuples = waypoints.map((waypoint, position) => {
      values.push(waypoint.id, planId, waypoint.label, waypoint.notes, position,
        waypoint.longitude, waypoint.latitude);
      const offset = position * 7;
      return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5},
        ST_SetSRID(ST_MakePoint($${offset + 6}, $${offset + 7}), 4326))`;
    });
    await client.query(
      `INSERT INTO waypoints (id, plan_id, label, notes, position, geom) VALUES ${tuples.join(", ")}`,
      values
    );
  }
}

export type AuthenticatedUser = {
  id: string;
  email: string | null;
  displayName: string | null;
};

type HikeLogPrivateData = {
  name: string;
  notes: string;
  hikedOn: string;
  distanceMeters: number | null;
  ascentMeters: number | null;
  descentMeters: number | null;
  trackPoints: ReturnType<typeof parseGpx> | null;
};

type PrivatePlanPayload = {
  name: string;
  trailIds: string[];
  route: SavedPlan["route"];
  waypoints: SavedPlan["waypoints"];
};

function hikeLogContext(userId: string, hikeId: string): string {
  return `hike-log:${userId}:${hikeId}`;
}

function privatePlanContext(planId: string, ownerTokenHash: string): string {
  return `private-plan:${planId}:${ownerTokenHash}`;
}

function privatePlanPayload(input: PlanInput): PrivatePlanPayload {
  return {
    name: input.name,
    trailIds: input.trailIds,
    route: input.route ?? null,
    waypoints: input.waypoints
  };
}

async function measureTrailCoverage(route: RoutePreview, trailIds: string[]): Promise<number | null> {
  const result = await pool.query(
    `WITH route AS (
       SELECT ST_SetSRID(ST_GeomFromGeoJSON($1), 4326) AS geom
     ),
     samples AS (
       SELECT ST_LineInterpolatePoint(
                route.geom,
                sample_index::double precision / sampling.sample_count
              ) AS geom
       FROM route
       CROSS JOIN LATERAL (
         SELECT LEAST(200, GREATEST(1, CEIL(ST_Length(route.geom::geography) / 100)::int))
           AS sample_count
       ) AS sampling
       CROSS JOIN LATERAL generate_series(0, sampling.sample_count)
         AS point_index(sample_index)
     ),
     matched AS (
       SELECT EXISTS (
         SELECT 1
         FROM trails AS trail
         WHERE trail.id = ANY($2::uuid[])
           AND trail.status = 'published'
           AND ST_DWithin(trail.geom::geography, sample.geom::geography, 30)
       ) AS on_trail
       FROM samples AS sample
     )
     SELECT COUNT(*) AS total,
            COUNT(*) FILTER (WHERE on_trail) AS matched
     FROM matched`,
    [JSON.stringify(route.geometry), trailIds]
  );
  const total = Number(result.rows[0]?.total ?? 0);
  if (!total) return null;
  return Math.round(Number(result.rows[0]?.matched ?? 0) * 100 / total);
}

async function requireAuthenticatedUser(
  request: AuthorizationRequest & { log: { warn: (...args: unknown[]) => void } },
  reply: FastifyReply
): Promise<AuthenticatedUser | null> {
  reply.header("Cache-Control", "no-store");
  if (!env.OIDC_ISSUER_URL || !env.OIDC_AUDIENCE) {
    reply.code(503).send({ error: "Account features require OIDC provider configuration." });
    return null;
  }
  const token = bearerTokenOf(request);
  if (!token || token.length > 16_384) {
    reply.code(401).send({ error: "A valid OIDC access token is required." });
    return null;
  }

  let identity;
  try {
    identity = await verifyAccessToken(token);
  } catch (error) {
    if (error instanceof OidcConfigurationError) {
      reply.code(503).send({ error: "Account authentication is not configured." });
      return null;
    }
    if (error instanceof OidcProviderUnavailableError) {
      request.log.warn({ err: error }, "OIDC provider is unavailable");
      reply.code(503).send({ error: "Account authentication is temporarily unavailable." });
      return null;
    }
    if (error instanceof InvalidAccessTokenError) {
      reply.code(401).send({ error: "The OIDC access token is invalid or expired." });
      return null;
    }
    throw error;
  }

  const subjectHash = hashUserIdentifier(`${identity.iss}\0${identity.sub}`);
  const userId = randomUUID();
  const verifiedEmail = identity.email_verified === true &&
    typeof identity.email === "string" &&
    identity.email.length <= 320
    ? identity.email.trim().toLowerCase()
    : null;
  const displayName = typeof identity.name === "string" && identity.name.length <= 200
    ? identity.name.trim()
    : null;
  const emailCiphertext = verifiedEmail
    ? encryptUserData(verifiedEmail, `user-email:${subjectHash}`)
    : null;
  const displayNameCiphertext = displayName
    ? encryptUserData(displayName, `user-name:${subjectHash}`)
    : null;
  const result = await pool.query(
    `INSERT INTO app_users
       (id, oidc_issuer, subject_hash, email_ciphertext, display_name_ciphertext)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (oidc_issuer, subject_hash) DO UPDATE
       SET email_ciphertext = COALESCE(EXCLUDED.email_ciphertext, app_users.email_ciphertext),
           display_name_ciphertext = COALESCE(EXCLUDED.display_name_ciphertext, app_users.display_name_ciphertext),
           updated_at = now()
     RETURNING id, subject_hash, email_ciphertext, display_name_ciphertext`,
    [userId, identity.iss, subjectHash, emailCiphertext, displayNameCiphertext]
  );
  const user = result.rows[0];
  return {
    id: user.id,
    email: user.email_ciphertext
      ? decryptUserData<string>(user.email_ciphertext, `user-email:${user.subject_hash}`)
      : null,
    displayName: user.display_name_ciphertext
      ? decryptUserData<string>(user.display_name_ciphertext, `user-name:${user.subject_hash}`)
      : null
  };
}

export function requireTrailEditor(request: AuthorizationRequest, reply: FastifyReply): boolean {
  if (!env.TRAIL_EDITOR_TOKEN) {
    reply.code(503).send({ error: "Trail authoring is disabled on this server." });
    return false;
  }
  const candidate = capabilityHash(request);
  if (!candidate) {
    reply.code(401).send({ error: "A trail editor token is required." });
    return false;
  }
  const expected = createHash("sha256").update(env.TRAIL_EDITOR_TOKEN).digest();
  const actual = Buffer.from(candidate, "hex");
  if (!timingSafeEqual(expected, actual)) {
    reply.code(403).send({ error: "The trail editor token is invalid." });
    return false;
  }
  return true;
}

// The stored route geometry is already a LineString with [longitude, latitude]
// pairs, so it serializes directly; the previous copy of each coordinate was a
// no-op remap.
function routeGeometryJson(route: ReturnType<typeof planInputSchema.parse>["route"]): string | null {
  if (!route) return null;
  return JSON.stringify({
    type: "LineString",
    coordinates: route.geometry.coordinates
  });
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export async function buildApp() {
  const app = Fastify({
    logger: true,
    bodyLimit: 256 * 1024,
    trustProxy: env.TRUST_PROXY
  });
  // Compress JSON responses (GeoJSON trail collections compress ~85-90%). Brotli is
  // negotiated when the client supports it; gzip is the fallback.
  await app.register(compress, { encodings: ["br", "gzip"] });
  await app.register(cors, { origin: env.WEB_ORIGIN });
  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    hsts: env.NODE_ENV === "production"
      ? { maxAge: 15_552_000, includeSubDomains: true }
      : false
  });
  await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });

  app.get("/healthz", async (_request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok", database: "ok" };
    } catch (error) {
      app.log.error(error, "Database health check failed");
      return reply.code(503).send({ status: "error", database: "unavailable" });
    }
  });

  app.get("/api/status", async () => ({
    routing: await getRoutingReadiness(),
    authenticationConfigured: Boolean(env.OIDC_ISSUER_URL && env.OIDC_AUDIENCE)
  }));

  app.get("/api/auth/me", async (request, reply) => {
    const user = await requireAuthenticatedUser(request, reply);
    return user ?? reply;
  });

  app.get("/api/logbook", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const user = await requireAuthenticatedUser(request, reply);
    if (!user) return;
    const result = await pool.query(
      `SELECT id, private_payload_ciphertext
       FROM hike_log_entries
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [user.id]
    );
    return result.rows
      .map((row) => {
        const privateData = decryptUserData<HikeLogPrivateData>(
          row.private_payload_ciphertext,
          hikeLogContext(user.id, row.id)
        );
        return {
          id: row.id,
          name: privateData.name,
          hikedOn: privateData.hikedOn,
          distanceMeters: privateData.distanceMeters,
          ascentMeters: privateData.ascentMeters,
          descentMeters: privateData.descentMeters
        };
      })
      .sort((first, second) => second.hikedOn.localeCompare(first.hikedOn));
  });

  app.post<{ Body: unknown }>("/api/logbook", {
    bodyLimit: 6 * 1024 * 1024,
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const user = await requireAuthenticatedUser(request, reply);
    if (!user) return;
    const parsed = hikeLogInputSchema.safeParse(request.body);
    if (!parsed.success || !isCalendarDate(parsed.data.hikedOn)) {
      return reply.code(400).send({ error: "Invalid hike log entry." });
    }

    let trackPoints: ReturnType<typeof parseGpx> | null = null;
    if (parsed.data.gpx !== undefined) {
      try {
        trackPoints = parseGpx(parsed.data.gpx);
      } catch (error) {
        if (error instanceof GpxValidationError) {
          return reply.code(400).send({ error: error.message });
        }
        throw error;
      }
    }

    const id = randomUUID();
    const privatePayload = encryptUserData({
      name: parsed.data.name,
      notes: parsed.data.notes,
      hikedOn: parsed.data.hikedOn,
      distanceMeters: parsed.data.distanceMeters,
      ascentMeters: parsed.data.ascentMeters,
      descentMeters: parsed.data.descentMeters,
      trackPoints
    }, hikeLogContext(user.id, id));
    await pool.query(
      `INSERT INTO hike_log_entries
         (id, user_id, private_payload_ciphertext)
       VALUES ($1, $2, $3)`,
      [id, user.id, privatePayload]
    );
    return reply.code(201).send({
      id,
      name: parsed.data.name,
      hikedOn: parsed.data.hikedOn,
      distanceMeters: parsed.data.distanceMeters,
      ascentMeters: parsed.data.ascentMeters,
      descentMeters: parsed.data.descentMeters
    });
  });

  app.get<{ Params: { id: string } }>("/api/logbook/:id/gpx", async (request, reply) => {
    const user = await requireAuthenticatedUser(request, reply);
    if (!user) return;
    if (!z.string().uuid().safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Hike ID must be a UUID." });
    }
    const result = await pool.query(
      `SELECT private_payload_ciphertext
       FROM hike_log_entries WHERE id = $1 AND user_id = $2`,
      [request.params.id, user.id]
    );
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: "Hike log entry not found." });
    const privateData = decryptUserData<{
      name: string;
      trackPoints: ReturnType<typeof parseGpx> | null;
    }>(row.private_payload_ciphertext, hikeLogContext(user.id, request.params.id));
    if (!privateData.trackPoints) {
      return reply.code(404).send({ error: "This hike log entry has no GPX track." });
    }
    return reply
      .type("application/gpx+xml; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="openhike-${request.params.id}.gpx"`)
      .header("X-Content-Type-Options", "nosniff")
      .send(createGpx(privateData.name, privateData.trackPoints));
  });

  app.get<{ Params: { id: string } }>("/api/logbook/:id", async (request, reply) => {
    const user = await requireAuthenticatedUser(request, reply);
    if (!user) return;
    if (!z.string().uuid().safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Hike ID must be a UUID." });
    }
    const result = await pool.query(
      `SELECT id, private_payload_ciphertext
       FROM hike_log_entries WHERE id = $1 AND user_id = $2`,
      [request.params.id, user.id]
    );
    const row = result.rows[0];
    if (!row) return reply.code(404).send({ error: "Hike log entry not found." });
    const privateData = decryptUserData<HikeLogPrivateData>(
      row.private_payload_ciphertext,
      hikeLogContext(user.id, row.id)
    );
    return {
      id: row.id,
      name: privateData.name,
      notes: privateData.notes,
      hikedOn: privateData.hikedOn,
      distanceMeters: privateData.distanceMeters,
      ascentMeters: privateData.ascentMeters,
      descentMeters: privateData.descentMeters
    };
  });

  app.delete<{ Params: { id: string } }>("/api/logbook/:id", async (request, reply) => {
    const user = await requireAuthenticatedUser(request, reply);
    if (!user) return;
    if (!z.string().uuid().safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Hike ID must be a UUID." });
    }
    const result = await pool.query(
      "DELETE FROM hike_log_entries WHERE id = $1 AND user_id = $2",
      [request.params.id, user.id]
    );
    if (!result.rowCount) return reply.code(404).send({ error: "Hike log entry not found." });
    return reply.code(204).send();
  });

  app.get<{ Querystring: {
    bbox?: string;
    query?: string;
    difficulty?: string;
    access?: string;
    maxDistanceMeters?: string;
  } }>("/api/trails", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const filters = z.object({
      bbox: z.string().max(100).optional(),
      query: z.string().trim().min(1).max(100).optional(),
      difficulty: z.enum(["easy", "moderate", "hard", "unknown"]).optional(),
      access: z.enum(["public", "permit_required", "private", "unknown"]).optional(),
      maxDistanceMeters: z.coerce.number().int().min(1).max(1_000_000).optional()
    }).safeParse(request.query);
    if (!filters.success) {
      return reply.code(400).send({ error: "Invalid trail search filters." });
    }

    let bounds: [number, number, number, number] | undefined;
    if (filters.data.bbox) {
      const values = filters.data.bbox.split(",").map(Number);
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
    const conditions = ["status = 'published'"];
    const values: unknown[] = [];
    const addValue = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (bounds) {
      const [minLongitude, minLatitude, maxLongitude, maxLatitude] = bounds;
      const minLon = addValue(minLongitude);
      const minLat = addValue(minLatitude);
      const maxLon = addValue(maxLongitude);
      const maxLat = addValue(maxLatitude);
      conditions.push(crossesAntimeridian
        ? `(geom && ST_MakeEnvelope(${minLon}, ${minLat}, 180, ${maxLat}, 4326)
            OR geom && ST_MakeEnvelope(-180, ${minLat}, ${maxLon}, ${maxLat}, 4326))`
        : `geom && ST_MakeEnvelope(${minLon}, ${minLat}, ${maxLon}, ${maxLat}, 4326)`);
    }
    if (filters.data.query) {
      // Case-insensitive substring match with the same semantics as the previous
      // strpos(lower(name), lower($n)) > 0 filter, but written so the pg_trgm GIN
      // index on lower(name) can serve it. LIKE is case-sensitive in Postgres, so
      // the pattern must be lowercased to match the lowercased column; without this
      // any term containing an uppercase letter matches nothing. Wildcards in user
      // input are escaped so they match literally instead of acting as LIKE patterns.
      const escapedQuery = filters.data.query.toLowerCase().replace(/[\\%_]/g, "\\$&");
      conditions.push(`lower(name) LIKE ${addValue(`%${escapedQuery}%`)} ESCAPE '\\'`);
    }
    if (filters.data.difficulty) {
      conditions.push(`difficulty = ${addValue(filters.data.difficulty)}`);
    }
    if (filters.data.access) {
      conditions.push(`access = ${addValue(filters.data.access)}`);
    }
    if (filters.data.maxDistanceMeters !== undefined) {
      conditions.push(`ST_Length(geom::geography) <= ${addValue(filters.data.maxDistanceMeters)}`);
    }
    const result = await pool.query(
      `SELECT id, name, description, difficulty, source, source_url, source_license,
              surface, access, access_notice AS "accessNotice",
              ST_Length(geom::geography) AS "distanceMeters",
              ST_AsGeoJSON(geom)::json AS geometry
       FROM trails
       WHERE ${conditions.join(" AND ")}
       ORDER BY name
       LIMIT 1000`,
      values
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
          sourceUrl: row.source_url,
          sourceLicense: row.source_license,
          surface: row.surface,
          access: row.access,
          accessNotice: row.accessNotice,
          distanceMeters: Number(row.distanceMeters)
        }
      }))
    };
    return collection;
  });

  app.get<{ Querystring: { q?: string } }>("/api/geocoding/search", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const input = z.object({
      q: z.string().trim().min(2).max(100)
    }).safeParse(request.query);
    if (!input.success) {
      return reply.code(400).send({ error: "Enter at least two characters to search for a place." });
    }
    try {
      return { results: await searchPlaces(input.data.q) };
    } catch (error) {
      if (error instanceof GeocodingProviderError) {
        request.log.warn({ err: error }, "Place search provider request failed");
        return reply.code(502).send({ error: error.message });
      }
      throw error;
    }
  });

  app.post<{ Body: unknown }>("/api/trails", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    if (!requireTrailEditor(request, reply)) return;
    const parsed = trailInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid trail.", details: parsed.error.flatten() });
    }
    const id = randomUUID();
    await pool.query(
      `INSERT INTO trails
        (id, name, description, difficulty, source, source_url, source_license, surface, access,
         access_notice, geom)
       VALUES ($1, $2, $3, $4, 'curated', $5, $6, $7, $8, $9,
               ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($10), 4326)))`,
      [
        id,
        parsed.data.name,
        parsed.data.description,
        parsed.data.difficulty,
        parsed.data.sourceUrl,
        parsed.data.sourceLicense,
        parsed.data.surface,
        parsed.data.access,
        parsed.data.accessNotice,
        JSON.stringify({ type: "LineString", coordinates: parsed.data.coordinates })
      ]
    );
    return reply.code(201).send({ id });
  });

  app.post<{ Body: unknown }>("/api/routes/preview", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const parsed = routePreviewSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "A route needs between two and 25 valid stops." });
    }
    try {
      const route = await previewRoute(parsed.data);
      const trailCoveragePercent = parsed.data.trailIds.length
        ? await measureTrailCoverage(route, parsed.data.trailIds)
        : null;
      const warnings = [...route.warnings];
      if (parsed.data.trailIds.length && trailCoveragePercent !== null && trailCoveragePercent < 80) {
        warnings.push(
          `${trailCoveragePercent}% of sampled route points are close to the selected trails. Routing follows the pedestrian network and is not constrained to selected trails.`
        );
      }
      return { ...route, trailCoveragePercent, warnings };
    } catch (error) {
      if (error instanceof RoutingUnavailableError) {
        return reply.code(503).send({ error: error.message });
      }
      if (error instanceof RoutingProviderError) {
        request.log.warn({ err: error }, "Route provider request failed");
        return reply.code(502).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get<{ Querystring: {
    latitude?: string;
    longitude?: string;
    date?: string;
    time?: string;
  } }>("/api/weather", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const input = z.object({
      latitude: z.coerce.number().min(-90).max(90),
      longitude: z.coerce.number().min(-180).max(180),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).default("12:00")
    }).safeParse(request.query);
    if (!input.success || !isCalendarDate(input.data.date)) {
      return reply.code(400).send({ error: "Valid coordinates, a YYYY-MM-DD date, and optional HH:MM time are required." });
    }
    try {
      return await getWeatherReport(
        input.data.latitude,
        input.data.longitude,
        input.data.date,
        input.data.time
      );
    } catch (error) {
      if (error instanceof ForecastUnavailableError) {
        return reply.code(422).send({ error: error.message });
      }
      if (error instanceof WeatherProviderError) {
        request.log.warn({ err: error }, "Weather provider request failed");
        return reply.code(502).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get<{ Querystring: { offset?: string; limit?: string } }>("/api/plans", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const ownerHash = await requireActiveOwnerToken(request, reply);
    if (!ownerHash) return;

    const pagination = z.object({
      offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(50)
    }).safeParse(request.query);
    if (!pagination.success) {
      return reply.code(400).send({ error: "offset and limit must be non-negative integers." });
    }

    const result = await pool.query(
      `SELECT id, name, is_public AS "isPublic", updated_at AS "updatedAt",
              owner_token_hash, private_payload_ciphertext AS "privatePayloadCiphertext"
       FROM plans WHERE owner_token_hash = $1
       ORDER BY updated_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [ownerHash, pagination.data.limit + 1, pagination.data.offset]
    );
    const rows = result.rows;
    const page: PlanPage = {
      plans: rows.slice(0, pagination.data.limit).map((row): PlanSummary => ({
        id: row.id,
        name: row.isPublic
          ? row.name
          : decryptUserData<PrivatePlanPayload>(
              row.privatePayloadCiphertext,
              privatePlanContext(row.id, row.owner_token_hash)
            ).name,
        isPublic: row.isPublic,
        updatedAt: new Date(row.updatedAt).toISOString()
      })),
      nextOffset: rows.length > pagination.data.limit
        ? pagination.data.offset + pagination.data.limit
        : null
    };
    return page;
  });

  app.delete<{ Params: { id: string } }>("/api/plans/:id", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const ownerHash = await requireActiveOwnerToken(request, reply);
    if (!ownerHash) return;
    if (!z.string().uuid().safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Plan ID must be a UUID." });
    }
    const result = await pool.query(
      "DELETE FROM plans WHERE id = $1 AND owner_token_hash = $2",
      [request.params.id, ownerHash]
    );
    if (!result.rowCount) return reply.code(404).send({ error: "Plan not found." });
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>("/api/plans/:id", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    if (!z.string().uuid().safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Plan ID must be a UUID." });
    }
    const tokenHash = capabilityHash(request);
    const result = await pool.query(
      `SELECT id, name, is_public AS "isPublic", updated_at AS "updatedAt",
              owner_token_hash, ST_AsGeoJSON(route_geom)::json AS "routeGeometry",
              route_distance_m AS "routeDistanceMeters",
              route_duration_s AS "routeDurationSeconds",
              route_ascent_m AS "routeAscentMeters",
              route_descent_m AS "routeDescentMeters",
              route_trail_coverage_percent AS "routeTrailCoveragePercent",
              elevation_profile AS "elevationProfile", route_provider AS "routeProvider",
              route_is_loop AS "routeIsLoop",
              route_warnings AS "routeWarnings",
              route_instructions AS "routeInstructions",
              private_payload_ciphertext AS "privatePayloadCiphertext"
       FROM plans WHERE id = $1`,
      [request.params.id]
    );
    const plan = result.rows[0];
    if (!plan) return reply.code(404).send({ error: "Plan not found." });
    if (!plan.isPublic && tokenHash !== plan.owner_token_hash) {
      return reply.code(404).send({ error: "Plan not found." });
    }

    if (!plan.isPublic) {
      const privateData = decryptUserData<PrivatePlanPayload>(
        plan.privatePayloadCiphertext,
        privatePlanContext(plan.id, plan.owner_token_hash)
      );
      const trailResult = privateData.trailIds.length
        ? await pool.query(
            `SELECT id, name, description, difficulty, surface, access,
                    access_notice AS "accessNotice",
                    ST_Length(geom::geography) AS "distanceMeters"
             FROM trails WHERE id = ANY($1::uuid[])`,
            [privateData.trailIds]
          )
        : { rows: [] };
      const trailsById = new Map(trailResult.rows.map((trail) => [trail.id, trail]));
      return {
        id: plan.id,
        name: privateData.name,
        isPublic: false,
        updatedAt: new Date(plan.updatedAt).toISOString(),
        selectedTrails: privateData.trailIds.flatMap((id) => {
          const trail = trailsById.get(id);
          return trail
            ? [{ ...trail, distanceMeters: Number(trail.distanceMeters) }]
            : [];
        }),
        route: privateData.route
          ? {
              ...privateData.route,
              instructions: privateData.route.instructions ?? [],
              trailCoveragePercent: privateData.route.trailCoveragePercent ?? null,
              isLoop: Boolean(privateData.route.isLoop)
            }
          : null,
        waypoints: privateData.waypoints
      } satisfies SavedPlan;
    }

    const waypointResult = await pool.query(
      `SELECT id, label, notes, position,
              ST_Y(geom) AS latitude, ST_X(geom) AS longitude
       FROM waypoints WHERE plan_id = $1 ORDER BY position`,
      [request.params.id]
    );
    const trailResult = await pool.query(
      `SELECT t.id, t.name, t.description, t.difficulty, t.surface, t.access,
              t.access_notice AS "accessNotice",
              ST_Length(t.geom::geography) AS "distanceMeters"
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
      selectedTrails: trailResult.rows.map((trail) => ({
        ...trail,
        distanceMeters: Number(trail.distanceMeters)
      })),
      route: plan.routeGeometry
        ? {
            geometry: plan.routeGeometry,
            distanceMeters: Number(plan.routeDistanceMeters),
            durationSeconds: plan.routeDurationSeconds === null
              ? null
              : Number(plan.routeDurationSeconds),
            ascentMeters: plan.routeAscentMeters === null
              ? null
              : Number(plan.routeAscentMeters),
            descentMeters: plan.routeDescentMeters === null
              ? null
              : Number(plan.routeDescentMeters),
            elevationProfile: plan.elevationProfile,
            instructions: plan.routeInstructions ?? [],
            warnings: plan.routeWarnings ?? [],
            trailCoveragePercent: plan.routeTrailCoveragePercent === null
              ? null
              : Number(plan.routeTrailCoveragePercent),
            isLoop: Boolean(plan.routeIsLoop),
            provider: plan.routeProvider
          }
        : null,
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

  app.post<{ Body: unknown }>("/api/plans", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const ownerHash = await requireActiveOwnerToken(request, reply);
    if (!ownerHash) return;
    const parsed = planInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid plan.", details: parsed.error.flatten() });
    }
    if (!parsed.data.isPublic && !env.USER_DATA_ENCRYPTION_KEY) {
      return reply.code(503).send({ error: "Private plan encryption is not configured." });
    }

    const planId = randomUUID();
    const route = parsed.data.isPublic ? parsed.data.route : null;
    const encryptedPrivatePlan = parsed.data.isPublic
      ? null
      : encryptUserData(
          privatePlanPayload(parsed.data),
          privatePlanContext(planId, ownerHash)
        );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO plans
          (id, name, is_public, owner_token_hash, route_geom, route_distance_m,
           route_duration_s, route_ascent_m, route_descent_m, elevation_profile, route_provider,
           route_warnings, route_trail_coverage_percent, route_instructions, route_is_loop,
           private_payload_ciphertext)
         VALUES ($1, $2, $3, $4,
           CASE WHEN $5::text IS NULL THEN NULL ELSE ST_SetSRID(ST_GeomFromGeoJSON($5::text), 4326) END,
           $6, $7, $8, $9, $10::jsonb, $11, $12::jsonb, $13, $14::jsonb, $15, $16)`,
        [
          planId,
          parsed.data.isPublic ? parsed.data.name : "Private plan",
          parsed.data.isPublic,
          ownerHash,
          routeGeometryJson(route),
          route?.distanceMeters ?? null,
          route?.durationSeconds ?? null,
          route?.ascentMeters ?? null,
          route?.descentMeters ?? null,
          route ? JSON.stringify(route.elevationProfile) : null,
          route?.provider ?? null,
          route ? JSON.stringify(route.warnings) : null,
          route?.trailCoveragePercent ?? null,
          route ? JSON.stringify(route.instructions) : null,
          route?.isLoop ?? false,
          encryptedPrivatePlan
        ]
      );
      if (parsed.data.isPublic) {
        await insertPlanTrailsAndWaypoints(
          client,
          planId,
          parsed.data.trailIds,
          parsed.data.waypoints
        );
      }
      // Record the token as current so a later revocation or rotation always has a
      // hash record to work from, even if this was the token's first plan.
      await recordActiveOwnerToken(client, ownerHash);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return reply.code(201).send({ id: planId });
  });

  // Token rotation: the current token is presented to move all stored plans to a new
  // owner token hash, after which the old hash is recorded as rotated-out. Re-encryption
  // uses each plan's own id, so only the ownership column changes and plan data stays intact.
  app.post<{ Body: unknown }>("/api/plans/migrate-token", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const oldHash = await requireMigratableOwnerToken(request, reply);
    if (!oldHash) return;
    const parsed = z.object({
      newToken: z.string().min(20).max(200)
    }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "A replacement token of 20-200 characters is required." });
    }
    const newHash = createHash("sha256").update(parsed.data.newToken).digest("hex");
    let migratedPlans = 0;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize concurrent migrations/revocations for this token hash.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [oldHash]);
      // Re-check under the lock: the token must not have been revoked (or already
      // rotated out by a concurrent migration) between the guard and this transaction.
      const stillMigratable = await client.query(
        `SELECT NOT EXISTS (SELECT 1 FROM plan_owner_tokens WHERE owner_token_hash = $1 AND revoked = true)
           AS migratable`,
        [oldHash]
      );
      if (!stillMigratable.rows[0]?.migratable) {
        await client.query("ROLLBACK");
        return reply.code(409).send({ error: "This plan access token can no longer be migrated." });
      }
      const plansResult = await client.query(
        `SELECT id, is_public, private_payload_ciphertext
         FROM plans WHERE owner_token_hash = $1 FOR UPDATE`,
        [oldHash]
      );
      for (const plan of plansResult.rows) {
        if (!plan.is_public && plan.private_payload_ciphertext !== null) {
          // The ciphertext embeds the old token hash in its AAD, so it must be
          // re-encrypted under the new hash to remain decryptable.
          const payload = decryptUserData<PrivatePlanPayload>(
            plan.private_payload_ciphertext,
            privatePlanContext(plan.id, oldHash)
          );
          await client.query(
            `UPDATE plans
             SET owner_token_hash = $1,
                 private_payload_ciphertext = $2
             WHERE id = $3`,
            [
              newHash,
              encryptUserData(payload, privatePlanContext(plan.id, newHash)),
              plan.id
            ]
          );
        } else {
          await client.query(
            "UPDATE plans SET owner_token_hash = $1 WHERE id = $2",
            [newHash, plan.id]
          );
        }
      }
      // Record the old hash as rotated-out (not revoked) so it is denied for reads and
      // mutations but its record documents the rotation. Plans now belong to newHash.
      await recordActiveOwnerToken(client, oldHash);
      migratedPlans = plansResult.rowCount ?? 0;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return { migratedPlans };
  });

  // Token revocation: permanently denies the presented token, including migration.
  // If it is still the current token, its plans are deleted first so revoking can
  // never leave orphaned private data behind.
  app.post("/api/plans/revoke-token", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const ownerHash = await requireActiveOwnerToken(request, reply);
    if (!ownerHash) return;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize concurrent migrations/revocations for this token hash.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ownerHash]);
      const isCurrent = await client.query(
        "SELECT EXISTS (SELECT 1 FROM plans WHERE owner_token_hash = $1) AS current",
        [ownerHash]
      );
      if (isCurrent.rows[0]?.current) {
        const deleted = await client.query(
          "DELETE FROM plans WHERE owner_token_hash = $1",
          [ownerHash]
        );
        // Record the hash as rotated-out first: revocation deletes the token's
        // plans, and without a record there would be nothing to migrate from.
        await recordActiveOwnerToken(client, ownerHash);
        await client.query(
          `UPDATE plan_owner_tokens SET revoked = true WHERE owner_token_hash = $1`,
          [ownerHash]
        );
        await client.query("COMMIT");
        return { deletedPlans: deleted.rowCount };
      }
      // Not current: mark revoked so migration with this token is denied.
      await recordActiveOwnerToken(client, ownerHash, true);
      await client.query("COMMIT");
      return { deletedPlans: 0 };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  app.put<{ Params: { id: string }; Body: unknown }>("/api/plans/:id", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } }
  }, async (request, reply) => {
    const ownerHash = await requireActiveOwnerToken(request, reply);
    if (!ownerHash) return;
    if (!z.string().uuid().safeParse(request.params.id).success) {
      return reply.code(400).send({ error: "Plan ID must be a UUID." });
    }
    const parsed = planInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid plan.", details: parsed.error.flatten() });
    }
    if (!parsed.data.isPublic && !env.USER_DATA_ENCRYPTION_KEY) {
      return reply.code(503).send({ error: "Private plan encryption is not configured." });
    }

    const route = parsed.data.isPublic ? parsed.data.route : null;
    const encryptedPrivatePlan = parsed.data.isPublic
      ? null
      : encryptUserData(
          privatePlanPayload(parsed.data),
          privatePlanContext(request.params.id, ownerHash)
        );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE plans
         SET name = $1, is_public = $2, updated_at = now(),
             route_geom = CASE WHEN $3::text IS NULL THEN NULL
               ELSE ST_SetSRID(ST_GeomFromGeoJSON($3::text), 4326) END,
             route_distance_m = $4, route_duration_s = $5, route_ascent_m = $6,
             route_descent_m = $7, elevation_profile = $8::jsonb, route_provider = $9,
             route_warnings = $10::jsonb, route_trail_coverage_percent = $11,
             route_instructions = $12::jsonb, route_is_loop = $13,
             private_payload_ciphertext = $14
         WHERE id = $15 AND owner_token_hash = $16`,
        [
          parsed.data.isPublic ? parsed.data.name : "Private plan",
          parsed.data.isPublic,
          routeGeometryJson(route),
          route?.distanceMeters ?? null,
          route?.durationSeconds ?? null,
          route?.ascentMeters ?? null,
          route?.descentMeters ?? null,
          route ? JSON.stringify(route.elevationProfile) : null,
          route?.provider ?? null,
          route ? JSON.stringify(route.warnings) : null,
          route?.trailCoveragePercent ?? null,
          route ? JSON.stringify(route.instructions) : null,
          route?.isLoop ?? false,
          encryptedPrivatePlan,
          request.params.id,
          ownerHash
        ]
      );
      if (!updated.rowCount) {
        await client.query("ROLLBACK");
        return reply.code(404).send({ error: "Plan not found." });
      }
      await client.query("DELETE FROM plan_trails WHERE plan_id = $1", [request.params.id]);
      await client.query("DELETE FROM waypoints WHERE plan_id = $1", [request.params.id]);
      if (parsed.data.isPublic) {
        await insertPlanTrailsAndWaypoints(
          client,
          request.params.id,
          parsed.data.trailIds,
          parsed.data.waypoints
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
    if (error instanceof Error && "statusCode" in error && error.statusCode === 429) {
      return reply.code(429).send({ error: "Too many requests. Please try again shortly." });
    }
    app.log.error(error);
    return reply.code(500).send({ error: "An unexpected API error occurred." });
  });

  return app;
}