import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./apps/web/e2e",
  fullyParallel: true,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    browserName: "chromium"
  },
  webServer: {
    command: "npm run dev --workspace=@openhike/web -- --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      VITE_API_BASE_URL: "http://127.0.0.1:4173",
      VITE_MAP_STYLE_URL: "https://maps.test/style.json",
      VITE_MAP_STYLE_DARK_URL: "https://maps.test/style.json",
      VITE_MAP_STYLE_TOPO_URL: "https://maps.test/style.json"
    }
  }
});
