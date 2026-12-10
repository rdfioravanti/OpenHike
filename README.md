pm# OpenHike

A lightweight hiking planner foundation with a web client, Node.js API, and PostgreSQL/PostGIS database.

## Architecture

- `apps/web`: React + TypeScript + Vite + MapLibre GL JS
- `apps/api`: Fastify HTTP API, validation, and database access
- `packages/shared`: shared API contracts and validation schemas
- `database/migrations`: versioned PostgreSQL/PostGIS schema
- `apps/mobile`: future mobile client notes; no mobile runtime is required yet

The browser never connects directly to PostgreSQL. Database credentials and router connections stay on the API side. Private plans still use a random browser-held capability token; it is a lightweight prototype mechanism, not a substitute for user accounts or account recovery.

## Local development

Requirements: Node.js 22 or newer, npm, and Docker Compose.

1. Copy `.env.example` to `.env`. The example values are for local development only.
2. Start the database: `docker compose up -d db`
3. Install packages: `npm install`
4. Apply migrations: `npm run db:migrate`
5. Start API and web app: `npm run dev`
6. Open <http://localhost:5173>

The web app follows the operating system's light/dark preference, including the standard map style. Search for a place to pan the map, then choose separately whether to add it as a waypoint. The topographic basemap uses OpenTopoMap tiles by default; `VITE_MAP_STYLE_TOPO_URL` can replace it with a hosted style that includes its own attribution. Confirm tile-provider terms and usage limits before deployment.

Display units and road preferences can be changed in the planner; both are saved in the current browser, while API and database measurements remain in metric units. Generated routes provide an overview, an elevation profile that can be inspected with the pointer or keyboard, provider-supplied directions when available, and a print layout with a route-centered map, numbered waypoints, scale, north arrow, and directions starting on a separate page. Enable **Return to the starting point** to route from the final waypoint back to the first; this loop choice is saved with the route.

The road preference has three levels: trails and pedestrian paths only, local roads (secondary road class and lower), or all mapped pedestrian-accessible roads. The first two levels inspect Valhalla route edge classes and reroute around disallowed segments; if no matching route is found, the API reports an error instead of silently returning a route that violates the selected level. These checks rely on OpenStreetMap classifications and access tags, which may be incomplete or incorrect.

Trail discovery filters are applied to the visible map area. Route readiness shows forecast samples at the start, midpoint, and finish using the planned start time, plus local sunrise/sunset. Route overlap is an advisory comparison against selected trail records; the routing engine still follows its pedestrian network and is not constrained to those trails. Access notices come from OSM tags or curated trail notes; no authoritative live closure feed is integrated, so verify all permits and closures with the land manager.

### Accounts and private hike logs

The optional hike logbook uses an external OIDC provider. Configure `OIDC_ISSUER_URL` and `OIDC_AUDIENCE` for the API, and `VITE_OIDC_ISSUER_URL`, `VITE_OIDC_CLIENT_ID`, and `VITE_OIDC_AUDIENCE` for the browser. Register the web app as a public client using authorization code with PKCE; allow the deployed web origin and `/auth/callback` URL with the provider. The API validates access tokens against the issuer's discovery document and JWKS.

Set `USER_DATA_ENCRYPTION_KEY` to a secret-manager-provided base64-encoded 32-byte key to create or read private plans; it is also required when OIDC is enabled. Account email/name, private-plan contents (name, selected trails, route, and waypoints), and all hike-log details (including dates, distance/elevation metrics, notes, and GPX coordinates) are encrypted with AES-256-GCM before database storage. The same key also protects account lookup identifiers; back it up securely and plan key rotation before deployment. Migration `007` encrypts existing private plans; provide the key before migrating a database that contains them. Database TLS and encrypted database storage/backups remain separate requirements. Encrypted data is not recoverable if its key is lost.

### Importing regional trail data

Trail selection data is separate from Valhalla's routing graph. For a regional pilot, download a regional OSM PBF file yourself into `OSM_IMPORT_DIR` (default `./data/osm`), set `OSM_PBF_PATH` to its path inside the container (default `/input/region.osm.pbf`), and set `OSM_SOURCE_URL` to the HTTPS extract provenance page. After applying database migrations, run `docker compose --profile import run --rm osm-trail-importer`. The importer accepts files up to 5 GB by default, records OSM/ODbL provenance, filters explicitly inaccessible ways, and upserts features by OSM way ID. It does not fetch arbitrary URLs. Reimporting updates matching ways but does not automatically remove features omitted from a newer extract; review data changes before refreshing a published region. Verify access rules and land-manager notices before relying on imported paths.

OpenStreetMap trail data is available under the ODbL and requires attribution. The app exposes source and license metadata with trail features.

The API health endpoint is <http://localhost:3001/healthz>. The database starts empty. To contribute trails to the shared catalog, set a private `TRAIL_EDITOR_TOKEN` in `.env` (at least 32 characters), choose **Start drawing a shared trail**, click map points, add its details, and save. Draft vertices are shown on the map, and trail-data editing is separate from route waypoint planning. Generate a private random token with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Never put it in a `VITE_*` setting.

Hiking routes use the self-hosted Valhalla service by default; no hosted routing API key is needed. Choose a regional OpenStreetMap PBF extract and set its HTTPS URL as `VALHALLA_TILE_URL` in `.env`, then run `docker compose --profile routing up -d valhalla`. For US-wide local coverage, use `https://download.geofabrik.de/north-america/us/us-latest.osm.pbf`; the PBF is about 11.5 GB and graph/elevation generation needs substantial additional disk space and memory. The first startup downloads the extract, builds the graph and (when `VALHALLA_BUILD_ELEVATION=True`) downloads/builds elevation data; this can take a while. The resulting graph is kept in the `openhike-valhalla` Docker volume, not in the repository. Local PBF extracts and generated Valhalla files are Git-ignored; commit the Compose and example configuration, not the map data. No default geography is bundled: route requests give a clear configuration error until an extract is selected and the router is running. `VALHALLA_SERVER_THREADS` controls build and service threads, while `VALHALLA_REQUEST_TIMEOUT_MS` controls the API's maximum wait for each router request (default 30 seconds).

Valhalla is currently the only supported routing engine. It routes over OpenStreetMap pedestrian-accessible ways and paths, snapping stops to the network. Coverage and quality depend on the selected extract and OSM tagging; verify land-manager restrictions before hiking. Valhalla distance-limit errors are shown in the planner with guidance to shorten or split the route. The browser sends route coordinates to this app's API, which calls Valhalla on the private local network. Keep port 8002 private in deployment; use HTTPS or a trusted private network if the router is on another host. OpenStreetMap data is available under the ODbL and requires attribution. Supporting another routing engine requires a dedicated adapter that preserves OpenHike's pedestrian routing, road-type restrictions, loop handling, elevation, and actionable error behavior.

Place search and local weather use server-side Open-Meteo endpoints by default (`GEOCODING_API_BASE_URL` and `WEATHER_API_BASE_URL`) and cache results for ten minutes. Search queries and forecast coordinates are sent to the configured providers. Forecasts are estimates, not safety guidance.

## Verification and CI

Run `npm ci`, `npm audit --audit-level=high`, and `npm run build` for dependency and build checks. With Docker Compose running and the schema migrated, run `npm test` to discover and run all Node.js tests; `npm run test:integration` targets the current API/PostGIS suite, which covers database health, spatial trails, mocked routing/elevation/weather, OIDC token verification, encrypted logbook ownership and GPX handling, input validation, legacy private-plan encryption, and private/public plan access. GitHub Actions runs audit/build/Compose checks on Node.js 22 and 24, builds the importer container once, and runs all discovered Node.js tests on both Node versions against isolated PostGIS services on pushes, pull requests, and manual dispatch.

## Configuration and deployment

Set environment variables in the deployment platform's secret/configuration settings; do not put credentials in `VITE_*` variables. Any `VITE_*` value is bundled into the browser and is public. In particular, keep `DATABASE_URL` on the API host only. Run Valhalla alongside the API on a private network and configure `VALHALLA_API_BASE_URL` to its internal address; do not expose its unauthenticated route endpoint publicly.

Deploy the web app as static assets from `apps/web` (build command from the repo root: `npm run build`; output: `apps/web/dist`) and serve it over HTTPS. Deploy `apps/api` as a Node.js service behind an HTTPS ingress, set `NODE_ENV=production`, `WEB_ORIGIN=https://...`, `VITE_API_BASE_URL=https://...` at web build time, and configure HSTS at both public hosts. Production API startup requires `DATABASE_SSL_MODE=verify-full`; configure `DATABASE_SSL_CA` with the trusted CA PEM only if the database certificate is not in the runtime's trust store. Keep PostgreSQL on a private network, restrict access to the API, use encrypted managed storage/backups, and run migrations as a release step. If hosted behind a reverse proxy, set `TRUST_PROXY` to that proxy's exact address/subnet; don't trust arbitrary forwarded headers.

The API rate-limits requests per client IP, with tighter limits on trail lookups and plan writes. The default limiter store is in-memory and applies per API process; deployments running multiple API replicas should use a shared rate-limit store and an accurate `TRUST_PROXY` configuration.

The editor token is a shared trusted-editor credential, not user authentication. Trail edits are published immediately, so give it only to trusted maintainers. The hike logbook uses OIDC accounts and per-user access checks; private plans still use a random capability token kept in browser local storage, and losing browser storage loses access. Before public launch, add moderation, abuse controls, revocable account recovery, tested backup/restore, and a documented encryption-key rotation procedure. Public plan links are read-only.

## Current scope and next steps

- Implemented: place/area search, visible-area trail filters, trail access notes, route-time weather and daylight samples, selected-trail overlap advisories and a route effort estimate, a topographic basemap, protected trail authoring with metadata/licensing, regional OSM trail import, draggable/reorderable waypoints, self-hosted Valhalla route preview with loop routes, router readiness and snap warnings, saved route geometry/elevation profile, interactive elevation inspection linked to a tap-to-pin map position, route-direction arrows, route-centered print maps with numbered waypoints/scale/north arrow and paginated directions, distance/ascent/descent, system-preference light/dark themes, private/public plans, and an OIDC-protected encrypted hike logbook with GPX import/export.
- Not yet implemented: routing over the app's own curated trail graph, routing constrained to selected trails, authoritative live closure/permit feeds, trail editing/moderation, and account ownership/recovery for private plans.
- Known issue: the e2e test "resizing the window does not spam trail searches" is skipped — it is flaky in fully-parallel runs because maplibre emits extra moveend events per resize step under load, so request-count assertions exceed their bound even with the move-debounce in TrailMap.tsx. The debounce itself is verified by mutation testing (removing it fails the test) and the test passes when run alone; re-enable it once burst behavior can be asserted deterministically.
- The effort index is an early estimate (distance 55%, ascent 45%), not an official difficulty rating; terrain, mapped trail technical difficulty, and individual fitness are not included.
- Trail overlap percentages sample the calculated route at roughly 100 m intervals and count points within 30 m of selected trail records; this is an advisory, not a guarantee of trail adherence.
- Confirm map-tile provider terms, attribution, and usage limits before production. Trail sources need provenance and licensing metadata before importing data.
