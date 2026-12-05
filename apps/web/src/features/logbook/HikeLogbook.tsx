import { useEffect, useState } from "react";
import type { HikeLogEntry, HikeLogSummary } from "@openhike/shared";
import { api } from "../../api/client";
import { oidcConfigured, oidcUserManager } from "../../auth/oidc";
import {
  formatDistance,
  formatElevation,
  parseDisplayMeasurement,
  type UnitSystem
} from "../settings/units";

const maxGpxBytes = 5 * 1024 * 1024;

function localDate(): string {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

interface HikeLogbookProps {
  unitSystem: UnitSystem;
}

export function HikeLogbook({ unitSystem }: HikeLogbookProps) {
  const [accessToken, setAccessToken] = useState("");
  const [accountName, setAccountName] = useState("");
  const [entries, setEntries] = useState<HikeLogSummary[]>([]);
  const [selectedEntry, setSelectedEntry] = useState<HikeLogEntry | null>(null);
  const [hikedOn, setHikedOn] = useState(localDate);
  const [name, setName] = useState("");
  const [distance, setDistance] = useState("");
  const [ascent, setAscent] = useState("");
  const [descent, setDescent] = useState("");
  const [notes, setNotes] = useState("");
  const [gpx, setGpx] = useState<string | undefined>();
  const [gpxName, setGpxName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("Sign in to sync your completed hikes.");

  const loadEntries = async (token: string) => {
    setEntries(await api.getLogbook(token));
  };

  useEffect(() => {
    if (!oidcConfigured || !oidcUserManager) return;
    let active = true;
    void (async () => {
      try {
        const user = window.location.pathname === "/auth/callback"
          ? await oidcUserManager.signinRedirectCallback()
          : await oidcUserManager.getUser();
        if (window.location.pathname === "/auth/callback") {
          window.history.replaceState({}, "", "/");
        }
        if (!active || !user || user.expired || !user.access_token) return;
        const account = await api.getAuthenticatedUser(user.access_token);
        if (!active) return;
        setAccessToken(user.access_token);
        setAccountName(account.displayName ?? account.email ?? "Signed in");
        await loadEntries(user.access_token);
        if (active) setStatus("Your hike logbook is synced.");
      } catch (cause) {
        if (active) {
          setError(cause instanceof Error ? cause.message : "Could not authenticate with the identity provider.");
          setStatus("Account unavailable");
        }
      }
    })();
    return () => { active = false; };
  }, []);

  const signIn = async () => {
    if (!oidcUserManager) return;
    setError("");
    try {
      await oidcUserManager.signinRedirect();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start sign-in.");
    }
  };

  const signOut = async () => {
    if (!oidcUserManager) return;
    await oidcUserManager.removeUser();
    setAccessToken("");
    setAccountName("");
    setEntries([]);
    setSelectedEntry(null);
    setStatus("Signed out.");
  };

  const handleGpxFile = async (file?: File) => {
    setError("");
    setGpx(undefined);
    setGpxName("");
    if (!file) return;
    if (file.size > maxGpxBytes) {
      setError("GPX files must be 5 MB or smaller.");
      return;
    }
    try {
      setGpx(await file.text());
      setGpxName(file.name);
    } catch {
      setError("Could not read the selected GPX file.");
    }
  };

  const saveEntry = async () => {
    if (!accessToken) return;
    const distanceMeters = parseDisplayMeasurement(
      distance,
      unitSystem === "imperial" ? 1609.344 : 1000
    );
    const elevationMetersPerUnit = unitSystem === "imperial" ? 0.3048 : 1;
    const ascentMeters = parseDisplayMeasurement(ascent, elevationMetersPerUnit);
    const descentMeters = parseDisplayMeasurement(descent, elevationMetersPerUnit);
    if ([distanceMeters, ascentMeters, descentMeters].some(Number.isNaN)) {
      setError("Distance and elevation values must be valid non-negative numbers.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await api.createLogbookEntry({
        name,
        hikedOn,
        distanceMeters,
        ascentMeters,
        descentMeters,
        notes,
        ...(gpx === undefined ? {} : { gpx })
      }, accessToken);
      setName("");
      setDistance("");
      setAscent("");
      setDescent("");
      setNotes("");
      setGpx(undefined);
      setGpxName("");
      await loadEntries(accessToken);
      setStatus("Hike saved securely.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this hike.");
    } finally {
      setSaving(false);
    }
  };

  const openEntry = async (entry: HikeLogSummary) => {
    if (!accessToken) return;
    setError("");
    try {
      setSelectedEntry(await api.getLogbookEntry(entry.id, accessToken));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load this hike.");
    }
  };

  const downloadGpx = async (entry: HikeLogSummary) => {
    if (!accessToken) return;
    setError("");
    try {
      const blob = await api.downloadGpx(entry.id, accessToken);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${entry.id}.gpx`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not export this GPX track.");
    }
  };

  const deleteEntry = async (entry: HikeLogSummary) => {
    if (!accessToken) return;
    setError("");
    try {
      await api.deleteLogbookEntry(entry.id, accessToken);
      setEntries((current) => current.filter((item) => item.id !== entry.id));
      if (selectedEntry?.id === entry.id) setSelectedEntry(null);
      setStatus("Hike deleted.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete this hike.");
    }
  };

  return (
    <section className="logbook-section" aria-labelledby="logbook-heading">
      <div className="section-title">
        <h2 id="logbook-heading">Hiking logbook</h2>
        {accessToken && <span className="count-pill">{entries.length}</span>}
      </div>
      <p className="route-attribution">
        Private notes and GPX locations are encrypted before they are stored.
      </p>
      {!oidcConfigured ? (
        <p className="muted-copy">Configure the OIDC issuer and client ID to enable account sign-in.</p>
      ) : !accessToken ? (
        <>
          <p className="muted-copy">{status}</p>
          <button className="secondary-button" onClick={() => void signIn()}>Sign in</button>
        </>
      ) : (
        <>
          <div className="logbook-account">
            <span>{accountName}</span>
            <button className="text-button" onClick={() => void signOut()}>Sign out</button>
          </div>
          <label className="field-label" htmlFor="hike-name">Hike name</label>
          <input id="hike-name" className="text-input" maxLength={160} value={name} onChange={(event) => setName(event.target.value)} />
          <label className="field-label" htmlFor="hike-date">Hiked on</label>
          <input id="hike-date" className="text-input" type="date" value={hikedOn} onChange={(event) => setHikedOn(event.target.value)} />
          <div className="logbook-stats">
            <label>
              <span className="field-label">Distance ({unitSystem === "imperial" ? "mi" : "km"})</span>
              <input className="text-input" type="number" min="0" step="any" inputMode="decimal" value={distance} onChange={(event) => setDistance(event.target.value)} />
            </label>
            <label>
              <span className="field-label">Ascent ({unitSystem === "imperial" ? "ft" : "m"})</span>
              <input className="text-input" type="number" min="0" step="any" inputMode="decimal" value={ascent} onChange={(event) => setAscent(event.target.value)} />
            </label>
            <label>
              <span className="field-label">Descent ({unitSystem === "imperial" ? "ft" : "m"})</span>
              <input className="text-input" type="number" min="0" step="any" inputMode="decimal" value={descent} onChange={(event) => setDescent(event.target.value)} />
            </label>
          </div>
          <label className="field-label" htmlFor="hike-notes">Private notes</label>
          <textarea id="hike-notes" className="text-input logbook-notes" maxLength={10000} value={notes} onChange={(event) => setNotes(event.target.value)} />
          <label className="field-label" htmlFor="hike-gpx">GPX track (optional, max 5 MB)</label>
          <input id="hike-gpx" className="text-input logbook-file" type="file" accept=".gpx,application/gpx+xml,application/xml,text/xml" onChange={(event) => void handleGpxFile(event.currentTarget.files?.[0])} />
          {gpxName && <p className="muted-copy">Selected: {gpxName}</p>}
          <button className="primary-button logbook-save" onClick={() => void saveEntry()} disabled={saving || !name.trim()}>
            {saving ? "Saving hike…" : "Save completed hike"}
          </button>
          {entries.length === 0 ? (
            <p className="muted-copy">Your completed hikes will appear here.</p>
          ) : (
            <ul className="logbook-list">
              {entries.map((entry) => (
                <li key={entry.id}>
                  <button className="logbook-entry" onClick={() => void openEntry(entry)}>
                    <strong>{entry.name}</strong>
                    <span>{entry.hikedOn} · {entry.distanceMeters === null ? "distance not set" : formatDistance(entry.distanceMeters, unitSystem)}</span>
                  </button>
                  <div className="logbook-actions">
                    <button className="text-button" onClick={() => void downloadGpx(entry)}>Export GPX</button>
                    <button className="text-button" onClick={() => void deleteEntry(entry)}>Delete</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {selectedEntry && (
            <div className="logbook-detail">
              <strong>{selectedEntry.name}</strong>
              <p>{selectedEntry.notes || "No notes."}</p>
            </div>
          )}
        </>
      )}
      {error && <p className="error-message" role="alert">{error}</p>}
    </section>
  );
}
