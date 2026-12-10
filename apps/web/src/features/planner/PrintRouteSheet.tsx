import type { ReactElement } from "react";
import type { RoutePreview, WaypointInput } from "@openhike/shared";
import {
  formatCoordinate,
  formatDistance,
  formatElevation,
  formatTemperature,
  formatWindSpeed,
  type UnitSystem
} from "../settings/units";
import { formatDuration } from "./planner-helpers";
import type { WeatherReportEntry } from "./WeatherSection";

interface PrintRouteSheetProps {
  route: RoutePreview;
  waypoints: WaypointInput[];
  weatherReports: WeatherReportEntry[];
  planName: string;
  loopRouteEnabled: boolean;
  unitSystem: UnitSystem;
  printMapImage: string;
  onImageError: (message: string) => void;
}

export function PrintRouteSheet({
  route,
  waypoints,
  weatherReports,
  planName,
  loopRouteEnabled,
  unitSystem,
  printMapImage,
  onImageError
}: PrintRouteSheetProps): ReactElement {
  return (
    <section className="print-route-sheet" aria-labelledby="print-route-title">
      <div className="print-route-overview">
        <div className="print-route-map">
          <img
            src={printMapImage}
            alt={`Map showing the planned route and numbered waypoints for ${planName}`}
            onLoad={() => window.print()}
            onError={() => onImageError("The route map image could not be prepared for printing.")}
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
                <span>{formatCoordinate(waypoint.latitude, waypoint.longitude)}</span>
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
  );
}