import type { ReactElement } from "react";
import type { RoutePreview, WaypointInput } from "@openhike/shared";
import { ElevationChart } from "../route/ElevationChart";
import {
  formatDistance,
  formatElevation,
  formatShortDistance,
  type UnitSystem
} from "../settings/units";
import { effortIndex, formatDuration } from "./planner-helpers";

interface RouteOutputPanelProps {
  route: RoutePreview;
  waypoints: WaypointInput[];
  unitSystem: UnitSystem;
  routeView: "overview" | "directions";
  routeLoading: boolean;
  onViewChange: (view: "overview" | "directions") => void;
  onPrint: () => void;
  onElevationDistanceChange: (meters: number | null) => void;
}

export function RouteOutputPanel({
  route,
  waypoints,
  unitSystem,
  routeView,
  routeLoading,
  onViewChange,
  onPrint,
  onElevationDistanceChange
}: RouteOutputPanelProps): ReactElement {
  return (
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
                onViewChange("directions");
                document.getElementById("route-directions-tab")?.focus();
              }
            }}
            onClick={() => onViewChange("overview")}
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
                onViewChange("overview");
                document.getElementById("route-overview-tab")?.focus();
              }
            }}
            onClick={() => onViewChange("directions")}
          >
            Directions
          </button>
        </div>
        <button
          type="button"
          className="secondary-button route-print-button"
          onClick={onPrint}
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
              onActiveDistanceChange={onElevationDistanceChange}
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
  );
}

