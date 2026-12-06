import { z } from "zod";

export { distanceBetweenCoordinatesMeters } from "./geo.js";

export const coordinateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180)
});

export const routeRoadPreferenceSchema = z.enum(["paths", "local_roads", "highways"]);

const lineCoordinateSchema = z.tuple([
  z.number().min(-180).max(180),
  z.number().min(-90).max(90)
]);

export const routePreviewSchema = z.object({
  stops: z.array(coordinateSchema).min(2).max(25),
  roadPreference: routeRoadPreferenceSchema.default("paths"),
  loop: z.boolean().default(false),
  trailIds: z.array(z.string().uuid()).max(100).default([])
}).superRefine((route, context) => {
  const first = route.stops[0];
  const last = route.stops.at(-1);
  const alreadyClosed = first?.latitude === last?.latitude && first?.longitude === last?.longitude;
  if (route.loop && route.stops.length > 24 && !alreadyClosed) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["stops"],
      message: "Loop routes support up to 24 planned waypoints."
    });
  }
});

export const trailInputSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000).nullable(),
  difficulty: z.enum(["easy", "moderate", "hard", "unknown"]).nullable(),
  surface: z.string().trim().max(80).nullable(),
  access: z.enum(["public", "permit_required", "private", "unknown"]),
  accessNotice: z.string().trim().max(500).nullable().default(null),
  sourceUrl: z.string().url().max(2048).nullable(),
  sourceLicense: z.string().trim().min(1).max(160),
  coordinates: z.array(lineCoordinateSchema).min(2).max(10000)
});

export const routePreviewResultSchema = z.object({
  geometry: z.object({
    type: z.literal("LineString"),
    coordinates: z.array(z.array(z.number()).min(2).max(3)).min(2)
  }),
  distanceMeters: z.number().nonnegative(),
  durationSeconds: z.number().nonnegative().nullable(),
  ascentMeters: z.number().nonnegative().nullable(),
  descentMeters: z.number().nonnegative().nullable(),
  elevationProfile: z.array(z.object({
    distanceMeters: z.number().nonnegative(),
    elevationMeters: z.number()
  })),
  instructions: z.array(z.object({
    instruction: z.string().trim().min(1).max(500),
    distanceMeters: z.number().nonnegative(),
    durationSeconds: z.number().nonnegative().nullable()
  })).max(1000).default([]),
  warnings: z.array(z.string().max(250)).max(26).default([]),
  trailCoveragePercent: z.number().int().min(0).max(100).nullable().default(null),
  isLoop: z.boolean().default(false),
  provider: z.string().min(1)
});

export const waypointInputSchema = coordinateSchema.extend({
  id: z.string().uuid(),
  label: z.string().trim().min(1).max(120),
  notes: z.string().trim().max(2000).nullable()
});

export const planInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  isPublic: z.boolean(),
  trailIds: z.array(z.string().uuid()).max(100),
  route: routePreviewResultSchema.nullable(),
  waypoints: z.array(waypointInputSchema).max(100)
});

export const hikeLogInputSchema = z.object({
  name: z.string().trim().min(1).max(160),
  hikedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  distanceMeters: z.number().int().min(0).max(1_000_000).nullable(),
  ascentMeters: z.number().int().min(0).max(100_000).nullable(),
  descentMeters: z.number().int().min(0).max(100_000).nullable(),
  notes: z.string().max(10_000),
  gpx: z.string().max(5 * 1024 * 1024).optional()
});

export type Coordinate = z.infer<typeof coordinateSchema>;
export type RouteRoadPreference = z.infer<typeof routeRoadPreferenceSchema>;
export type WaypointInput = z.infer<typeof waypointInputSchema>;
export type PlanInput = z.infer<typeof planInputSchema>;
export type HikeLogInput = z.infer<typeof hikeLogInputSchema>;

export interface HikeLogSummary {
  id: string;
  name: string;
  hikedOn: string;
  distanceMeters: number | null;
  ascentMeters: number | null;
  descentMeters: number | null;
}

export interface HikeLogEntry extends HikeLogSummary {
  notes: string;
}

export interface TrailProperties {
  id: string;
  name: string;
  description: string | null;
  difficulty: "easy" | "moderate" | "hard" | "unknown" | null;
  source: string;
  sourceUrl: string | null;
  sourceLicense: string | null;
  surface: string | null;
  access: "public" | "permit_required" | "private" | "unknown";
  accessNotice: string | null;
  distanceMeters: number;
}

export type RoutePreviewInput = z.infer<typeof routePreviewSchema>;
export type TrailInput = z.infer<typeof trailInputSchema>;

export interface ElevationSample {
  distanceMeters: number;
  elevationMeters: number;
}

export interface RoutePreview {
  geometry: {
    type: "LineString";
    coordinates: number[][];
  };
  distanceMeters: number;
  durationSeconds: number | null;
  ascentMeters: number | null;
  descentMeters: number | null;
  elevationProfile: ElevationSample[];
  instructions: RouteInstruction[];
  warnings: string[];
  trailCoveragePercent: number | null;
  isLoop: boolean;
  provider: string;
}

export interface RouteInstruction {
  instruction: string;
  distanceMeters: number;
  durationSeconds: number | null;
}

export interface WeatherReport {
  latitude: number;
  longitude: number;
  timezone: string;
  retrievedAt: string;
  forecastDate: string;
  forecastTime: string;
  sunriseTime: string | null;
  sunsetTime: string | null;
  temperatureCelsius: number | null;
  apparentTemperatureCelsius: number | null;
  precipitationProbabilityPercent: number | null;
  precipitationMillimeters: number | null;
  windSpeedKph: number | null;
  weatherCode: number | null;
}

export interface TrailFeature {
  type: "Feature";
  id: string;
  geometry: {
    type: "MultiLineString";
    coordinates: number[][][];
  };
  properties: TrailProperties;
}

export interface TrailFeatureCollection {
  type: "FeatureCollection";
  features: TrailFeature[];
}

export interface PlanSummary {
  id: string;
  name: string;
  isPublic: boolean;
  updatedAt: string;
}

export interface PlanPage {
  plans: PlanSummary[];
  nextOffset: number | null;
}

export interface TrailSelection {
  id: string;
  name: string;
  description: string | null;
  difficulty: "easy" | "moderate" | "hard" | "unknown" | null;
  surface: string | null;
  access: "public" | "permit_required" | "private" | "unknown";
  accessNotice: string | null;
  distanceMeters: number;
}

export interface PlaceSearchResult {
  id: number;
  name: string;
  latitude: number;
  longitude: number;
  country: string | null;
  countryCode: string | null;
  region: string | null;
  featureCode: string | null;
}

export interface TrailSearchFilters {
  query?: string;
  difficulty?: "easy" | "moderate" | "hard" | "unknown";
  access?: "public" | "permit_required" | "private" | "unknown";
  maxDistanceMeters?: number;
}

export interface SavedPlan extends PlanSummary {
  selectedTrails: TrailSelection[];
  route: RoutePreview | null;
  waypoints: WaypointInput[];
}
