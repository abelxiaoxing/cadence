/** Pure readonly workflow readers shared by live owners and stopped-owner cold views.
 * Never starts an owner, writes disk, repairs records or upgrades historical authority. */
import { join } from "node:path";
import { readableProposal } from "../../coordinator-context.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { sanitizeData, sanitizeText } from "../../worker-redaction.ts";
import {
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  integer,
  LIMITS,
  literal,
  parseWireJson,
} from "../contracts/core.ts";
import {
  decodeEpicLedger,
  decodeEpicProjection,
  decodeMilestoneId,
  decodeWorkflowAmendmentView,
  decodeWorkflowRevisionsView,
  decodeWorkflowWaveView,
  type EpicProjection,
  type GoalContract,
  isEpicLedgerV2,
  projectEpicLedger,
  type WaveDetailV2,
  type WorkflowAmendmentView,
  type WorkflowRevisionsView,
  type WorkflowWaveView,
} from "../contracts/epic.ts";
import {
  decodeExecutionContext,
  type ExecutionContext,
} from "../contracts/models.ts";
import {
  type ChatTurn,
  decodeChatTurn,
  type WorkbenchResult,
} from "../contracts/workbench.ts";
import {
  clipUnits,
  decodeDeliveryObservation,
  decodeHistoricalWorkflowRequest,
  decodeWorkflowCheck,
  decodeWorkflowProposal,
  decodeWorkflowRun,
  type HistoricalWorkflowRequest,
  WORKFLOW_LIMITS,
  type WorkflowProposal,
  type WorkflowRun,
  type WorkflowStep,
} from "../contracts/workflow.ts";
import { hash, type PrivateFiles } from "../private-files.ts";
import { workerFailureEvidence } from "../workflow-controller.ts";
import { WorkflowHistoryScanner } from "../workflow-history.ts";
import { workflowResultDetail } from "../workflow-result.ts";
import {
  collectWaveDetailsFromFiles,
  pendingDraftRelativePath,
  readPendingAmendmentFromFiles,
  readWaveDetailFromFiles,
  resolveRevisionAgreement,
} from "./epic-records.ts";
import { clipBytes, MAX_STEPS, RECORD_BYTES, RESTARTED } from "./types.ts";

const AGREEMENT_PAGE_BYTES = 192 * 1024;
export const ACCEPTED_SCHEMA_V2 = "cadence-accepted/2" as const;

/** Bounded changed-file summary for `state.json` and read views. Preserves a
 * sorted prefix within count and UTF-8 JSON byte budgets plus the real total
 * when truncated. */
export function boundChangedFiles(
  paths: readonly unknown[],
  secrets: readonly string[] = [],
): { changedFiles: string[]; changedFilesTotal?: number } {
  const changedFiles: string[] = [];
  let total = 0;
  let bytes = 2; // "[]"
  let full = false;
  for (const entry of paths) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    total++;
    if (full || changedFiles.length >= WORKFLOW_LIMITS.changedFiles) continue;
    const clean = diagnosticText(entry, 1024, secrets);
    if (!clean) continue;
    const added =
      Buffer.byteLength(JSON.stringify(clean), "utf8") +
      (changedFiles.length ? 1 : 0);
    if (bytes + added > WORKFLOW_LIMITS.changedFilesBytes) {
      full = true;
      continue;
    }
    changedFiles.push(clean);
    bytes += added;
  }
  return changedFiles.length < total
    ? { changedFiles, changedFilesTotal: total }
    : { changedFiles };
}

export interface AcceptedWorkflowProjection {
  runId: string;
  epoch: string;
  kind: "delivery" | "research";
  request?: HistoricalWorkflowRequest;
  requestDigest?: string;
  proposalId?: string;
  digest?: string;
  goal?: string;
  conversationId?: string;
  execution?: ExecutionContext;
  acceptedAt?: number;
}

export function readWorkflowProposal(
  files: Pick<PrivateFiles, "read">,
  root: string,
  proposalId: string,
): WorkflowProposal {
  const file = files.read(
    join(root, "proposals", `${decodeId(proposalId)}.json`),
    RECORD_BYTES,
  );
  if (!file) throw new ContractError("unavailable");
  return decodeWorkflowProposal(
    parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
  );
}

/** Unified readonly decoder for historical and current `accepted.json` records.
 * Historical formats stay strictly readonly and are never rewritten or upgraded. */
export function readAcceptedWorkflow(
  files: Pick<PrivateFiles, "read">,
  root: string,
  runId: string,
): AcceptedWorkflowProjection | undefined {
  const id = decodeId(runId);
  const file = files.read(
    join(root, "runs", id, "accepted.json"),
    RECORD_BYTES,
  );
  if (!file) return undefined;
  const raw = parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES);
  if (
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    (raw as { schema?: unknown }).schema === ACCEPTED_SCHEMA_V2
  ) {
    const o = closed(raw, [
      "schema",
      "epoch",
      "kind",
      "requestDigest",
      "proposalId",
      "digest",
      ...(Object.hasOwn(raw, "execution") ? ["execution"] : []),
      ...(Object.hasOwn(raw, "acceptedAt") ? ["acceptedAt"] : []),
    ]);
    literal(o.schema, ACCEPTED_SCHEMA_V2);
    literal(o.kind, "delivery");
    const epoch = decodeId(o.epoch);
    const requestDigest = decodeHash(o.requestDigest);
    const proposalId = decodeId(o.proposalId);
    const digest = decodeHash(o.digest);
    const acceptedAt =
      o.acceptedAt === undefined ? undefined : integer(o.acceptedAt, 0);
    let execution =
      o.execution === undefined
        ? undefined
        : decodeExecutionContext(o.execution);
    let proposal: WorkflowProposal | undefined;
    try {
      proposal = readWorkflowProposal(files, root, proposalId);
    } catch {
      /* Missing or unreadable proposal still leaves the accepted run observable. */
    }
    if (!execution && proposal) {
      execution = {
        cwd: proposal.cwd,
        checkoutRoot: proposal.checkoutRoot ?? proposal.cwd,
        model: null,
        version: proposal.model,
      };
    }
    return {
      runId: id,
      epoch,
      kind: "delivery",
      requestDigest,
      proposalId,
      digest,
      ...(proposal?.plan.goal ? { goal: proposal.plan.goal } : {}),
      conversationId:
        execution?.version.conversation?.id ?? proposal?.model.conversation?.id,
      ...(execution ? { execution } : {}),
      ...(acceptedAt !== undefined ? { acceptedAt } : {}),
    };
  }
  const o = closed(raw, [
    "epoch",
    "request",
    ...(Object.hasOwn(raw ?? {}, "proposalId") ? ["proposalId"] : []),
    ...(Object.hasOwn(raw ?? {}, "digest") ? ["digest"] : []),
    ...(Object.hasOwn(raw ?? {}, "execution") ? ["execution"] : []),
    ...(Object.hasOwn(raw ?? {}, "acceptedAt") ? ["acceptedAt"] : []),
  ]);
  const epoch = decodeId(o.epoch);
  const request = decodeHistoricalWorkflowRequest(o.request);
  const acceptedAt =
    o.acceptedAt === undefined ? undefined : integer(o.acceptedAt, 0);
  let execution =
    o.execution === undefined ? undefined : decodeExecutionContext(o.execution);
  if (request.action === "research") {
    if (!execution && request.model.conversation)
      execution = {
        cwd: request.model.conversation.cwd,
        checkoutRoot: request.model.conversation.cwd,
        model: null,
        version: request.model,
      };
    return {
      runId: id,
      epoch,
      kind: "research",
      request,
      goal: request.goal,
      conversationId:
        execution?.version.conversation?.id ?? request.model.conversation?.id,
      ...(execution ? { execution } : {}),
      ...(acceptedAt !== undefined ? { acceptedAt } : {}),
    };
  }
  if (request.action === "deliver" || request.action === "execute") {
    const proposalId =
      request.action === "execute"
        ? request.proposalId
        : o.proposalId === undefined
          ? id
          : decodeId(o.proposalId);
    let proposal: WorkflowProposal | undefined;
    try {
      proposal = readWorkflowProposal(files, root, proposalId);
    } catch {
      /* Missing or unreadable proposal still leaves the accepted run observable. */
    }
    const digest =
      request.action === "execute"
        ? request.digest
        : o.digest !== undefined
          ? decodeHash(o.digest)
          : proposal?.digest;
    if (!execution && proposal)
      execution = {
        cwd: proposal.cwd,
        checkoutRoot: proposal.checkoutRoot ?? proposal.cwd,
        model: null,
        version: proposal.model,
      };
    const goal =
      proposal?.plan.goal ??
      (request.action === "deliver" && "goal" in request.plan
        ? request.plan.goal
        : undefined);
    return {
      runId: id,
      epoch,
      kind: "delivery",
      request,
      proposalId,
      ...(digest ? { digest } : {}),
      ...(goal ? { goal } : {}),
      conversationId:
        execution?.version.conversation?.id ??
        proposal?.model.conversation?.id ??
        (request.action === "deliver"
          ? request.model.conversation?.id
          : undefined),
      ...(execution ? { execution } : {}),
      ...(acceptedAt !== undefined ? { acceptedAt } : {}),
    };
  }
  throw new ContractError("corrupt-selected");
}

export function readWorkflowStepPage(
  files: Pick<PrivateFiles, "read">,
  root: string,
  id: string,
  offset: number,
): WorkflowStep[] {
  const file = files.read(
    join(root, "runs", decodeId(id), `pages/${offset}.json`),
    RECORD_BYTES,
  );
  if (!file) throw new ContractError("unavailable");
  const page = closed(
    parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
    ["offset", "steps"],
  );
  if (page.offset !== offset) throw new ContractError("corrupt-selected");
  // Reuse the public step decoder without fabricating execution observations.
  return decodeWorkflowRun({
    id,
    epoch: id,
    goal: "",
    status: "completed",
    phase: "finished",
    steps: page.steps,
    notice: "",
    mergedCommit: null,
    humanReviewed: false,
  }).steps;
}

export function findWorkflowStep(
  files: Pick<PrivateFiles, "read">,
  root: string,
  run: WorkflowRun,
  stepId: string,
): WorkflowStep | undefined {
  const current = run.steps.find((s) => s.id === stepId);
  if (current) return current;
  const file = files.read(
    join(root, "runs", decodeId(run.id), `members/${hash(stepId)}.json`),
    RECORD_BYTES,
  );
  if (!file) return;
  const member = closed(
    parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
    ["id", "offset"],
  );
  if (
    member.id !== stepId ||
    !Number.isSafeInteger(member.offset) ||
    (member.offset as number) < 0 ||
    (member.offset as number) >= (run.stepsBefore ?? 0)
  )
    throw new ContractError("corrupt-selected");
  return readWorkflowStepPage(
    files,
    root,
    run.id,
    member.offset as number,
  ).find((s) => s.id === stepId);
}

export interface WorkflowReaderOptions {
  root: string;
  files: Pick<PrivateFiles, "read" | "directory">;
  secrets(): readonly string[];
  assertCurrent(): void;
  liveRun?(id: string): WorkflowRun | undefined;
  liveTranscript?(id: string, childRunId: string): ChatTurn | undefined;
  /** Optional view override used when wrapping a live queries instance. */
  resolveView?(id: string): WorkbenchResult;
}

export class WorkflowReader {
  private readonly historyScanner: WorkflowHistoryScanner;

  constructor(private readonly o: WorkflowReaderOptions) {
    this.historyScanner = new WorkflowHistoryScanner(
      join(o.root, "runs"),
      () => {
        o.assertCurrent();
        return o.files.directory(join(o.root, "runs"));
      },
    );
  }

  private path(id: string, name: string): string {
    return join(this.o.root, "runs", decodeId(id), name);
  }

  private notice(text: string, secrets: readonly string[]): string {
    return diagnosticText(text, 2048, secrets);
  }

  proposal(id: string): WorkflowProposal {
    return readWorkflowProposal(this.o.files, this.o.root, id);
  }

  stepPage(id: string, offset: number): WorkflowStep[] {
    return readWorkflowStepPage(this.o.files, this.o.root, id, offset);
  }

  findStep(run: WorkflowRun, stepId: string): WorkflowStep | undefined {
    return findWorkflowStep(this.o.files, this.o.root, run, stepId);
  }

  /** Advisory fallback for pre-Phase-1 settled runs whose `state.json` predates
   * `changedFiles`, reading the private `report.json`'s recorded `changed` list
   * (respecting `changedTotal` when the report itself was bounded). */
  private fallbackChangedFiles(
    id: string,
    secrets: readonly string[],
  ): { changedFiles: string[]; changedFilesTotal?: number } | undefined {
    try {
      const file = this.o.files.read(
        this.path(id, "report.json"),
        RECORD_BYTES,
      );
      if (!file) return undefined;
      const report = parseWireJson(
        file.bytes.toString("utf8"),
        RECORD_BYTES,
      ) as { changed?: unknown; changedTotal?: unknown };
      if (!Array.isArray(report?.changed)) return undefined;
      const bounded = boundChangedFiles(report.changed, secrets);
      const total =
        typeof report.changedTotal === "number" &&
        Number.isSafeInteger(report.changedTotal) &&
        report.changedTotal > bounded.changedFiles.length
          ? Math.max(
              report.changedTotal,
              bounded.changedFilesTotal ?? bounded.changedFiles.length,
            )
          : bounded.changedFilesTotal;
      return total !== undefined
        ? { changedFiles: bounded.changedFiles, changedFilesTotal: total }
        : bounded;
    } catch {
      return undefined;
    }
  }

  private redactModel(
    m: { provider: string; model: string } | null | undefined,
    secrets: readonly string[],
  ): void {
    if (m) {
      m.provider = diagnosticText(m.provider, 128, secrets);
      m.model = diagnosticText(m.model, 256, secrets);
    }
  }

  /** Pure readonly projection of optional runs/<runId>/epic.json. Never mutates disk. */
  private readEpicProjection(
    id: string,
    secrets: readonly string[],
  ): EpicProjection | undefined {
    try {
      const file = this.o.files.read(this.path(id, "epic.json"), RECORD_BYTES);
      if (!file) return undefined;
      const ledger = decodeEpicLedger(
        parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
      );
      if (ledger.runId !== id) return undefined;
      if (isEpicLedgerV2(ledger)) {
        const waveDetails = collectWaveDetailsFromFiles(
          this.o.files,
          this.o.root,
          id,
          ledger,
        );
        let contract: GoalContract | undefined;
        try {
          const accepted = readAcceptedWorkflow(this.o.files, this.o.root, id);
          if (accepted?.proposalId) {
            const base = this.proposal(accepted.proposalId);
            contract = resolveRevisionAgreement(
              this.o.files,
              this.o.root,
              id,
              ledger,
              base,
            ).contract;
          }
        } catch {
          /* Fall back to wave summary titles if proposal/revision is unavailable. */
        }
        return decodeEpicProjection(
          JSON.parse(
            sanitizeData(
              projectEpicLedger(ledger, { waveDetails, contract }),
              secrets,
            ),
          ),
        );
      }
      return decodeEpicProjection(
        JSON.parse(sanitizeData(projectEpicLedger(ledger), secrets)),
      );
    } catch {
      return undefined;
    }
  }

  private projectEpic(
    run: WorkflowRun,
    secrets: readonly string[],
    live = false,
  ): WorkflowRun {
    // For non-live disk reads, prefer authoritative v2 epic.json over a
    // potentially lagging state.json projection.
    if (!live) {
      const diskEpic = this.readEpicProjection(run.id, secrets);
      if (diskEpic?.schema === "cadence-epic/2") {
        return { ...run, epic: diskEpic };
      }
      if (run.epic) {
        return {
          ...run,
          epic: decodeEpicProjection(
            JSON.parse(sanitizeData(run.epic, secrets)),
          ),
        };
      }
      return diskEpic ? { ...run, epic: diskEpic } : run;
    }
    if (run.epic) {
      return {
        ...run,
        epic: decodeEpicProjection(JSON.parse(sanitizeData(run.epic, secrets))),
      };
    }
    const epic = this.readEpicProjection(run.id, secrets);
    return epic ? { ...run, epic } : run;
  }

  /** Shared public projection for a full WorkflowRun across ack, view and cold reads. */
  projectRun(
    source: WorkflowRun,
    secrets: readonly string[],
    live = false,
  ): WorkflowRun {
    const run = structuredClone(source);
    this.redactModel(run.execution?.model, secrets);
    for (const binding of Object.values(run.roleModels ?? {})) {
      this.redactModel(binding.requested, secrets);
      this.redactModel(binding.selected, secrets);
    }
    for (const change of run.modelChanges ?? []) {
      this.redactModel(change.from, secrets);
      this.redactModel(change.to, secrets);
    }
    if (run.retained?.suggestion)
      run.retained.suggestion.reason = diagnosticText(
        run.retained.suggestion.reason,
        512,
        secrets,
      );
    run.goal = diagnosticText(run.goal, 8192, secrets);
    run.notice = this.notice(run.notice, secrets);
    if (run.changedFiles) {
      const bounded = boundChangedFiles(run.changedFiles, secrets);
      const total = Math.max(
        run.changedFilesTotal ?? 0,
        bounded.changedFilesTotal ?? bounded.changedFiles.length,
      );
      run.changedFiles = bounded.changedFiles;
      if (total > run.changedFiles.length) run.changedFilesTotal = total;
      else delete run.changedFilesTotal;
    } else if (
      !live &&
      run.phase === "finished" &&
      (run.stage || run.delivery)
    ) {
      const changed = this.fallbackChangedFiles(run.id, secrets);
      if (changed) {
        run.changedFiles = changed.changedFiles;
        if (changed.changedFilesTotal !== undefined)
          run.changedFilesTotal = changed.changedFilesTotal;
      }
    }
    // Older runs retained only a generic preview. Project the last failed
    // worker's own terminal counters, without migrating state or replaying it.
    if (run.status === "paused") {
      const failed = run.steps.findLast(
        (s) => s.status === "failed" && s.childRunId,
      );
      if (failed && !failed.workerFailure) {
        try {
          const file = this.o.files.read(
            this.path(run.id, `results/${hash(failed.id)}.json`),
            RECORD_BYTES,
          );
          const record =
            file &&
            (parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES) as {
              stepId?: unknown;
              result?: { output?: unknown };
            });
          if (
            record?.stepId === failed.id &&
            typeof record.result?.output === "string"
          ) {
            const evidence = workerFailureEvidence(record.result.output);
            if (evidence) failed.workerFailure = evidence;
          }
        } catch {
          /* Missing diagnostic evidence does not hide a paused run. */
        }
      }
    }
    for (const step of run.steps) {
      this.redactModel(step.model, secrets);
      const clean = sanitizeText(step.text, secrets);
      step.text = diagnosticText(clean, 65536);
      step.truncated ||= Buffer.byteLength(clean) > 65536;
      if (step.runtime)
        step.runtime.sdkVersion = diagnosticText(
          step.runtime.sdkVersion,
          128,
          secrets,
        );
      if (step.live) {
        if (step.live.currentTool !== undefined) {
          const cleanTool = diagnosticText(step.live.currentTool, 128, secrets);
          if (cleanTool) step.live.currentTool = cleanTool;
          else delete step.live.currentTool;
        }
        if (step.live.currentTarget !== undefined) {
          const cleanTarget = diagnosticText(
            step.live.currentTarget,
            1024,
            secrets,
          );
          if (cleanTarget) step.live.currentTarget = cleanTarget;
          else delete step.live.currentTarget;
        }
      }
    }
    return this.projectEpic(this.projectDelivery(run, secrets), secrets, live);
  }

  /** Shared compact public projection for roster (`workflow-active`) entries. */
  projectSummary(source: WorkflowRun, secrets: readonly string[]): WorkflowRun {
    const execution = source.execution
      ? structuredClone(source.execution)
      : undefined;
    this.redactModel(execution?.model, secrets);
    return {
      ...(execution ? { execution } : {}),
      ...(source.diagnostics
        ? { diagnostics: structuredClone(source.diagnostics) }
        : {}),
      id: source.id,
      epoch: source.epoch,
      goal: clipUnits(sanitizeText(source.goal, secrets), 320),
      status: source.status,
      phase: source.phase,
      steps: [],
      notice: clipUnits(this.notice(source.notice, secrets), 320),
      mergedCommit: source.mergedCommit,
      humanReviewed: false as const,
    };
  }

  private projectDelivery(
    run: WorkflowRun,
    secrets: readonly string[],
  ): WorkflowRun {
    return run.delivery
      ? {
          ...run,
          delivery: decodeDeliveryObservation(
            JSON.parse(sanitizeData(run.delivery, secrets)),
          ),
        }
      : run;
  }

  history(
    after: string | null,
    scan?: string,
  ): Extract<
    WorkbenchResult,
    { kind: "workflow-history" | "workflow-history-progress" }
  > {
    const selected = this.historyScanner.read(after, scan);
    if (selected.kind === "workflow-history-progress") return selected;
    const secrets = this.o.secrets();
    const entries = selected.ids
      .slice(0, WORKFLOW_LIMITS.historyPage)
      .map((id) => {
        try {
          const view = this.view(id);
          if (view.kind !== "workflow" || view.response.type !== "run")
            throw new ContractError("invalid");
          const {
            modelChanges: _changes,
            roleModels: _roles,
            ...run
          } = view.response.run;
          return {
            id,
            run: {
              ...run,
              goal: clipUnits(sanitizeText(run.goal, secrets), 320),
              notice: this.notice(run.notice, secrets),
              steps: [],
            },
          };
        } catch {
          return { id, run: null };
        }
      });
    return {
      kind: "workflow-history",
      entries,
      next: selected.next,
    };
  }

  closeHistory(): void {
    this.historyScanner.close();
  }

  view(id: string, before?: number): WorkbenchResult {
    this.o.assertCurrent();
    const live = this.o.liveRun?.(id);
    const file = live
      ? undefined
      : this.o.files.read(this.path(id, "state.json"), RECORD_BYTES);
    let run: WorkflowRun;
    if (live) {
      run = structuredClone(live);
    } else if (file) {
      run = decodeWorkflowRun(
        parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
      );
    } else {
      // Cold projection for an owner that died between `accepted.json` and the
      // first `state.json` write, without mutating disk.
      const accepted = readAcceptedWorkflow(this.o.files, this.o.root, id);
      if (!accepted) throw new ContractError("unavailable");
      run = {
        ...(accepted.execution ? { execution: accepted.execution } : {}),
        id: accepted.runId,
        epoch: accepted.epoch,
        goal: accepted.goal ?? "",
        status: "unknown",
        phase: "finished",
        steps: [],
        notice: RESTARTED,
        mergedCommit: null,
        humanReviewed: false,
      };
    }
    if (run.id !== id) throw new ContractError("corrupt-selected");
    if (before !== undefined) {
      const end = run.stepsBefore ?? 0;
      if (!Number.isSafeInteger(before) || before < 1 || before > end)
        throw new ContractError("invalid");
      const offset =
        Math.floor((before - 1) / (MAX_STEPS / 2)) * (MAX_STEPS / 2);
      const page = this.stepPage(id, offset);
      run.steps = page;
      run.stepsBefore = offset;
    }
    if (!live && ["running", "queued"].includes(run.status))
      run.status = "unknown";
    const secrets = this.o.secrets();
    return {
      kind: "workflow",
      commandId: null,
      response: { type: "run", run: this.projectRun(run, secrets, !!live) },
    };
  }

  transcript(id: string, stepId: string, page?: number): WorkbenchResult {
    const view = this.o.resolveView ? this.o.resolveView(id) : this.view(id);
    if (view.kind !== "workflow" || view.response.type !== "run")
      throw new ContractError("unavailable");
    const run = view.response.run,
      step = this.findStep(run, stepId);
    if (!step?.childRunId) throw new ContractError("unavailable");
    const read = (name: string) => {
      const file = this.o.files.read(this.path(id, name), RECORD_BYTES);
      return file
        ? decodeChatTurn(
            parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
          )
        : null;
    };
    const live = this.o.liveTranscript?.(id, step.childRunId);
    const latest = live
      ? decodeChatTurn(structuredClone(live))
      : read(`transcripts/${step.childRunId}.json`);
    if (
      latest &&
      (latest.id !== step.childRunId ||
        latest.epoch !== run.epoch ||
        latest.transcript?.page !== undefined)
    )
      throw new ContractError("corrupt-selected");
    let turn = latest;
    if (page !== undefined) {
      const meta = latest?.transcript;
      if (
        !meta ||
        !Number.isSafeInteger(page) ||
        page <= (meta.omitted ?? 0) ||
        page > meta.pages
      )
        throw new ContractError("unavailable");
      turn = read(`transcripts/${step.childRunId}/pages/${page}.json`);
      if (
        !turn ||
        turn.id !== step.childRunId ||
        turn.epoch !== run.epoch ||
        turn.transcript?.page !== page
      )
        throw new ContractError("corrupt-selected");
      turn.transcript = { ...meta, page };
      if (latest) turn.status = latest.status;
    }
    if (turn) {
      const secrets = this.o.secrets();
      const clean = (value: string, maximum: number) =>
        clipBytes(sanitizeText(value, secrets), maximum);
      turn.notice = clean(turn.notice, 1024);
      if (turn.retry)
        turn.retry = {
          ...turn.retry,
          ...(turn.retry.reason !== undefined
            ? { reason: clean(turn.retry.reason, 256) }
            : {}),
        };
      for (const item of turn.items) {
        item.text = clean(item.text, 256 * 1024);
        item.name = clean(item.name, 128);
        item.args = clean(item.args, 64 * 1024);
      }
      if (
        turn.status === "running" &&
        (step.status !== "running" || run.status !== "running")
      ) {
        turn.status = "unknown";
        turn.notice =
          "Retained transcript is incomplete; original activity is not inferred.";
      }
      if (turn.status !== "running" || run.status !== "running")
        delete turn.retry;
    }
    return { kind: "workflow-transcript", runId: id, stepId, turn };
  }

  detail(
    id: string,
    stepId: string,
    page?: number,
    pageSize?: number,
  ): WorkbenchResult {
    const view = this.o.resolveView ? this.o.resolveView(id) : this.view(id);
    if (
      view.kind !== "workflow" ||
      view.response.type !== "run" ||
      !this.findStep(view.response.run, stepId)
    )
      throw new ContractError("invalid");
    const file = this.o.files.read(
      this.path(id, `results/${hash(stepId)}.json`),
      RECORD_BYTES,
    );
    if (!file) throw new ContractError("unavailable");
    const detail = workflowResultDetail(
      parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES),
      this.o.secrets(),
    );
    if (page === undefined && pageSize === undefined) {
      return {
        kind: "file",
        path: `workflow/${id}/${stepId}`,
        ...detail,
      };
    }
    const size = integer(pageSize ?? 8192, 256, 65536);
    const requested = integer(page ?? 1, 1, 10_000);
    const pages: string[] = [];
    let offset = 0;
    while (offset < detail.text.length) {
      const slice = clipUnits(detail.text.slice(offset), size);
      pages.push(slice);
      offset += slice.length;
    }
    const totalPages = Math.max(1, pages.length);
    if (requested > totalPages) throw new ContractError("unavailable");
    return {
      kind: "file",
      path: `workflow/${id}/${stepId}`,
      text: pages[requested - 1] ?? "",
      limited: detail.limited || requested < totalPages,
      page: requested,
      totalPages,
    };
  }

  /** Readonly formatted execution agreement bound to this run, never authority.
   * Supports revision selection on v2 Epics and UTF-8 byte pagination so full
   * 64-wave agreements remain completely readable without silent clipping. */
  agreement(id: string, revision?: number, page?: number): WorkbenchResult {
    this.o.assertCurrent();
    const runId = decodeId(id);
    const accepted = readAcceptedWorkflow(this.o.files, this.o.root, runId);
    if (!accepted?.proposalId) throw new ContractError("unavailable");
    const baseProposal = this.proposal(accepted.proposalId);
    let proposal = baseProposal;
    const epicFile = this.o.files.read(
      this.path(runId, "epic.json"),
      RECORD_BYTES,
    );
    if (epicFile) {
      const ledger = decodeEpicLedger(
        parseWireJson(epicFile.bytes.toString("utf8"), RECORD_BYTES),
      );
      if (ledger.runId !== runId) throw new ContractError("corrupt-selected");
      if (isEpicLedgerV2(ledger)) {
        const targetRev = revision ?? ledger.contractRevision;
        proposal = resolveRevisionAgreement(
          this.o.files,
          this.o.root,
          runId,
          ledger,
          baseProposal,
          targetRev,
        ).proposal;
      } else if (revision !== undefined && revision !== 1) {
        throw new ContractError("unavailable");
      }
    } else if (revision !== undefined && revision !== 1) {
      throw new ContractError("unavailable");
    }
    const secrets = this.o.secrets();
    const full = sanitizeText(readableProposal(proposal), secrets);
    const pathLabel =
      revision !== undefined
        ? `workflow-agreement/${runId}/rev-${revision}`
        : `workflow-agreement/${runId}`;
    if (
      page === undefined &&
      Buffer.byteLength(full, "utf8") <= AGREEMENT_PAGE_BYTES
    ) {
      return {
        kind: "file",
        path: pathLabel,
        text: full,
        limited: false,
      };
    }
    const pages: string[] = [];
    let remaining = full;
    while (remaining.length > 0) {
      const slice = clipBytes(remaining, AGREEMENT_PAGE_BYTES);
      if (!slice.length) break;
      pages.push(slice);
      remaining = remaining.slice(slice.length);
    }
    const totalPages = Math.max(1, pages.length);
    const requested = integer(page ?? 1, 1, 10_000);
    if (requested > totalPages) throw new ContractError("unavailable");
    return {
      kind: "file",
      path: pathLabel,
      text: pages[requested - 1] ?? "",
      limited: requested < totalPages,
      page: requested,
      totalPages,
    };
  }

  /** Pure readonly lookup of one wave's summary, detailed tasks/agents/verdict/
   * attempts (`waves/<hash(milestoneId)>.json`), and milestone definition. */
  wave(id: string, milestoneId: string): WorkbenchResult {
    this.o.assertCurrent();
    const runId = decodeId(id);
    const mid = decodeMilestoneId(milestoneId);
    const epicFile = this.o.files.read(
      this.path(runId, "epic.json"),
      RECORD_BYTES,
    );
    if (!epicFile) throw new ContractError("unavailable");
    const ledger = decodeEpicLedger(
      parseWireJson(epicFile.bytes.toString("utf8"), RECORD_BYTES),
    );
    if (ledger.runId !== runId) throw new ContractError("corrupt-selected");
    const secrets = this.o.secrets();

    if (isEpicLedgerV2(ledger)) {
      const summary = ledger.waves.find((w) => w.milestoneId === mid) ?? null;
      const detail = readWaveDetailFromFiles(
        this.o.files,
        this.o.root,
        runId,
        mid,
      );
      let milestone: WorkflowWaveView["milestone"] = null;
      try {
        const accepted = readAcceptedWorkflow(this.o.files, this.o.root, runId);
        if (accepted?.proposalId) {
          const base = this.proposal(accepted.proposalId);
          const rev = summary?.contractRevision ?? ledger.contractRevision;
          const agreement = resolveRevisionAgreement(
            this.o.files,
            this.o.root,
            runId,
            ledger,
            base,
            rev,
          );
          milestone =
            agreement.contract.milestones.find((m) => m.id === mid) ?? null;
        }
      } catch {
        milestone = null;
      }
      if (!summary && !detail && !milestone) {
        throw new ContractError("unavailable");
      }
      const raw: WorkflowWaveView = {
        milestoneId: mid,
        summary,
        detail: detail ?? null,
        milestone,
      };
      return {
        kind: "workflow-wave",
        runId,
        wave: decodeWorkflowWaveView(JSON.parse(sanitizeData(raw, secrets))),
      };
    }

    // Legacy v1 wave view synthesized readonly.
    const v1Wave = ledger.waves.find((w) => w.milestoneIds.includes(mid));
    const milestone =
      ledger.contract.milestones.find((m) => m.id === mid) ?? null;
    if (!v1Wave && !milestone) throw new ContractError("unavailable");
    const syntheticDetail: WaveDetailV2 | null = v1Wave
      ? {
          milestoneId: mid,
          latestAttemptNo: 1,
          ...(v1Wave.planDigest ? { planDigest: v1Wave.planDigest } : {}),
          tasks: v1Wave.tasks,
          agents: v1Wave.agents ?? [],
          ...(v1Wave.verifierVerdict
            ? { verifierVerdict: v1Wave.verifierVerdict }
            : {}),
          attemptHistory: [],
          updatedAt: ledger.updatedAt,
        }
      : null;
    const raw: WorkflowWaveView = {
      milestoneId: mid,
      summary: null,
      detail: syntheticDetail,
      milestone,
    };
    return {
      kind: "workflow-wave",
      runId,
      wave: decodeWorkflowWaveView(JSON.parse(sanitizeData(raw, secrets))),
    };
  }

  /** Pure readonly paginated revision history for an Epic run. */
  revisions(id: string, page?: number, pageSize?: number): WorkbenchResult {
    this.o.assertCurrent();
    const runId = decodeId(id);
    const epicFile = this.o.files.read(
      this.path(runId, "epic.json"),
      RECORD_BYTES,
    );
    if (!epicFile) throw new ContractError("unavailable");
    const ledger = decodeEpicLedger(
      parseWireJson(epicFile.bytes.toString("utf8"), RECORD_BYTES),
    );
    if (ledger.runId !== runId) throw new ContractError("corrupt-selected");
    const secrets = this.o.secrets();
    const size = integer(pageSize ?? 20, 1, 64);
    const reqPage = integer(page ?? 1, 1, 10_000);

    const allRevisions = isEpicLedgerV2(ledger)
      ? ledger.revisions
      : (() => {
          const accepted = readAcceptedWorkflow(
            this.o.files,
            this.o.root,
            runId,
          );
          const digest = accepted?.digest ?? ledger.contractDigest;
          return [
            {
              revision: 1,
              parentRevision: null,
              parentAgreementDigest: null,
              file: null,
              commandId: runId,
              agreementDigest: digest,
              contractDigest: ledger.contractDigest,
              summary: "Initial admitted agreement",
              amendedAt: ledger.updatedAt,
            },
          ];
        })();
    const total = allRevisions.length;
    const totalPages = Math.max(1, Math.ceil(total / size));
    if (reqPage > totalPages) throw new ContractError("unavailable");
    const start = (reqPage - 1) * size;
    const slice = allRevisions.slice(start, start + size);
    const raw: WorkflowRevisionsView = {
      currentRevision: isEpicLedgerV2(ledger) ? ledger.contractRevision : 1,
      total,
      page: reqPage,
      totalPages,
      revisions: slice,
    };
    return {
      kind: "workflow-revisions",
      runId,
      revisions: decodeWorkflowRevisionsView(
        JSON.parse(sanitizeData(raw, secrets)),
      ),
    };
  }

  /** Pure readonly lookup of the currently referenced pending amendment draft
   * (`epic.json#pendingDraft`). Never adopts orphan files, never repairs disk. */
  amendment(id: string): WorkbenchResult {
    this.o.assertCurrent();
    const runId = decodeId(id);
    const epicFile = this.o.files.read(
      this.path(runId, "epic.json"),
      RECORD_BYTES,
    );
    if (!epicFile) throw new ContractError("unavailable");
    const ledger = decodeEpicLedger(
      parseWireJson(epicFile.bytes.toString("utf8"), RECORD_BYTES),
    );
    if (ledger.runId !== runId) throw new ContractError("corrupt-selected");
    const secrets = this.o.secrets();

    if (!isEpicLedgerV2(ledger) || !ledger.pendingDraft) {
      return {
        kind: "workflow-amendment",
        runId,
        amendment: { pending: null },
      };
    }

    const pointer = ledger.pendingDraft;
    const unavailable = (diagnostic: string): WorkbenchResult => ({
      kind: "workflow-amendment",
      runId,
      amendment: decodeWorkflowAmendmentView(
        JSON.parse(sanitizeData({ pending: pointer, diagnostic }, secrets)),
        decodeWorkflowCheck,
      ),
    });
    try {
      const record = readPendingAmendmentFromFiles(
        this.o.files,
        this.o.root,
        runId,
        pointer.file,
      );
      if (!record)
        return unavailable(
          "Pending amendment draft file is missing; draft a replacement.",
        );
      const { plan, diff } = record;
      const contract = plan.contract;
      if (
        !contract ||
        record.draftDigest !== pointer.draftDigest ||
        pointer.file !== pendingDraftRelativePath(record.draftDigest) ||
        record.baseRevision !== ledger.contractRevision ||
        record.baseAgreementDigest !== ledger.agreementDigest ||
        record.baseContractDigest !== ledger.contractDigest
      )
        return unavailable(
          "Pending amendment draft no longer matches the current revision; draft a replacement.",
        );
      const fields = diff.changedTopFields;
      const raw: WorkflowAmendmentView = {
        pending: pointer,
        summary: record.summary,
        baseRevision: record.baseRevision,
        baseAgreementDigest: record.baseAgreementDigest,
        baseContractDigest: record.baseContractDigest,
        proposedContractDigest: record.proposedContractDigest,
        proposedAgreementDigest: record.proposedAgreementDigest,
        diff,
        details: {
          ...(fields.includes("goal") ? { goal: contract.goal } : {}),
          ...(fields.includes("globalSpec")
            ? { globalSpec: contract.spec }
            : {}),
          ...(fields.includes("nonGoals")
            ? { nonGoals: contract.nonGoals }
            : {}),
          milestones: diff.milestoneChanges
            .filter((c) => c.op === "insert" || c.op === "update")
            .map((c) => {
              if (c.afterIndex === undefined) throw new ContractError();
              return contract.milestones[c.afterIndex];
            }),
          checks: [...diff.checksAdded, ...diff.checksModified].map((c) => {
            const item = plan.checks.find((check) => check.name === c.name);
            if (!item) throw new ContractError();
            return item;
          }),
        },
        createdAt: record.createdAt,
      };
      // A redacted preview is not authority to execute the unredacted plan.
      // Reserve envelope space inside one workbench page; never clip to fit.
      if (
        sanitizeData(raw, secrets) !==
        canonicalJson(raw, LIMITS.pageBytes - 1024)
      )
        return unavailable(
          "Amendment details require redaction; confirmation is disabled.",
        );
      return {
        kind: "workflow-amendment",
        runId,
        amendment: decodeWorkflowAmendmentView(raw, decodeWorkflowCheck),
      };
    } catch {
      return unavailable(
        "Pending amendment draft could not be verified; confirmation is disabled.",
      );
    }
  }
}
