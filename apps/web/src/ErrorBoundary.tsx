import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Last-resort backstop for render errors.
 *
 * The preference modules already guard their storage access, and data-fetching effects
 * catch their own failures — but a throw anywhere else during render (a bad component,
 * an unexpected null) would otherwise unmount the whole tree and leave a blank page.
 * This catches it, shows what happened, and offers a reload, which recovers every
 * session-state loss short of unsaved edits.
 *
 * It must stay a class component: React has no hook for catching render errors.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Logged so the detail is available in the console even though the UI shows a
    // generic message.
    console.error("OpenHike hit an unexpected error:", error, info.componentStack);
  }

  private readonly reload = () => window.location.reload();

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="error-boundary">
        <div className="error-boundary-card" role="alert">
          <h1>Something went wrong</h1>
          <p>
            OpenHike hit an unexpected error and could not keep the page running.
            Reloading usually fixes it; any edits since the last save will be lost.
          </p>
          <p className="error-boundary-detail">{error.message}</p>
          <button className="primary-button" onClick={this.reload}>
            Reload OpenHike
          </button>
        </div>
      </main>
    );
  }
}