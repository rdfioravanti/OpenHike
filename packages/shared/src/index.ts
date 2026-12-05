import { z } from "zod";

export const coordinateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180)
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
  waypoints: z.array(waypointInputSchema).max(100)
});

export type Coordinate = z.infer<typeof coordinateSchema>;
export type WaypointInput = z.infer<typeof waypointInputSchema>;
export type PlanInput = z.infer<typeof planInputSchema>;

export interface TrailProperties {
  id: string;
  name: string;
  description: string | null;
  difficulty: "easy" | "moderate" | "hard" | "unknown" | null;
  source: string;
  sourceLicense: string | null;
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

export interface TrailSelection {
  id: string;
  name: string;
}

export interface SavedPlan extends PlanSummary {
  selectedTrails: TrailSelection[];
  waypoints: WaypointInput[];
}
