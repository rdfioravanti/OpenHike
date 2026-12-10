import { useEffect, useState, type ReactElement } from "react";

/** How long a transient confirmation stays on screen. Long enough to be read twice, short
 * enough that it is gone before the user has moved on to the next action. */
const NOTICE_TIMEOUT_MS = 6000;

export interface StatusFeedback {
  /** The most recent transient confirmation, or null when there is nothing to report. */
  notice: string | null;
  /** True while the API cannot be reached. Kept separate from `notice` so the dot and the
   * wording cannot disagree about whether the backend is up. */
  apiUnavailable: boolean;
}

/**
 * The topbar's single-line status readout.
 *
 * This is deliberately the only place transient confirmations appear, and it carries no
 * `role`: the live region lives in `StatusAnnouncer`. A node that changes its own role as
 * its content changes is not reliably re-announced, and this line also holds the routing
 * state, which has to stay visible at all times.
 */
export function StatusLine({ notice, apiUnavailable }: StatusFeedback): ReactElement {
  const label = apiUnavailable ? "API unavailable" : notice ?? "";
  return (
    <>
      <span className={`status-dot${apiUnavailable ? " status-dot-error" : ""}`} />
      {/* Always rendered, even when empty, so a notice appearing or fading cannot shift
          the height of the bar around it. */}
      <span className="status-text">{label}</span>
    </>
  );
}

/**
 * Announces status changes to assistive technology without moving them on screen.
 *
 * Separate from `StatusLine` because the visible line is replaced wholesale as notices come
 * and go, while this region only ever has its text set — which is what makes a screen reader
 * treat the change as an update rather than the arrival of a new element.
 */
export function StatusAnnouncer({ notice, apiUnavailable }: StatusFeedback): ReactElement {
  const label = apiUnavailable ? "API unavailable" : notice ?? "";
  return (
    <div className="sr-only" role="status" aria-live="polite">
      {label}
    </div>
  );
}

/**
 * Reports whether a notice has had its time on screen.
 *
 * The caller keeps owning the notice text; this only says when to stop showing it, so the
 * same message can be displayed again if the action is repeated. Failures are not subject to
 * any timeout — a message that disappears on a timer is one the user may never have seen.
 */
export function useNoticeExpiry(notice: string | null): boolean {
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (!notice) {
      setExpired(false);
      return;
    }
    // A new notice restarts the clock, so a rapid sequence of actions does not have its
    // last message cut short by the previous one's timer.
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), NOTICE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return expired;
}