import type { ReactElement } from "react";
import { isRetryableFailure, type SectionMessage } from "./messages";

interface FeedbackMessagesProps {
  message: SectionMessage | null;
  /** Omitted for sections with no meaningful retry (the map refreshes itself on pan). */
  onRetry?: () => void;
}

/**
 * Renders one section's failure beside the controls that caused it.
 *
 * `role="alert"` because a failure needs interrupting: unlike the topbar's status line, it
 * is not something to hear about only if you happen to look. The message stays mounted
 * until it is dismissed or replaced, so it cannot vanish while the user is reading it.
 */
export function FeedbackMessages({ message, onRetry }: FeedbackMessagesProps): ReactElement | null {
  if (!message) return null;
  const retryable = isRetryableFailure(message.message);
  return (
    <div className="section-feedback">
      <p className="error-message" role="alert">{message.message}</p>
      {retryable && onRetry && (
        <button className="text-button section-feedback-retry" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}