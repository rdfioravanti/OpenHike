/**
 * The app's feedback vocabulary.
 *
 * Two kinds of message were previously mixed into one string and rendered in one place at
 * the bottom of the planner panel: a transient confirmation ("Plan saved") and a failure
 * that needs acting on ("Could not save plan."). They behaved identically, so a save
 * failure could scroll off-screen behind the logbook while the topbar still read "Ready to
 * plan", and any error looked the same wherever it came from.
 *
 * These helpers keep the two apart by type rather than by wording: `notice` is a transient
 * confirmation that fades on its own, `failure` is an actionable problem that stays until it
 * is dismissed or superseded. Each failure also carries the section it belongs to, so it is
 * rendered next to the controls that caused it instead of in a global pile.
 */

/** Sections that can own a failure. Adding one here and to `SectionMessage` is enough;
 * nothing else needs to know about it. */
export type MessageSection = "plans" | "map" | "trail-editor" | "logbook";

export interface SectionMessage {
  section: MessageSection;
  message: string;
}

/** Normalizes a thrown value into something a person can read. Every call site used to
 * repeat the same `instanceof Error ? .message : fallback` dance. */
export function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/** True when the failure describes something that has already happened and cannot be
 * retried — a waypoint limit or an invalid token. Those get no Retry button, because
 * re-running the same action would fail the same way; the fix is to change the input. */
export function isRetryableFailure(message: string): boolean {
  return !/^(A route can include|Add at least two points|Enter the trail editor token)/.test(message);
}

/** Turns a thrown value into a failure for a given section. */
export function sectionFailure(
  section: MessageSection,
  cause: unknown,
  fallback: string
): SectionMessage {
  return { section, message: errorMessage(cause, fallback) };
}