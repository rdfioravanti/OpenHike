import { readStored, writeStored } from "../../storage";

/** The planner panel's remembered layout: whether it is collapsed, and how wide it is. */
export interface PanelLayout {
  collapsed: boolean;
  widthPx: number | null;
}

const storageKey = "openhike.panel-layout";
// Clamped in JS rather than CSS (the stylesheet has no min/max-width on .workspace), so a
// stored value can never fight the layout — anything outside is treated as absent.
export const PANEL_MIN_WIDTH_PX = 300;
export const PANEL_MAX_WIDTH_PX = 560;

/** Clamps a width into the range the layout supports, or null when it is not usable. */
export function clampPanelWidth(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const clamped = Math.min(Math.max(value, PANEL_MIN_WIDTH_PX), PANEL_MAX_WIDTH_PX);
  return Math.round(clamped);
}

export function getInitialPanelLayout(): PanelLayout {
  // readStored already absorbs an unavailable or corrupt entry; JSON.parse is the only
  // remaining throw source, so it stays guarded here.
  const saved = readStored(storageKey);
  if (!saved) return { collapsed: false, widthPx: null };
  try {
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== "object" || parsed === null) {
      return { collapsed: false, widthPx: null };
    }
    const { collapsed, widthPx } = parsed as Record<string, unknown>;
    return {
      collapsed: collapsed === true,
      widthPx: clampPanelWidth(widthPx)
    };
  } catch {
    // A corrupt entry must not take the whole app down with it.
    return { collapsed: false, widthPx: null };
  }
}

export function savePanelLayout(layout: PanelLayout): void {
  writeStored(storageKey, JSON.stringify(layout));
}