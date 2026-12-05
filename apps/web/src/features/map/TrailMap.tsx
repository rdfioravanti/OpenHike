import { useEffect, useRef, useState } from "react";
import maplibregl, { type GeoJSONSource, type Map as MapLibreMap, type Marker } from "maplibre-gl";
import type {
  Coordinate,
  PlaceSearchResult,
  RoutePreview,
  TrailFeatureCollection,
  TrailSelection,
  WaypointInput
} from "@openhike/shared";
import { PlaceSearch } from "./PlaceSearch";

const lightMapStyle = import.meta.env.VITE_MAP_STYLE_URL ??
  "https://tiles.openfreemap.org/styles/liberty";
const darkMapStyle = import.meta.env.VITE_MAP_STYLE_DARK_URL ??
  (import.meta.env.VITE_MAP_STYLE_URL
    ? lightMapStyle
    : "https://tiles.openfreemap.org/styles/dark");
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

type Basemap = "standard" | "topographic";

function getMapStyle(basemap: Basemap, isDark: boolean) {
  if (basemap === "topographic") return topographicMapStyle;
  return isDark ? darkMapStyle : lightMapStyle;
}

interface TrailMapProps {
  waypoints: WaypointInput[];
  selectedTrails: TrailSelection[];
  route: RoutePreview | null;
  drawingTrail: boolean;
  draftTrailCoordinates: Coordinate[];
  trailRevision: number;
  onAddWaypoint: (coordinate: Coordinate) => void;
  onAddPlaceWaypoint: (place: PlaceSearchResult) => void;
  onAddTrailPoint: (coordinate: Coordinate) => void;
  onMoveWaypoint: (id: string, coordinate: Coordinate) => void;
  onToggleTrail: (trail: TrailSelection) => void;
  loadTrails: (bounds: [number, number, number, number]) => Promise<TrailFeatureCollection>;
  onMapError: (message: string) => void;
  onMapCaptureReady: (capture: (() => string | null) | null) => void;
}

export function TrailMap({
  waypoints,
  selectedTrails,
  route,
  drawingTrail,
  draftTrailCoordinates,
  trailRevision,
  onAddWaypoint,
  onAddPlaceWaypoint,
  onAddTrailPoint,
  onMoveWaypoint,
  onToggleTrail,
  loadTrails,
  onMapError,
  onMapCaptureReady
}: TrailMapProps) {
  const [basemap, setBasemap] = useState<Basemap>("standard");
  const basemapRef = useRef<Basemap>("standard");
  const activeMapStyleRef = useRef<ReturnType<typeof getMapStyle> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Map<string, Marker>>(new Map());
  const selectedTrailIdsRef = useRef(new Set<string>());
  const drawingTrailRef = useRef(drawingTrail);
  const routeRef = useRef(route);
  const draftTrailRef = useRef(draftTrailCoordinates);
  const callbacksRef = useRef({
    onAddWaypoint,
    onAddTrailPoint,
    onMoveWaypoint,
    onToggleTrail,
    loadTrails,
    onMapError,
    onMapCaptureReady
  });
  const refreshTrailsRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    callbacksRef.current = {
      onAddWaypoint,
      onAddTrailPoint,
      onMoveWaypoint,
      onToggleTrail,
      loadTrails,
      onMapError,
      onMapCaptureReady
    };
  }, [
    onAddWaypoint,
    onAddTrailPoint,
    onMoveWaypoint,
    onToggleTrail,
    loadTrails,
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
  }, [route]);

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
    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const initialMapStyle = getMapStyle(basemapRef.current, colorScheme.matches);
    activeMapStyleRef.current = initialMapStyle;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: initialMapStyle,
      center: [0, 15],
      zoom: 2.2,
      minZoom: 1,
      canvasContextAttributes: { preserveDrawingBuffer: true }
    });
    map.addControl(new maplibregl.NavigationControl(), "top-right");
    mapRef.current = map;
    callbacksRef.current.onMapCaptureReady(() => {
      const currentMap = mapRef.current;
      if (!currentMap?.isStyleLoaded()) return null;
      try {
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
        return printCanvas.toDataURL("image/png");
      } catch {
        callbacksRef.current.onMapError(
          "The map image could not be captured. Check that the selected map style allows image export."
        );
        return null;
      }
    });

    const refreshTrails = async () => {
      const bounds = map.getBounds();
      const normalizeLongitude = (longitude: number) =>
        ((longitude + 180) % 360 + 360) % 360 - 180;
      const longitudeSpan = bounds.getEast() - bounds.getWest();
      const west = longitudeSpan >= 360 ? -180 : normalizeLongitude(bounds.getWest());
      const east = longitudeSpan >= 360 ? 180 : normalizeLongitude(bounds.getEast());
      const requestVersion = ++trailRequestVersion;
      try {
        const collection = await callbacksRef.current.loadTrails([
          west,
          bounds.getSouth(),
          east,
          bounds.getNorth()
        ]);
        if (disposed || requestVersion !== trailRequestVersion || !map.isStyleLoaded()) return;
        const source = map.getSource("trails") as GeoJSONSource | undefined;
        source?.setData(collection);
        for (const trailId of selectedTrailIdsRef.current) {
          map.setFeatureState({ source: "trails", id: trailId }, { selected: true });
        }
      } catch (error) {
        if (disposed || requestVersion !== trailRequestVersion) return;
        console.error("Could not refresh map trails.", error);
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
      void refreshTrails();
    };
    map.on("style.load", initializeOverlayLayers);
    map.on("moveend", () => void refreshTrails());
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
      const trail = map.queryRenderedFeatures(event.point, { layers: ["trails-line"] })[0];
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
    const updateMapStyle = (event: MediaQueryListEvent) => {
      const nextStyle = getMapStyle(basemapRef.current, event.matches);
      if (nextStyle !== activeMapStyleRef.current) {
        activeMapStyleRef.current = nextStyle;
        map.setStyle(nextStyle);
      }
    };
    colorScheme.addEventListener("change", updateMapStyle);

    return () => {
      disposed = true;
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
        marker = new maplibregl.Marker({ element, draggable: true })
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
        const label = marker.getElement().querySelector("span");
        if (label) label.textContent = String(index + 1);
      }
    });
  }, [waypoints]);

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
