import { SaxesParser } from "saxes";
import type { Coordinate } from "@openhike/shared";

export const MAX_GPX_BYTES = 5 * 1024 * 1024;
export const MAX_GPX_POINTS = 100_000;

export class GpxValidationError extends Error {}

export function parseGpx(gpx: string): Coordinate[] {
  if (Buffer.byteLength(gpx, "utf8") > MAX_GPX_BYTES) {
    throw new GpxValidationError("GPX files must be 5 MB or smaller.");
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(gpx)) {
    throw new GpxValidationError("GPX files with document types or entities are not accepted.");
  }

  const points: Coordinate[] = [];
  let sawRoot = false;
  let rootIsGpx = false;
  let parseError: Error | undefined;
  const parser = new SaxesParser({ xmlns: true });

  parser.on("error", (error) => {
    parseError ??= error;
  });
  parser.on("doctype", () => {
    parseError ??= new GpxValidationError("GPX document types are not accepted.");
  });
  parser.on("opentag", (tag) => {
    const name = (tag.local ?? tag.name).toLowerCase();
    if (!sawRoot) {
      sawRoot = true;
      rootIsGpx = name === "gpx";
      if (!rootIsGpx) {
        parseError = new GpxValidationError("The XML root element must be GPX.");
      }
      return;
    }
    if (name !== "trkpt" && name !== "rtept") return;
    if (points.length >= MAX_GPX_POINTS) {
      parseError = new GpxValidationError("GPX files may contain at most 100,000 route points.");
      return;
    }
    const attributes = tag.attributes;
    const latText = attributes.lat?.value;
    const lonText = attributes.lon?.value;
    const latitude = Number(latText);
    const longitude = Number(lonText);
    if (
      !latText || !lonText ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    ) {
      parseError = new GpxValidationError("GPX route points must contain valid latitude and longitude.");
      return;
    }
    points.push({ latitude, longitude });
  });

  try {
    parser.write(gpx).close();
  } catch {
    throw new GpxValidationError("The GPX file is malformed or contains invalid points.");
  }
  if (parseError) throw new GpxValidationError("The GPX file is malformed or contains invalid points.");
  if (!rootIsGpx || points.length < 2) {
    throw new GpxValidationError("GPX must contain at least two valid track or route points.");
  }
  return points;
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (character) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    "'": "&apos;",
    "\"": "&quot;"
  })[character] ?? character);
}

export function createGpx(name: string, points: Coordinate[]): string {
  if (points.length < 2 || points.length > MAX_GPX_POINTS) {
    throw new GpxValidationError("GPX export requires between 2 and 100,000 points.");
  }
  const trackPoints = points.map(({ latitude, longitude }) => {
    if (
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    ) {
      throw new GpxValidationError("GPX export contains invalid coordinates.");
    }
    return `      <trkpt lat="${latitude}" lon="${longitude}"></trkpt>`;
  }).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="OpenHike" xmlns="http://www.topografix.com/GPX/1/1">',
    "  <trk>",
    `    <name>${escapeXml(name)}</name>`,
    "    <trkseg>",
    trackPoints,
    "    </trkseg>",
    "  </trk>",
    "</gpx>"
  ].join("\n");
}
