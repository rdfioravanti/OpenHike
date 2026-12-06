import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent
} from "react";
import type { ElevationSample } from "@openhike/shared";
import { formatDistance, formatElevation, type UnitSystem } from "../settings/units";

interface ElevationChartProps {
  samples: ElevationSample[];
  unitSystem: UnitSystem;
  onActiveDistanceChange: (distanceMeters: number | null) => void;
}

export function ElevationChart({
  samples,
  unitSystem,
  onActiveDistanceChange
}: ElevationChartProps) {
  const [hoveredSampleIndex, setHoveredSampleIndex] = useState<number | null>(null);
  const [pinnedSampleIndex, setPinnedSampleIndex] = useState<number | null>(null);
  const activeSampleIndex = pinnedSampleIndex ?? hoveredSampleIndex;
  const activeSample = activeSampleIndex === null ? null : samples[activeSampleIndex];

  // Derived chart geometry is memoized so pointer-move interactions do not
  // recompute the polyline or rescan every sample. The min/max loop also avoids
  // spreading large elevation arrays into Math.min/Math.max (a stack risk at
  // very high sample counts).
  const chart = useMemo(() => {
    if (samples.length < 2) return null;
    let minimum = samples[0].elevationMeters;
    let maximum = minimum;
    for (const sample of samples) {
      if (sample.elevationMeters < minimum) minimum = sample.elevationMeters;
      if (sample.elevationMeters > maximum) maximum = sample.elevationMeters;
    }
    const elevationRange = Math.max(1, maximum - minimum);
    const distanceRange = Math.max(1, samples[samples.length - 1].distanceMeters);
    const points = samples.map((sample) => {
      const x = 8 + (sample.distanceMeters / distanceRange) * 284;
      const y = 8 + ((maximum - sample.elevationMeters) / elevationRange) * 74;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(" ");
    return { minimum, maximum, elevationRange, distanceRange, points };
  }, [samples]);

  useEffect(() => {
    setHoveredSampleIndex(null);
    setPinnedSampleIndex(null);
  }, [samples]);

  useEffect(() => {
    onActiveDistanceChange(activeSample?.distanceMeters ?? null);
  }, [activeSample?.distanceMeters, onActiveDistanceChange]);

  if (!chart) {
    return <p className="muted-copy">Elevation data is not available for this route.</p>;
  }

  const { minimum, maximum, elevationRange, distanceRange, points } = chart;
  const activeX = activeSample
    ? 8 + (activeSample.distanceMeters / distanceRange) * 284
    : null;
  const activeY = activeSample
    ? 8 + ((maximum - activeSample.elevationMeters) / elevationRange) * 74
    : null;

  // Samples are sorted by distance, so the nearest sample to a pointer position
  // is found by binary search plus a check of the immediate neighbors (ties and
  // duplicated distances can make an adjacent sample marginally closer).
  const nearestSampleIndex = (clientX: number, bounds: DOMRect) => {
    if (bounds.width <= 0) return;
    const pointerX = ((clientX - bounds.left) / bounds.width) * 300;
    const distanceAtPointer = Math.max(0, Math.min(
      distanceRange,
      ((pointerX - 8) / 284) * distanceRange
    ));
    let low = 0;
    let high = samples.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (samples[middle].distanceMeters < distanceAtPointer) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    let nearestIndex = low;
    let nearestDistance = Math.abs(samples[low].distanceMeters - distanceAtPointer);
    for (const candidate of [low - 1, low + 1]) {
      if (candidate < 0 || candidate >= samples.length) continue;
      const difference = Math.abs(samples[candidate].distanceMeters - distanceAtPointer);
      if (difference < nearestDistance) {
        nearestDistance = difference;
        nearestIndex = candidate;
      }
    }
    return nearestIndex;
  };

  const inspectPointer = (event: PointerEvent<SVGSVGElement>) => {
    if (pinnedSampleIndex !== null) return;
    const nearestIndex = nearestSampleIndex(
      event.clientX,
      event.currentTarget.getBoundingClientRect()
    );
    if (nearestIndex === undefined) return;
    setHoveredSampleIndex(nearestIndex);
  };

  const pinPointer = (event: MouseEvent<SVGSVGElement>) => {
    const nearestIndex = nearestSampleIndex(
      event.clientX,
      event.currentTarget.getBoundingClientRect()
    );
    if (nearestIndex === undefined) return;
    setPinnedSampleIndex(nearestIndex);
    setHoveredSampleIndex(null);
  };

  const updateKeyboardSelection = (index: number) => {
    if (pinnedSampleIndex !== null) {
      setPinnedSampleIndex(index);
    } else {
      setHoveredSampleIndex(index);
    }
  };

  const inspectKeyboard = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key === "Home") {
      event.preventDefault();
      updateKeyboardSelection(0);
    } else if (event.key === "End") {
      event.preventDefault();
      updateKeyboardSelection(samples.length - 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const currentIndex = activeSampleIndex ?? 0;
      const offset = event.key === "ArrowRight" ? 1 : -1;
      updateKeyboardSelection(Math.max(0, Math.min(samples.length - 1, currentIndex + offset)));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setPinnedSampleIndex(activeSampleIndex ?? 0);
      setHoveredSampleIndex(null);
    }
  };

  return (
    <figure className="elevation-figure">
      <svg
        viewBox="0 0 300 92"
        role="group"
        aria-label="Elevation profile. Move the pointer horizontally or use the arrow keys to inspect distance and elevation. Click, tap, or press Enter to pin the point on the map."
        tabIndex={0}
        onPointerMove={inspectPointer}
        onPointerLeave={() => setHoveredSampleIndex(null)}
        onClick={pinPointer}
        onKeyDown={inspectKeyboard}
      >
        <polyline className="elevation-area" points={`8,82 ${points} 292,82`} />
        <polyline className="elevation-line" points={points} />
        {activeSample && activeX !== null && activeY !== null && (
          <>
            <line className="elevation-cursor" x1={activeX} y1="8" x2={activeX} y2="82" />
            <circle className="elevation-cursor-point" cx={activeX} cy={activeY} r="3.5" />
          </>
        )}
      </svg>
      <figcaption>
        <span>{formatElevation(minimum, unitSystem)}</span>
        <span>{formatDistance(distanceRange, unitSystem)}</span>
        <span>{formatElevation(maximum, unitSystem)}</span>
      </figcaption>
      <div className="elevation-readout-row">
        <output className="elevation-hover-readout" aria-live="polite">
          {activeSample
            ? `${pinnedSampleIndex !== null ? "Pinned · " : ""}${formatDistance(activeSample.distanceMeters, unitSystem)} · ${formatElevation(activeSample.elevationMeters, unitSystem)}`
            : "Hover or use arrow keys; tap to pin the map point"}
        </output>
        {pinnedSampleIndex !== null && (
          <button
            className="elevation-unpin-button"
            type="button"
            aria-label="Unpin map point"
            onClick={() => setPinnedSampleIndex(null)}
          >
            Unpin
          </button>
        )}
      </div>
    </figure>
  );
}
