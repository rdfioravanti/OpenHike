import { readStored, writeStored } from "../../storage";

/** The map's remembered basemap choice, so it survives a reload like the panel layout does. */
export type Basemap = "standard" | "topographic";

const storageKey = "openhike.basemap";

/** Reads the stored basemap; anything missing or unrecognized falls back to standard. */
export function getInitialBasemap(): Basemap {
  const saved = readStored(storageKey);
  return saved === "topographic" ? "topographic" : "standard";
}

export function saveBasemap(basemap: Basemap): void {
  writeStored(storageKey, basemap);
}