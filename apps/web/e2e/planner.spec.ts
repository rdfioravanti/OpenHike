import { expect, test, type Page, type Route } from "@playwright/test";

const routePreview = {
  geometry: {
    type: "LineString",
    coordinates: [
      [-71.06, 42.35],
      [-71.065, 42.355],
      [-71.07, 42.36]
    ]
  },
  distanceMeters: 1609,
  durationSeconds: 900,
  ascentMeters: 20,
  descentMeters: 10,
  elevationProfile: [
    { distanceMeters: 0, elevationMeters: 100 },
    { distanceMeters: 800, elevationMeters: 120 },
    { distanceMeters: 1609, elevationMeters: 110 }
  ],
  instructions: [{
    instruction: "Follow the marked path.",
    distanceMeters: 1609,
    durationSeconds: 900
  }],
  warnings: [],
  trailCoveragePercent: null,
  isLoop: false,
  provider: "Valhalla / OpenStreetMap"
};

const weatherReport = {
  latitude: 42.35,
  longitude: -71.06,
  timezone: "America/New_York",
  retrievedAt: "2026-01-01T12:00:00.000Z",
  forecastDate: "2026-01-01",
  forecastTime: "08:00",
  sunriseTime: "07:00",
  sunsetTime: "16:00",
  temperatureCelsius: 10,
  apparentTemperatureCelsius: 9,
  precipitationProbabilityPercent: 0,
  precipitationMillimeters: 0,
  windSpeedKph: 5,
  weatherCode: 0
};

async function respondJson(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    headers: { "Access-Control-Allow-Origin": "*" },
    body: JSON.stringify(body)
  });
}

async function mockApplicationApis(page: Page) {
  await page.route("https://maps.test/**", (route) =>
    respondJson(route, {
      version: 8,
      sources: {},
      layers: [{
        id: "background",
        type: "background",
        paint: { "background-color": "#f4f6f4" }
      }]
    })
  );
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) {
      await route.fallback();
      return;
    }
    if (url.pathname === "/api/status") {
      await respondJson(route, {
        routing: { provider: "valhalla", ready: true, status: "ready" },
        authenticationConfigured: false
      });
    } else if (url.pathname === "/api/plans" && request.method() === "GET") {
      await respondJson(route, { plans: [], nextOffset: null });
    } else if (url.pathname === "/api/trails") {
      await respondJson(route, { type: "FeatureCollection", features: [] });
    } else if (url.pathname === "/api/geocoding/search") {
      const name = url.searchParams.get("q") ?? "Test Trailhead";
      const placeIndex = ["Northhead", "Middlehead", "Southhead"].indexOf(name);
      const index = placeIndex < 0 ? 0 : placeIndex;
      await respondJson(route, {
        results: [{
          id: index + 1,
          name,
          latitude: 42.35 + index * 0.005,
          longitude: -71.06 - index * 0.005,
          country: "United States",
          countryCode: "US",
          region: "Massachusetts",
          featureCode: "PPL"
        }]
      });
    } else if (url.pathname === "/api/weather") {
      await respondJson(route, weatherReport);
    } else {
      await respondJson(route, { error: "Unexpected mocked API request." }, 404);
    }
  });
}

async function addWaypoint(page: Page, name: string) {
  const search = page.getByRole("combobox", { name: "Search for a place or area" });
  await search.fill(name);
  await page.getByRole("option", { name }).click();
  await page.getByRole("button", { name: "Add as waypoint" }).click();
}

test("first route generation, automatic updates, retry, and elevation pinning", async ({ page }) => {
  const routeRequests: Record<string, unknown>[] = [];
  await mockApplicationApis(page);
  await page.route("**/api/routes/preview", async (route) => {
    routeRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    if (routeRequests.length === 2) {
      await respondJson(route, { error: "Mock Valhalla timeout." }, 502);
      return;
    }
    await respondJson(route, routePreview);
  });
  await page.goto("/");

  await addWaypoint(page, "Northhead");
  await addWaypoint(page, "Middlehead");
  await expect(page.getByRole("button", { name: "Generate hiking route" })).toBeVisible();
  expect(routeRequests).toHaveLength(0);

  await page.getByRole("button", { name: "Generate hiking route" }).click();
  await expect(page.getByRole("tab", { name: "Directions" })).toBeVisible();
  await expect.poll(() => routeRequests.length).toBe(1);
  await expect(page.getByRole("button", { name: "Recalculate route" })).toHaveCount(0);

  await addWaypoint(page, "Southhead");
  await expect.poll(() => routeRequests.length).toBe(2);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Mock Valhalla timeout");

  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => routeRequests.length).toBe(3);
  expect(routeRequests[2]?.stops).toHaveLength(3);
  await expect(page.locator(".elevation-figure svg")).toBeVisible();

  await page.locator(".elevation-figure svg").click({ position: { x: 150, y: 40 } });
  await expect(page.locator(".elevation-hover-readout")).toContainText("Pinned");
  await expect(page.locator(".map-legend")).toContainText("Profile point");
  await page.getByRole("button", { name: "Unpin map point" }).click();
  await expect(page.locator(".elevation-hover-readout")).not.toContainText("Pinned");
  await expect(page.locator(".map-legend")).not.toContainText("Profile point");
});

test("trail contribution section appears after the logbook", async ({ page }) => {
  await mockApplicationApis(page);
  await page.goto("/");
  const editorFollowsLogbook = await page.evaluate(() => {
    const logbook = document.querySelector('[aria-labelledby="logbook-heading"]');
    const editor = document.querySelector(".trail-editor-section");
    return Boolean(
      logbook &&
      editor &&
      (logbook.compareDocumentPosition(editor) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  });
  expect(editorFollowsLogbook).toBe(true);
});
