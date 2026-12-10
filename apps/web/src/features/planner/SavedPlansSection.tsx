import type { ReactElement, ReactNode } from "react";
import type { PlanPage } from "@openhike/shared";

interface SavedPlansSectionProps {
  planPage: PlanPage;
  onOpenPlan: (id: string) => void;
  onDeletePlan: (id: string) => void;
  onLoadMore: () => void;
  /** Rendered inside the section so a failure appears with the controls that raised it. */
  feedback?: ReactNode;
}

export function SavedPlansSection({
  planPage,
  onOpenPlan,
  onDeletePlan,
  onLoadMore,
  feedback
}: SavedPlansSectionProps): ReactElement {
  const plans = planPage.plans;
  return (
    <section className="saved-section">
      <div className="section-title">
        <h2>Saved plans</h2>
        <span className="count-pill">{plans.length}</span>
      </div>
      {plans.length === 0 ? (
        <p className="muted-copy">Your saved hikes will show up here.</p>
      ) : (
        <ul className="saved-list">
          {plans.map((plan) => (
            <li key={plan.id}>
              <button className="saved-plan" onClick={() => onOpenPlan(plan.id)}>
                <span className="saved-plan-icon">↗</span>
                <span className="saved-plan-name">{plan.name}</span>
                {plan.isPublic && <span className="public-label">PUBLIC</span>}
              </button>
              <button
                className="saved-plan-delete"
                aria-label={`Delete ${plan.name}`}
                onClick={() => onDeletePlan(plan.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {planPage.nextOffset !== null && (
        <button className="secondary-button" onClick={onLoadMore}>
          Load more plans
        </button>
      )}
      {feedback}
    </section>
  );
}
