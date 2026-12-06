import type { ReactElement } from "react";
import type { RoutePreview, WaypointInput, WeatherReport } from "@openhike/shared";
import {
  formatPrecipitation,
  formatTemperature,
  formatWindSpeed,
  type UnitSystem
} from "../settings/units";
import { localDateString, plannedWeatherPoints, weatherDescription } from "./planner-helpers";

export interface WeatherReportEntry {
  label: string;
  report: WeatherReport;
}

interface WeatherSectionProps {
  route: RoutePreview | null;
  waypoints: WaypointInput[];
  weatherDate: string;
  weatherTime: string;
  weatherReports: WeatherReportEntry[];
  weatherError: string;
  unitSystem: UnitSystem;
  onDateChange: (value: string) => void;
  onTimeChange: (value: string) => void;
}

export function WeatherSection({
  route,
  waypoints,
  weatherDate,
  weatherTime,
  weatherReports,
  weatherError,
  unitSystem,
  onDateChange,
  onTimeChange
}: WeatherSectionProps): ReactElement {
  const weatherPoints = plannedWeatherPoints(route, waypoints, weatherDate, weatherTime);
  return (
    <section className="weather-section">
      <div className="section-title"><h2>Local weather</h2></div>
      <label className="field-label" htmlFor="weather-date">Forecast date</label>
      <input id="weather-date" className="text-input" type="date" required min={localDateString(new Date())} max={localDateString(new Date(Date.now() + 6 * 24 * 60 * 60 * 1000))} value={weatherDate} onChange={(event) => onDateChange(event.target.value)} />
      <label className="field-label" htmlFor="weather-time">Planned start time</label>
      <input id="weather-time" className="text-input" type="time" required value={weatherTime} onChange={(event) => onTimeChange(event.target.value)} />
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
  );
}