import { distanceBetweenCoordinatesMeters, type RoutePreview, type WaypointInput } from "@openhike/shared";

export function localDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

export function weatherDescription(code: number | null): string {
  if (code === null) return "Conditions unavailable";
  if (code === 0) return "Clear";
  if (code <= 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Showers";
  if (code >= 85 && code <= 86) return "Snow showers";
  if (code >= 95) return "Thunderstorm";
  return "Mixed conditions";
}

export function effortIndex(route: RoutePreview): number | null {
  if (route.ascentMeters === null) return null;
  const distanceFactor = Math.min(route.distanceMeters / 20_000, 1);
  const ascentFactor = Math.min(route.ascentMeters / 1_500, 1);
  return Math.round((1 + 4 * (0.55 * distanceFactor + 0.45 * ascentFactor)) * 10) / 10;
}

export function coordinateAtFraction(coordinates: number[][], fraction: number): number[] | null {
  if (!coordinates.length) return null;
  if (coordinates.length === 1) return coordinates[0] ?? null;
  const segmentLengths = coordinates.slice(1).map((coordinate, index) =>
    distanceBetweenCoordinatesMeters(coordinates[index] ?? coordinate, coordinate)
  );
  const totalDistance = segmentLengths.reduce((total, distance) => total + distance, 0);
  if (totalDistance === 0) return coordinates[0] ?? null;
  const targetDistance = totalDistance * fraction;
  let distanceTravelled = 0;
  for (let index = 0; index < segmentLengths.length; index += 1) {
    const segmentLength = segmentLengths[index] ?? 0;
    if (distanceTravelled + segmentLength >= targetDistance) {
      const start = coordinates[index] ?? [];
      const end = coordinates[index + 1] ?? start;
      const ratio = segmentLength === 0 ? 0 : (targetDistance - distanceTravelled) / segmentLength;
      return [
        (start[0] ?? 0) + ((end[0] ?? 0) - (start[0] ?? 0)) * ratio,
        (start[1] ?? 0) + ((end[1] ?? 0) - (start[1] ?? 0)) * ratio
      ];
    }
    distanceTravelled += segmentLength;
  }
  return coordinates.at(-1) ?? null;
}

export interface PlannedWeatherPoint {
  label: string;
  latitude: number;
  longitude: number;
  date: string;
  time: string;
}

export function plannedWeatherPoints(
  route: RoutePreview | null,
  waypoints: WaypointInput[],
  date: string,
  startTime: string
): PlannedWeatherPoint[] {
  if (!route) {
    const waypoint = waypoints[0];
    return waypoint
      ? [{
          label: "Nearest waypoint",
          latitude: waypoint.latitude,
          longitude: waypoint.longitude,
          date,
          time: startTime
        }]
      : [];
  }
  const coordinates = route.geometry.coordinates;
  const durationSeconds = route.durationSeconds ??
    (route.distanceMeters / 4_000) * 3_600 + (route.ascentMeters ?? 0) * 60;
  const start = new Date(`${date}T${startTime}:00`);
  return [
    { label: "Start", fraction: 0 },
    { label: "Midpoint", fraction: 0.5 },
    { label: "Finish", fraction: 1 }
  ].flatMap(({ label, fraction }) => {
    const coordinate = coordinateAtFraction(coordinates, fraction);
    if (!coordinate) return [];
    const arrival = new Date(start.getTime() + durationSeconds * fraction * 1000);
    return [{
      label,
      latitude: coordinate[1] ?? 0,
      longitude: coordinate[0] ?? 0,
      date: localDateString(arrival),
      time: `${String(arrival.getHours()).padStart(2, "0")}:${String(arrival.getMinutes()).padStart(2, "0")}`
    }];
  });
}