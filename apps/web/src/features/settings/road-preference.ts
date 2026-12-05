import type { RouteRoadPreference } from "@openhike/shared";

const storageKey = "openhike.road-preference";

export function isRouteRoadPreference(value: string): value is RouteRoadPreference {
  return value === "paths" || value === "local_roads" || value === "highways";
}

export function getInitialRoadPreference(): RouteRoadPreference {
  const saved = window.localStorage.getItem(storageKey);
  return saved && isRouteRoadPreference(saved) ? saved : "paths";
}

export function saveRoadPreference(preference: RouteRoadPreference): void {
  window.localStorage.setItem(storageKey, preference);
}
