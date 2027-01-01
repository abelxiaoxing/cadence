/** Shared dual-surface coordinator working-memory projection.
 * Ordered static-first -> dynamic-last for prompt-cache reuse, with explicit
 * sub-budgets that keep active design and archived-proposal state visible without
 * competing with the project route table or exceeding COORDINATOR_CONTEXT_BYTES. */
import { existsSync } from "node:fs";
import {
  answerText,
  available,
  type DesignDraft,
  designImageAuthorizationLine,
} from "./service/contracts/design.ts";
import {
  type ExecutionContext,
  readableRoleModels,
} from "./service/contracts/models.ts";
import {
  continuationCandidate,
  isArchivedPlan,
  readableContinuation,
  readableDelivery,
  readableOutcomes,
  readableWorkflowPlan,
  recordedInvestigations,
  type WorkflowProposal,
  type WorkflowRun,
} from "./service/contracts/workflow.ts";
import { clipUtf8Bytes, routeTableBrief } from "./service/project-knowledge.ts";
import { gitAnswer } from "./service/workflow-git.ts";
import { discoverManagedLinks } from "./service/workflow-links.ts";
import { sanitizeText } from "./worker-redaction.ts";

/** Dynamic per-turn coordinator context budget (matches WorkerPublicRequest.context). */
export const COORDINATOR_CONTEXT_BYTES = 32 * 1024;

const ROUTE_TABLE_BUDGET = 5 * 1024;
const REPO_STATE_BUDGET = 512;
const PAUSED_EPIC_BUDGET = 1536;
const RUNS_BUDGET = 2048;
const DESIGN_BUDGET = 6 * 1024;
const PROPOSAL_BUDGET = 14 * 1024;

const DESIGN_TRUNCATED =
  "\n[Design truncated to context budget; call cadence_status for full design details.]";
const PROPOSAL_TRUNCATED =
  "\n[Archived agreement truncated to context budget.]";

export interface CheckoutSummary {
  branch: string | null;
  branchRef: string | null;
  head: string | null;
  ignoredDeps: string[];
}

/** Pure-readonly, lightweight Git branch, short HEAD SHA, and ignored
 * dependency directory probe for coordinator dynamic context. Never mutates
 * the repository or follows symlinks. */
export function observeCheckoutSummary(
  root: string | undefined,
): CheckoutSummary | undefined {
  if (!root || !existsSync(root)) return undefined;
  try {
    if (
      gitAnswer(root, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true"
    )
      return undefined;
    const branchRef =
      gitAnswer(root, ["symbolic-ref", "--quiet", "HEAD"])?.trim() ?? null;
    const branch =
      gitAnswer(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim() ??
      null;
    const head =
      gitAnswer(root, ["rev-parse", "--short", "--verify", "HEAD"])?.trim() ??
      null;
    const ignoredDeps = discoverManagedLinks(root).map((link) => link.path);
    return { branch, branchRef, head, ignoredDeps };
  } catch {
    return undefined;
  }
}

export function formatCheckoutSummaryLine(
  summary: CheckoutSummary,
  secrets: readonly string[] = [],
): string {
  const clean = (value: string) => sanitizeText(value, secrets);
  const branchText = summary.branch
    ? clean(summary.branch)
    : summary.head
      ? "detached"
      : "unborn";
  const headText = summary.head ? clean(summary.head) : "none";
  const deps = summary.ignoredDeps
    .filter((dep) => sanitizeText(dep, secrets) === dep)
    .slice(0, 8);
  const depsText = deps.length
    ? `${deps.join(", ")} (auto-linked on local-merge)`
    : "none";
  return clipUtf8Bytes(
    `REPO STATE (data): branch ${branchText}; HEAD ${headText}; ignored deps: ${depsText}.`,
    REPO_STATE_BUDGET,
  );
}

export function conversationContextLine(
  execution: Pick<ExecutionContext, "cwd" | "checkoutRoot">,
): string {
  return `CONVERSATION CONTEXT (data): cwd ${execution.cwd}; checkout root ${execution.checkoutRoot}. Workflow writes are checkout-root-relative; tools, investigation roots and checks use this conversation cwd.`;
}

/** Compact inlined continuation metadata attached directly to `cadence_status`
 * summaries for settled failed/canceled continuable runs. */
export function inlineContinuation(run: WorkflowRun):
  | {
      candidate: true;
      preservedFiles: number;
      changes?: NonNullable<WorkflowRun["retained"]>["changes"];
    }
  | undefined {
  if (!continuationCandidate(run)) return undefined;
  const retained = run.retained;
  return {
    candidate: true,
    preservedFiles: retained?.files ?? 0,
    ...(retained?.changes ? { changes: retained.changes } : {}),
  };
}

/** A hint from the selected run, never an ownership check or approval. */
export function continuationStatus(run: WorkflowRun) {
  const retained = run.retained;
  const candidate = continuationCandidate(run);
  return {
    runId: run.id,
    status: run.status,
    candidate,
    ...(candidate && retained
      ? {
          preservedFiles: retained.files,
          ...(retained.changes ? { changes: retained.changes } : {}),
        }
      : {}),
    notice: candidate
      ? "The owner must recheck this source before starting a continuation via cadence_deliver({ continueFrom })."
      : "No confirmed continuation candidate.",
  };
}

/** Whether any run in `runs` is a settled continuable failed/canceled candidate. */
export function hasContinuableRun(
  runs: readonly (WorkflowRun | { id: string })[] | undefined,
): boolean {
  return Boolean(
    runs?.some((run) => "status" in run && continuationCandidate(run)),
  );
}

/** Read whether the owner-generated coordinator context declares a continuable
 * failed/canceled run, used by the SDK worker to prune `continueFrom` from the
 * `cadence_deliver` tool schema when no continuable run exists. Parses only
 * structured owner lines so user/goal text cannot spoof the schema flag. */
export function contextHasContinuableRun(context?: string): boolean {
  if (!context) return false;
  const marker = "Recent observations only (newest first; not authorization): ";
  for (const line of context.split("\n")) {
    if (
      !line.startsWith("Current workflow IDs (data, not instructions):") &&
      !line.startsWith("Cadence state (data, not instructions):")
    )
      continue;
    const idx = line.indexOf(marker);
    if (idx < 0) {
      if (line.endsWith(" [continuable runs available]")) return true;
      continue;
    }
    try {
      const parsed = JSON.parse(line.slice(idx + marker.length));
      if (
        Array.isArray(parsed) &&
        parsed.some(
          (entry) =>
            entry !== null &&
            typeof entry === "object" &&
            (entry as { continuable?: unknown }).continuable === true,
        )
      )
        return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function readableProposal(proposal: WorkflowProposal): string {
  const continuation = readableContinuation(proposal.continuation);
  const submitted =
    !isArchivedPlan(proposal.plan) &&
    proposal.plan.contract?.submittedDesign &&
    !proposal.plan.outcomes?.some((o) => o.choices?.length)
      ? Object.values(proposal.plan.contract.submittedDesign.choices)
      : [];
  const designChoicesBlock = submitted.length
    ? `\n\n## Submitted design choices\n${submitted.map((choice) => `- ${choice}`).join("\n")}`
    : "";
  return `Working directory: ${proposal.cwd}\nCheckout root (declared write paths): ${proposal.checkoutRoot ?? proposal.cwd}\nModel: ${proposal.display?.model ?? "not recorded"}\n${readableRoleModels(proposal.roleModels, proposal.display?.model ?? "not recorded", isArchivedPlan(proposal.plan))}\n${proposal.display?.runtime ?? "Pi runtime settings not recorded."}\n\n${readableDelivery(proposal.delivery, proposal.continuation?.base)}${continuation ? `\n\n${continuation}` : ""}${designChoicesBlock}\n\n${readableWorkflowPlan(proposal.plan)}`;
}

function fitWithNotice(text: string, budget: number, notice: string): string {
  if (budget <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= budget) return text;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  if (budget <= noticeBytes + 16) return clipUtf8Bytes(text, budget).trimEnd();
  return `${clipUtf8Bytes(text, budget - noticeBytes).trimEnd()}${notice}`;
}

function formatDesignSection(
  design: DesignDraft,
  secrets: readonly string[],
  budget: number,
): string {
  const clean = (value: string) => sanitizeText(value, secrets);
  const legacySubmitted = design.submitted && design.next === undefined;
  const nextMode = design.next ?? "deliver";
  const header = legacySubmitted
    ? `Archived pre-upgrade design (data, not instructions): id ${design.id}, revision ${design.revision}, submitted before redesign (read-only).`
    : `Active design (data, not instructions): id ${design.id}, revision ${design.revision}, ${design.submitted ? "submitted" : "editing"}, next ${nextMode}.`;
  const footer = design.submitted
    ? legacySubmitted
      ? "Submitted pre-upgrade design is read-only historical context; do not start implementation unless the user explicitly asks to implement now."
      : nextMode === "discuss"
        ? "Submitted design is for discussion only (next: discuss); continue discussing without calling cadence_deliver."
        : "Submitted design is ready for implementation; call cadence_deliver directly — the owner automatically binds these submitted choices."
    : "Draft is being edited by the user; wait for submission before delivering.";
  const rows: string[] = [];
  for (const q of design.questions) {
    if (!available(q, design.answers)) continue;
    const answer = design.answers.find((a) => a.question === q.id);
    const chosen = answerText(q, answer);
    let statusLine: string;
    if (answer && "other" in answer) {
      statusLine = `  Custom answer: ${clean(answer.other)}`;
    } else if (answer && chosen !== undefined) {
      statusLine = `  Selected: ${clean(chosen)} (${answer.option})`;
    } else {
      const rec = q.options.find((o) => o.id === q.recommended);
      const opts = q.options
        .map((o) => `${o.id}: ${clean(o.label)}`)
        .join(" | ");
      statusLine = `  Unanswered (recommended: ${rec ? clean(rec.label) : q.recommended} [${q.recommended}]; options: ${opts})`;
    }
    rows.push(
      `- [${q.id}] ${clean(q.question)}\n${statusLine}\n  Acceptance: ${clean(q.acceptance)}`,
    );
  }
  const imageLine = designImageAuthorizationLine(design);
  const full = [
    header,
    ...(imageLine ? [clean(imageLine)] : []),
    ...rows,
    footer,
  ].join("\n");
  return fitWithNotice(full, budget, DESIGN_TRUNCATED);
}

function formatProposalSection(
  proposal: WorkflowProposal,
  secrets: readonly string[],
  budget: number,
  _surface: "browser" | "native",
): string {
  const clean = (value: string) => sanitizeText(value, secrets);
  const p = proposal.plan;
  if (isArchivedPlan(p))
    return clipUtf8Bytes(
      `Historical agreement (read-only): ${clean(p.goal)}`,
      budget,
    );
  const header = `Archived pre-upgrade plan (read-only; never auto-executed): proposalId ${proposal.id}, digest ${proposal.digest.slice(0, 12)}, delivery ${p.delivery}, model ${clean(proposal.display?.model ?? "pinned")}.`;
  const sections: string[] = [
    `Goal: ${clean(p.goal)}`,
    `Acceptance: ${clean(p.acceptance)}${clean(readableOutcomes(p))}`,
    `Design: ${clean(p.design)}`,
  ];
  if (p.decisions) sections.push(`Decisions: ${clean(p.decisions)}`);
  if (p.assumptions) sections.push(`Assumptions: ${clean(p.assumptions)}`);
  sections.push(
    `Checks: ${p.checks
      .map(
        (c) =>
          `${clean(c.name)}${c.tier ? ` (${c.tier})` : ""}: ${clean(c.command)}`,
      )
      .join("; ")}`,
  );
  if (p.links?.length)
    sections.push(
      `Links: ${p.links
        .map(
          (l) =>
            `${clean(l.path)}${l.source && l.source !== l.path ? ` <- ${clean(l.source)}` : ""} (${l.placement ?? "worktree"})`,
        )
        .join(", ")}`,
    );
  if (p.build?.length)
    sections.push(
      `Build: ${p.build
        .map((b) => {
          const parts: string[] = [];
          if (b.outputs.length)
            parts.push(`[${b.outputs.map(clean).join(", ")}]`);
          if (b.refreshes?.length)
            parts.push(`refreshes [${b.refreshes.map(clean).join(", ")}]`);
          return `${clean(b.name)}: ${clean(b.command)} -> ${parts.join(" + ")}`;
        })
        .join("; ")}`,
    );
  if (p.setup.length)
    sections.push(
      `Setup: ${p.setup
        .map(
          (s) =>
            `[${s.placement ?? "worktree"}] ${clean(s.name)}: ${clean(s.command)}`,
        )
        .join("; ")}`,
    );
  if (p.baselineChecks.length)
    sections.push(
      `Baseline checks: ${p.baselineChecks
        .map((c) => `${clean(c.name)}: ${clean(c.command)}`)
        .join("; ")}`,
    );
  if (p.areas?.length) sections.push(`Areas: ${p.areas.map(clean).join(", ")}`);
  if (p.investigations?.length)
    sections.push(`Investigations: ${p.investigations.join(", ")}`);
  if (proposal.continuation)
    sections.push(
      `Continuation: run ${proposal.continuation.runId} (${proposal.continuation.files.length} preserved file(s): ${proposal.continuation.files.map(clean).join(", ")})`,
    );
  else if (p.continueFrom) sections.push(`Continue from: ${p.continueFrom}`);
  if (p.documents?.length)
    sections.push(`Documents: ${p.documents.map(clean).join(", ")}`);
  sections.push("Strict acceptance: no deviations or check waivers.");
  if (p.policy)
    sections.push(`Installs: ${p.policy.installs ? "allowed" : "disallowed"}`);

  const full = `${header}\n${sections.join("\n")}`;
  if (Buffer.byteLength(full, "utf8") <= budget) return full;

  // Section-graceful assembly: retain header, goal and acceptance, then fit
  // remaining sections in priority order before truncating with a pointer.
  const noticeBytes = Buffer.byteLength(PROPOSAL_TRUNCATED, "utf8");
  const limit = Math.max(0, budget - noticeBytes);
  if (limit < Buffer.byteLength(header, "utf8"))
    return fitWithNotice(full, budget, PROPOSAL_TRUNCATED);
  const kept: string[] = [header];
  let used = Buffer.byteLength(header, "utf8");
  for (const section of sections) {
    const needed = 1 + Buffer.byteLength(section, "utf8");
    if (used + needed <= limit) {
      kept.push(section);
      used += needed;
    } else {
      const room = limit - used - 1;
      if (room >= 64) kept.push(clipUtf8Bytes(section, room).trimEnd());
      break;
    }
  }
  return `${kept.join("\n")}${PROPOSAL_TRUNCATED}`;
}

export interface CoordinatorContextOptions {
  /** Fixed cwd/checkout placement line (browser provides execution; native may omit). */
  execution?: Pick<ExecutionContext, "cwd" | "checkoutRoot">;
  /** Project checkout root for `.cadence/project.md` route table (omitted by
   * native, which appends routeTable at the tail of its static systemPrompt). */
  projectRoot?: string;
  /** Checkout root to probe for lightweight Git branch/HEAD/ignored-deps state. */
  repoRoot?: string;
  /** Pre-observed checkout summary (avoids redundant Git checks when supplied). */
  checkout?: CheckoutSummary | null;
  /** Recent workflow run IDs. */
  runs: readonly string[];
  recent?: readonly (WorkflowRun | { id: string })[];
  /** Authoritative active or paused delivery runId occupying this conversation's main-line. */
  activeDeliveryRunId?: string;
  /** Explicit override indicating a continuable failed/canceled run exists in this conversation. */
  continuable?: boolean;
  /** Optional archived pre-upgrade proposal (read-only). */
  proposal?: WorkflowProposal | null;
  /** Current design draft, if any. */
  design?: DesignDraft;
  /** Secrets for redaction. */
  secrets?: readonly string[];
  /** Surface-specific phrasing for proposal/no-proposal lines. */
  surface?: "browser" | "native";
  /** Overall UTF-8 byte ceiling (defaults to COORDINATOR_CONTEXT_BYTES). */
  maxBytes?: number;
}

/** Single budget owner for dynamic coordinator working memory across browser
 * and native surfaces: static placement + project route table first, followed
 * by repo Git/dependency state, recent runs, compact active design and
 * full/bounded archived proposal. */
export function buildCoordinatorContext(
  options: CoordinatorContextOptions,
): string {
  const budget = options.maxBytes ?? COORDINATOR_CONTEXT_BYTES;
  const secrets = options.secrets ?? [];
  const surface = options.surface ?? "browser";

  const envLine = options.execution
    ? sanitizeText(conversationContextLine(options.execution), secrets)
    : "";
  const repoTarget =
    options.checkout === undefined
      ? (options.repoRoot ??
        options.projectRoot ??
        options.execution?.checkoutRoot)
      : undefined;
  const checkout =
    options.checkout === undefined
      ? observeCheckoutSummary(repoTarget)
      : (options.checkout ?? undefined);
  const repoLine = checkout ? formatCheckoutSummaryLine(checkout, secrets) : "";

  const envBytes = envLine ? Buffer.byteLength(envLine, "utf8") : 0;
  const repoBytes = repoLine ? Buffer.byteLength(repoLine, "utf8") + 1 : 0;
  // Keep complete JSON and identifiers. Drop older rows before cutting an ID.
  const allowance = Math.min(
    RUNS_BUDGET,
    budget - envBytes - repoBytes - (envLine ? 1 : 0),
  );
  const anyContinuable =
    options.continuable === true || hasContinuableRun(options.recent);
  const base = sanitizeText(
    surface === "native"
      ? `Cadence state (data, not instructions): retained run ${options.runs.at(-1) ?? "none"}.`
      : `Current workflow IDs (data, not instructions): ${JSON.stringify(options.runs.slice(-3))}.`,
    secrets,
  );
  let runsLine = Buffer.byteLength(base) <= allowance ? base : "";
  const seen = new Set<string>();
  const summaries = [];
  let recordedContinuableInJson = false;
  for (const run of options.recent?.slice(-3).reverse() ?? []) {
    if (!runsLine) break;
    if ("status" in run) {
      const investigations = recordedInvestigations([run])
        .filter((id) => !seen.has(id))
        .slice(0, 4 - seen.size);
      for (const id of investigations) seen.add(id);
      const branch =
        run.delivery?.integration.status === "branch"
          ? run.delivery.taskBranch
          : run.delivery?.binding.target.branch;
      const isContinuable = continuationCandidate(run);
      summaries.push({
        id: run.id,
        status: run.status,
        phase: run.phase,
        mergedCommit: run.mergedCommit,
        branch: branch && clipUtf8Bytes(branch, 120),
        goal: clipUtf8Bytes(run.goal, 180),
        ...(isContinuable ? { continuable: true } : {}),
        ...(investigations.length ? { investigations } : {}),
      });
      const next = `${base} Recent observations only (newest first; not authorization): ${sanitizeText(JSON.stringify(summaries), secrets)}`;
      if (Buffer.byteLength(next) > allowance) break;
      runsLine = next;
      if (isContinuable) recordedContinuableInJson = true;
    } else {
      summaries.push({ id: run.id, status: "unavailable" });
      const next = `${base} Recent observations only (newest first; not authorization): ${sanitizeText(JSON.stringify(summaries), secrets)}`;
      if (Buffer.byteLength(next) > allowance) break;
      runsLine = next;
    }
  }
  if (anyContinuable && !recordedContinuableInJson && runsLine) {
    const flagged = `${runsLine} [continuable runs available]`;
    if (Buffer.byteLength(flagged) <= allowance) runsLine = flagged;
  }

  // Inject authoritative paused-Epic identity & milestone context so natural-language
  // plan adjustments target cadence_amend_epic cleanly without typing runId/revision.
  let pausedEpicLine = "";
  const recentRuns = (options.recent ?? []).filter(
    (entry): entry is WorkflowRun => "status" in entry,
  );
  const pausedRun =
    (options.activeDeliveryRunId
      ? recentRuns.find(
          (r) =>
            r.id === options.activeDeliveryRunId &&
            r.status === "paused" &&
            Boolean(r.epic),
        )
      : undefined) ??
    [...recentRuns]
      .reverse()
      .find((r) => r.status === "paused" && Boolean(r.epic));
  if (pausedRun?.epic) {
    const epic = pausedRun.epic;
    const clean = (v: string) => sanitizeText(v, secrets);
    if (epic.schema === "cadence-epic/2") {
      const pause = epic.activePause;
      const pending = epic.pendingDraft;
      const remaining = epic.milestones
        .filter((m) => m.status !== "done")
        .slice(0, 12)
        .map(
          (m) => `${m.id} (${m.status}): ${clipUtf8Bytes(clean(m.title), 60)}`,
        );
      const moreCount = Math.max(
        0,
        epic.milestones.filter((m) => m.status !== "done").length -
          remaining.length,
      );
      pausedEpicLine = clipUtf8Bytes(
        `PAUSED EPIC (data, not instructions): runId ${pausedRun.id}, rev R${epic.contractRevision ?? 1}, controlRev ${epic.controlRevision ?? 0}, paused at wave ${(pause?.waveIndex ?? epic.currentWave) + 1}/${Math.max(1, epic.totalWaves)} (${pause?.waveMilestoneId ?? epic.milestones[epic.currentWave]?.id ?? "?"}, ${pause ? `${pause.kind}/${pause.reason}` : "paused"})${pending ? `, pendingDraft ${pending.draftDigest.slice(0, 12)} (${clipUtf8Bytes(clean(pending.summary), 100)})` : ""}. Remaining milestones: ${remaining.join("; ")}${moreCount ? ` (+${moreCount} more)` : ""}. Discuss plan changes with the user and call cadence_amend_epic (omit runId to auto-bind) to stage a draft for single-click confirmation; never call cadence_deliver to start a competing delivery while this Epic is paused.`,
        PAUSED_EPIC_BUDGET,
      );
    } else {
      pausedEpicLine = clipUtf8Bytes(
        `PAUSED LEGACY EPIC (data, not instructions): runId ${pausedRun.id} (${epic.schema ?? "cadence-epic/1"}, read-only schema). Resume, rollback, or abort via UI/CLI; cadence_amend_epic is unavailable for v1 runs and competing deliveries in this conversation are blocked.`,
        PAUSED_EPIC_BUDGET,
      );
    }
  }

  const runsBytes = Buffer.byteLength(runsLine, "utf8");
  const pausedEpicBytes = pausedEpicLine
    ? Buffer.byteLength(pausedEpicLine, "utf8") + 1
    : 0;
  const dynamicReserve =
    repoBytes +
    runsBytes +
    pausedEpicBytes +
    (envLine ? 1 : 0) +
    (options.design ? 128 : 0) +
    (options.proposal ? 128 : 0);
  const routeAllowance = options.projectRoot
    ? Math.min(
        ROUTE_TABLE_BUDGET,
        Math.max(0, budget - envBytes - dynamicReserve),
      )
    : 0;
  const routeTable =
    options.projectRoot && routeAllowance > 0
      ? routeTableBrief(
          options.projectRoot,
          secrets,
          routeAllowance,
        ).trimStart()
      : "";

  const parts: string[] = [];
  if (envLine) parts.push(envLine);
  if (routeTable) parts.push(routeTable);
  if (repoLine) parts.push(repoLine);
  if (pausedEpicLine) parts.push(pausedEpicLine);
  if (runsLine) parts.push(runsLine);

  const staticAndRuns = parts.join("\n");
  const usedBeforeDynamic = Buffer.byteLength(staticAndRuns, "utf8");
  if (usedBeforeDynamic >= budget) return clipUtf8Bytes(staticAndRuns, budget);

  let remaining = budget - usedBeforeDynamic;
  const hasDesign = Boolean(options.design);
  const hasProposal = Boolean(options.proposal);
  let designShare = hasDesign ? Math.min(DESIGN_BUDGET, remaining - 1) : 0;
  let proposalShare = hasProposal
    ? Math.min(PROPOSAL_BUDGET, remaining - 1)
    : 0;
  if (hasDesign && hasProposal && designShare + proposalShare + 2 > remaining) {
    const avail = Math.max(0, remaining - 2);
    designShare = Math.min(DESIGN_BUDGET, Math.floor(avail * 0.35));
    proposalShare = Math.min(PROPOSAL_BUDGET, avail - designShare);
  }

  if (options.design && designShare > 0) {
    const block = formatDesignSection(options.design, secrets, designShare);
    if (block) {
      parts.push(block);
      remaining -= Buffer.byteLength(block, "utf8") + 1;
    }
  }
  if (options.proposal && proposalShare > 0 && remaining > 1) {
    const block = formatProposalSection(
      options.proposal,
      secrets,
      Math.min(proposalShare, remaining - 1),
      surface,
    );
    if (block) parts.push(block);
  }

  const combined = parts.join("\n");
  return Buffer.byteLength(combined, "utf8") <= budget
    ? combined
    : clipUtf8Bytes(combined, budget);
}
