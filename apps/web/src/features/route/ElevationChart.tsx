import type { ElevationSample } from "@openhike/shared";
import { formatDistance, formatElevation, type UnitSystem } from "../settings/units";

interface ElevationChartProps {
  samples: ElevationSample[];
  unitSystem: UnitSystem;
}

export function ElevationChart({ samples, unitSystem }: ElevationChartProps) {
  if (samples.length < 2) {
    return <p className="muted-copy">Elevation data is not available for this route.</p>;
  }

  const elevations = samples.map((sample) => sample.elevationMeters);
  const minimum = Math.min(...elevations);
  const maximum = Math.max(...elevations);
  const elevationRange = Math.max(1, maximum - minimum);
  const distanceRange = Math.max(1, samples[samples.length - 1].distanceMeters);
  const points = samples.map((sample) => {
    const x = 8 + (sample.distanceMeters / distanceRange) * 284;
    const y = 8 + ((maximum - sample.elevationMeters) / elevationRange) * 74;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");

  return (
    <figure className="elevation-figure">
      <svg viewBox="0 0 300 92" role="img" aria-label="Estimated elevation profile">
        <polyline className="elevation-area" points={`8,82 ${points} 292,82`} />
        <polyline className="elevation-line" points={points} />
      </svg>
      <figcaption>
        <span>{formatElevation(minimum, unitSystem)}</span>
        <span>{formatDistance(distanceRange, unitSystem)}</span>
        <span>{formatElevation(maximum, unitSystem)}</span>
      </figcaption>
    </figure>
  );
}
