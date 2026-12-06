import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type Coordinate,
  type PlanPage,
  type PlaceSearchResult,
  type RoutePreview,
  type RouteRoadPreference,
  type TrailInput,
  type TrailSearchFilters,
  type TrailSelection,
  type WaypointInput
} from "@openhike/shared";
import { api } from "./api/client";
import { HikeLogbook } from "./features/logbook/HikeLogbook";
import { PrintRouteSheet } from "./features/planner/PrintRouteSheet";
import { RouteOutputPanel } from "./features/planner/RouteOutputPanel";
import { SavedPlansSection } from "./features/planner/SavedPlansSection";
import { TrailEditorSection } from "./features/planner/TrailEditorSection";
import { WeatherSection, type WeatherReportEntry } from "./features/planner/WeatherSection";
import {
  localDateString,
  plannedWeatherPoints
} from "./features/planner/planner-helpers";
import {
  formatDistance,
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
  const [planPage, setPlanPage] = useState<PlanPage>({ plans: [], nextOffset: null });
  const plans = planPage.plans;
  const [status, setStatus] = useState("Loading saved plans…");
  const [error, setError] = useState("");
  const [weatherDate, setWeatherDate] = useState(() => localDateString(new Date()));
  const [weatherTime, setWeatherTime] = useState("08:00");
  const [weatherReports, setWeatherReports] = useState<WeatherReportEntry[]>([]);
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
  const selectedTrailIds = selectedTrails.map((trail) => trail.id);
  const selectedTrailIdsKey = selectedTrailIds.join(",");
  const routePreferencesKey = `${roadPreference}:${selectedTrailIdsKey}`;
  // Memoized so the weather fetch effect and WeatherSection share one computation.
  const plannedWeatherPointsList = useMemo(
    () => plannedWeatherPoints(route, waypoints, weatherDate, weatherTime),
    [route, waypoints, weatherDate, weatherTime]
  );
  // The fetch effect keys on these coordinates instead of the points array: editing
  // a waypoint's label or notes must not re-trigger forecast lookups. Labels are
  // display-only (route mode uses fixed Start/Midpoint/Finish labels), so they are
  // deliberately excluded from the key.
  const plannedWeatherPointsKey = useMemo(
    () => plannedWeatherPointsList
      .map((point) => `${point.latitude},${point.longitude}:${point.date}:${point.time}`)
      .join("|"),
    [plannedWeatherPointsList]
  );
  const loadTrails = useCallback(
    (bounds: [number, number, number, number]) => api.getTrails(bounds, trailFilters),
    [trailFilters]
  );

  const loadPlans = useCallback(async (offset = 0, append = false) => {
    try {
      const page = await api.getPlans(offset);
      setPlanPage((current) => append && offset > 0
        ? { plans: [...current.plans, ...page.plans], nextOffset: page.nextOffset }
        : page);
      setStatus("Ready to plan");
    } catch (cause) {
      setStatus("API unavailable");
      setError(cause instanceof Error ? cause.message : "Could not load plans.");
    }
  }, []);

  const loadMorePlans = useCallback(() => {
    if (planPage.nextOffset === null) return;
    void loadPlans(planPage.nextOffset, true);
  }, [loadPlans, planPage.nextOffset]);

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

  // Mirrors the memoized points so the fetch effect can read the current list
  // without depending on its identity (which changes on every waypoints edit).
  const plannedWeatherPointsRef = useRef(plannedWeatherPointsList);
  plannedWeatherPointsRef.current = plannedWeatherPointsList;

  useEffect(() => {
    if (plannedWeatherPointsList.length === 0 || !weatherDate || !weatherTime) {
      setWeatherReports([]);
      setWeatherError("");
      return;
    }
    const controller = new AbortController();
    setWeatherReports([]);
    setWeatherError("");
    const timer = window.setTimeout(() => {
      void Promise.all(plannedWeatherPointsRef.current.map(async (point) => ({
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
    // plannedWeatherPointsKey captures every input the fetch depends on
    // (coordinates, dates, times); keying on the points array identity would
    // refetch on label/notes edits that do not move any forecast point.
  }, [plannedWeatherPointsKey, weatherDate, weatherTime]);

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

  const deletePlan = async (id: string) => {
    const plan = plans.find((candidate) => candidate.id === id);
    if (!window.confirm(`Delete "${plan?.name ?? "this plan"}"? This cannot be undone.`)) return;
    setError("");
    try {
      await api.deletePlan(id);
      if (activePlanId === id) startNewPlan();
      setPlanPage((current) => ({
        plans: current.plans.filter((candidate) => candidate.id !== id),
        nextOffset: current.nextOffset
      }));
      setStatus("Plan deleted");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete plan.");
    }
  };

  const rotateOwnerToken = async () => {
    if (!window.confirm(
      "Rotate your plan access token? Your saved plans move to a new token, and any other device using the old one will need to migrate or start over."
    )) return;
    setError("");
    try {
      await api.rotateOwnerToken();
      setStatus("Access token rotated");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not rotate the access token.");
    }
  };

  const revokeOwnerToken = async () => {
    if (!window.confirm(
      "Revoke your plan access token? All plans owned by this token are deleted and the token can never be used again. This cannot be undone."
    )) return;
    setError("");
    try {
      await api.revokeOwnerToken();
      startNewPlan();
      setPlanPage({ plans: [], nextOffset: null });
      setStatus("Access token revoked");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not revoke the access token.");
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
              <RouteOutputPanel
                route={route}
                waypoints={waypoints}
                unitSystem={unitSystem}
                routeView={routeView}
                routeLoading={routeLoading}
                onViewChange={setRouteView}
                onPrint={() => void printRoute()}
                onElevationDistanceChange={setElevationDistanceMeters}
              />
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

          <WeatherSection
            plannedPointCount={plannedWeatherPointsList.length}
            weatherDate={weatherDate}
            weatherTime={weatherTime}
            weatherReports={weatherReports}
            weatherError={weatherError}
            unitSystem={unitSystem}
            onDateChange={setWeatherDate}
            onTimeChange={setWeatherTime}
          />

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

          <SavedPlansSection
            planPage={planPage}
            onOpenPlan={(id) => void openPlan(id)}
            onDeletePlan={(id) => void deletePlan(id)}
            onLoadMore={loadMorePlans}
            onRotateToken={() => void rotateOwnerToken()}
            onRevokeToken={() => void revokeOwnerToken()}
          />

          <HikeLogbook unitSystem={unitSystem} />

          <TrailEditorSection
            drawingTrail={drawingTrail}
            draftTrailCoordinates={draftTrailCoordinates}
            trailName={trailName}
            trailDescription={trailDescription}
            trailDifficulty={trailDifficulty}
            trailSurface={trailSurface}
            trailAccess={trailAccess}
            trailAccessNotice={trailAccessNotice}
            trailSourceUrl={trailSourceUrl}
            trailLicense={trailLicense}
            trailEditorToken={trailEditorToken}
            trailSaving={trailSaving}
            onStartDrawing={() => {
              setDraftTrailCoordinates([]);
              setDrawingTrail(true);
              setError("");
            }}
            onCancelDrawing={() => {
              setDrawingTrail(false);
              setDraftTrailCoordinates([]);
              setError("");
            }}
            onNameChange={setTrailName}
            onDescriptionChange={setTrailDescription}
            onDifficultyChange={setTrailDifficulty}
            onSurfaceChange={setTrailSurface}
            onAccessChange={setTrailAccess}
            onAccessNoticeChange={setTrailAccessNotice}
            onSourceUrlChange={setTrailSourceUrl}
            onLicenseChange={setTrailLicense}
            onEditorTokenChange={setTrailEditorToken}
            onSave={() => void saveTrail()}
          />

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
        <PrintRouteSheet
          route={route}
          waypoints={waypoints}
          weatherReports={weatherReports}
          planName={planName}
          loopRouteEnabled={loopRouteEnabled}
          unitSystem={unitSystem}
          printMapImage={printMapImage}
          onImageError={setError}
        />
      )}
    </main>
  );
}