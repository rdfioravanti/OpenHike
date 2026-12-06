import assert from "node:assert/strict";
import test from "node:test";

// The helpers module is plain TypeScript with no React or DOM dependencies, so it can be
// loaded directly through Node's native type stripping.
const {
  coordinateAtFraction,
  effortIndex,
  formatDuration,
  localDateString,
  plannedWeatherPoints,
  weatherDescription
} = await import("../src/features/planner/planner-helpers.ts");

function routeFixture(overrides = {}) {
  return {
    geometry: { type: "LineString", coordinates: [[0, 0], [0, 0.1]] },
    distanceMeters: 10_000,
    durationSeconds: 3_600,
    ascentMeters: 500,
    descentMeters: 400,
    elevationProfile: [],
    instructions: [],
    warnings: [],
    trailCoveragePercent: null,
    isLoop: false,
    provider: "test",
    ...overrides
  };
}

test("localDateString zero-pads month and day components", () => {
  assert.equal(localDateString(new Date(2026, 0, 5)), "2026-01-05");
  assert.equal(localDateString(new Date(2026, 10, 25)), "2026-11-25");
});

test("formatDuration renders hours, minutes, and missing values", () => {
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(0), "0 min");
  assert.equal(formatDuration(90 * 60), "1 h 30 min");
  assert.equal(formatDuration(59 * 60 + 30), "1 h 0 min");
  assert.equal(formatDuration(45 * 60), "45 min");
});

test("weatherDescription maps WMO codes to human labels", () => {
  assert.equal(weatherDescription(null), "Conditions unavailable");
  assert.equal(weatherDescription(0), "Clear");
  assert.equal(weatherDescription(1), "Partly cloudy");
  assert.equal(weatherDescription(2), "Partly cloudy");
  assert.equal(weatherDescription(3), "Overcast");
  assert.equal(weatherDescription(45), "Fog");
  assert.equal(weatherDescription(48), "Fog");
  assert.equal(weatherDescription(53), "Drizzle");
  assert.equal(weatherDescription(63), "Rain");
  assert.equal(weatherDescription(73), "Snow");
  assert.equal(weatherDescription(81), "Showers");
  assert.equal(weatherDescription(86), "Snow showers");
  assert.equal(weatherDescription(95), "Thunderstorm");
  assert.equal(weatherDescription(96), "Thunderstorm");
  // The implementation maps every code of 95 or above to Thunderstorm; the generic
  // label is only reachable for null.
  assert.equal(weatherDescription(99), "Thunderstorm");
});

test("effortIndex weights distance and ascent, caps factors, and handles missing ascent", () => {
  assert.equal(effortIndex(routeFixture({ ascentMeters: null })), null);
  // Short flat route: 1 + 4 * (0.55 * 0.5) = 2.1
  assert.equal(effortIndex(routeFixture({ distanceMeters: 10_000, ascentMeters: 0 })), 2.1);
  // Both factors capped at 1: maximum effort is exactly 5.
  assert.equal(effortIndex(routeFixture({ distanceMeters: 40_000, ascentMeters: 3_000 })), 5);
});

test("coordinateAtFraction handles empty, single-point, and zero-length lines", () => {
  assert.equal(coordinateAtFraction([], 0.5), null);
  assert.deepEqual(coordinateAtFraction([[1, 2]], 0.5), [1, 2]);
  // Repeated points have zero total distance, so the first coordinate is returned.
  assert.deepEqual(coordinateAtFraction([[1, 2], [1, 2]], 0.5), [1, 2]);
});

test("coordinateAtFraction interpolates along a line", () => {
  const coordinates = [[0, 0], [0, 0.1]];
  assert.deepEqual(coordinateAtFraction(coordinates, 0), [0, 0]);
  const midpoint = coordinateAtFraction(coordinates, 0.5);
  assert.ok(midpoint);
  assert.ok(Math.abs(midpoint[0]) < 1e-9);
  assert.ok(Math.abs(midpoint[1] - 0.05) < 1e-6);
  const end = coordinateAtFraction(coordinates, 1);
  assert.ok(end);
  assert.ok(Math.abs(end[1] - 0.1) < 1e-9);
});

test("plannedWeatherPoints falls back to the first waypoint without a route", () => {
  assert.deepEqual(plannedWeatherPoints(null, [], "2026-05-01", "08:00"), []);
  const points = plannedWeatherPoints(
    null,
    [{ id: "w1", label: "Trailhead", notes: null, latitude: 42, longitude: -71 }],
    "2026-05-01",
    "08:00"
  );
  assert.equal(points.length, 1);
  assert.equal(points[0].label, "Nearest waypoint");
  assert.equal(points[0].latitude, 42);
  assert.equal(points[0].longitude, -71);
  assert.equal(points[0].date, "2026-05-01");
  assert.equal(points[0].time, "08:00");
});

test("plannedWeatherPoints derives start, midpoint, and finish from the route", () => {
  const route = routeFixture({
    geometry: { type: "LineString", coordinates: [[-71, 42], [-71, 42.1]] },
    distanceMeters: 11_100,
    durationSeconds: 7_200,
    ascentMeters: 100
  });
  const points = plannedWeatherPoints(route, [], "2026-05-01", "08:00");
  assert.deepEqual(points.map((point) => point.label), ["Start", "Midpoint", "Finish"]);
  assert.equal(points[0].latitude, 42);
  assert.equal(points[0].longitude, -71);
  assert.equal(points[0].time, "08:00");
  // Midpoint sits halfway along the line and one hour into the hike.
  assert.ok(Math.abs(points[1].latitude - 42.05) < 1e-6);
  assert.equal(points[1].time, "09:00");
  // Finish is at the end of the line two hours in.
  assert.ok(Math.abs(points[2].latitude - 42.1) < 1e-9);
  assert.equal(points[2].time, "10:00");
});

test("plannedWeatherPoints estimates duration when the route has none", () => {
  const route = routeFixture({
    geometry: { type: "LineString", coordinates: [[-71, 42], [-71, 42.1]] },
    distanceMeters: 4_000,
    durationSeconds: null,
    ascentMeters: 0
  });
  const points = plannedWeatherPoints(route, [], "2026-05-01", "08:00");
  // Estimated duration is one hour for 4 km at 4 km/h with no ascent.
  assert.equal(points[1].time, "08:30");
  assert.equal(points[2].time, "09:00");
});

test("plannedWeatherPoints includes ascent in the duration estimate", () => {
  const route = routeFixture({
    geometry: { type: "LineString", coordinates: [[-71, 42], [-71, 42.1]] },
    distanceMeters: 4_000,
    durationSeconds: null,
    ascentMeters: 30
  });
  const points = plannedWeatherPoints(route, [], "2026-05-01", "08:00");
  // Estimated duration is 1 h + 30 min * 60 s/min = 90 minutes.
  assert.equal(points[1].time, "08:45");
  assert.equal(points[2].time, "09:30");
});

test("plannedWeatherPoints carries arrival dates across midnight", () => {
  const route = routeFixture({
    geometry: { type: "LineString", coordinates: [[-71, 42], [-71, 42.2]] },
    distanceMeters: 22_000,
    durationSeconds: 12 * 3_600,
    ascentMeters: 0
  });
  const points = plannedWeatherPoints(route, [], "2026-05-01", "20:00");
  assert.equal(points[0].date, "2026-05-01");
  assert.equal(points[0].time, "20:00");
  assert.equal(points[1].date, "2026-05-02");
  assert.equal(points[1].time, "02:00");
  assert.equal(points[2].date, "2026-05-02");
  assert.equal(points[2].time, "08:00");
});