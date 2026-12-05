import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type {
  Coordinate,
  PlanSummary,
  TrailSelection,
  WaypointInput
} from "@openhike/shared";
import { api } from "./api/client";

const TrailMap = lazy(() =>
  import("./features/map/TrailMap").then((module) => ({ default: module.TrailMap }))
);

export function App() {
  const [waypoints, setWaypoints] = useState<WaypointInput[]>([]);
  const [selectedTrails, setSelectedTrails] = useState<TrailSelection[]>([]);
  const [planName, setPlanName] = useState("Untitled hike");
  const [isPublic, setIsPublic] = useState(false);
  const [activePlanId, setActivePlanId] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [status, setStatus] = useState("Loading saved plans…");
  const [error, setError] = useState("");

  const loadPlans = useCallback(async () => {
    try {
      setPlans(await api.getPlans());
      setStatus("Ready to plan");
    } catch (cause) {
      setStatus("API unavailable");
      setError(cause instanceof Error ? cause.message : "Could not load plans.");
    }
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
        setWaypoints(plan.waypoints);
        setStatus("Shared plan loaded");
      }).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Could not open shared plan.");
      });
    }
  }, [loadPlans]);

  const addWaypoint = useCallback((coordinate: Coordinate) => {
    setError("");
    setWaypoints((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        label: `Waypoint ${current.length + 1}`,
        notes: null,
        ...coordinate
      }
    ]);
  }, []);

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
      setWaypoints(plan.waypoints);
      setStatus("Plan loaded");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open plan.");
    }
  };

  const savePlan = async () => {
    setError("");
    try {
      const plan = {
        name: planName,
        isPublic,
        trailIds: selectedTrails.map((trail) => trail.id),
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
    setSelectedTrails([]);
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

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="OpenHike home">
          <span className="brand-mark">O</span>
          <span>Open<span>Hike</span></span>
        </a>
        <div className="topbar-meta">
          <span className="status-dot" />
          <span>{status}</span>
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

          <p className="intro">Click anywhere on the map to add a waypoint. Drag pins to adjust them.</p>

          <label className="field-label" htmlFor="plan-name">Plan name</label>
          <input
            id="plan-name"
            className="text-input"
            maxLength={120}
            value={planName}
            onChange={(event) => setPlanName(event.target.value)}
          />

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
                        onChange={(event) => updateWaypoint(waypoint.id, { label: event.target.value })}
                      />
                      <span>{waypoint.latitude.toFixed(4)}, {waypoint.longitude.toFixed(4)}</span>
                    </div>
                    <div className="waypoint-actions">
                      <button onClick={() => moveWaypointOrder(index, -1)} disabled={index === 0} aria-label="Move waypoint up">↑</button>
                      <button onClick={() => moveWaypointOrder(index, 1)} disabled={index === waypoints.length - 1} aria-label="Move waypoint down">↓</button>
                      <button onClick={() => setWaypoints((current) => current.filter((item) => item.id !== waypoint.id))} aria-label="Remove waypoint">×</button>
                    </div>
                  </li>
                ))}
              </ol>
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
                    <span>{trail.name}</span>
                    <button onClick={() => toggleTrail(trail)} aria-label={`Remove ${trail.name}`}>×</button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <div className="visibility-row">
            <div>
              <strong>Share plan</strong>
              <span>Anyone with the link can view</span>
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

          <button className="primary-button" onClick={() => void savePlan()} disabled={!planName.trim()}>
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

          {error && <p className="error-message" role="alert">{error}</p>}
          <p className="planner-footnote">Pin positions are saved as waypoints. Trail-following route calculation is not connected yet.</p>
        </aside>

        <section className="map-panel" aria-label="Map and trail browser">
          <div className="map-hint"><span className="hint-pin">+</span> Click map to add a waypoint</div>
          <Suspense fallback={<div className="map-loading">Loading map…</div>}>
            <TrailMap
              waypoints={waypoints}
              selectedTrails={selectedTrails}
              onAddWaypoint={addWaypoint}
              onMoveWaypoint={moveWaypoint}
              onToggleTrail={toggleTrail}
              loadTrails={api.getTrails}
              onMapError={setError}
            />
          </Suspense>
          <div className="map-legend"><span /> Trails</div>
        </section>
      </div>
    </main>
  );
}
