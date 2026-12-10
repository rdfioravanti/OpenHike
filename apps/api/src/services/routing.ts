import { z } from "zod";
import {
  distanceBetweenCoordinatesMeters,
  type RoutePreview,
  type RoutePreviewInput,
  type RouteRoadPreference
} from "@openhike/shared";
import { env } from "../config.js";

export class RoutingUnavailableError extends Error {}

export class RoutingProviderError extends Error {}

class ValhallaRouteRequestError extends RoutingProviderError {
  readonly isDistanceLimit: boolean;

  constructor(readonly status: number, detail?: string) {
    const cleanDetail = cleanValhallaErrorDetail(detail);
    const isDistanceLimit = cleanDetail !== undefined &&
      /max(?:imum)?[_\s-]*distance|distance.{0,60}(?:exceed|limit)|(?:exceed|limit).{0,60}distance/i.test(cleanDetail);
    super(isDistanceLimit
      ? "This route exceeds Valhalla's maximum routing distance. Try a shorter route or split it into smaller routes."
      : cleanDetail
        ? `Valhalla could not calculate this route: ${cleanDetail}`
        : `Valhalla could not calculate this route (HTTP ${status}).`);
    this.isDistanceLimit = isDistanceLimit;
  }
}

const valhallaRouteResponseSchema = z.object({
  trip: z.object({
    summary: z.object({
      length: z.number().nonnegative(),
      time: z.number().nonnegative()
    }),
    locations: z.array(z.object({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180)
    })).optional(),
    legs: z.array(z.object({
      shape: z.string().min(1),
      maneuvers: z.array(z.object({
        instruction: z.string().trim().min(1).max(500),
        length: z.number().nonnegative(),
        time: z.number().nonnegative()
      })).max(1000).optional()
    })).min(1)
  })
});

const valhallaHeightResponseSchema = z.object({
  range_height: z.array(z.tuple([z.number().nonnegative(), z.number().nullable()]))
});

const valhallaTraceAttributesResponseSchema = z.object({
  edges: z.array(z.object({
    // Valhalla's road_class enum has grown across releases (e.g. "motorway_link",
    // "living_street"); unknown values are kept as-is so a new class never breaks
    // routing outright — it is simply treated as not-locally-restricted.
    road_class: z.string().trim().min(1).max(64),
    use: z.string().min(1),
    begin_shape_index: z.number().int().nonnegative(),
    end_shape_index: z.number().int().nonnegative()
  })).min(1)
});

const valhallaRouteErrorResponseSchema = z.object({
  error: z.string().trim().min(1).max(4096)
}).passthrough();

function cleanValhallaErrorDetail(detail?: string): string | undefined {
  return detail
    ?.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 250);
}

function parseValhallaErrorDetail(body: string): string | undefined {
  try {
    const parsed = valhallaRouteErrorResponseSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.error : undefined;
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
}

const pathUses = new Set([
  "bridleway",
  "cycleway",
  "footway",
  "mountain_bike",
  "path",
  "steps",
  "track"
]);
const localRoadClasses = new Set([
  "residential",
  "service_other",
  "tertiary",
  "unclassified",
  "secondary"
]);
const maxRouteRestrictionAttempts = 5;
const maxExcludedRoadLocations = 50;

function isRoadAllowed(
  edge: z.infer<typeof valhallaTraceAttributesResponseSchema>["edges"][number],
  preference: RouteRoadPreference
): boolean {
  if (preference === "highways") return true;
  if (pathUses.has(edge.use)) return true;
  return preference === "local_roads" && localRoadClasses.has(edge.road_class);
}

// Why the restriction loop gave up. Each caller passes the reason so the message can
// point at the most likely fix instead of repeating one generic sentence.
type RestrictionFailureReason =
  // Valhalla rejected the request outright once exclusions were added (HTTP 400).
  | "rejected_with_exclusions"
  // The loop ran out of attempts while restricted segments kept reappearing.
  | "attempts_exhausted"
  // Adding the next batch of exclusions would exceed maxExcludedRoadLocations.
  | "exclusion_cap_reached";

function routeRestrictionError(
  preference: RouteRoadPreference,
  reason: RestrictionFailureReason
): RoutingProviderError {
  const leading = preference === "paths"
    ? "No route using only mapped trails and pedestrian paths was found."
    : "No route avoiding motorway, trunk, and primary road segments was found.";

  // The detour cases (exclusion cap / attempts exhausted) are what a user hits when the
  // map data forces a long way around — e.g. a one-way or access-restricted segment that
  // makes the direct trail unusable in one direction. Explain that and steer toward local
  // roads, which is usually the practical fix. The rejection case is rarer and more about
  // the excluded waypoints themselves.
  const detail = reason === "rejected_with_exclusions"
    ? "The router rejected the route after segments were excluded. Try adjusting the waypoints or allowing local roads."
    : preference === "paths"
      ? "The map data may contain one-way or access-restricted segments that force a long detour off the trails. Allowing local roads is the most likely fix; you can also adjust the waypoints."
      : "The map data may contain one-way or access-restricted segments that force a long detour onto highways. Allowing highways is the most likely fix; you can also adjust the waypoints.";

  return new RoutingProviderError(`${leading} ${detail}`);
}

function restrictionLocations(
  edges: z.infer<typeof valhallaTraceAttributesResponseSchema>["edges"],
  coordinates: number[][],
  existing: Array<{ lat: number; lon: number }>
): Array<{ lat: number; lon: number }> {
  const locations: Array<{ lat: number; lon: number }> = [];
  const seen = new Set(existing.map(({ lat, lon }) => `${lat.toFixed(6)},${lon.toFixed(6)}`));

  for (const edge of edges) {
    const midpointIndex = Math.floor((edge.begin_shape_index + edge.end_shape_index) / 2);
    const coordinate = coordinates[midpointIndex];
    const endCoordinate = coordinates[edge.end_shape_index];
    if (
      !coordinate ||
      !endCoordinate ||
      edge.end_shape_index < edge.begin_shape_index ||
      edge.end_shape_index >= coordinates.length
    ) {
      throw new RoutingProviderError("Valhalla returned invalid road segment indexes.");
    }
    const [startLon, startLat] = coordinate;
    const [endLon, endLat] = endCoordinate;
    const [lon, lat] = midpointIndex === edge.begin_shape_index &&
      edge.end_shape_index > edge.begin_shape_index
      ? [(startLon + endLon) / 2, (startLat + endLat) / 2]
      : coordinate;
    const key = `${lat.toFixed(6)},${lon.toFixed(6)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ lat, lon });
  }

  return locations;
}

function decodePolyline6(encoded: string): number[][] {
  let index = 0;
  let latitude = 0;
  let longitude = 0;
  const coordinates: number[][] = [];

  const readDelta = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (index >= encoded.length || shift > 30) {
        throw new RoutingProviderError("Valhalla returned an invalid route shape.");
      }
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) {
        throw new RoutingProviderError("Valhalla returned an invalid route shape.");
      }
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    return result & 1 ? ~(result >> 1) : result >> 1;
  };

  while (index < encoded.length) {
    latitude += readDelta();
    longitude += readDelta();
    const lat = latitude / 1_000_000;
    const lon = longitude / 1_000_000;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new RoutingProviderError("Valhalla returned out-of-range route coordinates.");
    }
    coordinates.push([lon, lat]);
  }
  if (coordinates.length < 2) {
    throw new RoutingProviderError("Valhalla returned a route with too few coordinates.");
  }
  return coordinates;
}

async function postToValhalla(path: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(new URL(path, env.VALHALLA_API_BASE_URL), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(env.VALHALLA_REQUEST_TIMEOUT_MS)
    });
  } catch {
    throw new RoutingProviderError(
      "The self-hosted Valhalla router could not be reached. Check the router container and its map-data build."
    );
  }
  if (!response.ok) {
    const detail = parseValhallaErrorDetail(await response.text());
    if (path === "/route") {
      throw new ValhallaRouteRequestError(response.status, detail);
    }
    const cleanDetail = cleanValhallaErrorDetail(detail);
    throw new RoutingProviderError(cleanDetail
      ? `Valhalla ${path} failed: ${cleanDetail}`
      : `The self-hosted Valhalla router returned HTTP ${response.status}.`);
  }
  try {
    return await response.json() as unknown;
  } catch {
    throw new RoutingProviderError("The self-hosted Valhalla router returned invalid JSON.");
  }
}

export interface RoutingReadiness {
  provider: string;
  ready: boolean;
  status: "ready" | "not_configured" | "starting";
}

// The client polls /api/status every 15 seconds per open tab, and each call used to make a
// live outbound request to Valhalla. A short-lived cache collapses that load — at the poll
// interval it removes ~98% of the outbound calls — while keeping status changes visible
// within one cache window. Same pattern as the weather service cache.
const readinessCacheLifetimeMs = 30_000;
let readinessCache: { expiresAt: number; readiness: RoutingReadiness } | null = null;

export async function getRoutingReadiness(): Promise<RoutingReadiness> {
  if (!env.VALHALLA_TILE_URL) {
    return { provider: "valhalla", ready: false, status: "not_configured" };
  }
  const now = Date.now();
  if (readinessCache && readinessCache.expiresAt > now) return readinessCache.readiness;

  let readiness: RoutingReadiness = { provider: "valhalla", ready: false, status: "starting" };
  try {
    const response = await fetch(new URL("/status", env.VALHALLA_API_BASE_URL), {
      signal: AbortSignal.timeout(2_000)
    });
    if (response.ok) readiness = { provider: "valhalla", ready: true, status: "ready" };
  } catch {
    // Valhalla unreachable — report "starting" rather than failing the whole status endpoint.
  }
  readinessCache = { expiresAt: now + readinessCacheLifetimeMs, readiness };
  return readiness;
}

async function previewValhallaRoute(input: RoutePreviewInput): Promise<RoutePreview> {
  if (!env.VALHALLA_TILE_URL) {
    throw new RoutingUnavailableError(
      "Choose an OpenStreetMap region with VALHALLA_TILE_URL, then run docker compose --profile routing up -d valhalla."
    );
  }

  const routeBody = {
    locations: input.stops.map(({ latitude, longitude }) => ({
      lat: latitude,
      lon: longitude,
      type: "break",
      radius: 500
    })),
    costing: "pedestrian",
    costing_options: {
      pedestrian: {
        max_hiking_difficulty: 6
      }
    },
    units: "kilometers",
    shape_format: "polyline6"
  };
  const excludedLocations: Array<{ lat: number; lon: number }> = [];
  let routeResult: z.infer<typeof valhallaRouteResponseSchema> | null = null;
  let coordinates: number[][] = [];

  for (let attempt = 0; attempt < maxRouteRestrictionAttempts; attempt += 1) {
    let response: unknown;
    try {
      response = await postToValhalla("/route", {
        ...routeBody,
        ...(excludedLocations.length > 0 ? { exclude_locations: excludedLocations } : {})
      });
    } catch (cause) {
      if (
        cause instanceof ValhallaRouteRequestError &&
        cause.status === 400 &&
        excludedLocations.length > 0 &&
        !cause.isDistanceLimit
      ) {
        throw routeRestrictionError(input.roadPreference, "rejected_with_exclusions");
      }
      throw cause;
    }

    const parsedRoute = valhallaRouteResponseSchema.safeParse(response);
    if (!parsedRoute.success) {
      throw new RoutingProviderError("Valhalla returned an unsupported route response.");
    }
    const routeCoordinates = parsedRoute.data.trip.legs.reduce<number[][]>((combined, leg) => {
      const legCoordinates = decodePolyline6(leg.shape);
      const first = legCoordinates[0];
      const lastCombined = combined.at(-1);
      const startsAtLastPoint = first && lastCombined &&
        first[0] === lastCombined[0] && first[1] === lastCombined[1];
      return combined.concat(startsAtLastPoint ? legCoordinates.slice(1) : legCoordinates);
    }, []);
    if (routeCoordinates.length < 2) {
      throw new RoutingProviderError("Valhalla returned a route with too few coordinates.");
    }

    if (input.roadPreference === "highways") {
      routeResult = parsedRoute.data;
      coordinates = routeCoordinates;
      break;
    }

    const traceResult = valhallaTraceAttributesResponseSchema.safeParse(
      await postToValhalla("/trace_attributes", {
        shape: routeCoordinates.map(([lon, lat]) => ({ lat, lon })),
        costing: "pedestrian",
        costing_options: routeBody.costing_options,
        shape_match: "map_snap",
        filters: {
          action: "include",
          attributes: [
            "edge.road_class",
            "edge.use",
            "edge.begin_shape_index",
            "edge.end_shape_index"
          ]
        }
      })
    );
    if (!traceResult.success) {
      throw new RoutingProviderError("Valhalla returned unsupported road-class data.");
    }

    const restrictedEdges = traceResult.data.edges.filter((edge) =>
      !isRoadAllowed(edge, input.roadPreference)
    );
    if (restrictedEdges.length === 0) {
      routeResult = parsedRoute.data;
      coordinates = routeCoordinates;
      break;
    }
    if (attempt === maxRouteRestrictionAttempts - 1) {
      throw routeRestrictionError(input.roadPreference, "attempts_exhausted");
    }

    const newLocations = restrictionLocations(
      restrictedEdges,
      routeCoordinates,
      excludedLocations
    );
    if (
      newLocations.length === 0 ||
      excludedLocations.length + newLocations.length > maxExcludedRoadLocations
    ) {
      throw routeRestrictionError(input.roadPreference, "exclusion_cap_reached");
    }
    excludedLocations.push(...newLocations);
  }

  if (!routeResult) throw routeRestrictionError(input.roadPreference, "attempts_exhausted");

  const warnings = routeResult.trip.locations
    ?.flatMap((location, index) => {
      const requested = input.stops[index];
      if (!requested) return [];
      const snapDistance = distanceBetweenCoordinatesMeters(
        [requested.longitude, requested.latitude],
        [location.lon, location.lat]
      );
      return snapDistance > 100
        ? [`Waypoint ${index + 1} snapped about ${Math.round(snapDistance)} m to the walking network.`]
        : [];
    }) ?? [];
  if (excludedLocations.length > 0) {
    warnings.push(
      "Route segments were filtered using OpenStreetMap road tags. Map and access data may be incomplete; verify the route before hiking."
    );
  }

  const heightStride = Math.max(1, Math.ceil(coordinates.length / 1000));
  const heightShape = coordinates
    .filter((_, index) => index % heightStride === 0 || index === coordinates.length - 1)
    .map(([longitude, latitude]) => ({ lat: latitude, lon: longitude }));
  const parsedHeight = valhallaHeightResponseSchema.safeParse(
    await postToValhalla("/height", {
      shape: heightShape,
      range: true,
      resample_distance: 100
    })
  );
  if (!parsedHeight.success) {
    throw new RoutingProviderError("Valhalla returned an unsupported elevation response.");
  }

  let elevationProfile: RoutePreview["elevationProfile"] = [];
  let ascentMeters: number | null = null;
  let descentMeters: number | null = null;
  const heightSamples = parsedHeight.data.range_height;
  const knownHeightSamples = heightSamples.filter(
    (sample): sample is [number, number] => sample[1] !== null
  );
  if (knownHeightSamples.length >= 2) {
    // Gaps in the elevation data (null samples where no DEM coverage exists) are
    // skipped: deltas between consecutive known samples still measure the real
    // climb, so ascent and descent stay accurate even with partial coverage.
    let ascent = 0;
    let descent = 0;
    const samples = knownHeightSamples.map(([distanceMeters, elevationMeters], index, all) => {
      const previousElevation = index > 0 ? all[index - 1]?.[1] : null;
      if (previousElevation !== null && previousElevation !== undefined) {
        const delta = elevationMeters - previousElevation;
        if (delta > 3) ascent += delta;
        if (delta < -3) descent -= delta;
      }
      return { distanceMeters, elevationMeters };
    });
    const sampleStride = Math.max(1, Math.ceil(samples.length / 1000));
    elevationProfile = samples.filter((_, index) =>
      index % sampleStride === 0 || index === samples.length - 1
    );
    ascentMeters = ascent;
    descentMeters = descent;
  }

  return {
    geometry: { type: "LineString", coordinates },
    distanceMeters: routeResult.trip.summary.length * 1000,
    durationSeconds: routeResult.trip.summary.time,
    ascentMeters,
    descentMeters,
    elevationProfile,
    instructions: routeResult.trip.legs.flatMap((leg) =>
      (leg.maneuvers ?? []).map((maneuver) => ({
        instruction: maneuver.instruction,
        distanceMeters: maneuver.length * 1000,
        durationSeconds: maneuver.time
      }))
    ),
    warnings,
    trailCoveragePercent: null,
    isLoop: input.loop,
    provider: "Valhalla / OpenStreetMap"
  };
}

export async function previewRoute(input: RoutePreviewInput): Promise<RoutePreview> {
  const firstStop = input.stops[0];
  const lastStop = input.stops.at(-1);
  const isClosed = firstStop?.latitude === lastStop?.latitude &&
    firstStop?.longitude === lastStop?.longitude;
  const routeInput = input.loop && !isClosed && firstStop
    ? { ...input, stops: [...input.stops, firstStop] }
    : input;

  return previewValhallaRoute(routeInput);
}
