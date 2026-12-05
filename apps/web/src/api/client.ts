import type {
  PlanInput,
  PlanSummary,
  SavedPlan,
  TrailFeatureCollection
} from "@openhike/shared";

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3001";
const ownerTokenKey = "openhike.owner-token";

function getOwnerToken(): string {
  let token = localStorage.getItem(ownerTokenKey);
  if (!token) {
    token = crypto.randomUUID() + crypto.randomUUID();
    localStorage.setItem(ownerTokenKey, token);
  }
  return token;
}

async function request<T>(path: string, options: RequestInit = {}, withOwnerToken = false): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("Content-Type", "application/json");
  if (withOwnerToken) headers.set("Authorization", `Bearer ${getOwnerToken()}`);

  const response = await fetch(`${apiBaseUrl}${path}`, { ...options, headers });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(result?.error ?? `Request failed (${response.status}).`);
  }
  return response.json() as Promise<T>;
}

export const api = {
  getTrails(bounds?: [number, number, number, number]) {
    const query = bounds ? `?bbox=${bounds.join(",")}` : "";
    return request<TrailFeatureCollection>(`/api/trails${query}`);
  },
  getPlans() {
    return request<PlanSummary[]>("/api/plans", {}, true);
  },
  getPlan(id: string) {
    return request<SavedPlan>(`/api/plans/${encodeURIComponent(id)}`, {}, true);
  },
  createPlan(plan: PlanInput) {
    return request<{ id: string }>("/api/plans", {
      method: "POST",
      body: JSON.stringify(plan)
    }, true);
  },
  updatePlan(id: string, plan: PlanInput) {
    return request<{ id: string }>(`/api/plans/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(plan)
    }, true);
  }
};
