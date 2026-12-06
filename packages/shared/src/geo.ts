const EARTH_RADIUS_METERS = 6_371_000;

function toRadians(degrees: number): number {
  return degrees * Math.PI / 180;
}

/**
 * Great-circle distance between two [longitude, latitude] positions in meters.
 * Uses the haversine formula with the `a` term clamped to [0, 1] so that
 * floating-point drift for antipodal or identical points can never produce
 * NaN through Math.sqrt of a negative value.
 */
export function distanceBetweenCoordinatesMeters(
  first: number[],
  second: number[]
): number {
  const firstLongitude = first[0] ?? 0;
  const firstLatitude = first[1] ?? 0;
  const secondLongitude = second[0] ?? 0;
  const secondLatitude = second[1] ?? 0;

  const latitudeDelta = toRadians(secondLatitude - firstLatitude);
  const longitudeDelta = toRadians(secondLongitude - firstLongitude);
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(toRadians(firstLatitude)) * Math.cos(toRadians(secondLatitude)) *
    Math.sin(longitudeDelta / 2) ** 2;
  const clampedA = Math.min(1, Math.max(0, a));
  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
}