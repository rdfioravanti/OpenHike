import { z } from "zod";
import type { WeatherReport } from "@openhike/shared";
import { env } from "../config.js";

export class WeatherProviderError extends Error {}

export class ForecastUnavailableError extends Error {}

const forecastSchema = z.object({
  timezone: z.string(),
  hourly: z.object({
    time: z.array(z.string()),
    temperature_2m: z.array(z.number().nullable()),
    apparent_temperature: z.array(z.number().nullable()),
    precipitation_probability: z.array(z.number().nullable()),
    precipitation: z.array(z.number().nullable()),
    wind_speed_10m: z.array(z.number().nullable()),
    weather_code: z.array(z.number().nullable())
  }),
  daily: z.object({
    time: z.array(z.string()),
    sunrise: z.array(z.string().nullable()),
    sunset: z.array(z.string().nullable())
  }).optional()
});

const cache = new Map<string, { expiresAt: number; report: WeatherReport }>();
const cacheLifetimeMs = 10 * 60 * 1000;

export async function getWeatherReport(
  latitude: number,
  longitude: number,
  forecastDate: string,
  forecastTime = "12:00"
): Promise<WeatherReport> {
  const cacheKey = `${latitude.toFixed(2)},${longitude.toFixed(2)},${forecastDate},${forecastTime}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.report;

  const endpoint = new URL(env.WEATHER_API_BASE_URL);
  endpoint.search = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    hourly: [
      "temperature_2m",
      "apparent_temperature",
      "precipitation_probability",
      "precipitation",
      "wind_speed_10m",
      "weather_code"
    ].join(","),
    daily: "sunrise,sunset",
    forecast_days: "7",
    timezone: "auto"
  }).toString();

  let response: Response;
  try {
    response = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new WeatherProviderError("The weather provider could not be reached.");
  }
  if (!response.ok) {
    throw new WeatherProviderError(`The weather provider returned HTTP ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new WeatherProviderError("The weather provider returned invalid JSON.");
  }
  const parsed = forecastSchema.safeParse(body);
  if (!parsed.success) throw new WeatherProviderError("The weather provider returned an unsupported forecast.");

  const { hourly, timezone } = parsed.data;
  // The provider returns hourly timestamps in the location's local timezone
  // (timezone=auto), and the requested date/time are local wall-clock values.
  // Comparing them as UTC instant strings is order-preserving within one
  // calendar day, so a plain lexicographic comparison selects the nearest
  // local hour without misparsing anything as a UTC instant.
  const candidateIndexes = hourly.time
    .map((time, index) => ({ time, index }))
    .filter(({ time }) => time.startsWith(`${forecastDate}T`));
  if (candidateIndexes.length === 0) {
    throw new ForecastUnavailableError("A forecast is not available for that date.");
  }
  const targetTime = `${forecastDate}T${forecastTime}:00`;
  const timeDistance = (time: string) => {
    const hours = Number(time.slice(11, 13));
    const minutes = Number(time.slice(14, 16));
    const targetHours = Number(forecastTime.slice(0, 2));
    const targetMinutes = Number(forecastTime.slice(3, 5));
    return Math.abs((hours * 60 + minutes) - (targetHours * 60 + targetMinutes));
  };
  const selected = candidateIndexes.reduce((nearest, candidate) =>
    timeDistance(candidate.time) < timeDistance(nearest.time) ? candidate : nearest
  );
  if (!selected) throw new ForecastUnavailableError("A forecast is not available for that date.");
  const index = selected.index;
  const dailyIndex = parsed.data.daily?.time.indexOf(forecastDate) ?? -1;

  const report: WeatherReport = {
    latitude,
    longitude,
    timezone,
    retrievedAt: new Date().toISOString(),
    forecastDate,
    forecastTime: selected.time.slice(11, 16),
    sunriseTime: dailyIndex >= 0
      ? parsed.data.daily?.sunrise[dailyIndex]?.slice(11, 16) ?? null
      : null,
    sunsetTime: dailyIndex >= 0
      ? parsed.data.daily?.sunset[dailyIndex]?.slice(11, 16) ?? null
      : null,
    temperatureCelsius: hourly.temperature_2m[index] ?? null,
    apparentTemperatureCelsius: hourly.apparent_temperature[index] ?? null,
    precipitationProbabilityPercent: hourly.precipitation_probability[index] ?? null,
    precipitationMillimeters: hourly.precipitation[index] ?? null,
    windSpeedKph: hourly.wind_speed_10m[index] ?? null,
    weatherCode: hourly.weather_code[index] ?? null
  };
  if (cache.size >= 500) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(cacheKey, { expiresAt: Date.now() + cacheLifetimeMs, report });
  return report;
}
