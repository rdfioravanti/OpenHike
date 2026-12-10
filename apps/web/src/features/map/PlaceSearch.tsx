import { useEffect, useRef, useState } from "react";
import type { PlaceSearchResult } from "@openhike/shared";
import { api } from "../../api/client";

interface PlaceSearchProps {
  canAddWaypoint: boolean;
  onGoToPlace: (place: PlaceSearchResult) => void;
  onAddWaypoint: (place: PlaceSearchResult) => void;
}

function placeContext(place: PlaceSearchResult): string {
  return [place.region, place.country].filter(Boolean).join(", ");
}

export function PlaceSearch({ canAddWaypoint, onGoToPlace, onAddWaypoint }: PlaceSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaceSearchResult[]>([]);
  const [selectedPlace, setSelectedPlace] = useState<PlaceSearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searchComplete, setSearchComplete] = useState(false);

  useEffect(() => {
    const normalizedQuery = query.trim();
    setResults([]);
    setError("");
    setSearchComplete(false);
    if (normalizedQuery.length < 2) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      void api.searchPlaces(normalizedQuery, controller.signal).then(({ results: places }) => {
        setResults(places);
        setSearchComplete(true);
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "Place search is unavailable.");
        }
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const selectPlace = (place: PlaceSearchResult) => {
    setSelectedPlace(place);
    setResults([]);
    setSearchComplete(false);
    onGoToPlace(place);
  };

  // Status, error, and empty-state messages render in the same dropdown chrome as the
  // results list so they stay readable over the map instead of floating as bare text.
  const showStatus = loading || Boolean(error) || (!loading && !error && searchComplete && results.length === 0);

  return (
    <div className="map-search" role="search">
      <label className="sr-only" htmlFor="place-search">Search for a place or area</label>
      <input
        ref={inputRef}
        id="place-search"
        className="text-input"
        type="search"
        role="combobox"
        autoComplete="off"
        placeholder="Search places or areas"
        value={query}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-controls="place-search-results"
        aria-expanded={results.length > 0 || showStatus}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && results.length > 0) {
            event.preventDefault();
            document.querySelector<HTMLButtonElement>("#place-search-results button")?.focus();
          } else if (event.key === "Escape") {
            setResults([]);
          }
        }}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelectedPlace(null);
        }}
      />
      {(showStatus || results.length > 0) && (
        <div className="map-search-dropdown">
          {loading && <span className="map-search-status" role="status">Searching…</span>}
          {error && <span className="map-search-error" role="alert">{error}</span>}
          {!loading && !error && searchComplete && results.length === 0 && (
            <span className="map-search-status" role="status">No places found. Try a nearby town or region.</span>
          )}
          {results.length > 0 && (
            <ul className="map-search-results" id="place-search-results" role="listbox">
              {results.map((place) => (
                <li key={`${place.id}-${place.latitude}-${place.longitude}`} role="presentation">
                  <button
                    type="button"
                    role="option"
                    aria-selected="false"
                    className="map-search-result"
                    onKeyDown={(event) => {
                      const item = event.currentTarget.closest("li");
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        item?.nextElementSibling?.querySelector<HTMLButtonElement>("button")?.focus();
                      } else if (event.key === "ArrowUp") {
                        event.preventDefault();
                        const previous = item?.previousElementSibling;
                        if (previous) previous.querySelector<HTMLButtonElement>("button")?.focus();
                        else inputRef.current?.focus();
                      } else if (event.key === "Escape") {
                        setResults([]);
                        inputRef.current?.focus();
                      }
                    }}
                    onClick={() => selectPlace(place)}
                  >
                    <strong>{place.name}</strong>
                    {placeContext(place) && <small>{placeContext(place)}</small>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {selectedPlace && (
        <div className="map-search-selected">
          <span>Showing {selectedPlace.name}</span>
          {canAddWaypoint
            ? (
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  onAddWaypoint(selectedPlace);
                  setSelectedPlace(null);
                }}
              >
                Add as waypoint
              </button>
            )
            : <span>Trail drawing is active; add points on the map.</span>}
        </div>
      )}
    </div>
  );
}
