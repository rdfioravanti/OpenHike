import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import {
  type Coordinate,
  type PlanPage,
  type PlaceSearchResult,
  type RoutePreview,
  type RouteRoadPreference,
  type TrailInput,
  type TrailSearchFilters,
  type TrailSelection,
  type WaypointInput
} from "@openhike/shared";
import { api } from "./api/client";
import { FeedbackMessages } from "./features/feedback/FeedbackMessages";
import {
  errorMessage,
  sectionFailure,
  type MessageSection,
  type SectionMessage
} from "./features/feedback/messages";
import { StatusAnnouncer, StatusLine, useNoticeExpiry } from "./features/feedback/StatusLine";
import { ConfirmDialog, type ConfirmDialogRequest } from "./features/planner/ConfirmDialog";
import { HikeLogbook } from "./features/logbook/HikeLogbook";
import { PrintRouteSheet } from "./features/planner/PrintRouteSheet";
import { RouteOutputPanel } from "./features/planner/RouteOutputPanel";
import { SavedPlansSection } from "./features/planner/SavedPlansSection";
import { TrailEditorSection } from "./features/planner/TrailEditorSection";
import { WeatherSection, type WeatherReportEntry } from "./features/planner/WeatherSection";
import {
  localDateString,
  plannedWeatherPoints
} from "./features/planner/planner-helpers";
import {
  formatCoordinate,
  formatDistance,
  getInitialUnitSystem,
  saveUnitSystem,
  type UnitSystem
} from "./features/settings/units";
import {
  getInitialRoadPreference,
  isRouteRoadPreference,
  saveRoadPreference
} from "./features/settings/road-preference";
import {
  clampPanelWidth,
  getInitialPanelLayout,
  savePanelLayout,
  PANEL_MAX_WIDTH_PX,
  PANEL_MIN_WIDTH_PX,
  type PanelLayout
} from "./features/settings/panel-layout";

const TrailMap = lazy(() =>
  import("./features/map/TrailMap").then((module) => ({ default: module.TrailMap }))
);

/** How long a trail filter has to stay unchanged before the map searches with it. Long
 * enough that typing one word is one request, short enough to feel immediate. */
const TRAIL_FILTER_DEBOUNCE_MS = 350;
// The panel's width before the user has resized it. Matches the stylesheet's default grid
// column so the announced separator value never disagrees with the rendered layout.
const DEFAULT_PANEL_WIDTH_PX = 380;

export function App() {
  const [waypoints, setWaypoints] = useState<WaypointInput[]>([]);
  const [selectedTrails, setSelectedTrails] = useState<TrailSelection[]>([]);
  const [route, setRoute] = useState<RoutePreview | null>(null);
  const [elevationDistanceMeters, setElevationDistanceMeters] = useState<number | null>(null);
  const [routeRequested, setRouteRequested] = useState(false);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeRequestVersion, setRouteRequestVersion] = useState(0);
  const [routeError, setRouteError] = useState("");
  const [planName, setPlanName] = useState("Untitled hike");
  const [isPublic, setIsPublic] = useState(false);
  const [activePlanId, setActivePlanId] = useState<string | null>(null);
  const [planPage, setPlanPage] = useState<PlanPage>({ plans: [], nextOffset: null });
  const plans = planPage.plans;
  // Transient confirmations ("Plan saved") and actionable failures ("Could not save plan.")
  // were previously one string rendered in one place at the bottom of the panel. They are
  // now separate: a notice fades on its own, a failure stays until dismissed or superseded,
  // and each failure is attached to the section that caused it.
  const [notice, setNotice] = useState<string | null>("Loading saved plans…");
  const [apiUnavailable, setApiUnavailable] = useState(false);
  const [planError, setPlanError] = useState<SectionMessage | null>(null);
  const [mapError, setMapError] = useState<SectionMessage | null>(null);
  const [trailEditorError, setTrailEditorError] = useState<SectionMessage | null>(null);
  // The last plan-list failure, kept so its Retry button can re-run the same request.
  const [lastPlanLoad, setLastPlanLoad] = useState<{ offset: number; append: boolean } | null>(null);
  const [weatherDate, setWeatherDate] = useState(() => localDateString(new Date()));
  const [weatherTime, setWeatherTime] = useState("08:00");
  const [weatherReports, setWeatherReports] = useState<WeatherReportEntry[]>([]);
  const [weatherError, setWeatherError] = useState("");
  const [routingStatus, setRoutingStatus] = useState("checking");
  // The panel remembers whether it is collapsed and how wide the user dragged it, so a
  // reload or a return visit keeps the workspace arranged the way they left it.
  const initialPanelLayout = useMemo(getInitialPanelLayout, []);
  const [panelCollapsed, setPanelCollapsed] = useState(initialPanelLayout.collapsed);
  const [panelWidthPx, setPanelWidthPx] = useState<number | null>(initialPanelLayout.widthPx);
  // True only while a drag is in progress: the window-level pointer listeners below are
  // attached for exactly that long, so ordinary clicks elsewhere are never intercepted.
  const [panelResizing, setPanelResizing] = useState(false);
  // The workspace element, measured when a drag starts so the panel's width is taken from
  // its rendered position rather than from remembered state.
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [unitSystem, setUnitSystem] = useState<UnitSystem>(getInitialUnitSystem);
  const [roadPreference, setRoadPreference] =
    useState<RouteRoadPreference>(getInitialRoadPreference);
  const [routeView, setRouteView] = useState<"overview" | "directions">("overview");
  const [printMapImage, setPrintMapImage] = useState<string | null>(null);
  const [drawingTrail, setDrawingTrail] = useState(false);
  const [loopRouteEnabled, setLoopRouteEnabled] = useState(false);
  const [draftTrailCoordinates, setDraftTrailCoordinates] = useState<Coordinate[]>([]);
  const [trailRevision, setTrailRevision] = useState(0);
  const [trailEditorToken, setTrailEditorToken] = useState("");
  const [trailName, setTrailName] = useState("");
  const [trailDescription, setTrailDescription] = useState("");
  const [trailDifficulty, setTrailDifficulty] = useState<NonNullable<TrailInput["difficulty"]>>("unknown");
  const [trailSurface, setTrailSurface] = useState("");
  const [trailAccess, setTrailAccess] = useState<TrailInput["access"]>("public");
  const [trailAccessNotice, setTrailAccessNotice] = useState("");
  const [trailFilters, setTrailFilters] = useState<TrailSearchFilters>({});
  // The filters the map actually searches with. Typing in "Trail name" updates
  // `trailFilters` immediately so the input stays responsive, but the request is only
  // re-issued once these have settled — otherwise every keystroke fires its own
  // /api/trails call against an endpoint rate-limited to 60 requests per minute.
  const [appliedTrailFilters, setAppliedTrailFilters] = useState<TrailSearchFilters>({});
  // How the last trail search went, so "Find trails" can say what happened instead of
  // leaving the user staring at an unchanged map with no explanation.
  const [trailSearchStatus, setTrailSearchStatus] = useState<{
    loading: boolean;
    matchCount: number | null;
  }>({ loading: false, matchCount: null });
  const [trailSourceUrl, setTrailSourceUrl] = useState("");
  const [trailLicense, setTrailLicense] = useState("CC-BY-4.0");
  const [trailSaving, setTrailSaving] = useState(false);
  const mapCaptureRef = useRef<(() => Promise<string | null>) | null>(null);
  const plannedStops = waypoints.map(({ latitude, longitude }) => ({ latitude, longitude }));
  const startingStop = plannedStops[0];
  const routeStops = loopRouteEnabled && plannedStops.length >= 2 && startingStop
    ? [...plannedStops, startingStop]
    : plannedStops;
  const routeStopsKey = routeStops
    .map(({ latitude, longitude }) => `${latitude.toFixed(6)},${longitude.toFixed(6)}`)
    .join(";");
  const selectedTrailIds = selectedTrails.map((trail) => trail.id);
  const selectedTrailIdsKey = selectedTrailIds.join(",");
  const routePreferencesKey = `${roadPreference}:${selectedTrailIdsKey}`;
  // Memoized so the weather fetch effect and WeatherSection share one computation.
  const plannedWeatherPointsList = useMemo(
    () => plannedWeatherPoints(route, waypoints, weatherDate, weatherTime),
    [route, waypoints, weatherDate, weatherTime]
  );
  // The fetch effect keys on these coordinates instead of the points array: editing
  // a waypoint's label or notes must not re-trigger forecast lookups. Labels are
  // display-only (route mode uses fixed Start/Midpoint/Finish labels), so they are
  // deliberately excluded from the key.
  const plannedWeatherPointsKey = useMemo(
    () => plannedWeatherPointsList
      .map((point) => `${point.latitude},${point.longitude}:${point.date}:${point.time}`)
      .join("|"),
    [plannedWeatherPointsList]
  );
  // Typing settles before the search runs: the input stays responsive because it is bound
  // to `trailFilters`, while the request waits for a pause in editing. Without this, each
  // character of a trail name fires its own /api/trails call — an endpoint rate-limited to
  // 60 requests per minute — and the map flickers through half-typed queries.
  useEffect(() => {
    const timer = window.setTimeout(
      () => setAppliedTrailFilters(trailFilters),
      TRAIL_FILTER_DEBOUNCE_MS
    );
    return () => window.clearTimeout(timer);
  }, [trailFilters]);

  // Keyed on the settled filters rather than read through a ref: TrailMap re-runs its search
  // when this identity changes, which is what makes a filter edit reach the map at all.
  const loadTrails = useCallback(
    (bounds: [number, number, number, number], signal?: AbortSignal) =>
      api.getTrails(bounds, appliedTrailFilters, signal),
    [appliedTrailFilters]
  );

  // The map reports how its last trail search went; the count is what tells the user whether
  // their filters matched anything or the area simply has no trail data.
  const reportTrailSearch = useCallback((result: { loading: boolean; matchCount: number | null }) => {
    setTrailSearchStatus(result);
  }, []);

  // Collapse/expand persists immediately so a reload restores whatever arrangement the user
  // settled on. The width is only written once it has been clamped into the range the
  // stylesheet enforces — a stored value outside that range could never take effect anyway,
  // and saving it would just be misleading.
  const persistPanelLayout = useCallback((layout: PanelLayout) => {
    setPanelCollapsed(layout.collapsed);
    setPanelWidthPx(layout.widthPx);
    savePanelLayout({ collapsed: layout.collapsed, widthPx: clampPanelWidth(layout.widthPx) });
  }, []);

  // Drag-resize for the panel. Pointer events cover mouse, pen, and touch uniformly; the
  // listener is only attached while a drag is actually in progress so ordinary clicks on
  // the handle are not swallowed. The map refits itself through its own ResizeObserver, so
  // nothing here needs to tell it about the change. Keyboard resizing steps in fixed
  // increments through the same persistence path, so both routes store an identical layout.
  const panelResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  useEffect(() => {
    if (!panelResizing) return;
    const handleMove = (event: PointerEvent) => {
      const drag = panelResizeRef.current;
      if (!drag) return;
      const width = Math.min(
        Math.max(drag.startWidth + event.clientX - drag.startX, PANEL_MIN_WIDTH_PX),
        PANEL_MAX_WIDTH_PX
      );
      setPanelWidthPx(width);
    };
    const handleUp = () => {
      panelResizeRef.current = null;
      setPanelResizing(false);
      document.body.classList.remove("panel-resizing");
      // Persist the settled width once, at the end of the drag, not on every move. The
      // functional read avoids depending on the effect's own `panelWidthPx`, which would
      // otherwise re-attach the listeners on every pointermove.
      setPanelWidthPx((settled) => {
        savePanelLayout({ collapsed: panelCollapsed, widthPx: clampPanelWidth(settled) });
        return settled;
      });
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [panelResizing, panelCollapsed]);

  const startPanelResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // The measured width is the panel's own rendered width, not the workspace's: the
    // workspace spans both columns.
    const panel = workspaceRef.current?.querySelector<HTMLElement>(".planner-panel");
    panelResizeRef.current = { startX: event.clientX, startWidth: panel?.getBoundingClientRect().width ?? DEFAULT_PANEL_WIDTH_PX };
    setPanelResizing(true);
    document.body.classList.add("panel-resizing");
    event.preventDefault();
  };

  // The planner's saveable state, as a comparable string. Dirty tracking compares this
  // against the last saved/loaded snapshot instead of setting flags at each of the many
  // mutation sites, so it cannot drift out of sync when a new field is added. Labels and
  // notes are included because they persist with the plan; route geometry is excluded
  // because it is regenerated from stops and trails rather than edited directly.
  const buildPlanSnapshot = useCallback((
    state: {
      name: string;
      isPublic: boolean;
      activePlanId: string | null;
      loopRouteEnabled: boolean;
      selectedTrails: TrailSelection[];
      waypoints: WaypointInput[];
    }
  ) => JSON.stringify({
    name: state.name,
    isPublic: state.isPublic,
    activePlanId: state.activePlanId,
    loopRouteEnabled: state.loopRouteEnabled,
    trailIds: state.selectedTrails.map((trail) => trail.id),
    waypoints: state.waypoints.map(({ label, notes }) => ({ label, notes }))
  }), []);

  const planSnapshot = useMemo(
    () => buildPlanSnapshot({
      name: planName,
      isPublic,
      activePlanId,
      loopRouteEnabled,
      selectedTrails,
      waypoints
    }),
    [buildPlanSnapshot, planName, isPublic, activePlanId, loopRouteEnabled, selectedTrails, waypoints]
  );
  const [savedSnapshot, setSavedSnapshot] = useState(planSnapshot);
  const hasUnsavedChanges = planSnapshot !== savedSnapshot;

  // The dialog currently on screen, or null when none is open. Destructive and
  // discard-work actions route through this instead of window.confirm so the wording can
  // name what is at stake and the user cannot trigger it with a stray Enter.
  const [confirmRequest, setConfirmRequest] = useState<ConfirmDialogRequest | null>(null);

  // Record the pristine state after a load or save. Callers pass the values they just
  // committed rather than letting this read from state: those updates have not been
  // applied yet, so a closure-based snapshot would capture the pre-edit values and leave
  // the plan looking dirty immediately after saving or opening it.
  const markPlanSaved = useCallback((state: {
    name: string;
    isPublic: boolean;
    activePlanId: string | null;
    loopRouteEnabled: boolean;
    selectedTrails: TrailSelection[];
    waypoints: WaypointInput[];
  }) => {
    setSavedSnapshot(buildPlanSnapshot(state));
  }, [buildPlanSnapshot]);

  // Warn before a reload or tab close would discard unsaved edits. The handler is only
  // attached while there is something to lose, so normal navigation stays prompt-free.
  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chrome and other engines only show their generic message, but the assignment is
      // still required for the prompt to appear at all.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [hasUnsavedChanges]);

  const loadPlans = useCallback(async (offset = 0, append = false) => {
    setLastPlanLoad({ offset, append });
    try {
      const page = await api.getPlans(offset);
      setPlanPage((current) => append && offset > 0
        ? { plans: [...current.plans, ...page.plans], nextOffset: page.nextOffset }
        : page);
      // A successful load supersedes any earlier failure of the same list: leaving it in
      // place would keep a stale "Could not load plans" on screen after Retry succeeded.
      setPlanError(null);
      setApiUnavailable(false);
      setNotice("Ready to plan");
    } catch (cause) {
      // Only a failed list load means the API is unreachable. A failure raised by some other
      // action (a save, a delete) must not turn the topbar's connectivity dot red.
      if (!append && offset === 0) {
        setApiUnavailable(true);
      }
      setPlanError(sectionFailure("plans", cause, "Could not load plans."));
    }
  }, []);

  // Failures are cleared by the action that supersedes them rather than by a timer, so a
  // message cannot disappear while it is being read. Each section owns its own, which is
  // why a save failure no longer hides behind the logbook under an unrelated topbar label.
  const reportSectionError = useCallback((section: MessageSection, message: string) => {
    const failure: SectionMessage = { section, message };
    if (section === "plans") setPlanError(failure);
    else if (section === "map") setMapError(failure);
    else setTrailEditorError(failure);
  }, []);

  // Map and print failures arrive from callbacks that only have a string, so they are routed
  // to the section that raised them rather than piling into one global message.
  const reportMapError = useCallback((message: string) => {
    setMapError({ section: "map", message });
  }, []);

  const noticeExpired = useNoticeExpiry(notice);

  const loadMorePlans = useCallback(() => {
    if (planPage.nextOffset === null) return;
    void loadPlans(planPage.nextOffset, true);
  }, [loadPlans, planPage.nextOffset]);

  const registerMapCapture = useCallback((capture: (() => Promise<string | null>) | null) => {
    mapCaptureRef.current = capture;
  }, []);

  useEffect(() => {
    const clearPrintImage = () => setPrintMapImage(null);
    window.addEventListener("afterprint", clearPrintImage);
    return () => window.removeEventListener("afterprint", clearPrintImage);
  }, []);

  useEffect(() => {
    void loadPlans();
    const sharedPlanId = new URLSearchParams(window.location.search).get("plan");
    if (sharedPlanId) {
      void api.getPlan(sharedPlanId).then((plan) => {
        setActivePlanId(plan.id);
        setPlanName(plan.name);
        setIsPublic(plan.isPublic);
        setSelectedTrails(plan.selectedTrails);
        setRoute(plan.route);
        setLoopRouteEnabled(Boolean(plan.route?.isLoop));
        setRouteRequested(Boolean(plan.route));
        setRouteView("overview");
        setWaypoints(plan.waypoints);
        markPlanSaved({
          name: plan.name,
          isPublic: plan.isPublic,
          activePlanId: plan.id,
          loopRouteEnabled: Boolean(plan.route?.isLoop),
          selectedTrails: plan.selectedTrails,
          waypoints: plan.waypoints
        });
        setNotice("Shared plan loaded");
      }).catch((cause: unknown) => {
        reportSectionError("plans", errorMessage(cause, "Could not open shared plan."));
      });
    }
  }, [loadPlans]);

  useEffect(() => {
    let active = true;
    const refreshRoutingStatus = () => {
      void api.getStatus().then(({ routing }) => {
        if (active) setRoutingStatus(routing.status);
      }).catch(() => {
        if (active) setRoutingStatus("unavailable");
      });
    };
    refreshRoutingStatus();
    // A hidden tab has no user watching the routing status, so polling it there is pure
    // waste — each poll costs an API request and a live Valhalla round trip. Poll only
    // while visible, and refresh immediately when the tab becomes visible again so the
    // status is never stale on return.
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshRoutingStatus();
    }, 15_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refreshRoutingStatus();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (routeStops.length < 2) {
      setRouteError("");
      return;
    }
    if (!routeRequested) return;
    const controller = new AbortController();
    setRoute(null);
    setRouteError("");
    setRouteLoading(true);
    const timer = window.setTimeout(() => {
      void api.previewRoute(
        plannedStops,
        selectedTrailIds,
        roadPreference,
        loopRouteEnabled,
        controller.signal
      ).then((result) => {
        setRoute(result);
      }).catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setRouteError(cause instanceof Error ? cause.message : "Could not calculate a hiking route.");
        }
      }).finally(() => {
        if (!controller.signal.aborted) setRouteLoading(false);
      });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      setRouteLoading(false);
    };
  }, [routeRequested, routeRequestVersion, routeStopsKey, routePreferencesKey]);

  useEffect(() => {
    setElevationDistanceMeters(null);
  }, [route, routeView]);

  // Mirrors the memoized points so the fetch effect can read the current list
  // without depending on its identity (which changes on every waypoints edit).
  const plannedWeatherPointsRef = useRef(plannedWeatherPointsList);
  plannedWeatherPointsRef.current = plannedWeatherPointsList;

  useEffect(() => {
    if (plannedWeatherPointsList.length === 0 || !weatherDate || !weatherTime) {
      setWeatherReports([]);
      setWeatherError("");
      return;
    }
    const controller = new AbortController();
    setWeatherReports([]);
    setWeatherError("");
    const timer = window.setTimeout(() => {
      void Promise.all(plannedWeatherPointsRef.current.map(async (point) => ({
        label: point.label,
        report: await api.getWeather(
          { latitude: point.latitude, longitude: point.longitude },
          point.date,
          point.time,
          controller.signal
        )
      }))).then((reports) => {
          setWeatherReports(reports);
          setWeatherError("");
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) {
            setWeatherReports([]);
            setWeatherError(cause instanceof Error ? cause.message : "Weather is unavailable.");
          }
        });
    }, 400);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // plannedWeatherPointsKey captures every input the fetch depends on
    // (coordinates, dates, times); keying on the points array identity would
    // refetch on label/notes edits that do not move any forecast point.
  }, [plannedWeatherPointsKey, weatherDate, weatherTime]);

  const addWaypoint = useCallback((coordinate: Coordinate, label?: string) => {
    if (drawingTrail) return;
    const maximumWaypoints = loopRouteEnabled ? 24 : 25;
    if (waypoints.length >= maximumWaypoints) {
      // Reported against the map, where the click that hit the limit actually happened.
      reportSectionError(
        "map",
        `A route can include up to ${maximumWaypoints} waypoints${loopRouteEnabled ? " in loop mode" : ""}.`
      );
      return;
    }
    setMapError(null);
    setWaypoints((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        label: label?.trim() || `Waypoint ${current.length + 1}`,
        notes: null,
        ...coordinate
      }
    ]);
  }, [drawingTrail, loopRouteEnabled, reportSectionError, waypoints.length]);

  const addPlaceWaypoint = useCallback((place: PlaceSearchResult) => {
    addWaypoint({
      latitude: place.latitude,
      longitude: place.longitude
    }, place.name);
  }, [addWaypoint]);

  const moveWaypoint = useCallback((id: string, coordinate: Coordinate) => {
    setWaypoints((current) => current.map((waypoint) =>
      waypoint.id === id ? { ...waypoint, ...coordinate } : waypoint
    ));
  }, []);

  const toggleTrail = useCallback((trail: TrailSelection) => {
    setSelectedTrails((current) => current.some((selected) => selected.id === trail.id)
      ? current.filter((selected) => selected.id !== trail.id)
      : [...current, trail]);
  }, []);

  const addTrailPoint = useCallback((coordinate: Coordinate) => {
    setDraftTrailCoordinates((current) => [...current, coordinate]);
  }, []);

  // Right-click on the map while drawing removes the last point; this is the state half of
  // that gesture (the map side suppresses the context menu and calls this).
  const undoTrailPoint = useCallback(() => {
    setDraftTrailCoordinates((current) => current.slice(0, -1));
  }, []);

  const updateWaypoint = (id: string, patch: Partial<WaypointInput>) => {
    setWaypoints((current) => current.map((waypoint) =>
      waypoint.id === id ? { ...waypoint, ...patch } : waypoint
    ));
  };

  // Opening a saved plan overwrites the current one's name, trails, route, and waypoints,
  // so — like starting a new plan — it only proceeds through the dialog once the user has
  // confirmed discarding unsaved edits. A clean plan needs no confirmation.
  const requestOpenPlan = (id: string) => {
    if (!hasUnsavedChanges) {
      void loadPlan(id);
      return;
    }
    setConfirmRequest({
      title: "Discard unsaved changes?",
      message: "Opening another plan discards the edits you have not saved to this one.",
      confirmLabel: "Discard and open plan",
      // Not flagged destructive: the dialog's own wording says what is lost, and keeping
      // initial focus on Cancel means a stray Enter cannot throw the edits away.
      onConfirm: () => void loadPlan(id)
    });
  };

  const loadPlan = async (id: string) => {
    setPlanError(null);
    try {
      const plan = await api.getPlan(id);
      setActivePlanId(plan.id);
      setPlanName(plan.name);
      setIsPublic(plan.isPublic);
      setSelectedTrails(plan.selectedTrails);
      setRoute(plan.route);
      setLoopRouteEnabled(Boolean(plan.route?.isLoop));
      setRouteRequested(Boolean(plan.route));
      setRouteView("overview");
      setWaypoints(plan.waypoints);
      markPlanSaved({
        name: plan.name,
        isPublic: plan.isPublic,
        activePlanId: plan.id,
        loopRouteEnabled: Boolean(plan.route?.isLoop),
        selectedTrails: plan.selectedTrails,
        waypoints: plan.waypoints
      });
      setNotice("Plan loaded");
    } catch (cause) {
      reportSectionError("plans", errorMessage(cause, "Could not open plan."));
    }
  };

  const changeUnitSystem = (value: string) => {
    if (value !== "metric" && value !== "imperial") return;
    setUnitSystem(value);
    saveUnitSystem(value);
  };

  const changeRoadPreference = (value: string) => {
    if (!isRouteRoadPreference(value)) return;
    setRoadPreference(value);
    saveRoadPreference(value);
  };

  const printRoute = async () => {
    setMapError(null);
    try {
      const image = await mapCaptureRef.current?.();
      if (!image) {
        // The capture callback already reported why it failed; only fill in a message when
        // it did not, so the specific reason is not overwritten by a generic one.
        setMapError((current) => current ?? {
          section: "map",
          message: "The map is not ready to print yet. Wait for it to finish loading and try again."
        });
        return;
      }
      setPrintMapImage(image);
    } catch {
      reportSectionError("map", "The route map could not be prepared for printing. Try again.");
    }
  };

  const savePlan = async () => {
    setPlanError(null);
    try {
      const plan = {
        name: planName,
        isPublic,
        trailIds: selectedTrails.map((trail) => trail.id),
        route,
        waypoints
      };
      let savedPlanId = activePlanId;
      if (activePlanId) {
        await api.updatePlan(activePlanId, plan);
      } else {
        const result = await api.createPlan(plan);
        setActivePlanId(result.id);
        savedPlanId = result.id;
      }
      await loadPlans();
      markPlanSaved({
        name: planName,
        isPublic,
        activePlanId: savedPlanId,
        loopRouteEnabled,
        selectedTrails,
        waypoints
      });
      setNotice("Plan saved");
    } catch (cause) {
      reportSectionError("plans", errorMessage(cause, "Could not save plan."));
    }
  };

  const copyShareLink = async () => {
    if (!activePlanId) return;
    const url = new URL(window.location.href);
    url.searchParams.set("plan", activePlanId);
    try {
      await navigator.clipboard.writeText(url.toString());
      setNotice("Share link copied");
      setPlanError(null);
    } catch {
      reportSectionError("plans", "Could not access the clipboard. Copy the plan URL from your browser instead.");
    }
  };

  const deletePlan = async (id: string) => {
    const plan = plans.find((candidate) => candidate.id === id);
    setConfirmRequest({
      title: "Delete this plan?",
      message: `"${plan?.name ?? "This plan"}" will be permanently deleted. This cannot be undone.`,
      confirmLabel: "Delete plan",
      destructive: true,
      onConfirm: () => void removePlan(id)
    });
  };

  const removePlan = async (id: string) => {
    setPlanError(null);
    try {
      await api.deletePlan(id);
      if (activePlanId === id) startNewPlan();
      setPlanPage((current) => ({
        plans: current.plans.filter((candidate) => candidate.id !== id),
        nextOffset: current.nextOffset
      }));
      setNotice("Plan deleted");
    } catch (cause) {
      reportSectionError("plans", errorMessage(cause, "Could not delete plan."));
    }
  };

  const rotateOwnerToken = async () => {
    setConfirmRequest({
      title: "Rotate your access token?",
      message: "Your saved plans move to a new token, and any other device using the old one will need to migrate or start over.",
      confirmLabel: "Rotate token",
      onConfirm: () => void performTokenRotation()
    });
  };

  const performTokenRotation = async () => {
    setPlanError(null);
    try {
      await api.rotateOwnerToken();
      setNotice("Access token rotated");
    } catch (cause) {
      reportSectionError("plans", errorMessage(cause, "Could not rotate the access token."));
    }
  };

  const revokeOwnerToken = async () => {
    setConfirmRequest({
      title: "Revoke your access token?",
      message: "All plans owned by this token are deleted and the token can never be used again. This cannot be undone.",
      confirmLabel: "Revoke token",
      destructive: true,
      onConfirm: () => void performTokenRevocation()
    });
  };

  const performTokenRevocation = async () => {
    setPlanError(null);
    try {
      await api.revokeOwnerToken();
      startNewPlan();
      setPlanPage({ plans: [], nextOffset: null });
      setNotice("Access token revoked");
    } catch (cause) {
      reportSectionError("plans", errorMessage(cause, "Could not revoke the access token."));
    }
  };

  // Starting a new plan throws away whatever edits the current one has not saved, so it
  // only proceeds through the dialog once the user has confirmed. A clean plan needs no
  // confirmation because there is nothing to lose.
  const requestNewPlan = () => {
    if (!hasUnsavedChanges) {
      startNewPlan();
      return;
    }
    setConfirmRequest({
      title: "Discard unsaved changes?",
      message: "Starting a new plan discards the edits you have not saved to this one.",
      confirmLabel: "Discard and start new",
      // Not flagged destructive: the dialog's own wording says what is lost, and keeping
      // initial focus on Cancel means a stray Enter cannot throw the edits away.
      onConfirm: startNewPlan
    });
  };

  const startNewPlan = () => {
    setActivePlanId(null);
    setPlanName("Untitled hike");
    setIsPublic(false);
    setLoopRouteEnabled(false);
    setSelectedTrails([]);
    setRoute(null);
    setRouteRequested(false);
    setRouteView("overview");
    setWaypoints([]);
    // Starting fresh discards the plan being abandoned, including any failure it raised.
    setPlanError(null);
    // A blank plan is the clean baseline, so starting fresh clears the dirty flag even
    // when it was raised by edits to the plan being discarded.
    markPlanSaved({
      name: "Untitled hike",
      isPublic: false,
      activePlanId: null,
      loopRouteEnabled: false,
      selectedTrails: [],
      waypoints: []
    });
  };

  const moveWaypointOrder = (index: number, offset: -1 | 1) => {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= waypoints.length) return;
    setWaypoints((current) => {
      const next = [...current];
      [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
      return next;
    });
  };

  const saveTrail = async () => {
    if (draftTrailCoordinates.length < 2) {
      reportSectionError("trail-editor", "Add at least two points to draw a trail.");
      return;
    }
    if (trailEditorToken.length < 32) {
      reportSectionError("trail-editor", "Enter the trail editor token configured on the API server.");
      return;
    }
    setTrailSaving(true);
    setTrailEditorError(null);
    const trail: TrailInput = {
      name: trailName,
      description: trailDescription.trim() || null,
      difficulty: trailDifficulty,
      surface: trailSurface.trim() || null,
      access: trailAccess,
      accessNotice: trailAccessNotice.trim() || null,
      sourceUrl: trailSourceUrl.trim() || null,
      sourceLicense: trailLicense,
      coordinates: draftTrailCoordinates.map(({ longitude, latitude }) => [longitude, latitude])
    };
    try {
      await api.createTrail(trail, trailEditorToken);
      setTrailRevision((revision) => revision + 1);
      setDraftTrailCoordinates([]);
      setDrawingTrail(false);
      setTrailName("");
      setTrailDescription("");
      setTrailSurface("");
      setTrailAccessNotice("");
      setTrailSourceUrl("");
      setNotice("Trail saved");
    } catch (cause) {
      reportSectionError("trail-editor", errorMessage(cause, "Could not save trail."));
    } finally {
      setTrailSaving(false);
    }
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="OpenHike home">
          <img className="brand-mark" src="/favicon.svg" alt="" />
          <span>Open<span>Hike</span></span>
        </a>
        <div className="topbar-meta">
          {/* The visible line and the live region are separate nodes: the line is replaced
              wholesale as notices come and go, while the region only has its text set. */}
          <StatusLine notice={noticeExpired ? null : notice} apiUnavailable={apiUnavailable} />
          <span className={`router-status router-status-${routingStatus}`} role="status">
            Routing: {routingStatus.replace("_", " ")}
          </span>
        </div>
      </header>

      <div
        ref={workspaceRef}
        className={`workspace${panelCollapsed ? " workspace-collapsed" : ""}`}
        style={{
          ...(panelWidthPx !== null && !panelCollapsed ? { gridTemplateColumns: `${panelWidthPx}px minmax(0, 1fr)` } : {}),
          // The collapse button and resize handle anchor to this variable so they track
          // the panel's edge wherever it is dragged.
          "--panel-width": `${panelWidthPx ?? DEFAULT_PANEL_WIDTH_PX}px`
        } as CSSProperties}
      >
        {/* The drag handle lives in the workspace itself, not inside the aside: when the
            panel collapses to zero width its children would be clipped away with it, and
            the handle is exactly what a user needs to bring the panel back. */}
        <div
          className="panel-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize planner panel"
          // The separator behaves like a slider: keyboard resizing steps the width, so the
          // value range and current position are announced to assistive technology too.
          // Without these, arrow-key users get no feedback about the resulting width.
          aria-valuemin={PANEL_MIN_WIDTH_PX}
          aria-valuemax={PANEL_MAX_WIDTH_PX}
          aria-valuenow={panelWidthPx ?? DEFAULT_PANEL_WIDTH_PX}
          tabIndex={0}
          onPointerDown={startPanelResize}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const step = event.key === "ArrowRight" ? 20 : -20;
            const current = workspaceRef.current?.querySelector<HTMLElement>(".planner-panel");
            const startWidth = current?.getBoundingClientRect().width ?? panelWidthPx ?? DEFAULT_PANEL_WIDTH_PX;
            persistPanelLayout({ collapsed: false, widthPx: startWidth + step });
          }}
        />
        {/* Collapse is a layout affordance, not plan content: it hides the panel without
            touching anything saveable. The button lives in the workspace rather than inside
            the aside so it stays on screen — and clickable — when the panel collapses to
            zero width. */}
        <button
          type="button"
          className="panel-collapse-button"
          aria-expanded={!panelCollapsed}
          aria-controls="planner-panel-content"
          onClick={() => persistPanelLayout({ collapsed: !panelCollapsed, widthPx: panelWidthPx })}
          title={panelCollapsed ? "Show the planner panel" : "Hide the planner panel"}
        >
          <span aria-hidden="true">{panelCollapsed ? "»" : "«"}</span>
          <span className="sr-only">{panelCollapsed ? "Show planner panel" : "Hide planner panel"}</span>
        </button>
        <aside className="planner-panel">
          <div id="planner-panel-content" hidden={panelCollapsed}>
          <div className="panel-heading">
            <div>
              <p className="eyebrow">YOUR NEXT ADVENTURE</p>
              <h1>Plan a hike</h1>
            </div>
            <button
              className="icon-button"
              onClick={requestNewPlan}
              title="Start a new plan"
              aria-label="Start a new plan"
            >
              +
            </button>
          </div>

          <p className="intro">
            {drawingTrail
              ? "Trail-data mode: click the map to add visible trail points. Route planning is paused."
              : "Click the map to add a waypoint. Drag pins to adjust them."}
          </p>

          <label className="field-label" htmlFor="plan-name">Plan name</label>
          <input
            id="plan-name"
            className="text-input"
            maxLength={120}
            value={planName}
            onChange={(event) => setPlanName(event.target.value)}
          />
          <label className="field-label unit-setting" htmlFor="unit-system">Display units</label>
          <select
            id="unit-system"
            className="text-input"
            value={unitSystem}
            onChange={(event) => changeUnitSystem(event.target.value)}
          >
            <option value="imperial">US customary (°F, mi, ft)</option>
            <option value="metric">Metric (°C, km, m)</option>
          </select>

          <section className="trail-search-section" aria-labelledby="trail-search-heading">
            <div className="section-title">
              <h2 id="trail-search-heading">Find trails</h2>
              {/* A search in flight is reported here rather than only on the map: the panel
                  is where the filters live, so that is where the user looks for feedback. */}
              {trailSearchStatus.loading && (
                <span className="trail-search-status" role="status">Searching…</span>
              )}
            </div>
            <label className="field-label" htmlFor="trail-query">Trail name</label>
            <input
              id="trail-query"
              className="text-input"
              type="search"
              value={trailFilters.query ?? ""}
              maxLength={100}
              onChange={(event) => setTrailFilters((current) => ({
                ...current,
                query: event.target.value || undefined
              }))}
            />
            <div className="trail-filter-grid">
              <label>
                <span className="field-label">Difficulty</span>
                <select
                  className="text-input"
                  value={trailFilters.difficulty ?? ""}
                  onChange={(event) => setTrailFilters((current) => ({
                    ...current,
                    difficulty: event.target.value
                      ? event.target.value as NonNullable<TrailSearchFilters["difficulty"]>
                      : undefined
                  }))}
                >
                  <option value="">Any</option>
                  <option value="easy">Easy</option>
                  <option value="moderate">Moderate</option>
                  <option value="hard">Hard</option>
                  <option value="unknown">Unrated</option>
                </select>
              </label>
              <label>
                <span className="field-label">Access</span>
                <select
                  className="text-input"
                  value={trailFilters.access ?? ""}
                  onChange={(event) => setTrailFilters((current) => ({
                    ...current,
                    access: event.target.value
                      ? event.target.value as NonNullable<TrailSearchFilters["access"]>
                      : undefined
                  }))}
                >
                  <option value="">Any</option>
                  <option value="public">Public</option>
                  <option value="permit_required">Permit required</option>
                  <option value="private">Private</option>
                  <option value="unknown">Unknown</option>
                </select>
              </label>
            </div>
            <label className="field-label" htmlFor="trail-distance">Maximum trail length</label>
            <select
              id="trail-distance"
              className="text-input"
              value={trailFilters.maxDistanceMeters ?? ""}
              onChange={(event) => setTrailFilters((current) => ({
                ...current,
                maxDistanceMeters: event.target.value ? Number(event.target.value) : undefined
              }))}
            >
              <option value="">Any distance</option>
              {[5000, 10000, 25000, 50000].map((meters) => (
                <option key={meters} value={meters}>{formatDistance(meters, unitSystem)}</option>
              ))}
            </select>
            {/* A finished search with nothing to show needs a reason: an unchanged map is
                otherwise indistinguishable from a broken one. Only once a search has
                completed, so the empty state never flashes while results are still coming. */}
            {!trailSearchStatus.loading && trailSearchStatus.matchCount === 0 && (
              <p className="trail-search-empty" role="status">
                No trails match these filters in the visible map area. Pan to a different area,
                or widen the filters.
              </p>
            )}
            <p className="muted-copy">Filters apply to trails in the visible map area.</p>
          </section>

          <section className="waypoint-section">
            <div className="section-title">
              <h2>Waypoints</h2>
              <span className="count-pill">{waypoints.length}</span>
            </div>
            {waypoints.length === 0 ? (
              <div className="empty-waypoints">
                <span className="empty-icon">⌖</span>
                <p>Click the map to place your first pin.</p>
              </div>
            ) : (
              <ol className="waypoint-list">
                {waypoints.map((waypoint, index) => (
                  <li className="waypoint-row" key={waypoint.id}>
                    <span className="waypoint-number">{index + 1}</span>
                    <div className="waypoint-fields">
                      <input
                        aria-label={`Waypoint ${index + 1} name`}
                        value={waypoint.label}
                        maxLength={120}
                        disabled={drawingTrail}
                        onChange={(event) => updateWaypoint(waypoint.id, { label: event.target.value })}
                      />
                      <span>{formatCoordinate(waypoint.latitude, waypoint.longitude)}</span>
                    </div>
                    <div className="waypoint-actions">
                      <button onClick={() => moveWaypointOrder(index, -1)} disabled={drawingTrail || index === 0} aria-label="Move waypoint up">↑</button>
                      <button onClick={() => moveWaypointOrder(index, 1)} disabled={drawingTrail || index === waypoints.length - 1} aria-label="Move waypoint down">↓</button>
                      <button onClick={() => setWaypoints((current) => current.filter((item) => item.id !== waypoint.id))} disabled={drawingTrail} aria-label="Remove waypoint">×</button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="route-section">
            <div className="section-title">
              <h2>Hiking route</h2>
              {routeLoading && <span className="route-loading-label">Calculating route…</span>}
            </div>
            <label className="loop-route-option">
              <input
                type="checkbox"
                checked={loopRouteEnabled}
                disabled={drawingTrail || (!loopRouteEnabled && waypoints.length > 24)}
                onChange={(event) => setLoopRouteEnabled(event.target.checked)}
              />
              <span>
                <strong>Return to the starting point</strong>
                <small>Route from your last waypoint back to the first using the selected road preference.</small>
              </span>
            </label>
            {(!routeRequested || routeError) && (
              <button
                className="secondary-button route-action"
                onClick={() => {
                  setRouteRequested(true);
                  setRouteError("");
                  setRouteRequestVersion((version) => version + 1);
                }}
                disabled={routeStops.length < 2 || routeStops.length > 25 || routeLoading || routingStatus !== "ready" || drawingTrail}
              >
                {routeError ? "Try again" : "Generate hiking route"}
              </button>
            )}
            {drawingTrail && <p className="muted-copy" role="status">Route planning is paused while you draw trail data.</p>}
            {loopRouteEnabled && waypoints.length > 24 && (
              <p className="error-inline" role="status">Loop routes support up to 24 planned waypoints.</p>
            )}
            {routeError && <p className="error-inline" role="alert">{routeError}</p>}
            {routingStatus === "starting" && (
              <p className="muted-copy" role="status">The routing service is building its map data. Route generation will be available when it is ready.</p>
            )}
            {routingStatus === "not_configured" && (
              <p className="muted-copy" role="status">Configure a routing provider and its map data before generating routes.</p>
            )}
            {routingStatus === "unavailable" && (
              <p className="error-inline" role="status">The routing service status could not be reached.</p>
            )}
            <p className="muted-copy">With self-hosted Valhalla, route coordinates stay on your server.</p>
            <label className="field-label route-preference-label" htmlFor="route-road-preference">
              Roads allowed
            </label>
            <select
              id="route-road-preference"
              className="text-input"
              value={roadPreference}
              disabled={drawingTrail}
              onChange={(event) => changeRoadPreference(event.target.value)}
            >
              <option value="paths">Trails and pedestrian paths only</option>
              <option value="local_roads">Also allow local roads (avoid highways)</option>
              <option value="highways">Allow highways</option>
            </select>
            <p className="muted-copy">
              Path mode uses mapped trails, tracks, and pedestrian paths only; if they do not connect, try local roads.
              Local-road mode excludes primary, trunk, and motorway classes. Filters use OpenStreetMap tags and cannot guarantee safe access.
            </p>
            {route && (
              <RouteOutputPanel
                route={route}
                waypoints={waypoints}
                unitSystem={unitSystem}
                routeView={routeView}
                routeLoading={routeLoading}
                onViewChange={setRouteView}
                onPrint={() => void printRoute()}
                onElevationDistanceChange={setElevationDistanceMeters}
              />
            )}
            {!route && !routeLoading && routeStops.length < 2 && (
              <p className="muted-copy">Add at least two waypoints to calculate a route.</p>
            )}
          </section>

          <section className="selected-trails-section">
            <div className="section-title">
              <h2>Selected trails</h2>
              <span className="count-pill">{selectedTrails.length}</span>
            </div>
            {selectedTrails.length === 0 ? (
              <p className="muted-copy">Click a trail line on the map to add it. Trail data appears here when available.</p>
            ) : (
              <ul className="selected-trail-list">
                {selectedTrails.map((trail) => (
                  <li key={trail.id}>
                    <span>
                      <strong>{trail.name}</strong>
                      <small>{formatDistance(trail.distanceMeters, unitSystem)} · {trail.difficulty ?? "unrated"} · {trail.access.replace("_", " ")}</small>
                      {trail.description && <small>{trail.description}</small>}
                      {(trail.access === "permit_required" || trail.access === "private") && (
                        <small className="access-warning">Confirm access requirements before hiking.</small>
                      )}
                      {trail.accessNotice && <small className="trail-access-notice">{trail.accessNotice}</small>}
                    </span>
                    <button onClick={() => toggleTrail(trail)} aria-label={`Remove ${trail.name}`}>×</button>
                  </li>
                ))}
              </ul>
            )}
            {selectedTrails.length > 0 && (
              <p className="muted-copy">Access notes may be incomplete or out of date; verify permits and closures with the official land manager.</p>
            )}
          </section>

          <WeatherSection
            plannedPointCount={plannedWeatherPointsList.length}
            weatherDate={weatherDate}
            weatherTime={weatherTime}
            weatherReports={weatherReports}
            weatherError={weatherError}
            unitSystem={unitSystem}
            onDateChange={setWeatherDate}
            onTimeChange={setWeatherTime}
          />

          <div className="visibility-row">
            <div>
              <strong>Share plan</strong>
              <span>{isPublic ? "Anyone with the link can view" : "Private to this browser"}</span>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={isPublic}
                onChange={(event) => setIsPublic(event.target.checked)}
                aria-label="Make plan public"
              />
              <span />
            </label>
          </div>

          <div className="save-row">
            <button
              className="primary-button"
              onClick={() => void savePlan()}
              disabled={!planName.trim() || routeLoading || drawingTrail}
            >
              Save plan
            </button>
            {/* Announced politely so screen readers hear the state change without it
                interrupting whatever the user is doing. */}
            <span className="save-state" role="status">
              {hasUnsavedChanges ? "Unsaved changes" : ""}
            </span>
          </div>
          {isPublic && activePlanId && (
            <button className="secondary-button" onClick={() => void copyShareLink()}>
              Copy public link
            </button>
          )}

          {/* The failure renders inside the section it belongs to, so it sits with the plan
              controls rather than below the logbook where a save error was out of sight. */}
          <SavedPlansSection
            planPage={planPage}
            onOpenPlan={requestOpenPlan}
            onDeletePlan={(id) => void deletePlan(id)}
            onLoadMore={loadMorePlans}
            feedback={
              <FeedbackMessages
                message={planError}
                onRetry={lastPlanLoad ? () => void loadPlans(lastPlanLoad.offset, lastPlanLoad.append) : undefined}
              />
            }
          />

          {/* Token management is account maintenance, not part of browsing saved plans: it
              lives in its own labelled section so the destructive actions are grouped and
              set apart from the plan list they affect. */}
          <section className="account-section" aria-labelledby="account-section-heading">
            <div className="section-title">
              <h2 id="account-section-heading">Account</h2>
            </div>
            <p className="muted-copy">Manage the access token that owns your saved plans.</p>
            <div className="saved-token-actions">
              <button className="secondary-button" onClick={() => void rotateOwnerToken()}>
                Rotate access token
              </button>
              <button className="danger-button" onClick={() => void revokeOwnerToken()}>
                Revoke token and delete plans
              </button>
            </div>
          </section>

          <HikeLogbook unitSystem={unitSystem} onNotice={setNotice} />

          <TrailEditorSection
            drawingTrail={drawingTrail}
            draftTrailCoordinates={draftTrailCoordinates}
            trailName={trailName}
            trailDescription={trailDescription}
            trailDifficulty={trailDifficulty}
            trailSurface={trailSurface}
            trailAccess={trailAccess}
            trailAccessNotice={trailAccessNotice}
            trailSourceUrl={trailSourceUrl}
            trailLicense={trailLicense}
            trailEditorToken={trailEditorToken}
            trailSaving={trailSaving}
            onStartDrawing={() => {
              setDraftTrailCoordinates([]);
              setDrawingTrail(true);
              setTrailEditorError(null);
            }}
            onCancelDrawing={() => {
              setDrawingTrail(false);
              setDraftTrailCoordinates([]);
              setTrailEditorError(null);
            }}
            onNameChange={setTrailName}
            onDescriptionChange={setTrailDescription}
            onDifficultyChange={setTrailDifficulty}
            onSurfaceChange={setTrailSurface}
            onAccessChange={setTrailAccess}
            onAccessNoticeChange={setTrailAccessNotice}
            onSourceUrlChange={setTrailSourceUrl}
            onLicenseChange={setTrailLicense}
            onEditorTokenChange={setTrailEditorToken}
            onSave={() => void saveTrail()}
          />
          {/* The trail editor's own failures, rendered inside it rather than in the panel's
              global pile. */}
          <FeedbackMessages message={trailEditorError} />

          <p className="muted-copy">Route and weather values are estimates. Check official land-manager notices and local forecasts before hiking.</p>
          </div>
        </aside>

        <section className="map-panel" aria-label="Map and trail browser">
          <div className="map-hint"><span className="hint-pin">{drawingTrail ? "•" : "+"}</span> {drawingTrail ? "Click to trace trail points" : "Click map to add a waypoint"}</div>
          <Suspense fallback={<div className="map-loading">Loading map…</div>}>
            <TrailMap
              unitSystem={unitSystem}
              waypoints={waypoints}
              selectedTrails={selectedTrails}
              route={route}
              elevationDistanceMeters={elevationDistanceMeters}
              drawingTrail={drawingTrail}
              draftTrailCoordinates={draftTrailCoordinates}
              trailRevision={trailRevision}
              loadTrails={loadTrails}
              onTrailSearchStatus={reportTrailSearch}
              onAddWaypoint={addWaypoint}
              onAddPlaceWaypoint={addPlaceWaypoint}
              onAddTrailPoint={addTrailPoint}
              onUndoTrailPoint={undoTrailPoint}
              onMoveWaypoint={moveWaypoint}
              onToggleTrail={toggleTrail}
              onMapError={reportMapError}
              onMapCaptureReady={registerMapCapture}
            />
          </Suspense>
          <div className="map-legend">
            <span className="trail-legend-line" /> Trails <span className="route-legend-line" /> Route
            {elevationDistanceMeters !== null && (
              <><span className="elevation-legend-marker" /> Profile point</>
            )}
          </div>
          {/* Map failures belong to the map: a trail that failed to load or a waypoint limit
              hit while clicking here is reported here, not in the planner panel. */}
          <FeedbackMessages message={mapError} onRetry={() => void loadPlans(0)} />
        </section>
      </div>
      {route && printMapImage && (
        <PrintRouteSheet
          route={route}
          waypoints={waypoints}
          weatherReports={weatherReports}
          planName={planName}
          loopRouteEnabled={loopRouteEnabled}
          unitSystem={unitSystem}
          printMapImage={printMapImage}
          onImageError={reportMapError}
        />
      )}
      <StatusAnnouncer notice={noticeExpired ? null : notice} apiUnavailable={apiUnavailable} />
      <ConfirmDialog request={confirmRequest} onClose={() => setConfirmRequest(null)} />
    </main>
  );
}