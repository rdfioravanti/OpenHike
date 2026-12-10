import React from "react";
import ReactDOM from "react-dom/client";
// MapLibre's stylesheet must come BEFORE the app stylesheet: both sheets set `position` on
// the map container (maplibre adds `.maplibregl-map { position: relative }` to the element
// at runtime, and .map-canvas sets `position: absolute; inset: 0`). With equal specificity
// the later sheet wins, so loading the app stylesheet first collapses the map container to
// zero height and the map never draws. Import order here is load-bearing — do not reorder.
import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
