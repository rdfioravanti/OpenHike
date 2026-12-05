import type {
  PlanInput,
  PlanSummary,
  RoutePreview,
  RouteRoadPreference,
  PlaceSearchResult,
  HikeLogEntry,
  HikeLogInput,
  HikeLogSummary,
  TrailInput,
  TrailSelection,
  SavedPlan,
  TrailFeatureCollection,
  WeatherReport,
  Coordinate,
  TrailSearchFilters
} from "@openhike/shared";

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
const ownerTokenKey = "openhike.owner-token";
const resolvedApiUrl = new URL(apiBaseUrl, window.location.origin);
const localHosts = new Set(["localhost", "127.0.0.1"]);
const localDevelopmentOrigin =
  localHosts.has(window.location.hostname) && localHosts.has(resolvedApiUrl.hostname);
if (
  import.meta.env.PROD &&
  !localDevelopmentOrigin &&
  (window.location.protocol !== "https:" || resolvedApiUrl.protocol !== "https:")
) {
  throw new Error("The production website and API must both use HTTPS.");
}

function getOwnerToken(): string {
  let token = localStorage.getItem(ownerTokenKey);
  if (!token) {
    token = crypto.randomUUID() + crypto.randomUUID();
    localStorage.setItem(ownerTokenKey, token);
  }
  return token;
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  bearerToken?: string
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("Content-Type", "application/json");
  if (bearerToken) headers.set("Authorization", `Bearer ${bearerToken}`);

  const response = await fetch(`${apiBaseUrl}${path}`, { ...options, headers });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(result?.error ?? `Request failed (${response.status}).`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const api = {
  getTrails(bounds?: [number, number, number, number], filters: TrailSearchFilters = {}) {
    const query = new URLSearchParams();
    if (bounds) query.set("bbox", bounds.join(","));
    if (filters.query) query.set("query", filters.query);
    if (filters.difficulty) query.set("difficulty", filters.difficulty);
    if (filters.access) query.set("access", filters.access);
    if (filters.maxDistanceMeters !== undefined) {
      query.set("maxDistanceMeters", String(filters.maxDistanceMeters));
    }
    const queryString = query.toString();
    return request<TrailFeatureCollection>(`/api/trails${queryString ? `?${queryString}` : ""}`);
  },
  searchPlaces(query: string, signal?: AbortSignal) {
    const params = new URLSearchParams({ q: query });
    return request<{ results: PlaceSearchResult[] }>(
      `/api/geocoding/search?${params}`,
      { signal }
    );
  },
  getPlans() {
    return request<PlanSummary[]>("/api/plans", {}, getOwnerToken());
  },
  getPlan(id: string) {
    return request<SavedPlan>(`/api/plans/${encodeURIComponent(id)}`, {}, getOwnerToken());
  },
  createPlan(plan: PlanInput) {
    return request<{ id: string }>("/api/plans", {
      method: "POST",
      body: JSON.stringify(plan)
    }, getOwnerToken());
  },
  updatePlan(id: string, plan: PlanInput) {
    return request<{ id: string }>(`/api/plans/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(plan)
    }, getOwnerToken());
  },
  previewRoute(
    stops: Coordinate[],
    trailIds: string[],
    roadPreference: RouteRoadPreference,
    loop: boolean,
    signal?: AbortSignal
  ) {
    return request<RoutePreview>("/api/routes/preview", {
      method: "POST",
      body: JSON.stringify({ stops, trailIds, roadPreference, loop }),
      signal
    });
  },
  getWeather(coordinate: Coordinate, date: string, time: string, signal?: AbortSignal) {
    const query = new URLSearchParams({
      latitude: String(coordinate.latitude),
      longitude: String(coordinate.longitude),
      date,
      time
    });
    return request<WeatherReport>(`/api/weather?${query}`, { signal });
  },
  createTrail(trail: TrailInput, editorToken: string) {
    return request<{ id: string }>("/api/trails", {
      method: "POST",
      body: JSON.stringify(trail)
    }, editorToken);
  },
  getStatus() {
    return request<{
      routing: { provider: string; ready: boolean; status: string };
      authenticationConfigured: boolean;
    }>("/api/status");
  },
  getAuthenticatedUser(accessToken: string) {
    return request<{ id: string; email: string | null; displayName: string | null }>(
      "/api/auth/me",
      {},
      accessToken
    );
  },
  getLogbook(accessToken: string) {
    return request<HikeLogSummary[]>("/api/logbook", {}, accessToken);
  },
  getLogbookEntry(id: string, accessToken: string) {
    return request<HikeLogEntry>(`/api/logbook/${encodeURIComponent(id)}`, {}, accessToken);
  },
  createLogbookEntry(entry: HikeLogInput, accessToken: string) {
    return request<HikeLogSummary>("/api/logbook", {
      method: "POST",
      body: JSON.stringify(entry)
    }, accessToken);
  },
  deleteLogbookEntry(id: string, accessToken: string) {
    return request<void>(`/api/logbook/${encodeURIComponent(id)}`, {
      method: "DELETE"
    }, accessToken);
  },
  async downloadGpx(id: string, accessToken: string) {
    const response = await fetch(
      `${apiBaseUrl}/api/logbook/${encodeURIComponent(id)}/gpx`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!response.ok) {
      const result = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(result?.error ?? `Request failed (${response.status}).`);
    }
    return response.blob();
  }
};
