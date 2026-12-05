# OpenHike

A lightweight hiking planner foundation with a web client, Node.js API, and PostgreSQL/PostGIS database.

## Architecture

- `apps/web`: React + TypeScript + Vite + MapLibre GL JS
- `apps/api`: Fastify HTTP API, validation, and database access
- `packages/shared`: shared API contracts and validation schemas
- `database/migrations`: versioned PostgreSQL/PostGIS schema
- `apps/mobile`: future mobile client notes; no mobile runtime is required yet

The browser never connects directly to PostgreSQL. Database credentials stay on the API side. Anonymous plan access uses a random browser-held capability token; this is a lightweight prototype mechanism, not a substitute for user accounts or account recovery.

## Local development

Requirements: Node.js 22 or newer, npm, and Docker Compose.

1. Copy `.env.example` to `.env`. The example values are for local development only.
2. Start the database: `docker compose up -d db`
3. Install packages: `npm install`
4. Apply migrations: `npm run db:migrate`
5. Start API and web app: `npm run dev`
6. Open <http://localhost:5173>

The API health endpoint is <http://localhost:3001/healthz>. The database starts empty; trails will appear when a trail-data import is added. Do not treat the sample map style URL or the local database password as production configuration.

## Verification and CI

Run `npm ci`, `npm audit --audit-level=high`, and `npm run build` for dependency and build checks. With Docker Compose running and the schema migrated, run `npm run test:integration` to start the API and test the database-backed health check, spatial trail query, input validation, and private/public plan access. GitHub Actions runs the audit/build/Compose checks on Node.js 22 and 24, then runs API integration tests against an isolated PostGIS service on pushes, pull requests, and manual dispatch.

## Configuration and deployment

Set environment variables in the deployment platform's secret/configuration settings; do not put credentials in `VITE_*` variables. Any `VITE_*` value is bundled into the browser and is public. In particular, keep `DATABASE_URL` on the API host only.

Deploy the web app as static assets from `apps/web` (build command from the repo root: `npm run build`; output: `apps/web/dist`). Deploy `apps/api` as a Node.js service with the same `DATABASE_URL`, `API_PORT`, and a production `WEB_ORIGIN`. Provision a managed PostgreSQL database with PostGIS, run `npm run db:migrate` as a deployment/release step, and restrict database network access to the API where possible. Configure the web app's `VITE_API_BASE_URL` and `VITE_MAP_STYLE_URL` at build time.

The current planner has no sign-in. Private plans are protected by a random capability token kept in the browser's local storage; losing browser storage loses access. Before inviting public users or relying on this for important personal records, add a real identity provider, account-based authorization, abuse controls, and a tested backup/restore process. Public plan links are read-only.

## Current scope and next steps

- Implemented: map display, trail GeoJSON endpoint, selectable trails, draggable/reorderable waypoint pins, private/public plan persistence, and public plan links.
- Not yet implemented: trail-data ingestion, trail-network routing/rerouting, weather provider, completed-hike logbook, or user accounts.
- Trail-aware route recalculation needs a trail graph and a compatible routing engine; moving pins currently changes saved waypoints only.
- Confirm map-tile provider terms, attribution, and usage limits before production. Trail sources need provenance and licensing metadata before importing data.
