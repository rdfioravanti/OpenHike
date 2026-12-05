import { z } from "zod";
import type { RoutePreview, RoutePreviewInput } from "@openhike/shared";
import { env } from "../config.js";

export class RoutingUnavailableError extends Error {}

export class RoutingProviderError extends Error {}

const routeResponseSchema = z.object({
  features: z.array(z.object({
    geometry: z.object({
      type: z.literal("LineString"),
      coordinates: z.array(z.array(z.number()).min(2).max(3)).min(2)
    }),
    properties: z.object({
      summary: z.object({
        distance: z.number().nonnegative(),
        duration: z.number().nonnegative()
      }).optional(),
      segments: z.array(z.object({
        steps: z.array(z.object({
          instruction: z.string().trim().min(1).max(500),
          distance: z.number().nonnegative(),
          duration: z.number().nonnegative()
        })).max(1000).optional()
      }).passthrough()).optional()
    }).passthrough()
  })).min(1)
});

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

function distanceBetweenMeters(first: number[], second: number[]): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const [firstLon, firstLat] = first;
  const [secondLon, secondLat] = second;
  const latitudeDelta = radians(secondLat - firstLat);
  const longitudeDelta = radians(secondLon - firstLon);
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(firstLat)) * Math.cos(radians(secondLat)) *
    Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function makeElevationProfile(coordinates: number[][]) {
  if (!coordinates.every((coordinate) => coordinate.length === 3)) {
    return {
      profile: [],
      ascentMeters: null,
      descentMeters: null
    };
  }

  let distanceMeters = 0;
  let ascentMeters = 0;
  let descentMeters = 0;
  const profile = coordinates.map((coordinate, index) => {
    if (index > 0) {
      distanceMeters += distanceBetweenMeters(coordinates[index - 1], coordinate);
      const elevationDelta = coordinate[2] - coordinates[index - 1][2];
      if (elevationDelta > 3) ascentMeters += elevationDelta;
      if (elevationDelta < -3) descentMeters -= elevationDelta;
    }
    return {
      distanceMeters,
      elevationMeters: coordinate[2]
    };
  });

  const sampleStride = Math.max(1, Math.ceil(profile.length / 1000));
  const sampledProfile = profile.filter((_, index) =>
    index % sampleStride === 0 || index === profile.length - 1
  );
  return { profile: sampledProfile, ascentMeters, descentMeters };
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
      signal: AbortSignal.timeout(30_000)
    });
  } catch {
    throw new RoutingProviderError(
      "The self-hosted Valhalla router could not be reached. Check the router container and its map-data build."
    );
  }
  if (!response.ok) {
    throw new RoutingProviderError(`The self-hosted Valhalla router returned HTTP ${response.status}.`);
  }
  try {
    return await response.json() as unknown;
  } catch {
    throw new RoutingProviderError("The self-hosted Valhalla router returned invalid JSON.");
  }
}

export async function getRoutingReadiness(): Promise<{
  provider: string;
  ready: boolean;
  status: "ready" | "not_configured" | "starting" | "disabled";
}> {
  if (env.ROUTING_PROVIDER === "disabled") {
    return { provider: "disabled", ready: false, status: "disabled" };
  }
  if (env.ROUTING_PROVIDER === "openrouteservice") {
    return {
      provider: "openrouteservice",
      ready: Boolean(env.ROUTING_API_KEY),
      status: env.ROUTING_API_KEY ? "ready" : "not_configured"
    };
  }
  if (!env.VALHALLA_TILE_URL) {
    return { provider: "valhalla", ready: false, status: "not_configured" };
  }
  try {
    const response = await fetch(new URL("/status", env.VALHALLA_API_BASE_URL), {
      signal: AbortSignal.timeout(2_000)
    });
    if (response.ok) return { provider: "valhalla", ready: true, status: "ready" };
  } catch {
    return { provider: "valhalla", ready: false, status: "starting" };
  }
  return { provider: "valhalla", ready: false, status: "starting" };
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
        max_hiking_difficulty: input.maxHikingDifficulty
      }
    },
    units: "kilometers",
    shape_format: "polyline6"
  };
  const routeResult = valhallaRouteResponseSchema.safeParse(
    await postToValhalla("/route", routeBody)
  );
  if (!routeResult.success) {
    throw new RoutingProviderError("Valhalla returned an unsupported route response.");
  }

  const coordinates = routeResult.data.trip.legs.reduce<number[][]>((combined, leg) => {
    const legCoordinates = decodePolyline6(leg.shape);
    const first = legCoordinates[0];
    const lastCombined = combined.at(-1);
    const startsAtLastPoint = first && lastCombined &&
      first[0] === lastCombined[0] && first[1] === lastCombined[1];
    return combined.concat(startsAtLastPoint ? legCoordinates.slice(1) : legCoordinates);
  }, []);
  if (coordinates.length < 2) {
    throw new RoutingProviderError("Valhalla returned a route with too few coordinates.");
  }
  const warnings = routeResult.data.trip.locations
    ?.flatMap((location, index) => {
      const requested = input.stops[index];
      if (!requested) return [];
      const snapDistance = distanceBetweenMeters(
        [requested.longitude, requested.latitude],
        [location.lon, location.lat]
      );
      return snapDistance > 100
        ? [`Waypoint ${index + 1} snapped about ${Math.round(snapDistance)} m to the walking network.`]
        : [];
    }) ?? [];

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
  const completeHeightSamples = parsedHeight.data.range_height.filter(
    (sample): sample is [number, number] => sample[1] !== null
  );
  if (completeHeightSamples.length >= 2 &&
      completeHeightSamples.length === parsedHeight.data.range_height.length) {
    let ascent = 0;
    let descent = 0;
    const samples = completeHeightSamples.map(([distanceMeters, elevationMeters], index, all) => {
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
    distanceMeters: routeResult.data.trip.summary.length * 1000,
    durationSeconds: routeResult.data.trip.summary.time,
    ascentMeters,
    descentMeters,
    elevationProfile,
    instructions: routeResult.data.trip.legs.flatMap((leg) =>
      (leg.maneuvers ?? []).map((maneuver) => ({
        instruction: maneuver.instruction,
        distanceMeters: maneuver.length * 1000,
        durationSeconds: maneuver.time
      }))
    ),
    warnings,
    trailCoveragePercent: null,
    provider: "Valhalla / OpenStreetMap"
  };
}

export async function previewRoute(input: RoutePreviewInput): Promise<RoutePreview> {
  if (env.ROUTING_PROVIDER === "valhalla") {
    return previewValhallaRoute(input);
  }
  if (env.ROUTING_PROVIDER === "disabled") {
    throw new RoutingUnavailableError(
      "Hiking route calculation is disabled. Set ROUTING_PROVIDER=valhalla to use the self-hosted router."
    );
  }
  if (!env.ROUTING_API_KEY) {
    throw new RoutingUnavailableError(
      "OpenRouteService is selected but has no server-side API key configured."
    );
  }

  const endpoint = new URL("/v2/directions/foot-hiking/geojson", env.ROUTING_API_BASE_URL);
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: env.ROUTING_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/geo+json"
      },
      body: JSON.stringify({
        coordinates: input.stops.map(({ longitude, latitude }) => [longitude, latitude]),
        elevation: true,
        instructions: true,
        instructions_format: "text"
      }),
      signal: AbortSignal.timeout(15_000)
    });
  } catch {
    throw new RoutingProviderError("The route provider could not be reached.");
  }
  if (!response.ok) {
    throw new RoutingProviderError(`The route provider returned HTTP ${response.status}.`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new RoutingProviderError("The route provider returned invalid JSON.");
  }
  const parsed = routeResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new RoutingProviderError("The route provider returned an unsupported route response.");
  }
  const feature = parsed.data.features[0];
  if (!feature) throw new RoutingProviderError("The route provider returned no route.");
  const elevation = makeElevationProfile(feature.geometry.coordinates);

  return {
    geometry: feature.geometry,
    distanceMeters: feature.properties.summary?.distance ??
      elevation.profile.at(-1)?.distanceMeters ?? 0,
    durationSeconds: feature.properties.summary?.duration ?? null,
    ascentMeters: elevation.ascentMeters,
    descentMeters: elevation.descentMeters,
    elevationProfile: elevation.profile,
    instructions: feature.properties.segments?.flatMap((segment) =>
      segment.steps ?? []
    ).map((step) => ({
      instruction: step.instruction,
      distanceMeters: step.distance,
      durationSeconds: step.duration
    })) ?? [],
    warnings: [],
    trailCoveragePercent: null,
    provider: "openrouteservice"
  };
}
