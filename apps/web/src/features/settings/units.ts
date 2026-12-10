import { readStored, writeStored } from "../../storage";

export type UnitSystem = "metric" | "imperial";

const storageKey = "openhike.unit-system";

export function getInitialUnitSystem(): UnitSystem {
  const saved = readStored(storageKey);
  if (saved === "metric" || saved === "imperial") return saved;
  return navigator.language.toLowerCase().split("-").at(-1) === "us"
    ? "imperial"
    : "metric";
}

export function saveUnitSystem(system: UnitSystem): void {
  writeStored(storageKey, system);
}

export function formatDistance(meters: number, system: UnitSystem): string {
  const value = system === "imperial" ? meters / 1609.344 : meters / 1000;
  return `${value.toFixed(1)} ${system === "imperial" ? "mi" : "km"}`;
}

export function formatElevation(meters: number, system: UnitSystem): string {
  const value = system === "imperial" ? meters * 3.28084 : meters;
  return `${Math.round(value)} ${system === "imperial" ? "ft" : "m"}`;
}

// Short distances (e.g. trail coverage buffers) render with the same rounded
// meter/foot treatment as elevation, so they share one formatter.
export const formatShortDistance = formatElevation;

export function formatTemperature(celsius: number | null, system: UnitSystem): string {
  if (celsius === null) return "—";
  const value = system === "imperial" ? celsius * 9 / 5 + 32 : celsius;
  return `${Math.round(value)}°${system === "imperial" ? "F" : "C"}`;
}

export function formatWindSpeed(kph: number | null, system: UnitSystem): string {
  if (kph === null) return "—";
  const value = system === "imperial" ? kph * 0.621371 : kph;
  return `${Math.round(value)} ${system === "imperial" ? "mph" : "km/h"}`;
}

export function formatPrecipitation(millimeters: number | null, system: UnitSystem): string {
  if (millimeters === null) return "—";
  const value = system === "imperial" ? millimeters / 25.4 : millimeters;
  return `${value.toFixed(1)} ${system === "imperial" ? "in" : "mm"}`;
}

// Waypoint coordinates are displayed at five decimal places (~1 metre at this latitude),
// enough to place a point on a map without rendering unreadable precision. Every surface
// that shows waypoint coordinates — the planner list, the route output, and the print sheet
// — must use this one formatter so the same point never reads differently in two places.
export function formatCoordinate(latitude: number, longitude: number): string {
  return `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
}

export function parseDisplayMeasurement(value: string, metersPerUnit: number): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return Number.NaN;
  const meters = Math.round(parsed * metersPerUnit);
  return Number.isSafeInteger(meters) ? meters : Number.NaN;
}
