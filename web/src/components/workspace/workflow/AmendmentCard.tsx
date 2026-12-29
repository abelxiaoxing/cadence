/** Single-click transparent plan amendment confirmation card rendered when a
 * paused `cadence-epic/2` run has a staged `pendingDraft`. Reads the full
 * Owner-computed diff via pure readonly `workflow-amendment` (offline-safe)
 * and dispatches `workflow-amend-decision` directly without any secondary popup. */
import { useLayoutEffect, useRef, useState } from "react";
import {
  FiAlertTriangle,
  FiCheck,
  FiFileText,
  FiPlay,
  FiShield,
  FiX,
} from "react-icons/fi";
import {
  type AmendmentDecision,
  amendmentCheckSettings,
  currentAmendment,
  type WorkflowAmendmentView,
} from "../../../../../src/service/contracts/epic.ts";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { useWorkbench } from "../../../client/use-workbench";
import type { RunReader } from "../../../client/workflow-observation";
import { describeError, useT } from "../../../i18n/locale";
import { type CanRecoverWorkflow, decideAmendment } from "./workflow-helpers";

export interface AmendmentCardProps {
  run: WorkflowRun;
  reader?: RunReader;
  client?: Pick<ServiceClient, "workbenchCommand">;
  canAct?: CanRecoverWorkflow;
  onChanged?(): void;
}

const NOOP_READER: Pick<ServiceClient, "workbenchRead"> = {
  workbenchRead: async () => ({
    kind: "error",
    error: { code: "unavailable", effect: "none", recovery: "observe" },
  }),
};

export function AmendmentCard({
  run,
  reader,
  client,
  canAct,
  onChanged,
}: AmendmentCardProps) {
  const { t } = useT();
  const pointer = run.epic?.pendingDraft;
  // Retire both the read and its DOM controls on replacement, even if a
  // request or pointer gesture started on the previous draft is still pending.
  const identity = pointer
    ? `${run.id}:${pointer.baseRevision}:${pointer.draftDigest}:${run.epic?.controlRevision}`
    : "";
  const read = useWorkbench(
    reader ?? NOOP_READER,
    reader && pointer ? { kind: "workflow-amendment", id: run.id } : null,
    0,
    undefined,
    identity,
  );
  const view =
    !read.loading &&
    !read.error &&
    read.value?.kind === "workflow-amendment" &&
    read.value.runId === run.id
      ? read.value.amendment
      : undefined;
  const review = currentAmendment(run.epic, view);
  const [action, setAction] = useState<{
    view: WorkflowAmendmentView;
    busy?: AmendmentDecision;
    error?: string;
    resumeWarning?: string;
  }>();
  const result = action?.view === review ? action : undefined;
  const busyDecision = result?.busy;
  const unavailable = !review || !client || (canAct ? !canAct(run) : false);
  const disabled = unavailable || (!!result && !result.error);
  const active = useRef<typeof review>(undefined);
  useLayoutEffect(() => {
    if (!unavailable && (!result || result.error)) active.current = review;
    return () => {
      active.current = undefined;
    };
  }, [review, unavailable, result]);

  if (!pointer) return null;

  const diff = review?.diff;
  const details = review?.details;
  const milestones = new Map(details?.milestones.map((m) => [m.id, m]));
  const elevated = pointer.riskLevel === "elevated";
  const targetRevision = pointer.baseRevision + 1;
  const runDecision = async (decision: AmendmentDecision) => {
    if (!client || disabled || !review || active.current !== review) return;
    active.current = undefined;
    setAction({ view: review, busy: decision });
    const { error, receipt } = await decideAmendment(
      client,
      run,
      { draftDigest: review.pending.draftDigest, decision },
      canAct,
    );
    const resumeWarning =
      decision === "apply-and-resume" && receipt?.resumeStatus === "not-started"
        ? (receipt.resumeError ??
          t("Revision applied, but resume did not start."))
        : undefined;
    setAction((previous) =>
      previous?.view === review
        ? { view: review, error, resumeWarning }
        : previous,
    );
    if (error === "stale" || error === "conflict") read.refresh();
    if (!error || error === "stale" || error === "conflict") onChanged?.();
  };

  return (
    <section
      key={identity}
      className={`epic-amendment${elevated ? " epic-amendment-elevated" : ""}`}
      data-risk-level={elevated ? "elevated" : "standard"}
      aria-label={t("Pending plan amendment")}
    >
      <header className="epic-amendment-head">
        {elevated ? (
          <FiAlertTriangle className="epic-amendment-icon" aria-hidden="true" />
        ) : (
          <FiFileText className="epic-amendment-icon" aria-hidden="true" />
        )}
        <strong>{t("Pending plan amendment")}</strong>
        <span className="epic-amendment-rev">
          R{pointer.baseRevision} → R{targetRevision}
        </span>
        {elevated && (
          <span className="epic-amendment-risk-badge">
            <FiShield aria-hidden="true" />
            {t("Elevated permissions")}
          </span>
        )}
      </header>

      <p className="epic-amendment-summary">{pointer.summary}</p>

      {read.loading && <p role="status">{t("Reading amendment details…")}</p>}
      {!read.loading && !review && (
        <div role="alert" className="epic-error">
          {view?.diagnostic ??
            (read.error
              ? describeError(t, read.error)
              : t("Draft changed or details incomplete. Refresh to review."))}
          {reader && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                read.refresh();
                onChanged?.();
              }}
            >
              {t("Refresh")}
            </button>
          )}
        </div>
      )}

      {diff && details && (
        <div className="epic-amendment-details">
          <code className="epic-meta">{pointer.draftDigest}</code>
          {details.goal !== undefined && (
            <div className="epic-amendment-section">
              <h5>{t("Updated goal")}</h5>
              <div className="epic-amendment-value">{details.goal}</div>
            </div>
          )}
          {details.globalSpec !== undefined && (
            <div className="epic-amendment-section">
              <h5>{t("Updated global specification")}</h5>
              <div className="epic-amendment-value">
                {details.globalSpec || t("None")}
              </div>
            </div>
          )}
          {details.nonGoals !== undefined && (
            <div className="epic-amendment-section">
              <h5>{t("Updated non-goals")}</h5>
              <div className="epic-amendment-value">
                {details.nonGoals.map((item) => `- ${item}`).join("\n") ||
                  t("None")}
              </div>
            </div>
          )}
          {diff.milestoneChanges.length > 0 && (
            <div className="epic-amendment-section">
              <h5>{t("Milestone changes")}</h5>
              <ul className="epic-amendment-list">
                {diff.milestoneChanges.map((change) => (
                  <li
                    key={`${change.op}-${change.id}-${change.beforeIndex ?? ""}-${change.afterIndex ?? ""}`}
                    className={`epic-amendment-op op-${change.op}`}
                  >
                    <span className="epic-amendment-op-tag">
                      {change.op === "insert"
                        ? "+"
                        : change.op === "remove"
                          ? "−"
                          : change.op === "move"
                            ? "↕"
                            : "~"}
                    </span>
                    <code>{change.id}</code>
                    {change.title && <span>{change.title}</span>}
                    {change.op === "insert" &&
                      change.afterIndex !== undefined && (
                        <span className="epic-meta">
                          W{change.afterIndex + 1}
                        </span>
                      )}
                    {change.op === "remove" &&
                      change.beforeIndex !== undefined && (
                        <span className="epic-meta">
                          W{change.beforeIndex + 1}
                        </span>
                      )}
                    {(change.op === "insert" || change.op === "update") && (
                      <div className="epic-amendment-value">
                        <strong>{t("Acceptance")}:</strong>{" "}
                        {milestones.get(change.id)?.acceptance}
                        <br />
                        <strong>{t("Dependencies")}:</strong>{" "}
                        {milestones.get(change.id)?.dependsOn?.join(", ") ||
                          t("None")}
                      </div>
                    )}
                    {change.op === "move" &&
                    change.beforeIndex !== undefined &&
                    change.afterIndex !== undefined ? (
                      <span className="epic-meta">
                        W{change.beforeIndex + 1} → W{change.afterIndex + 1}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(details.checks.length > 0 || diff.checksRemoved.length > 0) && (
            <div className="epic-amendment-section epic-amendment-danger-box">
              <h5>{t("Command & check changes")}</h5>
              <ul className="epic-amendment-list">
                {details.checks.map((check, index) => (
                  <li key={check.name} className="epic-amendment-check">
                    <strong>
                      {index < diff.checksAdded.length ? "+" : "~"} {check.name}
                      :
                    </strong>
                    <code className="epic-amendment-value">
                      {check.command}
                    </code>
                    {t("Check settings (null = unset)")}
                    <code className="epic-amendment-value">
                      {amendmentCheckSettings(check)}
                    </code>
                  </li>
                ))}
                {diff.checksRemoved.map((name) => (
                  <li key={`rm-${name}`} className="epic-amendment-cmd-rm">
                    <strong>− {name}</strong>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {diff.installsChanged && (
            <p className="epic-amendment-permission-line">
              <strong>{t("Package installs")}:</strong>{" "}
              <code>
                {String(diff.installsChanged.from)} →{" "}
                {String(diff.installsChanged.to)}
              </code>
            </p>
          )}

          {Object.keys(diff.limitsDelta).length > 0 && (
            <div className="epic-amendment-section">
              <h5>{t("Limit changes")}</h5>
              <ul className="epic-amendment-list">
                {Object.entries(diff.limitsDelta).map(([key, delta]) => (
                  <li key={key}>
                    <code>{key}</code>:{" "}
                    <code>
                      {delta.from ?? "—"} → {delta.to ?? "—"}
                    </code>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {diff.invalidatesCurrentSeal && (
            <div className="epic-amendment-seal-warning">
              <FiAlertTriangle aria-hidden="true" />
              <span>
                {t(
                  "Current wave candidate will be discarded and replanned cleanly:",
                )}{" "}
                {diff.sealInvalidationReasons.join(" ")}
              </span>
            </div>
          )}

          {diff.riskReasons.length > 0 && (
            <div className="epic-amendment-risk-box">
              <h5>{t("Permission & risk impact")}</h5>
              <ul className="epic-amendment-list">
                {diff.riskReasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {client && (
        <div className="epic-amendment-actions">
          <button
            type="button"
            className="primary"
            disabled={disabled}
            data-amend-decision="apply-and-resume"
            onClick={() => runDecision("apply-and-resume")}
          >
            <FiPlay aria-hidden="true" />
            {busyDecision === "apply-and-resume"
              ? t("Applying…")
              : t("Apply & Resume")}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={disabled}
            data-amend-decision="apply"
            onClick={() => runDecision("apply")}
          >
            <FiCheck aria-hidden="true" />
            {busyDecision === "apply"
              ? t("Applying…")
              : t("Apply (stay paused)")}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={disabled}
            data-amend-decision="dismiss"
            onClick={() => runDecision("dismiss")}
          >
            <FiX aria-hidden="true" />
            {busyDecision === "dismiss" ? t("Dismissing…") : t("Dismiss")}
          </button>
        </div>
      )}

      {result?.resumeWarning && (
        <p role="status" className="epic-error">
          {result.resumeWarning}
        </p>
      )}
      {result?.error && (
        <p role="alert" className="epic-error">
          {describeError(t, result.error)}
        </p>
      )}
    </section>
  );
}
