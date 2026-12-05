import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Coordinate,
  PlanSummary,
  PlaceSearchResult,
  RoutePreview,
  RouteRoadPreference,
  TrailInput,
  TrailSearchFilters,
  TrailSelection,
  WaypointInput
} from "@openhike/shared";
import { api } from "./api/client";
import { ElevationChart } from "./features/route/ElevationChart";
import { HikeLogbook } from "./features/logbook/HikeLogbook";
import {
  formatDistance,
  formatElevation,
  formatPrecipitation,
  formatShortDistance,
  formatTemperature,
  formatWindSpeed,
  getInitialUnitSystem,
  saveUnitSystem,
  type UnitSystem
} from "./features/settings/units";
import {
  getInitialRoadPreference,
  isRouteRoadPreference,
  saveRoadPreference
} from "./features/settings/road-preference";

const TrailMap = lazy(() =>
  import("./features/map/TrailMap").then((module) => ({ default: module.TrailMap }))
);

function localDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "—";
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

function weatherDescription(code: number | null): string {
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

function effortIndex(route: RoutePreview): number | null {
  if (route.ascentMeters === null) return null;
  const distanceFactor = Math.min(route.distanceMeters / 20_000, 1);
  const ascentFactor = Math.min(route.ascentMeters / 1_500, 1);
  return Math.round((1 + 4 * (0.55 * distanceFactor + 0.45 * ascentFactor)) * 10) / 10;
}

function distanceBetweenCoordinates(first: number[], second: number[]): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const firstLat = first[1] ?? 0;
  const secondLat = second[1] ?? 0;
  const latitudeDelta = radians(secondLat - firstLat);
  const longitudeDelta = radians((second[0] ?? 0) - (first[0] ?? 0));
  const a = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(firstLat)) * Math.cos(radians(secondLat)) *
    Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function coordinateAtFraction(coordinates: number[][], fraction: number): number[] | null {
  if (!coordinates.length) return null;
  if (coordinates.length === 1) return coordinates[0] ?? null;
  const segmentLengths = coordinates.slice(1).map((coordinate, index) =>
    distanceBetweenCoordinates(coordinates[index] ?? coordinate, coordinate)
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

function plannedWeatherPoints(
  route: RoutePreview | null,
  waypoints: WaypointInput[],
  date: string,
  startTime: string
): { label: string; latitude: number; longitude: number; date: string; time: string }[] {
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

export function App() {
  const [waypoints, setWaypoints] = useState<WaypointInput[]>([]);
  const [selectedTrails, setSelectedTrails] = useState<TrailSelection[]>([]);
  const [route, setRoute] = useState<RoutePreview | null>(null);
  const [elevationDistanceMeters, setElevationDistanceMeters] = useState<number | null>(null);
  const [routeRequested, setRouteRequested] = useState(false);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeRequestVersion, setRouteRequestVersion] = useState(0);
  const [routeError, setRouteError] = useState("");
  const [planName, setPlanName] = useState("Untitled hike");
  const [isPublic, setIsPublic] = useState(false);
  const [activePlanId, setActivePlanId] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [status, setStatus] = useState("Loading saved plans…");
  const [error, setError] = useState("");
  const [weatherDate, setWeatherDate] = useState(() => localDateString(new Date()));
  const [weatherTime, setWeatherTime] = useState("08:00");
  const [weatherReports, setWeatherReports] = useState<{
    label: string;
    report: Awaited<ReturnType<typeof api.getWeather>>;
  }[]>([]);
  const [weatherError, setWeatherError] = useState("");
  const [routingStatus, setRoutingStatus] = useState("checking");
  const [unitSystem, setUnitSystem] = useState<UnitSystem>(getInitialUnitSystem);
  const [roadPreference, setRoadPreference] =
    useState<RouteRoadPreference>(getInitialRoadPreference);
  const [routeView, setRouteView] = useState<"overview" | "directions">("overview");
  const [printMapImage, setPrintMapImage] = useState<string | null>(null);
  const [drawingTrail, setDrawingTrail] = useState(false);
  const [loopRouteEnabled, setLoopRouteEnabled] = useState(false);
  const [draftTrailCoordinates, setDraftTrailCoordinates] = useState<Coordinate[]>([]);
  const [trailRevision, setTrailRevision] = useState(0);
  const [trailEditorToken, setTrailEditorToken] = useState("");
  const [trailName, setTrailName] = useState("");
  const [trailDescription, setTrailDescription] = useState("");
  const [trailDifficulty, setTrailDifficulty] = useState<NonNullable<TrailInput["difficulty"]>>("unknown");
  const [trailSurface, setTrailSurface] = useState("");
  const [trailAccess, setTrailAccess] = useState<TrailInput["access"]>("public");
  const [trailAccessNotice, setTrailAccessNotice] = useState("");
  const [trailFilters, setTrailFilters] = useState<TrailSearchFilters>({});
  const [trailSourceUrl, setTrailSourceUrl] = useState("");
  const [trailLicense, setTrailLicense] = useState("CC-BY-4.0");
  const [trailSaving, setTrailSaving] = useState(false);
  const mapCaptureRef = useRef<(() => Promise<string | null>) | null>(null);
  const plannedStops = waypoints.map(({ latitude, longitude }) => ({ latitude, longitude }));
  const startingStop = plannedStops[0];
  const routeStops = loopRouteEnabled && plannedStops.length >= 2 && startingStop
    ? [...plannedStops, startingStop]
    : plannedStops;
  const routeStopsKey = routeStops
    .map(({ latitude, longitude }) => `${latitude.toFixed(6)},${longitude.toFixed(6)}`)
    .join(";");
  const weatherPoints = useMemo(
    () => plannedWeatherPoints(route, waypoints, weatherDate, weatherTime),
    [route, waypoints, weatherDate, weatherTime]
  );
  const selectedTrailIds = selectedTrails.map((trail) => trail.id);
  const selectedTrailIdsKey = selectedTrailIds.join(",");
  const routePreferencesKey = `${roadPreference}:${selectedTrailIdsKey}`;
  const loadTrails = useCallback(
    (bounds: [number, number, number, number]) => api.getTrails(bounds, trailFilters),
    [trailFilters]
  );

  const loadPlans = useCallback(async () => {
    try {
      setPlans(await api.getPlans());
      setStatus("Ready to plan");
    } catch (cause) {
      setStatus("API unavailable");
      setError(cause instanceof Error ? cause.message : "Could not load plans.");
    }
  }, []);

  const registerMapCapture = useCallback((capture: (() => Promise<string | null>) | null) => {
    mapCaptureRef.current = capture;
  }, []);

  useEffect(() => {
    const clearPrintImage = () => setPrintMapImage(null);
    window.addEventListener("afterprint", clearPrintImage);
    return () => window.removeEventListener("afterprint", clearPrintImage);
  }, []);

  useEffect(() => {
    void loadPlans();
    const sharedPlanId = new URLSearchParams(window.location.search).get("plan");
    if (sharedPlanId) {
      void api.getPlan(sharedPlanId).then((plan) => {
        setActivePlanId(plan.id);
        setPlanName(plan.name);
        setIsPublic(plan.isPublic);
        setSelectedTrails(plan.selectedTrails);
        setRoute(plan.route);
        setLoopRouteEnabled(Boolean(plan.route?.isLoop));
        setRouteRequested(Boolean(plan.route));
        setRouteView("overview");
        setWaypoints(plan.waypoints);
        setStatus("Shared plan loaded");
      }).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not open shared plan.");
      });
    }
  }, [loadPlans]);

  useEffect(() => {
    let active = true;
    const refreshRoutingStatus = () => {
      void api.getStatus().then(({ routing }) => {
        if (active) setRoutingStatus(routing.status);
      }).catch(() => {
        if (active) setRoutingStatus("unavailable");
      });
    };
    refreshRoutingStatus();
    const interval = window.setInterval(refreshRoutingStatus, 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (routeStops.length < 2) {
      setRouteError("");
      return;
    }
    if (!routeRequested) return;
    const controller = new AbortController();
    setRoute(null);
    setRouteError("");
    setRouteLoading(true);
    const timer = window.setTimeout(() => {
      void api.previewRoute(
        plannedStops,
        selectedTrailIds,
        roadPreference,
        loopRouteEnabled,
        controller.signal
      ).then((result) => {
        setRoute(result);
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setRouteError(cause instanceof Error ? cause.message : "Could not calculate a hiking route.");
        }
      }).finally(() => {
        if (!controller.signal.aborted) setRouteLoading(false);
      });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      setRouteLoading(false);
    };
  }, [routeRequested, routeRequestVersion, routeStopsKey, routePreferencesKey]);

  useEffect(() => {
    setElevationDistanceMeters(null);
  }, [route, routeView]);

  useEffect(() => {
    if (weatherPoints.length === 0 || !weatherDate || !weatherTime) {
      setWeatherReports([]);
      setWeatherError("");
      return;
    }
    const controller = new AbortController();
    setWeatherReports([]);
    setWeatherError("");
    const timer = window.setTimeout(() => {
      void Promise.all(weatherPoints.map(async (point) => ({
        label: point.label,
        report: await api.getWeather(
          { latitude: point.latitude, longitude: point.longitude },
          point.date,
          point.time,
          controller.signal
        )
      }))).then((reports) => {
          setWeatherReports(reports);
          setWeatherError("");
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) {
            setWeatherReports([]);
            setWeatherError(cause instanceof Error ? cause.message : "Weather is unavailable.");
          }
        });
    }, 400);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [weatherPoints, weatherDate, weatherTime]);

  const addWaypoint = useCallback((coordinate: Coordinate, label?: string) => {
    if (drawingTrail) return;
    const maximumWaypoints = loopRouteEnabled ? 24 : 25;
    if (waypoints.length >= maximumWaypoints) {
      setError(`A route can include up to ${maximumWaypoints} waypoints${loopRouteEnabled ? " in loop mode" : ""}.`);
      return;
    }
    setError("");
    setWaypoints((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        label: label?.trim() || `Waypoint ${current.length + 1}`,
        notes: null,
        ...coordinate
      }
    ]);
  }, [drawingTrail, loopRouteEnabled, waypoints.length]);

  const addPlaceWaypoint = useCallback((place: PlaceSearchResult) => {
    addWaypoint({
      latitude: place.latitude,
      longitude: place.longitude
    }, place.name);
  }, [addWaypoint]);

  const moveWaypoint = useCallback((id: string, coordinate: Coordinate) => {
    setWaypoints((current) => current.map((waypoint) =>
      waypoint.id === id ? { ...waypoint, ...coordinate } : waypoint
    ));
  }, []);

  const toggleTrail = useCallback((trail: TrailSelection) => {
    setSelectedTrails((current) => current.some((selected) => selected.id === trail.id)
      ? current.filter((selected) => selected.id !== trail.id)
      : [...current, trail]);
  }, []);

  const addTrailPoint = useCallback((coordinate: Coordinate) => {
    setDraftTrailCoordinates((current) => [...current, coordinate]);
  }, []);

  const updateWaypoint = (id: string, patch: Partial<WaypointInput>) => {
    setWaypoints((current) => current.map((waypoint) =>
      waypoint.id === id ? { ...waypoint, ...patch } : waypoint
    ));
  };

  const openPlan = async (id: string) => {
    setError("");
    try {
      const plan = await api.getPlan(id);
      setActivePlanId(plan.id);
      setPlanName(plan.name);
      setIsPublic(plan.isPublic);
      setSelectedTrails(plan.selectedTrails);
      setRoute(plan.route);
      setLoopRouteEnabled(Boolean(plan.route?.isLoop));
      setRouteRequested(Boolean(plan.route));
      setRouteView("overview");
      setWaypoints(plan.waypoints);
      setStatus("Plan loaded");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open plan.");
    }
  };

  const changeUnitSystem = (value: string) => {
    if (value !== "metric" && value !== "imperial") return;
    setUnitSystem(value);
    saveUnitSystem(value);
  };

  const changeRoadPreference = (value: string) => {
    if (!isRouteRoadPreference(value)) return;
    setRoadPreference(value);
    saveRoadPreference(value);
  };

  const printRoute = async () => {
    setError("");
    try {
      const image = await mapCaptureRef.current?.();
      if (!image) {
        setError((current) => current ||
          "The map is not ready to print yet. Wait for it to finish loading and try again.");
        return;
      }
      setPrintMapImage(image);
    } catch {
      setError("The route map could not be prepared for printing. Try again.");
    }
  };

  const savePlan = async () => {
    setError("");
    try {
      const plan = {
        name: planName,
        isPublic,
        trailIds: selectedTrails.map((trail) => trail.id),
        route,
        waypoints
      };
      if (activePlanId) {
        await api.updatePlan(activePlanId, plan);
      } else {
        const result = await api.createPlan(plan);
        setActivePlanId(result.id);
      }
      await loadPlans();
      setStatus("Plan saved");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save plan.");
    }
  };

  const copyShareLink = async () => {
    if (!activePlanId) return;
    const url = new URL(window.location.href);
    url.searchParams.set("plan", activePlanId);
    try {
      await navigator.clipboard.writeText(url.toString());
      setStatus("Share link copied");
      setError("");
    } catch {
      setError("Could not access the clipboard. Copy the plan URL from your browser instead.");
    }
  };

  const startNewPlan = () => {
    setActivePlanId(null);
    setPlanName("Untitled hike");
    setIsPublic(false);
    setLoopRouteEnabled(false);
    setSelectedTrails([]);
    setRoute(null);
    setRouteRequested(false);
    setRouteView("overview");
    setWaypoints([]);
    setError("");
  };

  const moveWaypointOrder = (index: number, offset: -1 | 1) => {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= waypoints.length) return;
    setWaypoints((current) => {
      const next = [...current];
      [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
      return next;
    });
  };

  const saveTrail = async () => {
    if (draftTrailCoordinates.length < 2) {
      setError("Add at least two points to draw a trail.");
      return;
    }
    if (trailEditorToken.length < 32) {
      setError("Enter the trail editor token configured on the API server.");
      return;
    }
    setTrailSaving(true);
    setError("");
    const trail: TrailInput = {
      name: trailName,
      description: trailDescription.trim() || null,
      difficulty: trailDifficulty,
      surface: trailSurface.trim() || null,
      access: trailAccess,
      accessNotice: trailAccessNotice.trim() || null,
      sourceUrl: trailSourceUrl.trim() || null,
      sourceLicense: trailLicense,
      coordinates: draftTrailCoordinates.map(({ longitude, latitude }) => [longitude, latitude])
    };
    try {
      await api.createTrail(trail, trailEditorToken);
      setTrailRevision((revision) => revision + 1);
      setDraftTrailCoordinates([]);
      setDrawingTrail(false);
      setTrailName("");
      setTrailDescription("");
      setTrailSurface("");
      setTrailAccessNotice("");
      setTrailSourceUrl("");
      setStatus("Trail saved");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save trail.");
    } finally {
      setTrailSaving(false);
    }
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="OpenHike home">
          <img className="brand-mark" src="/favicon.svg" alt="" />
          <span>Open<span>Hike</span></span>
        </a>
        <div className="topbar-meta">
          <span className={`status-dot${status === "API unavailable" ? " status-dot-error" : ""}`} />
          <span role="status">{status}</span>
          <span className={`router-status router-status-${routingStatus}`} role="status">
            Routing: {routingStatus.replace("_", " ")}
          </span>
        </div>
      </header>

      <div className="workspace">
        <aside className="planner-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">YOUR NEXT ADVENTURE</p>
              <h1>Plan a hike</h1>
            </div>
            <button className="icon-button" onClick={startNewPlan} title="Start a new plan" aria-label="Start a new plan">
              +
            </button>
          </div>

          <p className="intro">
            {drawingTrail
              ? "Trail-data mode: click the map to add visible trail points. Route planning is paused."
              : "Click the map to add a waypoint. Drag pins to adjust them."}
          </p>

          <label className="field-label" htmlFor="plan-name">Plan name</label>
          <input
            id="plan-name"
            className="text-input"
            maxLength={120}
            value={planName}
            onChange={(event) => setPlanName(event.target.value)}
          />
          <label className="field-label unit-setting" htmlFor="unit-system">Display units</label>
          <select
            id="unit-system"
            className="text-input"
            value={unitSystem}
            onChange={(event) => changeUnitSystem(event.target.value)}
          >
            <option value="imperial">US customary (°F, mi, ft)</option>
            <option value="metric">Metric (°C, km, m)</option>
          </select>

          <section className="trail-search-section">
            <div className="section-title"><h2>Find trails</h2></div>
            <label className="field-label" htmlFor="trail-query">Trail name</label>
            <input
              id="trail-query"
              className="text-input"
              type="search"
              value={trailFilters.query ?? ""}
              maxLength={100}
              onChange={(event) => setTrailFilters((current) => ({
                ...current,
                query: event.target.value || undefined
              }))}
            />
            <div className="trail-filter-grid">
              <label>
                <span className="field-label">Difficulty</span>
                <select
                  className="text-input"
                  value={trailFilters.difficulty ?? ""}
                  onChange={(event) => setTrailFilters((current) => ({
                    ...current,
                    difficulty: event.target.value
                      ? event.target.value as NonNullable<TrailSearchFilters["difficulty"]>
                      : undefined
                  }))}
                >
                  <option value="">Any</option>
                  <option value="easy">Easy</option>
                  <option value="moderate">Moderate</option>
                  <option value="hard">Hard</option>
                  <option value="unknown">Unrated</option>
                </select>
              </label>
              <label>
                <span className="field-label">Access</span>
                <select
                  className="text-input"
                  value={trailFilters.access ?? ""}
                  onChange={(event) => setTrailFilters((current) => ({
                    ...current,
                    access: event.target.value
                      ? event.target.value as NonNullable<TrailSearchFilters["access"]>
                      : undefined
                  }))}
                >
                  <option value="">Any</option>
                  <option value="public">Public</option>
                  <option value="permit_required">Permit required</option>
                  <option value="private">Private</option>
                  <option value="unknown">Unknown</option>
                </select>
              </label>
            </div>
            <label className="field-label" htmlFor="trail-distance">Maximum trail length</label>
            <select
              id="trail-distance"
              className="text-input"
              value={trailFilters.maxDistanceMeters ?? ""}
              onChange={(event) => setTrailFilters((current) => ({
                ...current,
                maxDistanceMeters: event.target.value ? Number(event.target.value) : undefined
              }))}
            >
              <option value="">Any distance</option>
              {[5000, 10000, 25000, 50000].map((meters) => (
                <option key={meters} value={meters}>{formatDistance(meters, unitSystem)}</option>
              ))}
            </select>
            <p className="route-attribution">Filters apply to trails in the visible map area.</p>
          </section>

          <section className="waypoint-section">
            <div className="section-title">
              <h2>Waypoints</h2>
              <span className="count-pill">{waypoints.length}</span>
            </div>
            {waypoints.length === 0 ? (
              <div className="empty-waypoints">
                <span className="empty-icon">⌖</span>
                <p>Click the map to place your first pin.</p>
              </div>
            ) : (
              <ol className="waypoint-list">
                {waypoints.map((waypoint, index) => (
                  <li className="waypoint-row" key={waypoint.id}>
                    <span className="waypoint-number">{index + 1}</span>
                    <div className="waypoint-fields">
                      <input
                        aria-label={`Waypoint ${index + 1} name`}
                        value={waypoint.label}
                        maxLength={120}
                        disabled={drawingTrail}
                        onChange={(event) => updateWaypoint(waypoint.id, { label: event.target.value })}
                      />
                      <span>{waypoint.latitude.toFixed(4)}, {waypoint.longitude.toFixed(4)}</span>
                    </div>
                    <div className="waypoint-actions">
                      <button onClick={() => moveWaypointOrder(index, -1)} disabled={drawingTrail || index === 0} aria-label="Move waypoint up">↑</button>
                      <button onClick={() => moveWaypointOrder(index, 1)} disabled={drawingTrail || index === waypoints.length - 1} aria-label="Move waypoint down">↓</button>
                      <button onClick={() => setWaypoints((current) => current.filter((item) => item.id !== waypoint.id))} disabled={drawingTrail} aria-label="Remove waypoint">×</button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="route-section">
            <div className="section-title">
              <h2>Hiking route</h2>
              {routeLoading && <span className="route-loading-label">Calculating route…</span>}
            </div>
            <label className="loop-route-option">
              <input
                type="checkbox"
                checked={loopRouteEnabled}
                disabled={drawingTrail || (!loopRouteEnabled && waypoints.length > 24)}
                onChange={(event) => setLoopRouteEnabled(event.target.checked)}
              />
              <span>
                <strong>Return to the starting point</strong>
                <small>Route from your last waypoint back to the first using the selected road preference.</small>
              </span>
            </label>
            {(!routeRequested || routeError) && (
              <button
                className="secondary-button route-action"
                onClick={() => {
                  setRouteRequested(true);
                  setRouteError("");
                  setRouteRequestVersion((version) => version + 1);
                }}
                disabled={routeStops.length < 2 || routeStops.length > 25 || routeLoading || routingStatus !== "ready" || drawingTrail}
              >
                {routeError ? "Try again" : "Generate hiking route"}
              </button>
            )}
            {drawingTrail && <p className="muted-copy" role="status">Route planning is paused while you draw trail data.</p>}
            {loopRouteEnabled && waypoints.length > 24 && (
              <p className="route-error" role="status">Loop routes support up to 24 planned waypoints.</p>
            )}
            {routeError && <p className="route-error" role="alert">{routeError}</p>}
            {routingStatus === "starting" && (
              <p className="muted-copy" role="status">The routing service is building its map data. Route generation will be available when it is ready.</p>
            )}
            {routingStatus === "not_configured" && (
              <p className="muted-copy" role="status">Configure a routing provider and its map data before generating routes.</p>
            )}
            {routingStatus === "unavailable" && (
              <p className="route-error" role="status">The routing service status could not be reached.</p>
            )}
            <p className="route-attribution">With self-hosted Valhalla, route coordinates stay on your server.</p>
            <label className="field-label route-preference-label" htmlFor="route-road-preference">
              Roads allowed
            </label>
            <select
              id="route-road-preference"
              className="text-input"
              value={roadPreference}
              disabled={drawingTrail}
              onChange={(event) => changeRoadPreference(event.target.value)}
            >
              <option value="paths">Trails and pedestrian paths only</option>
              <option value="local_roads">Also allow local roads (avoid highways)</option>
              <option value="highways">Allow highways</option>
            </select>
            <p className="route-attribution">
              Path mode uses mapped trails, tracks, and pedestrian paths only; if they do not connect, try local roads.
              Local-road mode excludes primary, trunk, and motorway classes. Filters use OpenStreetMap tags and cannot guarantee safe access.
            </p>
            {route && (
              <div className="route-output">
                <div className="route-output-actions">
                  <div className="route-view-tabs" role="tablist" aria-label="Route view">
                    <button
                      type="button"
                      role="tab"
                      id="route-overview-tab"
                      aria-selected={routeView === "overview"}
                      aria-controls="route-view-panel"
                      tabIndex={routeView === "overview" ? 0 : -1}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowRight") {
                          event.preventDefault();
                          setRouteView("directions");
                          document.getElementById("route-directions-tab")?.focus();
                        }
                      }}
                      onClick={() => setRouteView("overview")}
                    >
                      Overview
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="route-directions-tab"
                      aria-selected={routeView === "directions"}
                      aria-controls="route-view-panel"
                      tabIndex={routeView === "directions" ? 0 : -1}
                      onKeyDown={(event) => {
                        if (event.key === "ArrowLeft") {
                          event.preventDefault();
                          setRouteView("overview");
                          document.getElementById("route-overview-tab")?.focus();
                        }
                      }}
                      onClick={() => setRouteView("directions")}
                    >
                      Directions
                    </button>
                  </div>
                  <button
                    type="button"
                    className="secondary-button route-print-button"
                    onClick={printRoute}
                    disabled={routeLoading}
                  >
                    Print route
                  </button>
                </div>
                {route.warnings.map((warning) => (
                  <p className="route-warning" role="status" key={warning}>{warning}</p>
                ))}
                <div
                  className="route-view-panel"
                  id="route-view-panel"
                  role="tabpanel"
                  aria-labelledby={routeView === "overview" ? "route-overview-tab" : "route-directions-tab"}
                  tabIndex={0}
                >
                  {routeView === "overview" ? (
                    <>
                <div className="route-stat-grid">
                  <div><strong>{formatDistance(route.distanceMeters, unitSystem)}</strong><span>Distance</span></div>
                  <div><strong>{route.ascentMeters === null ? "—" : formatElevation(route.ascentMeters, unitSystem)}</strong><span>Ascent</span></div>
                  <div><strong>{route.descentMeters === null ? "—" : formatElevation(route.descentMeters, unitSystem)}</strong><span>Descent</span></div>
                  <div><strong>{formatDuration(route.durationSeconds)}</strong><span>Estimated time</span></div>
                  <div><strong>{effortIndex(route) === null ? "—" : `${effortIndex(route)} / 5`}</strong><span>Effort estimate</span></div>
                </div>
                <ElevationChart
                  samples={route.elevationProfile}
                  unitSystem={unitSystem}
                  onActiveDistanceChange={setElevationDistanceMeters}
                />
                {route.trailCoveragePercent !== null && (
                  <p className="route-attribution">
                    {route.trailCoveragePercent}% of sampled route points are within {formatShortDistance(30, unitSystem)} of your selected trails.
                  </p>
                )}
                <p className="route-attribution">
                  Route network: {route.provider}. Effort uses distance (55%) and ascent (45%); it does not account for terrain or trail technical difficulty and is not an official difficulty grade.
                  {route.elevationProfile.length === 0 && " Elevation data is not available for this map dataset."}
                </p>
                    </>
                  ) : (
                    <>
                      {route.instructions.length ? (
                        <ol className="route-instructions">
                          {route.instructions.map((step, index) => (
                            <li key={`${index}-${step.instruction}`}>
                              <span>{step.instruction}</span>
                              <small>
                                {formatDistance(step.distanceMeters, unitSystem)}
                                {step.durationSeconds === null ? "" : ` · ${formatDuration(step.durationSeconds)}`}
                              </small>
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <p className="muted-copy">
                          Turn-by-turn directions are not available for this saved route.
                        </p>
                      )}
                      <h3 className="route-subheading">Waypoints</h3>
                      <ol className="route-waypoints">
                        {waypoints.map((waypoint, index) => (
                          <li key={waypoint.id}>
                            <strong>{waypoint.label || `Waypoint ${index + 1}`}</strong>
                            <span>{waypoint.latitude.toFixed(5)}, {waypoint.longitude.toFixed(5)}</span>
                          </li>
                        ))}
                      </ol>
                    </>
                  )}
                </div>
              </div>
            )}
            {!route && !routeLoading && routeStops.length < 2 && (
              <p className="muted-copy">Add at least two waypoints to calculate a route.</p>
            )}
          </section>

          <section className="selected-trails-section">
            <div className="section-title">
              <h2>Selected trails</h2>
              <span className="count-pill">{selectedTrails.length}</span>
            </div>
            {selectedTrails.length === 0 ? (
              <p className="muted-copy">Click a trail line on the map to add it. Trail data appears here when available.</p>
            ) : (
              <ul className="selected-trail-list">
                {selectedTrails.map((trail) => (
                  <li key={trail.id}>
                    <span>
                      <strong>{trail.name}</strong>
                      <small>{formatDistance(trail.distanceMeters, unitSystem)} · {trail.difficulty ?? "unrated"} · {trail.access.replace("_", " ")}</small>
                      {trail.description && <small>{trail.description}</small>}
                      {(trail.access === "permit_required" || trail.access === "private") && (
                        <small className="access-warning">Confirm access requirements before hiking.</small>
                      )}
                      {trail.accessNotice && <small className="trail-access-notice">{trail.accessNotice}</small>}
                    </span>
                    <button onClick={() => toggleTrail(trail)} aria-label={`Remove ${trail.name}`}>×</button>
                  </li>
                ))}
              </ul>
            )}
            {selectedTrails.length > 0 && (
              <p className="route-attribution">Access notes may be incomplete or out of date; verify permits and closures with the official land manager.</p>
            )}
          </section>

          <section className="weather-section">
            <div className="section-title"><h2>Local weather</h2></div>
            <label className="field-label" htmlFor="weather-date">Forecast date</label>
            <input id="weather-date" className="text-input" type="date" required min={localDateString(new Date())} max={localDateString(new Date(Date.now() + 6 * 24 * 60 * 60 * 1000))} value={weatherDate} onChange={(event) => setWeatherDate(event.target.value)} />
            <label className="field-label" htmlFor="weather-time">Planned start time</label>
            <input id="weather-time" className="text-input" type="time" required value={weatherTime} onChange={(event) => setWeatherTime(event.target.value)} />
            <p className="route-attribution">Forecast lookup sends the selected location to the configured weather provider.</p>
            {weatherReports.length > 0 ? (
              <div className="weather-cards">
                {weatherReports.map(({ label, report }) => (
                  <div className="weather-card" key={`${label}-${report.latitude}-${report.longitude}`}>
                    <strong>{label} · {weatherDescription(report.weatherCode)} · {formatTemperature(report.temperatureCelsius, unitSystem)}</strong>
                    <span>At {report.forecastDate} {report.forecastTime} · feels like {formatTemperature(report.apparentTemperatureCelsius, unitSystem)} · rain chance {report.precipitationProbabilityPercent ?? "—"}% · precipitation {formatPrecipitation(report.precipitationMillimeters, unitSystem)} · wind {formatWindSpeed(report.windSpeedKph, unitSystem)}</span>
                    <small>
                      {report.sunriseTime ? `Sunrise ${report.sunriseTime}` : "Sunrise unavailable"} · {report.sunsetTime ? `sunset ${report.sunsetTime}` : "sunset unavailable"} · {report.timezone}
                    </small>
                  </div>
                ))}
              </div>
            ) : weatherError ? (
              <p className="weather-error" role="status">{weatherError}</p>
            ) : (
              <p className="muted-copy">{weatherPoints.length ? "Loading forecast…" : "Add a waypoint to see local weather."}</p>
            )}
          </section>

          <div className="visibility-row">
            <div>
              <strong>Share plan</strong>
              <span>{isPublic ? "Anyone with the link can view" : "Private to this browser"}</span>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={isPublic}
                onChange={(event) => setIsPublic(event.target.checked)}
                aria-label="Make plan public"
              />
              <span />
            </label>
          </div>

          <button className="primary-button" onClick={() => void savePlan()} disabled={!planName.trim() || routeLoading || drawingTrail}>
            Save plan
          </button>
          {isPublic && activePlanId && (
            <button className="secondary-button" onClick={() => void copyShareLink()}>
              Copy public link
            </button>
          )}

          <section className="saved-section">
            <div className="section-title">
              <h2>Saved plans</h2>
              <span className="count-pill">{plans.length}</span>
            </div>
            {plans.length === 0 ? (
              <p className="muted-copy">Your saved hikes will show up here.</p>
            ) : (
              <ul className="saved-list">
                {plans.map((plan) => (
                  <li key={plan.id}>
                    <button className="saved-plan" onClick={() => void openPlan(plan.id)}>
                      <span className="saved-plan-icon">↗</span>
                      <span className="saved-plan-name">{plan.name}</span>
                      {plan.isPublic && <span className="public-label">PUBLIC</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <HikeLogbook unitSystem={unitSystem} />

          <section className="trail-editor-section">
            <div className="section-title">
              <h2>Contribute trail data</h2>
              <span className="count-pill">{draftTrailCoordinates.length} points</span>
            </div>
            <p className="muted-copy">
              Add missing trail geometry to the shared trail catalog. This is separate from your personal route waypoints and requires an editor token.
            </p>
            {!drawingTrail ? (
              <button
                className="secondary-button trail-draw-button"
                onClick={() => {
                  setDraftTrailCoordinates([]);
                  setDrawingTrail(true);
                  setError("");
                }}
              >
                Start drawing a shared trail
              </button>
            ) : (
              <div className="trail-editor-form">
                <p className="muted-copy">Click the map to add visible trail points. These points will not become route waypoints.</p>
                <p className="route-attribution">Only publish trail geometry and metadata you have permission to share.</p>
                <label className="field-label" htmlFor="trail-name">Trail name</label>
                <input id="trail-name" className="text-input" value={trailName} maxLength={160} onChange={(event) => setTrailName(event.target.value)} />
                <label className="field-label" htmlFor="trail-description">Description</label>
                <textarea id="trail-description" className="text-input trail-description" value={trailDescription} maxLength={4000} onChange={(event) => setTrailDescription(event.target.value)} />
                <div className="trail-form-grid">
                  <label>
                    <span className="field-label">Difficulty</span>
                    <select className="text-input" value={trailDifficulty} onChange={(event) => setTrailDifficulty(event.target.value as NonNullable<TrailInput["difficulty"]>)}>
                      <option value="unknown">Not rated</option>
                      <option value="easy">Easy</option>
                      <option value="moderate">Moderate</option>
                      <option value="hard">Hard</option>
                    </select>
                  </label>
                  <label>
                    <span className="field-label">Access</span>
                    <select className="text-input" value={trailAccess} onChange={(event) => setTrailAccess(event.target.value as TrailInput["access"])}>
                      <option value="public">Public</option>
                      <option value="permit_required">Permit required</option>
                      <option value="private">Private</option>
                      <option value="unknown">Unknown</option>
                    </select>
                  </label>
                </div>
                <label className="field-label" htmlFor="trail-surface">Surface</label>
                <input id="trail-surface" className="text-input" value={trailSurface} maxLength={80} placeholder="Dirt, gravel, rock…" onChange={(event) => setTrailSurface(event.target.value)} />
                <label className="field-label" htmlFor="trail-access-notice">Access or closure notes</label>
                <textarea id="trail-access-notice" className="text-input trail-description" value={trailAccessNotice} maxLength={500} placeholder="Permit details, seasonal access, or source notes" onChange={(event) => setTrailAccessNotice(event.target.value)} />
                <label className="field-label" htmlFor="trail-source-url">Source or reference URL</label>
                <input id="trail-source-url" className="text-input" type="url" value={trailSourceUrl} onChange={(event) => setTrailSourceUrl(event.target.value)} />
                <label className="field-label" htmlFor="trail-license">Trail data license</label>
                <select id="trail-license" className="text-input" value={trailLicense} onChange={(event) => setTrailLicense(event.target.value)}>
                  <option value="CC-BY-4.0">CC BY 4.0</option>
                  <option value="CC0-1.0">CC0 1.0</option>
                  <option value="ODbL-1.0">ODbL 1.0</option>
                </select>
                <label className="field-label" htmlFor="trail-editor-token">Editor token (not saved)</label>
                <input id="trail-editor-token" className="text-input" type="password" autoComplete="off" value={trailEditorToken} onChange={(event) => setTrailEditorToken(event.target.value)} />
                <button className="primary-button trail-save-button" onClick={() => void saveTrail()} disabled={trailSaving || !trailName.trim() || draftTrailCoordinates.length < 2}>
                  {trailSaving ? "Saving trail…" : "Save trail"}
                </button>
                <button className="text-button" onClick={() => {
                  setDrawingTrail(false);
                  setDraftTrailCoordinates([]);
                  setError("");
                }}>Cancel trail drawing</button>
              </div>
            )}
          </section>

          {error && <p className="error-message" role="alert">{error}</p>}
          <p className="planner-footnote">Route and weather values are estimates. Check official land-manager notices and local forecasts before hiking.</p>
        </aside>

        <section className="map-panel" aria-label="Map and trail browser">
          <div className="map-hint"><span className="hint-pin">{drawingTrail ? "•" : "+"}</span> {drawingTrail ? "Click to trace trail points" : "Click map to add a waypoint"}</div>
          <Suspense fallback={<div className="map-loading">Loading map…</div>}>
            <TrailMap
              unitSystem={unitSystem}
              waypoints={waypoints}
              selectedTrails={selectedTrails}
              route={route}
              elevationDistanceMeters={elevationDistanceMeters}
              drawingTrail={drawingTrail}
              draftTrailCoordinates={draftTrailCoordinates}
              trailRevision={trailRevision}
              loadTrails={loadTrails}
              onAddWaypoint={addWaypoint}
              onAddPlaceWaypoint={addPlaceWaypoint}
              onAddTrailPoint={addTrailPoint}
              onMoveWaypoint={moveWaypoint}
              onToggleTrail={toggleTrail}
              onMapError={setError}
              onMapCaptureReady={registerMapCapture}
            />
          </Suspense>
          <div className="map-legend">
            <span className="trail-legend-line" /> Trails <span className="route-legend-line" /> Route
            {elevationDistanceMeters !== null && (
              <><span className="elevation-legend-marker" /> Profile point</>
            )}
          </div>
        </section>
      </div>
      {route && printMapImage && (
        <section className="print-route-sheet" aria-labelledby="print-route-title">
          <div className="print-route-overview">
            <div className="print-route-map">
              <img
                src={printMapImage}
                alt={`Map showing the planned route and numbered waypoints for ${planName}`}
                onLoad={() => window.print()}
                onError={() => setError("The route map image could not be prepared for printing.")}
              />
            </div>
            <div className="print-route-content">
              <p className="eyebrow">OPENHIKE · ROUTE PLAN</p>
              <h1 id="print-route-title">{planName}</h1>
              <p className="print-route-summary">
                {formatDistance(route.distanceMeters, unitSystem)} · {formatDuration(route.durationSeconds)} ·
                {" "}ascent {route.ascentMeters === null ? "—" : formatElevation(route.ascentMeters, unitSystem)} ·
                {" "}descent {route.descentMeters === null ? "—" : formatElevation(route.descentMeters, unitSystem)}
                {loopRouteEnabled && " · Loop route"}
              </p>
              {route.warnings.map((warning) => (
                <p className="print-route-note" key={warning}>{warning}</p>
              ))}
              <h2>Waypoints</h2>
              <ol className="print-route-waypoints">
                {waypoints.map((waypoint, index) => (
                  <li key={waypoint.id}>
                    <strong>{waypoint.label || `Waypoint ${index + 1}`}</strong>
                    <span>{waypoint.latitude.toFixed(5)}, {waypoint.longitude.toFixed(5)}</span>
                  </li>
                ))}
              </ol>
              {weatherReports.length > 0 && (
                <>
                  <h2>Forecast</h2>
                  <ul className="print-route-weather">
                    {weatherReports.map(({ label, report }) => (
                      <li key={`${label}-${report.latitude}-${report.longitude}`}>
                        {label}: {formatTemperature(report.temperatureCelsius, unitSystem)}, rain chance{" "}
                        {report.precipitationProbabilityPercent ?? "—"}%, wind{" "}
                        {formatWindSpeed(report.windSpeedKph, unitSystem)}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <p className="print-route-note">
                Route, weather, and access details are estimates and may be incomplete. Confirm current conditions,
                closures, and permits with official land managers before hiking.
              </p>
            </div>
          </div>
          <section className="print-route-directions" aria-label="Route directions">
            <h2>Directions · {planName}</h2>
            <p className="print-route-summary">
              {formatDistance(route.distanceMeters, unitSystem)} · {formatDuration(route.durationSeconds)}
              {loopRouteEnabled && " · Loop route"}
            </p>
            {route.instructions.length ? (
              <ol className="print-route-instructions">
                {route.instructions.map((step, index) => (
                  <li key={`${index}-${step.instruction}`}>
                    {step.instruction}
                    <small>
                      {formatDistance(step.distanceMeters, unitSystem)}
                      {step.durationSeconds === null ? "" : ` · ${formatDuration(step.durationSeconds)}`}
                    </small>
                  </li>
                ))}
              </ol>
            ) : (
              <p>Turn-by-turn directions are not available for this route.</p>
            )}
          </section>
        </section>
      )}
    </main>
  );
}
