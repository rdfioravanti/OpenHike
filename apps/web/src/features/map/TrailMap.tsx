import { useEffect, useRef, useState } from "react";
import maplibregl, { type GeoJSONSource, type Map as MapLibreMap, type Marker } from "maplibre-gl";
import {
  distanceBetweenCoordinatesMeters,
  type Coordinate,
  type PlaceSearchResult,
  type RoutePreview,
  type TrailFeatureCollection,
  type TrailSelection,
  type WaypointInput
} from "@openhike/shared";
import { PlaceSearch } from "./PlaceSearch";
import { getInitialBasemap, saveBasemap, type Basemap } from "./basemap";
import { formatDistance, type UnitSystem } from "../settings/units";

const lightMapStyle = import.meta.env.VITE_MAP_STYLE_URL ??
  "https://tiles.openfreemap.org/styles/liberty";
const darkMapStyle = import.meta.env.VITE_MAP_STYLE_DARK_URL ??
  (import.meta.env.VITE_MAP_STYLE_URL
    ? lightMapStyle
    : "https://tiles.openfreemap.org/styles/dark");
// A burst of moveend events (a fling, or a window resize refitting the canvas) must not
// fire one /api/trails request each — the endpoint is rate-limited. Each event restarts
// this timer, so only the settled view searches once.
const TRAIL_MOVE_DEBOUNCE_MS = 300;
const topographicStyleUrl = import.meta.env.VITE_MAP_STYLE_TOPO_URL?.trim();
const topographicMapStyle = topographicStyleUrl || {
  version: 8,
  sources: {
    opentopomap: {
      type: "raster",
      tiles: ["https://a.tile.opentopomap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      maxzoom: 17,
      attribution: "© OpenStreetMap contributors, SRTM | © OpenTopoMap"
    }
  },
  layers: [{ id: "opentopomap", type: "raster", source: "opentopomap" }]
};
if (
  import.meta.env.PROD &&
  (
    !lightMapStyle.startsWith("https://") ||
    !darkMapStyle.startsWith("https://") ||
    (typeof topographicMapStyle === "string" && !topographicMapStyle.startsWith("https://"))
  )
) {
  throw new Error("Production map style URLs must use HTTPS.");
}

function getMapStyle(basemap: Basemap, isDark: boolean) {
  if (basemap === "topographic") return topographicMapStyle;
  return isDark ? darkMapStyle : lightMapStyle;
}

function drawPrintMapDecorations(
  context: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  map: MapLibreMap,
  unitSystem: UnitSystem
) {
  const containerWidth = map.getContainer().clientWidth;
  if (containerWidth <= 0) return;
  const pixelRatio = canvas.width / containerWidth;
  const referencePixels = Math.min(100, containerWidth / 4);
  const center = map.project(map.getCenter());
  const referenceStart = map.unproject([center.x - referencePixels / 2, center.y]);
  const referenceEnd = map.unproject([center.x + referencePixels / 2, center.y]);
  const metersPerPixel = referenceStart.distanceTo(referenceEnd) / referencePixels;
  const maxScaleDistance = metersPerPixel * Math.min(120, map.getContainer().clientWidth * 0.2);
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0 || !Number.isFinite(maxScaleDistance) || maxScaleDistance <= 0) {
    return;
  }

  const magnitude = 10 ** Math.floor(Math.log10(maxScaleDistance));
  const normalizedDistance = maxScaleDistance / magnitude;
  const scaleFactor = normalizedDistance >= 5 ? 5 : normalizedDistance >= 2 ? 2 : 1;
  const scaleDistance = scaleFactor * magnitude;
  const scaleWidth = (scaleDistance / metersPerPixel) * pixelRatio;
  const margin = 14 * pixelRatio;
  const scaleBoxWidth = scaleWidth + 18 * pixelRatio;
  const scaleBoxHeight = 42 * pixelRatio;
  const scaleBoxX = margin;
  const scaleBoxY = canvas.height - margin - scaleBoxHeight;

  context.save();
  context.fillStyle = "rgba(255, 255, 255, 0.94)";
  context.strokeStyle = "#526057";
  context.lineWidth = pixelRatio;
  context.fillRect(scaleBoxX, scaleBoxY, scaleBoxWidth, scaleBoxHeight);
  context.strokeRect(scaleBoxX, scaleBoxY, scaleBoxWidth, scaleBoxHeight);
  context.fillStyle = "#17241d";
  context.font = `600 ${11 * pixelRatio}px sans-serif`;
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  context.fillText(formatDistance(scaleDistance, unitSystem), scaleBoxX + 9 * pixelRatio, scaleBoxY + 15 * pixelRatio);
  context.fillRect(scaleBoxX + 9 * pixelRatio, scaleBoxY + 25 * pixelRatio, scaleWidth, 3 * pixelRatio);
  context.fillRect(scaleBoxX + 9 * pixelRatio, scaleBoxY + 22 * pixelRatio, 2 * pixelRatio, 9 * pixelRatio);
  context.fillRect(scaleBoxX + 9 * pixelRatio + scaleWidth - 2 * pixelRatio, scaleBoxY + 22 * pixelRatio, 2 * pixelRatio, 9 * pixelRatio);

  const compassBoxWidth = 42 * pixelRatio;
  const compassBoxHeight = 56 * pixelRatio;
  const compassBoxX = canvas.width - margin - compassBoxWidth;
  const compassBoxY = margin;
  context.fillStyle = "rgba(255, 255, 255, 0.94)";
  context.fillRect(compassBoxX, compassBoxY, compassBoxWidth, compassBoxHeight);
  context.strokeRect(compassBoxX, compassBoxY, compassBoxWidth, compassBoxHeight);
  context.fillStyle = "#17241d";
  context.font = `700 ${12 * pixelRatio}px sans-serif`;
  context.textAlign = "center";
  context.fillText("N", compassBoxX + compassBoxWidth / 2, compassBoxY + 14 * pixelRatio);
  context.translate(compassBoxX + compassBoxWidth / 2, compassBoxY + 37 * pixelRatio);
  context.rotate(-map.getBearing() * Math.PI / 180);
  context.beginPath();
  context.moveTo(0, -11 * pixelRatio);
  context.lineTo(7 * pixelRatio, 8 * pixelRatio);
  context.lineTo(0, 4 * pixelRatio);
  context.lineTo(-7 * pixelRatio, 8 * pixelRatio);
  context.closePath();
  context.fill();
  context.restore();
}

function draftTrailPointCollection(coordinates: Coordinate[]) {
  return {
    type: "FeatureCollection" as const,
    features: coordinates.map(({ longitude, latitude }, index) => {
      const position: [number, number] = [longitude, latitude];
      return {
        type: "Feature" as const,
        properties: { index },
        geometry: { type: "Point" as const, coordinates: position }
      };
    })
  };
}

function routeCoordinateAtDistance(
  route: RoutePreview | null,
  distanceMeters: number | null
): [number, number] | null {
  if (!route || distanceMeters === null || !Number.isFinite(distanceMeters) || distanceMeters < 0) {
    return null;
  }
  const coordinates = route.geometry.coordinates;
  const first = coordinates[0];
  if (!first || first.length < 2) return null;
  let distanceAlongRoute = 0;

  for (let index = 1; index < coordinates.length; index += 1) {
    const start = coordinates[index - 1];
    const end = coordinates[index];
    if (!start || !end || start.length < 2 || end.length < 2) continue;
    const segmentDistance = distanceBetweenCoordinatesMeters(start, end);
    if (distanceMeters <= distanceAlongRoute + segmentDistance) {
      const segmentProgress = segmentDistance === 0
        ? 0
        : (distanceMeters - distanceAlongRoute) / segmentDistance;
      return [
        start[0] + (end[0] - start[0]) * segmentProgress,
        start[1] + (end[1] - start[1]) * segmentProgress
      ];
    }
    distanceAlongRoute += segmentDistance;
  }

  const last = coordinates.at(-1);
  return last && last.length >= 2 ? [last[0], last[1]] : null;
}

function elevationCursorCollection(
  route: RoutePreview | null,
  distanceMeters: number | null
) {
  const coordinate = routeCoordinateAtDistance(route, distanceMeters);
  return coordinate
    ? {
        type: "Feature" as const,
        properties: {},
        geometry: { type: "Point" as const, coordinates: coordinate }
      }
    : { type: "FeatureCollection" as const, features: [] };
}

function createRouteDirectionArrow(): ImageData {
  const canvas = document.createElement("canvas");
  canvas.width = 32;
  canvas.height = 32;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("A route direction marker could not be created.");
  context.fillStyle = "#285bc7";
  context.strokeStyle = "#ffffff";
  context.lineWidth = 2;
  context.lineJoin = "round";
  context.beginPath();
  context.moveTo(27, 16);
  context.lineTo(5, 5);
  context.lineTo(5, 12);
  context.lineTo(17, 16);
  context.lineTo(5, 20);
  context.lineTo(5, 27);
  context.closePath();
  context.fill();
  context.stroke();
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

interface TrailMapProps {
  unitSystem: UnitSystem;
  waypoints: WaypointInput[];
  selectedTrails: TrailSelection[];
  route: RoutePreview | null;
  elevationDistanceMeters: number | null;
  drawingTrail: boolean;
  draftTrailCoordinates: Coordinate[];
  trailRevision: number;
  onAddWaypoint: (coordinate: Coordinate) => void;
  onAddPlaceWaypoint: (place: PlaceSearchResult) => void;
  onAddTrailPoint: (coordinate: Coordinate) => void;
  onUndoTrailPoint: () => void;
  onMoveWaypoint: (id: string, coordinate: Coordinate) => void;
  onToggleTrail: (trail: TrailSelection) => void;
  loadTrails: (
    bounds: [number, number, number, number],
    signal?: AbortSignal
  ) => Promise<TrailFeatureCollection>;
  /** Reports how the last trail search went so the planner can explain an empty map. */
  onTrailSearchStatus: (status: { loading: boolean; matchCount: number | null }) => void;
  onMapError: (message: string) => void;
  onMapCaptureReady: (capture: (() => Promise<string | null>) | null) => void;
}

export function TrailMap({
  unitSystem,
  waypoints,
  selectedTrails,
  route,
  elevationDistanceMeters,
  drawingTrail,
  draftTrailCoordinates,
  trailRevision,
  onAddWaypoint,
  onAddPlaceWaypoint,
  onAddTrailPoint,
  onUndoTrailPoint,
  onMoveWaypoint,
  onToggleTrail,
  loadTrails,
  onTrailSearchStatus,
  onMapError,
  onMapCaptureReady
}: TrailMapProps) {
  const [basemap, setBasemap] = useState<Basemap>(() => getInitialBasemap());
  const basemapRef = useRef<Basemap>(getInitialBasemap());
  const activeMapStyleRef = useRef<ReturnType<typeof getMapStyle> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Map<string, Marker>>(new Map());
  const waypointsRef = useRef(waypoints);
  const unitSystemRef = useRef(unitSystem);
  const selectedTrailIdsRef = useRef(new Set<string>());
  const drawingTrailRef = useRef(drawingTrail);
  const routeRef = useRef(route);
  const elevationDistanceRef = useRef(elevationDistanceMeters);
  const draftTrailRef = useRef(draftTrailCoordinates);
  const callbacksRef = useRef({
    onAddWaypoint,
    onAddTrailPoint,
    onUndoTrailPoint,
    onMoveWaypoint,
    onToggleTrail,
    loadTrails,
    onTrailSearchStatus,
    onMapError,
    onMapCaptureReady
  });
  const refreshTrailsRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    callbacksRef.current = {
      onAddWaypoint,
      onAddTrailPoint,
      onUndoTrailPoint,
      onMoveWaypoint,
      onToggleTrail,
      loadTrails,
      onTrailSearchStatus,
      onMapError,
      onMapCaptureReady
    };
  }, [
    onAddWaypoint,
    onAddTrailPoint,
    onUndoTrailPoint,
    onMoveWaypoint,
    onToggleTrail,
    loadTrails,
    onTrailSearchStatus,
    onMapError,
    onMapCaptureReady
  ]);

  useEffect(() => {
    routeRef.current = route;
    const map = mapRef.current;
    if (!map?.isStyleLoaded()) return;
    const source = map.getSource("planned-route") as GeoJSONSource | undefined;
    source?.setData(route
      ? { type: "Feature", properties: {}, geometry: route.geometry }
      : { type: "FeatureCollection", features: [] });
    const cursorSource = map.getSource("elevation-cursor") as GeoJSONSource | undefined;
    cursorSource?.setData(elevationCursorCollection(route, elevationDistanceRef.current));
  }, [route]);

  useEffect(() => {
    elevationDistanceRef.current = elevationDistanceMeters;
    const map = mapRef.current;
    if (!map?.isStyleLoaded()) return;
    const source = map.getSource("elevation-cursor") as GeoJSONSource | undefined;
    source?.setData(elevationCursorCollection(routeRef.current, elevationDistanceMeters));
  }, [elevationDistanceMeters]);

  useEffect(() => {
    waypointsRef.current = waypoints;
  }, [waypoints]);

  useEffect(() => {
    unitSystemRef.current = unitSystem;
  }, [unitSystem]);

  useEffect(() => {
    drawingTrailRef.current = drawingTrail;
  }, [drawingTrail]);

  useEffect(() => {
    draftTrailRef.current = draftTrailCoordinates;
    const map = mapRef.current;
    if (!map?.isStyleLoaded()) return;
    const source = map.getSource("trail-draft") as GeoJSONSource | undefined;
    source?.setData(draftTrailCoordinates.length >= 2
      ? {
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates: draftTrailCoordinates.map(({ longitude, latitude }) => [longitude, latitude])
          }
        }
      : { type: "FeatureCollection", features: [] });
    const pointSource = map.getSource("trail-draft-points") as GeoJSONSource | undefined;
    pointSource?.setData(draftTrailPointCollection(draftTrailCoordinates));
  }, [draftTrailCoordinates]);

  useEffect(() => {
    const map = mapRef.current;
    const nextIds = new Set(selectedTrails.map((trail) => trail.id));
    if (map?.isStyleLoaded() && map.getSource("trails")) {
      const allIds = new Set([...selectedTrailIdsRef.current, ...nextIds]);
      for (const trailId of allIds) {
        map.setFeatureState(
          { source: "trails", id: trailId },
          { selected: nextIds.has(trailId) }
        );
      }
    }
    selectedTrailIdsRef.current = nextIds;
  }, [selectedTrails]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    let disposed = false;
    let trailRequestVersion = 0;
    // Aborts the in-flight /api/trails request when a newer search starts or the map
    // unmounts, so superseded queries stop consuming bandwidth and rate-limit budget.
    let trailAbortController: AbortController | null = null;
    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const initialMapStyle = getMapStyle(basemapRef.current, colorScheme.matches);
    activeMapStyleRef.current = initialMapStyle;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: initialMapStyle,
      center: [0, 15],
      zoom: 2.2,
      minZoom: 1
      // No preserveDrawingBuffer: keeping a readable copy of the WebGL buffer every frame
      // costs GPU memory and bandwidth on each paint. The print capture below forces one
      // fresh render right before reading the canvas instead.
    });
    map.addControl(new maplibregl.NavigationControl(), "top-right");
    mapRef.current = map;
    callbacksRef.current.onMapCaptureReady(async () => {
      const currentMap = mapRef.current;
      const currentRoute = routeRef.current;
      if (!currentMap?.isStyleLoaded() || !currentRoute) return null;

      const originalCamera = {
        center: currentMap.getCenter(),
        zoom: currentMap.getZoom(),
        bearing: currentMap.getBearing(),
        pitch: currentMap.getPitch()
      };
      const coordinates = currentRoute.geometry.coordinates;
      const bounds = new maplibregl.LngLatBounds();
      coordinates.forEach(([longitude, latitude]) => {
        bounds.extend(new maplibregl.LngLat(longitude, latitude));
      });
      waypointsRef.current.forEach((waypoint) => {
        bounds.extend(new maplibregl.LngLat(waypoint.longitude, waypoint.latitude));
      });

      try {
        const image = await new Promise<string | null>((resolve) => {
          let settled = false;
          let timeout = 0;
          const captureWhenIdle = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            currentMap.off("idle", captureWhenIdle);
            try {
              // Without preserveDrawingBuffer the canvas is only readable within the same
              // frame as a render, so force one fresh frame and read it immediately.
              currentMap.triggerRepaint();
              const mapCanvas = currentMap.getCanvas();
              const printCanvas = document.createElement("canvas");
              printCanvas.width = mapCanvas.width;
              printCanvas.height = mapCanvas.height;
              const context = printCanvas.getContext("2d");
              if (!context) throw new Error("A print canvas could not be created.");
              const systemPrefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
              const darkStandardStyle =
                basemapRef.current === "standard" &&
                systemPrefersDark &&
                getMapStyle("standard", true) !== lightMapStyle;
              context.filter = darkStandardStyle ? "grayscale(1) invert(1)" : "none";
              context.drawImage(mapCanvas, 0, 0);
              context.filter = "none";
              const pixelRatio = mapCanvas.width / currentMap.getContainer().clientWidth;
              waypointsRef.current.forEach((waypoint, index) => {
                const point = currentMap.project([waypoint.longitude, waypoint.latitude]);
                const x = point.x * pixelRatio;
                const y = point.y * pixelRatio;
                const radius = 13 * pixelRatio;
                context.beginPath();
                context.arc(x, y, radius, 0, Math.PI * 2);
                context.fillStyle = "#176b4b";
                context.fill();
                context.lineWidth = 3 * pixelRatio;
                context.strokeStyle = "#ffffff";
                context.stroke();
                context.fillStyle = "#ffffff";
                context.font = `700 ${12 * pixelRatio}px sans-serif`;
                context.textAlign = "center";
                context.textBaseline = "middle";
                context.fillText(String(index + 1), x, y);
              });
              drawPrintMapDecorations(context, mapCanvas, currentMap, unitSystemRef.current);
              resolve(printCanvas.toDataURL("image/png"));
            } catch {
              callbacksRef.current.onMapError(
                "The map image could not be captured. Check that the selected map style allows image export."
              );
              resolve(null);
            }
          };
          timeout = window.setTimeout(() => {
            if (settled) return;
            settled = true;
            currentMap.off("idle", captureWhenIdle);
            callbacksRef.current.onMapError(
              "The map did not finish loading for the print view. Wait a moment and try again."
            );
            resolve(null);
          }, 10_000);
          currentMap.once("idle", captureWhenIdle);
          currentMap.fitBounds(bounds, { padding: 48, maxZoom: 14, duration: 0 });
          const center = currentMap.getCenter();
          const cameraUnchanged =
            Math.abs(center.lat - originalCamera.center.lat) < 0.000001 &&
            Math.abs(center.lng - originalCamera.center.lng) < 0.000001 &&
            Math.abs(currentMap.getZoom() - originalCamera.zoom) < 0.0001 &&
            Math.abs(currentMap.getBearing() - originalCamera.bearing) < 0.0001 &&
            Math.abs(currentMap.getPitch() - originalCamera.pitch) < 0.0001;
          if (cameraUnchanged) window.requestAnimationFrame(captureWhenIdle);
        });
        return image;
      } finally {
        currentMap.jumpTo(originalCamera);
      }
    });

    const refreshTrails = async () => {
      const bounds = map.getBounds();
      const normalizeLongitude = (longitude: number) =>
        ((longitude + 180) % 360 + 360) % 360 - 180;
      const longitudeSpan = bounds.getEast() - bounds.getWest();
      const west = longitudeSpan >= 360 ? -180 : normalizeLongitude(bounds.getWest());
      const east = longitudeSpan >= 360 ? 180 : normalizeLongitude(bounds.getEast());
      trailAbortController?.abort();
      const controller = new AbortController();
      trailAbortController = controller;
      const requestVersion = ++trailRequestVersion;
      // Only the newest request may speak: a search superseded by a pan or a filter change
      // must not leave its own "loading" or count behind on screen.
      const isCurrent = () => !disposed && requestVersion === trailRequestVersion;
      callbacksRef.current.onTrailSearchStatus({ loading: true, matchCount: null });
      try {
        const collection = await callbacksRef.current.loadTrails([
          west,
          bounds.getSouth(),
          east,
          bounds.getNorth()
        ], controller.signal);
        if (!isCurrent()) return;
        callbacksRef.current.onTrailSearchStatus({ loading: false, matchCount: collection.features.length });
        if (!map.isStyleLoaded()) return;
        const source = map.getSource("trails") as GeoJSONSource | undefined;
        source?.setData(collection);
        for (const trailId of selectedTrailIdsRef.current) {
          map.setFeatureState({ source: "trails", id: trailId }, { selected: true });
        }
      } catch (error) {
        // A superseded or unmounted request rejects with AbortError — expected, not a failure.
        if (controller.signal.aborted || !isCurrent()) return;
        console.error("Could not refresh map trails.", error);
        callbacksRef.current.onTrailSearchStatus({ loading: false, matchCount: null });
        callbacksRef.current.onMapError(
          error instanceof Error ? error.message : "Could not load trails."
        );
      }
    };

    const initializeOverlayLayers = () => {
      map.addSource("trails", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
      });
      map.addSource("planned-route", {
        type: "geojson",
        data: routeRef.current
          ? { type: "Feature", properties: {}, geometry: routeRef.current.geometry }
          : { type: "FeatureCollection", features: [] }
      });
      map.addSource("elevation-cursor", {
        type: "geojson",
        data: elevationCursorCollection(routeRef.current, elevationDistanceRef.current)
      });
      map.addSource("trail-draft", {
        type: "geojson",
        data: draftTrailRef.current.length >= 2
          ? {
              type: "Feature",
              properties: {},
              geometry: {
                type: "LineString",
                coordinates: draftTrailRef.current.map(({ longitude, latitude }) => [longitude, latitude])
              }
            }
          : { type: "FeatureCollection", features: [] }
      });
      map.addSource("trail-draft-points", {
        type: "geojson",
        data: draftTrailPointCollection(draftTrailRef.current)
      });
      map.addLayer({
        id: "trails-line",
        type: "line",
        source: "trails",
        paint: {
          "line-color": [
            "case",
            ["boolean", ["feature-state", "selected"], false],
            "#e69548",
            "#16805d"
          ],
          "line-width": ["interpolate", ["linear"], ["zoom"], 5, 1.5, 14, 4],
          "line-opacity": 0.9
        }
      });
      // An invisible fat twin of the trail line: hover and click hit-testing use this so
      // thin lines at low zoom are still easy to select, while the visible layer keeps its
      // delicate width.
      map.addLayer({
        id: "trails-hit-area",
        type: "line",
        source: "trails",
        paint: {
          "line-color": "#000000",
          "line-opacity": 0,
          "line-width": ["interpolate", ["linear"], ["zoom"], 5, 12, 14, 18]
        }
      });
      map.addLayer({
        id: "planned-route-line",
        type: "line",
        source: "planned-route",
        paint: {
          "line-color": "#285bc7",
          "line-width": ["interpolate", ["linear"], ["zoom"], 5, 3, 14, 6],
          "line-opacity": 0.95
        }
      });
      if (!map.hasImage("route-direction-arrow")) {
        map.addImage("route-direction-arrow", createRouteDirectionArrow(), { pixelRatio: 2 });
      }
      map.addLayer({
        id: "planned-route-direction-arrows",
        type: "symbol",
        source: "planned-route",
        layout: {
          "symbol-placement": "line",
          "symbol-spacing": 120,
          "icon-image": "route-direction-arrow",
          "icon-size": 0.8,
          "icon-rotation-alignment": "map",
          "icon-keep-upright": false,
          "icon-allow-overlap": true,
          "icon-ignore-placement": true
        }
      });
      map.addLayer({
        id: "elevation-cursor",
        type: "circle",
        source: "elevation-cursor",
        paint: {
          "circle-radius": 8,
          "circle-color": "#e69548",
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 2
        }
      });
      map.addLayer({
        id: "trail-draft-line",
        type: "line",
        source: "trail-draft",
        paint: {
          "line-color": "#e69548",
          "line-width": 4,
          "line-dasharray": [2, 1]
        }
      });
      map.addLayer({
        id: "trail-draft-points",
        type: "circle",
        source: "trail-draft-points",
        paint: {
          "circle-radius": 6,
          "circle-color": "#e69548",
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 2
        }
      });
      void refreshTrails();
    };
    map.on("style.load", initializeOverlayLayers);
    // Panning and zooming re-search the visible area, but a burst of moveend events (a
    // fling, or a window resize refitting the canvas) must not fire one request each — the
    // endpoint is rate-limited. Each event restarts the timer, so only the settled view
    // searches once; the initial style.load search above stays immediate.
    let moveEndTimer = 0;
    map.on("moveend", () => {
      window.clearTimeout(moveEndTimer);
      moveEndTimer = window.setTimeout(() => void refreshTrails(), TRAIL_MOVE_DEBOUNCE_MS);
    });
    refreshTrailsRef.current = () => { void refreshTrails(); };
    map.on("click", (event) => {
      const coordinate = {
        latitude: event.lngLat.lat,
        longitude: event.lngLat.lng
      };
      if (drawingTrailRef.current) {
        callbacksRef.current.onAddTrailPoint(coordinate);
        return;
      }
      // The hit-area layer is the pick target so thin lines at low zoom are still clickable.
      const trail = map.queryRenderedFeatures(event.point, { layers: ["trails-hit-area"] })[0];
      if (trail) {
        const id = String(trail.properties?.id ?? trail.id ?? "");
        const name = String(trail.properties?.name ?? "Unnamed trail");
        if (id) {
          const difficulty = trail.properties?.difficulty;
          const access = trail.properties?.access;
          const accessNotice = trail.properties?.accessNotice;
          callbacksRef.current.onToggleTrail({
            id,
            name,
            description: trail.properties?.description ?? null,
            difficulty: ["easy", "moderate", "hard", "unknown"].includes(difficulty)
              ? difficulty
              : null,
            surface: trail.properties?.surface ?? null,
            access: ["public", "permit_required", "private", "unknown"].includes(access)
              ? access
              : "unknown",
            accessNotice: typeof accessNotice === "string" ? accessNotice : null,
            distanceMeters: Number(trail.properties?.distanceMeters ?? 0)
          });
          return;
        }
      }
      callbacksRef.current.onAddWaypoint(coordinate);
    });
    // Right-click while drawing removes the last point — the standard map-drawing undo
    // gesture. The browser context menu is suppressed so the gesture reads as one action.
    map.on("contextmenu", (event) => {
      if (!drawingTrailRef.current) return;
      event.preventDefault();
      callbacksRef.current.onUndoTrailPoint();
    });
    // Hover feedback: a pointer cursor over a trail tells the user it is clickable before
    // they click. The hit-area layer (an invisible fat twin of the visible line) is the
    // pick target so thin lines at low zoom are still easy to hover; while drawing, the
    // crosshair stays authoritative.
    map.on("mousemove", "trails-hit-area", () => {
      map.getCanvas().style.cursor = drawingTrailRef.current ? "crosshair" : "pointer";
    });
    map.on("mouseout", "trails-hit-area", () => {
      map.getCanvas().style.cursor = "";
    });
    const updateMapStyle = (event: MediaQueryListEvent) => {
      const nextStyle = getMapStyle(basemapRef.current, event.matches);
      if (nextStyle !== activeMapStyleRef.current) {
        activeMapStyleRef.current = nextStyle;
        map.setStyle(nextStyle);
      }
    };
    colorScheme.addEventListener("change", updateMapStyle);

    // The map canvas is absolutely positioned inside its container, so it does not grow or
    // shrink with the element on its own. Watching the container and calling resize() keeps
    // the canvas fitted when the planner panel is collapsed or drag-resized — without this
    // the map would keep rendering at its old size inside a changed box. The refit is
    // deferred to the next animation frame so a burst of container changes (a window being
    // dragged, a panel being dragged) resizes once per frame instead of once per change;
    // resizing synchronously on every observation makes the canvas flash through stale
    // frames while the drag is still moving.
    let resizeFrame = 0;
    const resizeObserver = new ResizeObserver(() => {
      window.cancelAnimationFrame(resizeFrame);
      resizeFrame = window.requestAnimationFrame(() => map.resize());
    });
    if (containerRef.current) resizeObserver.observe(containerRef.current);

    return () => {
      disposed = true;
      trailAbortController?.abort();
      window.clearTimeout(moveEndTimer);
      window.cancelAnimationFrame(resizeFrame);
      resizeObserver.disconnect();
      colorScheme.removeEventListener("change", updateMapStyle);
      refreshTrailsRef.current = null;
      callbacksRef.current.onMapCaptureReady(null);
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    refreshTrailsRef.current?.();
  }, [trailRevision, loadTrails]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const waypointIds = new Set(waypoints.map((waypoint) => waypoint.id));
    for (const [id, marker] of markersRef.current) {
      if (!waypointIds.has(id)) {
        marker.remove();
        markersRef.current.delete(id);
      }
    }

    waypoints.forEach((waypoint, index) => {
      let marker = markersRef.current.get(waypoint.id);
      if (!marker) {
        const element = document.createElement("div");
        element.className = "waypoint-marker";
        const label = document.createElement("span");
        label.textContent = String(index + 1);
        element.append(label);
        marker = new maplibregl.Marker({ element, draggable: !drawingTrail })
          .setLngLat([waypoint.longitude, waypoint.latitude])
          .addTo(map);
        marker.on("dragend", () => {
          const point = marker?.getLngLat();
          if (point) {
            callbacksRef.current.onMoveWaypoint(waypoint.id, {
              latitude: point.lat,
              longitude: point.lng
            });
          }
        });
        markersRef.current.set(waypoint.id, marker);
      } else {
        marker.setLngLat([waypoint.longitude, waypoint.latitude]);
        marker.setDraggable(!drawingTrail);
        const label = marker.getElement().querySelector("span");
        if (label) label.textContent = String(index + 1);
      }
    });
  }, [drawingTrail, waypoints]);

  const goToPlace = (place: PlaceSearchResult) => {
    mapRef.current?.flyTo({
      center: [place.longitude, place.latitude],
      zoom: place.featureCode?.startsWith("PPL") ? 11 : 9,
      essential: true
    });
  };

  const changeBasemap = (value: string) => {
    const nextBasemap: Basemap = value === "topographic" ? "topographic" : "standard";
    basemapRef.current = nextBasemap;
    setBasemap(nextBasemap);
    saveBasemap(nextBasemap);

    const map = mapRef.current;
    if (map) {
      const nextStyle = getMapStyle(
        nextBasemap,
        window.matchMedia("(prefers-color-scheme: dark)").matches
      );
      activeMapStyleRef.current = nextStyle;
      map.setStyle(nextStyle);
    }
  };

  return (
    <>
      <div className="map-canvas" ref={containerRef} aria-label="Interactive hiking map" />
      <PlaceSearch
        canAddWaypoint={!drawingTrail}
        onGoToPlace={goToPlace}
        onAddWaypoint={onAddPlaceWaypoint}
      />
      <label className="map-basemap-control">
        <span className="sr-only">Map style</span>
        <select
          className="text-input"
          value={basemap}
          aria-label="Map style"
          onChange={(event) => changeBasemap(event.target.value)}
        >
          <option value="standard">Standard</option>
          <option value="topographic">Topographic</option>
        </select>
      </label>
    </>
  );
}
