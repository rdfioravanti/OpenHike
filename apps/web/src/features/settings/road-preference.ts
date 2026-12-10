import type { RouteRoadPreference } from "@openhike/shared";
import { readStored, writeStored } from "../../storage";

const storageKey = "openhike.road-preference";

export function isRouteRoadPreference(value: string): value is RouteRoadPreference {
  return value === "paths" || value === "local_roads" || value === "highways";
}

export function getInitialRoadPreference(): RouteRoadPreference {
  const saved = readStored(storageKey);
  return saved && isRouteRoadPreference(saved) ? saved : "paths";
}

export function saveRoadPreference(preference: RouteRoadPreference): void {
  writeStored(storageKey, preference);
}
