import { useEffect, useId, useRef, type ReactElement } from "react";

export interface ConfirmDialogRequest {
  title: string;
  message: string;
  /** Labels the button that carries out the action; required, so no caller can ship a
   * dialog whose only way forward is Cancel. */
  confirmLabel: string;
  /**
   * Renders the confirm button as destructive (red) and gives it initial focus. Reserve
   * this for actions where reaching the button quickly is the point; leaving it off keeps
   * focus on Cancel so a stray Enter cannot carry out the action.
   */
  destructive?: boolean;
  onConfirm: () => void;
}

interface ConfirmDialogProps {
  request: ConfirmDialogRequest | null;
  onClose: () => void;
}

// Focus is moved between these two rather than through the whole document, so Tab cycles
// inside the dialog instead of reaching the planner controls hidden behind it.
const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * A blocking confirmation dialog for actions that cannot be undone or that discard work.
 * Replaces window.confirm so the wording can carry detail (which plan, what is lost) and
 * so destructive actions are not one stray Enter away from happening.
 */
export function ConfirmDialog({ request, onClose }: ConfirmDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    if (!request) return;
    // Focus the destructive action only when it is genuinely the safer default to avoid:
    // for reversible actions the initial focus stays on Cancel. The lookup runs in a
    // frame because this effect fires while React is still committing the dialog into
    // the document, and focusing an element that is not yet attached is a no-op.
    const focusPreferredAction = () => {
      const preferred = request.destructive
        ? dialogRef.current?.querySelector<HTMLElement>("[data-confirm-action]")
        : undefined;
      (preferred ?? dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR))?.focus();
    };
    const frame = window.requestAnimationFrame(() => {
      focusPreferredAction();
      // Headless and some real browsers drop focus set inside a single animation frame,
      // so re-assert it on the next one. Focusing an already-focused element is a no-op.
      window.requestAnimationFrame(focusPreferredAction);
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? []
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      // Wrapping is manual because the dialog is not a native <dialog>, so the browser
      // does not contain focus on its own.
      if (event.shiftKey && (active === first || !dialogRef.current?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [request, onClose]);

  if (!request) return null;

  const confirm = () => {
    request.onConfirm();
    onClose();
  };

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      {/* role="alertdialog" because the dialog is asking permission for something that
          destroys data; aria-modal tells assistive technology the rest of the page is inert. */}
      <div
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        ref={dialogRef}
        // Stops a click inside the dialog from reaching the backdrop's dismiss handler.
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={titleId}>{request.title}</h2>
        <p id={descriptionId}>{request.message}</p>
        <div className="dialog-actions">
          <button className="secondary-button" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className={request.destructive ? "danger-button" : "primary-button"}
            type="button"
            data-confirm-action=""
            onClick={confirm}
          >
            {request.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}