import { Component, type ReactNode } from "react";
import { ActionDialog } from "../components/actions/ActionDialog";
import { useT } from "../i18n/locale";

export type SectionBoundaryArea =
  | "chat"
  | "transcript"
  | "workflow"
  | "sidebar"
  | "status"
  | "dialog"
  | "turn"
  | "preview"
  | "agent"
  | "inspector"
  | "history";

export interface SectionBoundaryProps {
  area: SectionBoundaryArea;
  /** Resets the caught error state whenever the displayed entity changes. */
  resetKey: string | number;
  /** Hidden sections must not leak visible fallback chrome into display:contents containers. */
  hidden?: boolean;
  /** Optional local recovery action (for example closing a broken overlay or returning to chat). */
  onEscape?: () => void;
  escapeLabel?: string;
  children: ReactNode;
}

/** Mounted only after a boundary catches a render error, keeping the healthy
 * hot path free of hooks, LocaleContext subscriptions, and translation lookups. */
function SectionBoundaryFallback({
  area,
  onRetry,
  onEscape,
  escapeLabel,
}: {
  area: SectionBoundaryArea;
  onRetry(): void;
  onEscape?: () => void;
  escapeLabel?: string;
}) {
  const { t } = useT();
  if (area === "dialog") {
    return (
      <ActionDialog
        title={t("This section could not be displayed.")}
        onClose={onEscape}
      >
        <button type="button" onClick={onRetry}>
          {t("Try again")}
        </button>
      </ActionDialog>
    );
  }
  const body = (
    <div className={`section-boundary section-boundary-${area}`} role="alert">
      <p className="section-boundary-message">
        {t("This section could not be displayed.")}
      </p>
      <div className="section-boundary-actions">
        <button type="button" onClick={onRetry}>
          {t("Try again")}
        </button>
        {onEscape && (
          <button type="button" onClick={onEscape}>
            {escapeLabel ?? t("Close")}
          </button>
        )}
      </div>
    </div>
  );
  if (area === "preview") {
    return <section className="file-preview-layer">{body}</section>;
  }
  return body;
}

/** Single-layer local fault boundary for high-risk regions so a single render
 * error never takes down the whole workbench or discards unsent drafts.
 * Returns children directly with zero extra DOM wrapper, hooks, or context
 * subscriptions while healthy. */
export class SectionBoundary extends Component<
  SectionBoundaryProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prevProps: SectionBoundaryProps) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  private retry = () => {
    this.setState({ failed: false });
  };

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.hidden) return null;
    return (
      <SectionBoundaryFallback
        area={this.props.area}
        onRetry={this.retry}
        onEscape={this.props.onEscape}
        escapeLabel={this.props.escapeLabel}
      />
    );
  }
}
