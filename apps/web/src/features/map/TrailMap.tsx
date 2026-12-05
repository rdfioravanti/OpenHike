import { useEffect, useRef } from "react";
import maplibregl, { type GeoJSONSource, type Map as MapLibreMap, type Marker } from "maplibre-gl";
import type {
  Coordinate,
  TrailFeatureCollection,
  TrailSelection,
  WaypointInput
} from "@openhike/shared";

const mapStyle = import.meta.env.VITE_MAP_STYLE_URL ??
  "https://tiles.openfreemap.org/styles/liberty";

interface TrailMapProps {
  waypoints: WaypointInput[];
  selectedTrails: TrailSelection[];
  onAddWaypoint: (coordinate: Coordinate) => void;
  onMoveWaypoint: (id: string, coordinate: Coordinate) => void;
  onToggleTrail: (trail: TrailSelection) => void;
  loadTrails: (bounds: [number, number, number, number]) => Promise<TrailFeatureCollection>;
  onMapError: (message: string) => void;
}

export function TrailMap({
  waypoints,
  selectedTrails,
  onAddWaypoint,
  onMoveWaypoint,
  onToggleTrail,
  loadTrails,
  onMapError
}: TrailMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markersRef = useRef<Map<string, Marker>>(new Map());
  const selectedTrailIdsRef = useRef(new Set<string>());
  const callbacksRef = useRef({ onAddWaypoint, onMoveWaypoint, onToggleTrail, loadTrails, onMapError });

  useEffect(() => {
    callbacksRef.current = { onAddWaypoint, onMoveWaypoint, onToggleTrail, loadTrails, onMapError };
  }, [onAddWaypoint, onMoveWaypoint, onToggleTrail, loadTrails, onMapError]);

  useEffect(() => {
    const map = mapRef.current;
    const nextIds = new Set(selectedTrails.map((trail) => trail.id));
    if (map?.getSource("trails")) {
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
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: mapStyle,
      center: [0, 15],
      zoom: 2.2,
      minZoom: 1
    });
    map.addControl(new maplibregl.NavigationControl(), "top-right");
    mapRef.current = map;

    const refreshTrails = async () => {
      const bounds = map.getBounds();
      const normalizeLongitude = (longitude: number) =>
        ((longitude + 180) % 360 + 360) % 360 - 180;
      const longitudeSpan = bounds.getEast() - bounds.getWest();
      const west = longitudeSpan >= 360 ? -180 : normalizeLongitude(bounds.getWest());
      const east = longitudeSpan >= 360 ? 180 : normalizeLongitude(bounds.getEast());
      try {
        const collection = await callbacksRef.current.loadTrails([
          west,
          bounds.getSouth(),
          east,
          bounds.getNorth()
        ]);
        const source = map.getSource("trails") as GeoJSONSource | undefined;
        source?.setData(collection);
        for (const trailId of selectedTrailIdsRef.current) {
          map.setFeatureState({ source: "trails", id: trailId }, { selected: true });
        }
      } catch (error) {
        callbacksRef.current.onMapError(
          error instanceof Error ? error.message : "Could not load trails."
        );
      }
    };

    map.on("load", () => {
      map.addSource("trails", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] }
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
      void refreshTrails();
    });
    map.on("moveend", () => void refreshTrails());
    map.on("click", (event) => {
      const trail = map.queryRenderedFeatures(event.point, { layers: ["trails-line"] })[0];
      if (trail) {
        const id = String(trail.properties?.id ?? trail.id ?? "");
        const name = String(trail.properties?.name ?? "Unnamed trail");
        if (id) {
          callbacksRef.current.onToggleTrail({ id, name });
          return;
        }
      }
      callbacksRef.current.onAddWaypoint({
        latitude: event.lngLat.lat,
        longitude: event.lngLat.lng
      });
    });

    return () => {
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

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

  return <div className="map-canvas" ref={containerRef} aria-label="Interactive hiking map" />;
}
