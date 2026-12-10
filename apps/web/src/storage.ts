/**
 * Safe access to localStorage.
 *
 * Several preference modules read stored values as lazy state initializers, so a throw
 * here happens during the first render — before anything can catch it. Browsers block
 * storage in private mode, when cookies are disabled, and occasionally on corrupt data,
 * and any of those would otherwise white-screen the whole app. Every read and write goes
 * through these helpers so no module has to remember the try/catch.
 */

export function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Storage unavailable or the entry unreadable — treat it as absent and let the
    // caller fall back to its default.
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A preference that cannot be persisted simply will not survive a reload; the app
    // keeps working in the current session either way.
  }
}

export function removeStored(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Same reasoning as writeStored.
  }
}