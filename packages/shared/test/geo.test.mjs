import assert from "node:assert/strict";
import { test } from "node:test";
import { distanceBetweenCoordinatesMeters } from "../dist/index.js";

// Mean Earth radius matches the constant used by distanceBetweenCoordinatesMeters.
const EARTH_RADIUS_METERS = 6_371_000;

function assertClose(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message}: expected ${actual} to be within ${tolerance} of ${expected}`
  );
}

test("identical coordinates are zero meters apart", () => {
  assert.equal(distanceBetweenCoordinatesMeters([13.4, 52.5], [13.4, 52.5]), 0);
});

test("one degree of latitude is about 111 kilometers", () => {
  const distance = distanceBetweenCoordinatesMeters([0, 0], [0, 1]);
  assertClose(distance, 111_195, 500, "one degree of latitude");
});

test("distance is symmetric regardless of argument order", () => {
  const first = [-73.9857, 40.7484];
  const second = [2.3522, 48.8566];
  assert.equal(
    distanceBetweenCoordinatesMeters(first, second),
    distanceBetweenCoordinatesMeters(second, first)
  );
});

test("known great-circle distance matches reference values", () => {
  // New York (JFK area) to London (Heathrow area), ~5,540 km by great circle.
  const jfk = [-73.7781, 40.6413];
  const lhr = [-0.4614, 51.4700];
  const distance = distanceBetweenCoordinatesMeters(jfk, lhr);
  assertClose(distance, 5_540_000, 30_000, "JFK to LHR");
});

test("antipodal points are half the Earth's circumference and never NaN", () => {
  const distance = distanceBetweenCoordinatesMeters([0, 0], [180, 0]);
  assert.ok(Number.isFinite(distance), "antipodal distance must be finite");
  assertClose(distance, Math.PI * EARTH_RADIUS_METERS, 1, "half circumference");
});

test("near-antipodal points do not produce NaN from floating-point drift", () => {
  // Points very close to antipodal stress the sqrt(1 - a) term; the clamped
  // implementation must stay finite where an unclamped one could go NaN.
  const distance = distanceBetweenCoordinatesMeters(
    [0.0000001, 0.0000001],
    [179.9999999, -0.0000001]
  );
  assert.ok(Number.isFinite(distance), "near-antipodal distance must be finite");
});

test("coordinates crossing the antimeridian measure correctly", () => {
  // Two points one degree apart across the 180th meridian.
  const distance = distanceBetweenCoordinatesMeters([179.5, 0], [-179.5, 0]);
  assertClose(distance, 111_195, 500, "antimeridian crossing");
});

test("short distances are precise", () => {
  // Roughly 150 m apart along a meridian.
  const distance = distanceBetweenCoordinatesMeters([13.4, 52.5], [13.4, 52.50135]);
  assertClose(distance, 150, 5, "150 meter segment");
});

test("missing coordinate components default to zero instead of NaN", () => {
  const distance = distanceBetweenCoordinatesMeters([13.4], [13.4, 0]);
  assert.ok(Number.isFinite(distance), "short coordinates must not produce NaN");
});