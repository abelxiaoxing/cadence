import { useId, useState } from "react";
import { canonicalJson } from "../../../../src/service/contracts/core.ts";
import {
  deliveryOutcomes,
  isArchivedPlan,
  readableDelivery,
  readableWorkflowPlan,
  type WorkflowProposal,
} from "../../../../src/service/contracts/workflow.ts";
import { type MessageKey, useT } from "../../i18n/locale";
import { Markdown } from "../rich/Markdown";
import { RoleSummary } from "./WorkflowRoleModels";
import "./plan-proposal.css";

function revalidationChangedFields(
  prior: WorkflowProposal,
  current: WorkflowProposal,
): MessageKey[] {
  const changed: MessageKey[] = [];
  if (prior.cwd !== current.cwd) changed.push("Conversation folder");
  if (
    (prior.checkoutRoot ?? prior.cwd) !== (current.checkoutRoot ?? current.cwd)
  )
    changed.push("Checkout root");
  if (
    prior.delivery?.target?.checkoutRoot !==
      current.delivery?.target?.checkoutRoot ||
    prior.delivery?.policy !== current.delivery?.policy
  )
    changed.push("Delivery target");
  if (
    prior.delivery?.target?.branch !== current.delivery?.target?.branch ||
    prior.display?.branch !== current.display?.branch
  )
    changed.push("Branch");
  if (prior.display?.baseCommit !== current.display?.baseCommit)
    changed.push("Base commit");
  const hasDisplayModel =
    prior.display?.model !== undefined || current.display?.model !== undefined;
  if (
    hasDisplayModel
      ? prior.display?.model !== current.display?.model
      : canonicalJson(prior.model) !== canonicalJson(current.model)
  )
    changed.push("Model");
  if (
    canonicalJson(prior.roleModels ?? null) !==
    canonicalJson(current.roleModels ?? null)
  )
    changed.push("Workflow role models");
  if (prior.display?.runtime !== current.display?.runtime)
    changed.push("Runtime policy");
  if (
    canonicalJson(prior.continuation ?? null) !==
    canonicalJson(current.continuation ?? null)
  )
    changed.push("Retained continuation");
  return changed;
}

/** Technical evidence for one immutable binding. The comparison shows fields,
 * not another copy of the agreement or another set of actions. */
function ProposalContext({ proposal }: { proposal: WorkflowProposal }) {
  const { t } = useT();
  const { display } = proposal;
  return (
    <div className="plan-binding">
      {display?.runtime && <p>{display.runtime}</p>}
      <details>
        <summary>{t("Plan identity")}</summary>
        <pre>
          {JSON.stringify(
            {
              id: proposal.id,
              digest: proposal.digest,
              epoch: proposal.epoch,
              observation: proposal.observation,
              revalidatedFrom: proposal.revalidatedFrom,
              cwd: proposal.cwd,
              checkoutRoot: proposal.checkoutRoot,
              display: proposal.display,
              roleModels: proposal.roleModels,
              model: proposal.model,
              delivery: proposal.delivery,
              continuation: proposal.continuation,
            },
            null,
            2,
          )}
        </pre>
      </details>
    </div>
  );
}

/** Summarize only effects of an approvable agreement. */
function ApprovalScope({ proposal }: { proposal: WorkflowProposal }) {
  const { t } = useT();
  const { plan } = proposal;
  const local = plan.delivery === "local-merge";
  const target = local ? proposal.delivery?.target : undefined;
  if (isArchivedPlan(plan))
    return (
      <section className="plan-scope">
        <p>
          {t(
            "This saved agreement is read-only; its declared paths and commands are fixed.",
          )}
        </p>
        {local && !target && (
          <p>
            {t(
              "This plan requests local branch delivery but has no bound target.",
            )}
          </p>
        )}
      </section>
    );
  const checkout = local
    ? target?.checkoutRoot
    : (proposal.checkoutRoot ?? proposal.cwd);
  const branch = (local ? target?.branch : proposal.display?.branch)?.replace(
    /^refs\/heads\//,
    "",
  );
  return (
    <section className="plan-scope">
      <h4>{t("What approval allows")}</h4>
      {checkout && (
        <p title={target?.branch}>
          <strong>{t("Delivery target")}: </strong>
          <code>{checkout}</code>
          {branch && (
            <>
              {" "}
              · <code>{branch}</code>
            </>
          )}
        </p>
      )}
      <p>{t("Tools and checks run on the service host, not in a sandbox.")}</p>
      <ul>
        <li className={!local ? "plan-scope-elevated" : undefined}>
          {t(
            !local
              ? "Edit the working copy directly; keep edits on failure. No commit or merge."
              : target
                ? "Verify and land the candidate on the local target branch."
                : "This plan requests local branch delivery but has no bound target.",
          )}
        </li>
        {proposal.continuation && (
          <li className="plan-scope-elevated">
            {t(
              "Continues from retained worktree of run {id} ({count} preserved files): {files}.",
              {
                id: proposal.continuation.runId,
                count: proposal.continuation.files.length,
                files: proposal.continuation.files.join(", "),
              },
            )}
            <p>
              {t(
                "The source stays unchanged. Original terms and checks apply. Starting commit: {base}.",
                { base: proposal.continuation.base.slice(0, 12) },
              )}
            </p>
            {!!proposal.continuation.deleted.length && (
              <p>
                {t("Deletions: {files}.", {
                  files: proposal.continuation.deleted.join(", "),
                })}
              </p>
            )}
            {!!proposal.continuation.frozen.length && (
              <p>
                {t(
                  "Must fail again before restoring implementation. Frozen tests and fixtures: {files}.",
                  { files: proposal.continuation.frozen.join(", ") },
                )}
              </p>
            )}
            {!!proposal.continuation.frozen.length &&
              !proposal.continuation.amendment && (
                <p>{t("Restore frozen inputs unchanged.")}</p>
              )}
            {proposal.continuation.amendment && (
              <>
                <strong>
                  {t(
                    "Review the exact test changes before approving. A failing test alone does not prove equivalent coverage.",
                  )}
                </strong>
                <p>
                  {t("Reported defect: {reason}", {
                    reason: proposal.continuation.amendment.reason,
                  })}
                </p>
                <p>
                  {t("Reported evidence: {evidence}", {
                    evidence: proposal.continuation.amendment.evidence,
                  })}
                </p>
                <p>
                  {t("Why coverage is preserved: {reason}", {
                    reason: proposal.continuation.amendment.preservation,
                  })}
                </p>
                {proposal.continuation.amendment.changes.map((edit) => (
                  <pre
                    key={JSON.stringify([edit.path, edit.oldText])}
                  >{`${edit.path}\n- ${JSON.stringify(edit.oldText)}\n+ ${JSON.stringify(edit.newText)}`}</pre>
                ))}
              </>
            )}
          </li>
        )}
        <li>
          {t(
            "The Engineer may edit repository files for this agreement, including relevant documentation and project knowledge.",
          )}{" "}
          {t(
            "The service can request repairs, but cannot relax acceptance or waive a declared check.",
          )}
        </li>
        {!!plan.baselineChecks.length && (
          <li>
            {t("Before editing:")}{" "}
            <code>{plan.baselineChecks.map((c) => c.command).join(" · ")}</code>
          </li>
        )}
        {!!plan.runnerInputs?.length && (
          <li>
            {t("Fixed runner inputs:")}{" "}
            <code>{JSON.stringify(plan.runnerInputs)}</code>
          </li>
        )}
        {(plan.testFiles || plan.testFile) && (
          <li>
            {plan.testFiles ? t("Batch test argv:") : t("Test argv:")}{" "}
            <code>{JSON.stringify(plan.testFiles ?? plan.testFile)}</code>
          </li>
        )}
        <li
          className={
            plan.policy?.installs || plan.setup.length
              ? "plan-scope-elevated"
              : undefined
          }
        >
          {t(
            plan.policy?.installs
              ? "Dependency installation is authorized under this agreement."
              : plan.setup.length
                ? "Dependency installs are limited to the listed setup commands."
                : "No dependency installation.",
          )}{" "}
          {!!plan.links?.length && (
            <>
              {t(
                "Managed dependency links ({count}): {paths}; each selected worktree gets a private dependency copy, unlinked after identity verification.",
                {
                  count: plan.links.length,
                  paths: plan.links
                    .map((link) => {
                      if (!local || !link.source) return link.path;
                      return t(
                        link.placement === "candidate"
                          ? "{path} (candidate only, from {source} in your checkout)"
                          : "{path} (candidate and child worktrees, from {source} in your checkout)",
                        { path: link.path, source: link.source ?? link.path },
                      );
                    })
                    .join(", "),
                },
              )}{" "}
            </>
          )}
          {t("No push, publication or deployment.")}
        </li>
        {local ? (
          (["candidate", "worktree"] as const).map((place) => {
            const commands = plan.setup.filter(
              (command) => command.placement === place,
            );
            return commands.length ? (
              <li key={place} className="plan-scope-elevated">
                {t(
                  place === "candidate"
                    ? "Setup once in the isolated candidate: {names}."
                    : "Setup in the isolated candidate and each child worktree: {names}.",
                  { names: commands.map((c) => c.name).join(", ") },
                )}
                {commands.map((c) => (
                  <pre key={c.name}>{c.command}</pre>
                ))}
              </li>
            ) : null;
          })
        ) : plan.setup.length ? (
          <li className="plan-scope-elevated">
            {t("The listed setup runs in your working copy.")}
            {plan.setup.map((c) => (
              <pre key={c.name}>
                {c.name}: {c.command}
              </pre>
            ))}
          </li>
        ) : null}
      </ul>
    </section>
  );
}

/** The plan awaiting approval: the conversation's one pending decision. */
export function PlanCard({
  proposal,
  designResult = false,
  canApprove,
  approvalHint,
  onApprove,
  onDiscuss,
  action = "approve",
  canValidate = false,
  validating = false,
  previous,
  onValidate,
}: {
  proposal: WorkflowProposal;
  designResult?: boolean;
  canApprove: boolean;
  action?: "restore" | "validate" | "approve" | "readonly";
  canValidate?: boolean;
  validating?: boolean;
  previous?: WorkflowProposal;
  onValidate?(): void;
  /** Why approval is unavailable for the displayed plan, if known. */
  approvalHint?: string;
  onApprove(): void;
  onDiscuss?(text?: string): void;
}) {
  const { t } = useT();
  const { plan } = proposal;
  const archived = isArchivedPlan(plan);
  const statusId = useId();
  const [technical, showTechnical] = useState(false);
  const outcomes =
    !archived && (!designResult || plan.outcomes?.length)
      ? deliveryOutcomes(plan)
      : undefined;
  if (archived || (designResult && !outcomes)) action = "readonly";
  const disabled =
    validating || (action === "approve" ? !canApprove : !canValidate);
  const prior =
    previous?.id === proposal.revalidatedFrom ? previous : undefined;
  const changedContextFields =
    prior && prior.observation !== proposal.observation
      ? revalidationChangedFields(prior, proposal)
      : [];
  const checkoutRoot = proposal.checkoutRoot ?? proposal.cwd;
  const status =
    action === "readonly"
      ? ((!archived ? approvalHint : undefined) ??
        t("This plan is read-only; implementation needs a new proposal."))
      : validating
        ? t("Validating plan…")
        : disabled
          ? (approvalHint ??
            t(
              action === "approve"
                ? "Plan approval is currently unavailable."
                : "Plan validation is currently unavailable.",
            ))
          : action === "restore"
            ? t("Restore execution before approval.")
            : action === "validate"
              ? t("Validation required before approval.")
              : proposal.revalidatedFrom
                ? t(
                    "The plan is unchanged; its execution context was revalidated. Confirm implementation below. Nothing was approved.",
                  )
                : t("Plan to confirm");
  return (
    <section
      className="workflow-plan"
      data-plan-proposal=""
      data-design-result={designResult || undefined}
      aria-label={t("Current implementation plan")}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229
        ) {
          event.stopPropagation();
          event.preventDefault();
          onDiscuss?.();
        }
      }}
    >
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard readers must be able to scroll the bounded body independently of the actions. */}
      <div className="plan-body" tabIndex={0}>
        <header>
          <p id={statusId} className="plan-status" role="status">
            {status}
          </p>
          <h3 tabIndex={-1}>
            <span className="sr-only">{t("Goal")}: </span>
            {plan.goal}
          </h3>
        </header>
        {outcomes && (
          <section>
            <h4>{t("Selected results and conditions")}</h4>
            <ul className="plan-outcomes">
              {outcomes.map(({ result, conditions, choices, kind }, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: ordered rows of one immutable agreement; text may repeat
                <li key={i}>
                  <strong>
                    O{i + 1} ·{" "}
                    {t(
                      kind === "command"
                        ? "Approved command"
                        : kind === "preserve"
                          ? "Preserve behavior"
                          : "New behavior",
                    )}{" "}
                    ·{" "}
                  </strong>
                  {result}
                  {onDiscuss && (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="ghost plan-outcome-discuss"
                        onClick={() =>
                          onDiscuss(t("Regarding O{index}: ", { index: i + 1 }))
                        }
                      >
                        {t("Discuss this")}
                      </button>
                    </>
                  )}
                  {choices?.length ? (
                    <ul>
                      {choices.map((choice, j) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: immutable ordered choices may repeat
                        <li key={j}>{choice}</li>
                      ))}
                    </ul>
                  ) : null}
                  {conditions.length > 0 && (
                    <ul>
                      {conditions.map((line, j) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: immutable ordered conditions may repeat
                        <li key={j}>{line}</li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        {plan.decisions.trim() && (
          <section>
            <h4>{t("Decisions and non-goals")}</h4>
            <Markdown
              text={plan.decisions}
              projectLinks
              turnCwd={proposal.checkoutRoot ?? proposal.cwd}
            />
          </section>
        )}
        {plan.assumptions?.trim() && (
          <section>
            <h4>{t("Assumptions confirmed by approval")}</h4>
            <Markdown
              text={plan.assumptions}
              projectLinks
              turnCwd={proposal.checkoutRoot ?? proposal.cwd}
            />
          </section>
        )}
        {proposal.cwd === checkoutRoot ? (
          <p className="plan-meta-line">
            {t("Conversation folder and checkout root:")}{" "}
            <code>{proposal.cwd}</code>
          </p>
        ) : (
          <>
            <p>
              {t("Conversation folder:")} <code>{proposal.cwd}</code>
            </p>
            <p>
              {t("Declared write paths use the checkout root:")}{" "}
              <code>{checkoutRoot}</code>
            </p>
          </>
        )}
        {proposal.display && (
          <>
            <p>{t("Model: {model}", { model: proposal.display.model })}</p>
            <RoleSummary
              archived={isArchivedPlan(proposal.plan)}
              roles={proposal.roleModels}
              inherited={proposal.display.model}
            />
            {(proposal.display.branch || proposal.display.baseCommit) && (
              <p>
                <code>
                  {[proposal.display.branch, proposal.display.baseCommit]
                    .filter(Boolean)
                    .join(" · ")}
                </code>
              </p>
            )}
            {proposal.revalidatedFrom && proposal.display.runtime && (
              <p>{proposal.display.runtime}</p>
            )}
          </>
        )}
        {!proposal.display && (
          <RoleSummary
            archived={archived}
            roles={proposal.roleModels}
            inherited={t("Not recorded")}
          />
        )}
        <ApprovalScope proposal={proposal} />

        {prior && prior.observation !== proposal.observation && (
          <div className="plan-revalidation-diff" role="status">
            <p>
              {t(
                "Repository or execution-environment evidence changed. Review the current context before confirming.",
              )}
            </p>
            {changedContextFields.length > 0 && (
              <p className="plan-revalidation-fields">
                {t("Changed context: {fields}", {
                  fields: changedContextFields.map((key) => t(key)).join(" · "),
                })}
              </p>
            )}
          </div>
        )}
        <details>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: native summary activation includes Enter and Space. */}
          <summary
            className="plan-technical"
            onClick={() => showTechnical(true)}
          >
            {t("Technical details")} · {t("Complete delivery agreement")}
          </summary>
          {technical && (
            <>
              <section>
                <h4>{t("Proposed changes")}</h4>
                <Markdown
                  text={plan.design}
                  projectLinks
                  turnCwd={proposal.checkoutRoot ?? proposal.cwd}
                />
              </section>

              <ProposalContext proposal={proposal} />
              {prior && (
                <details>
                  <summary>{t("Previous execution context")}</summary>
                  <ProposalContext proposal={prior} />
                </details>
              )}
              <pre>{readableWorkflowPlan(plan)}</pre>
              {proposal.delivery && (
                <pre>
                  {readableDelivery(
                    proposal.delivery,
                    proposal.continuation?.base,
                  )}
                </pre>
              )}
            </>
          )}
        </details>
      </div>
      <footer>
        {action !== "readonly" && (
          <>
            <button
              type="button"
              key={action}
              className="primary"
              aria-describedby={statusId}
              aria-busy={validating || undefined}
              disabled={disabled}
              onClick={(event) => {
                if (!disabled && !(event?.detail > 1))
                  return (action === "approve" ? onApprove : onValidate)?.();
              }}
              onKeyDown={(event) => {
                if (
                  event.repeat ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                )
                  event.preventDefault();
              }}
            >
              {t(
                validating
                  ? "Validating plan…"
                  : action === "restore"
                    ? "Restore execution and validate plan"
                    : action === "validate"
                      ? "Validate plan again"
                      : "Start implementation",
              )}
            </button>
            {action === "approve" && onValidate && !designResult && (
              <>
                {" "}
                <button
                  type="button"
                  disabled={validating || !canValidate}
                  title={
                    validating
                      ? status
                      : !canValidate
                        ? (approvalHint ??
                          t("Plan validation is currently unavailable."))
                        : undefined
                  }
                  onClick={onValidate}
                >
                  {t("Validate plan again")}
                </button>
              </>
            )}
            {action !== "approve" && (
              <p className="inspector-note">
                {t(
                  "Validation may start the execution service and apply this model choice; nothing is sent or implemented, and confirmation comes afterward.",
                )}
              </p>
            )}
          </>
        )}
        {onDiscuss && (
          <button
            type="button"
            title={t("Close plan and keep chatting (Esc)")}
            onClick={() => onDiscuss()}
          >
            {t("Continue discussion")} <kbd>Esc</kbd>
          </button>
        )}
      </footer>
    </section>
  );
}
