import { z } from "zod";
import type { PlaceSearchResult } from "@openhike/shared";
import { env } from "../config.js";

export class GeocodingProviderError extends Error {}

const responseSchema = z.object({
  results: z.array(z.object({
    id: z.number().int(),
    name: z.string().min(1).max(200),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    country: z.string().max(100).nullable().optional(),
    country_code: z.string().max(2).nullable().optional(),
    admin1: z.string().max(100).nullable().optional(),
    feature_code: z.string().max(20).nullable().optional()
  }).passthrough()).optional()
});

const cache = new Map<string, { expiresAt: number; results: PlaceSearchResult[] }>();
const cacheLifetimeMs = 10 * 60 * 1000;

export async function searchPlaces(query: string): Promise<PlaceSearchResult[]> {
  const normalizedQuery = query.trim().replace(/\s+/g, " ");
  const cacheKey = normalizedQuery.toLocaleLowerCase("en");
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.results;

  const endpoint = new URL(env.GEOCODING_API_BASE_URL);
  endpoint.search = new URLSearchParams({
    name: normalizedQuery,
    count: "8",
    language: "en",
    format: "json"
  }).toString();

  let response: Response;
  try {
    response = await fetch(endpoint, { signal: AbortSignal.timeout(8_000) });
  } catch {
    throw new GeocodingProviderError("The place search provider could not be reached.");
  }
  if (!response.ok) {
    throw new GeocodingProviderError(`The place search provider returned HTTP ${response.status}.`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new GeocodingProviderError("The place search provider returned invalid JSON.");
  }
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) {
    throw new GeocodingProviderError("The place search provider returned unsupported results.");
  }

  const results: PlaceSearchResult[] = (parsed.data.results ?? []).map((place) => ({
    id: place.id,
    name: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    country: place.country ?? null,
    countryCode: place.country_code ?? null,
    region: place.admin1 ?? null,
    featureCode: place.feature_code ?? null
  }));
  if (cache.size >= 500) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(cacheKey, { expiresAt: Date.now() + cacheLifetimeMs, results });
  return results;
}
