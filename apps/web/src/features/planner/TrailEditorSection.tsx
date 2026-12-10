import type { ReactElement } from "react";
import type { Coordinate, TrailInput } from "@openhike/shared";

interface TrailEditorSectionProps {
  drawingTrail: boolean;
  draftTrailCoordinates: Coordinate[];
  trailName: string;
  trailDescription: string;
  trailDifficulty: NonNullable<TrailInput["difficulty"]>;
  trailSurface: string;
  trailAccess: TrailInput["access"];
  trailAccessNotice: string;
  trailSourceUrl: string;
  trailLicense: string;
  trailEditorToken: string;
  trailSaving: boolean;
  onStartDrawing: () => void;
  onCancelDrawing: () => void;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onDifficultyChange: (value: NonNullable<TrailInput["difficulty"]>) => void;
  onSurfaceChange: (value: string) => void;
  onAccessChange: (value: TrailInput["access"]) => void;
  onAccessNoticeChange: (value: string) => void;
  onSourceUrlChange: (value: string) => void;
  onLicenseChange: (value: string) => void;
  onEditorTokenChange: (value: string) => void;
  onSave: () => void;
}

export function TrailEditorSection({
  drawingTrail,
  draftTrailCoordinates,
  trailName,
  trailDescription,
  trailDifficulty,
  trailSurface,
  trailAccess,
  trailAccessNotice,
  trailSourceUrl,
  trailLicense,
  trailEditorToken,
  trailSaving,
  onStartDrawing,
  onCancelDrawing,
  onNameChange,
  onDescriptionChange,
  onDifficultyChange,
  onSurfaceChange,
  onAccessChange,
  onAccessNoticeChange,
  onSourceUrlChange,
  onLicenseChange,
  onEditorTokenChange,
  onSave
}: TrailEditorSectionProps): ReactElement {
  return (
    <section className="trail-editor-section">
      <div className="section-title">
        <h2>Contribute trail data</h2>
        <span className="count-pill">{draftTrailCoordinates.length} points</span>
      </div>
      <p className="muted-copy">
        Add missing trail geometry to the shared trail catalog. This is separate from your personal route waypoints and requires an editor token.
      </p>
      {!drawingTrail ? (
        <button
          className="secondary-button trail-draw-button"
          onClick={onStartDrawing}
        >
          Start drawing a shared trail
        </button>
      ) : (
        <div className="trail-editor-form">
          <p className="muted-copy">Click the map to add visible trail points; right-click removes the last one. These points will not become route waypoints.</p>
          <p className="muted-copy">Only publish trail geometry and metadata you have permission to share.</p>
          <label className="field-label" htmlFor="trail-name">Trail name</label>
          <input id="trail-name" className="text-input" value={trailName} maxLength={160} onChange={(event) => onNameChange(event.target.value)} />
          <label className="field-label" htmlFor="trail-description">Description</label>
          <textarea id="trail-description" className="text-input trail-description" value={trailDescription} maxLength={4000} onChange={(event) => onDescriptionChange(event.target.value)} />
          <div className="trail-form-grid">
            <label>
              <span className="field-label">Difficulty</span>
              <select className="text-input" value={trailDifficulty} onChange={(event) => onDifficultyChange(event.target.value as NonNullable<TrailInput["difficulty"]>)}>
                <option value="unknown">Not rated</option>
                <option value="easy">Easy</option>
                <option value="moderate">Moderate</option>
                <option value="hard">Hard</option>
              </select>
            </label>
            <label>
              <span className="field-label">Access</span>
              <select className="text-input" value={trailAccess} onChange={(event) => onAccessChange(event.target.value as TrailInput["access"])}>
                <option value="public">Public</option>
                <option value="permit_required">Permit required</option>
                <option value="private">Private</option>
                <option value="unknown">Unknown</option>
              </select>
            </label>
          </div>
          <label className="field-label" htmlFor="trail-surface">Surface</label>
          <input id="trail-surface" className="text-input" value={trailSurface} maxLength={80} placeholder="Dirt, gravel, rock…" onChange={(event) => onSurfaceChange(event.target.value)} />
          <label className="field-label" htmlFor="trail-access-notice">Access or closure notes</label>
          <textarea id="trail-access-notice" className="text-input trail-description" value={trailAccessNotice} maxLength={500} placeholder="Permit details, seasonal access, or source notes" onChange={(event) => onAccessNoticeChange(event.target.value)} />
          <label className="field-label" htmlFor="trail-source-url">Source or reference URL</label>
          <input id="trail-source-url" className="text-input" type="url" value={trailSourceUrl} onChange={(event) => onSourceUrlChange(event.target.value)} />
          <label className="field-label" htmlFor="trail-license">Trail data license</label>
          <select id="trail-license" className="text-input" value={trailLicense} onChange={(event) => onLicenseChange(event.target.value)}>
            <option value="CC-BY-4.0">CC BY 4.0</option>
            <option value="CC0-1.0">CC0 1.0</option>
            <option value="ODbL-1.0">ODbL 1.0</option>
          </select>
          <label className="field-label" htmlFor="trail-editor-token">Editor token (not saved)</label>
          <input id="trail-editor-token" className="text-input" type="password" autoComplete="off" value={trailEditorToken} onChange={(event) => onEditorTokenChange(event.target.value)} />
          <button className="primary-button trail-save-button" onClick={onSave} disabled={trailSaving || !trailName.trim() || draftTrailCoordinates.length < 2}>
            {trailSaving ? "Saving trail…" : "Save trail"}
          </button>
          <button className="text-button" onClick={onCancelDrawing}>Cancel trail drawing</button>
        </div>
      )}
    </section>
  );
}