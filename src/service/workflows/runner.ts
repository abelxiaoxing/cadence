/** Worker launches, host check/Git execution, step recording, builds, commits, prompt budgeting, and checkout access. */
import { randomUUID } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { loadAgentDefinitions } from "../../agent-registry.ts";
import {
  launchWorkflowWorker,
  type ProcessSpec,
  runProcess,
} from "../../subagent-process.ts";
import type { RunResult } from "../../task-types.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import {
  describeWorkerRuntime,
  type WorkerRuntime,
} from "../../worker-model.ts";
import {
  type CheckNativeSettlement,
  decodeWorkerPublicRequest,
  type ModelRetry,
  type NativeSettlement,
  roleForPurpose,
} from "../../worker-public.ts";
import { sanitizeData, sanitizeText } from "../../worker-redaction.ts";
import { gitArguments, gitEnvironment } from "../../workspace.ts";
import {
  ContractError,
  canonicalJson,
  closed,
  parseWireJson,
  text,
} from "../contracts/core.ts";
import type { ChoiceVersion } from "../contracts/models.ts";
import { modelLabel } from "../contracts/models.ts";
import type { ChatTurn } from "../contracts/workbench.ts";
import {
  clipUnits,
  WORKFLOW_LIMITS,
  type WorkflowCheck,
  type WorkflowPlan,
  type WorkflowProposal,
  type WorkflowSetup,
  type WorkflowStep,
  workflowBoundary,
  workflowBuildPaths,
  workflowContext,
  workflowCovers,
} from "../contracts/workflow.ts";
import { HOST_COST, type HostCapacity } from "../host-capacity.ts";
import { type FileSnapshot, hash } from "../private-files.ts";
import { KNOWLEDGE_LIMITS, projectKnowledge } from "../project-knowledge.ts";
import type { TemporaryEnvironment } from "../run-environment.ts";
import {
  type AssignmentContinuation,
  AttemptFailure,
  DirectCheckRepair,
  IncompleteAssignment,
  modelFailureText,
  modelRequestFailed,
  PartialAssignment,
  routeFailureText,
  settledWorkerCleanup,
} from "../workflow-controller.ts";
import { EvidenceLedger } from "../workflow-evidence.ts";
import {
  assertWorkflowCommit,
  assertWorkflowScope,
  assertWorktree,
  changedPaths,
  gitHead,
  gitRun,
  snapshotChanges,
  workingSnapshot,
} from "../workflow-git.ts";
import {
  implementationReport,
  issueText,
  type ReviewVerdict,
  reviewReport,
  reviewVerdict,
  WorkflowTranscript,
} from "../workflow-report.ts";
import {
  formatStepEvidence,
  type StepEvidenceRow,
  usableResearchAnswer,
  workflowResult,
} from "../workflow-result.ts";
import { checkTimingKey } from "../workflow-triage.ts";
import type { WorkflowResearch } from "./research.ts";
import { selector, workerModel } from "./role-models.ts";
import type { WorkflowStore } from "./store.ts";
import {
  describeError,
  EVIDENCE_BYTES,
  type ExecutableCheck,
  FINAL_UNAVAILABLE,
  type GitStepBody,
  IMPLEMENTATION_REPORT,
  LESSONS,
  type Live,
  literal,
  MAX_STEPS,
  ModelRequestFailure,
  outsideScopeGuidance,
  PROMPT_BYTES,
  RECORD_BYTES,
  STEP_UNITS,
  type StepProcess,
  settledExit,
  structuredSubmission,
  WorkflowFailure,
} from "./types.ts";

export type CheckVerdict = "passed" | "fast-failed" | "heavy-failed";

/** Never put journal I/O on the spawn/stop critical path. Settlement saves these facts. */
function observeTiming(
  step: WorkflowStep,
): NonNullable<ProcessSpec["onLifecycle"]> {
  return (event) => {
    const timing = step.timing;
    if (!timing) return;
    if (event.kind === "spawned") timing.startedAt = event.at;
    else if (event.kind === "closed") timing.closedAt = event.at;
    else {
      timing.stopRequestedAt = event.at;
      timing.stopReason = event.reason ?? null;
    }
  };
}

export class WorkflowRunner {
  constructor(
    private readonly store: WorkflowStore,
    private readonly research: WorkflowResearch,
    private readonly hostCapacity: HostCapacity,
  ) {}

  step(
    live: Live,
    id: string,
    kind: WorkflowStep["kind"],
    childRunId?: string,
    timed = false,
    model?: WorkflowStep["model"],
  ): WorkflowStep {
    // Leave space for the new worker's timing, runtime and final preview before
    // its next save. Both count and encoded bytes are view bounds, not quotas.
    const needsPage =
      live.run.steps.length >= MAX_STEPS ||
      (live.run.steps.length >= MAX_STEPS / 2 &&
        Buffer.byteLength(JSON.stringify(live.run)) > RECORD_BYTES - 65536);
    if (needsPage) {
      // Pages are whole and fixed-size. A step still running stays in view, so
      // the oldest settled steps fill the page around it.
      const prefix = live.run.steps
        .filter((s) => s.status !== "running")
        .slice(0, MAX_STEPS / 2);
      if (prefix.length < MAX_STEPS / 2) throw new ContractError("capacity");
      const paged = new Set(prefix);
      const offset = live.run.stepsBefore ?? 0;
      this.store.write(this.store.path(live.run.id, `pages/${offset}.json`), {
        offset,
        steps: prefix,
      });
      for (const step of prefix)
        this.store.write(
          this.store.path(live.run.id, `members/${hash(step.id)}.json`),
          {
            id: step.id,
            offset,
          },
        );
      live.run.steps = live.run.steps.filter((s) => !paged.has(s));
      live.run.stepsBefore = offset + prefix.length;
    }
    const s: WorkflowStep = {
      id: `${clipUnits(id, STEP_UNITS)}-${randomUUID()}`,
      ...(childRunId ? { childRunId } : {}),
      ...(model ? { model } : {}),
      kind,
      ...(childRunId || timed
        ? {
            timing: {
              createdAt: Date.now(),
              preparedAt: null,
              startedAt: null,
              stopRequestedAt: null,
              closedAt: null,
              settledAt: null,

              stopReason: null,
            },
          }
        : {}),
      status: "running",
      text: "",
      exitCode: null,
      truncated: false,
    };
    live.run.steps.push(s);
    try {
      this.store.save(live);
    } catch (e) {
      live.run.steps.pop();
      throw e;
    }
    return s;
  }

  /** A step never stays `running` after its operation settled or failed. */
  closeStep(live: Live, s: WorkflowStep, text?: string): void {
    if (s.status !== "running") return;
    s.status =
      this.store.o.owner.state === "quarantined"
        ? "unknown"
        : live.abort.signal.aborted
          ? "canceled"
          : "failed";
    s.text = diagnosticText(
      text || s.text || "Operation did not settle with a recorded result.",
      1024,
      this.store.secrets(),
    );
    try {
      this.store.save(live);
    } catch {
      /* A storage failure has already quarantined the owner. */
    }
  }

  sanitizeResult(result: RunResult): RunResult {
    return workflowResult(result, this.store.secrets());
  }

  /** Something the owner established itself, recorded as a failed step so
   * that recovery can cite it and read it back as evidence. */
  failedStep(
    live: Live,
    title: string,
    kind: WorkflowStep["kind"],
    detail: string,
  ): WorkflowStep {
    this.store.assertRunning(live);
    const step = this.step(live, title, kind);
    this.finishStep(live, step, {
      outcome: "failed",
      closed: true,
      exitCode: null,
      signal: null,
      durationMs: 0,
      text: "",
      output: detail,
      truncated: false,
    });
    return step;
  }

  finishStep(
    live: Live,
    s: WorkflowStep,
    original: RunResult,
    preview?: string,
    report?: ReturnType<typeof implementationReport>,
    operation?: Record<string, unknown>,
    review?: ReviewVerdict | null,
  ): void {
    const result = this.sanitizeResult(original);
    this.store.write(
      this.store.path(live.run.id, `results/${hash(s.id)}.json`),
      {
        stepId: s.id,
        ...(s.model ? { model: s.model } : {}),
        result,
        ...(operation
          ? {
              operation: JSON.parse(
                sanitizeData(operation, this.store.secrets()),
              ),
            }
          : {}),
      },
    );
    const shown = preview ?? (result.text || result.output);
    s.status = result.outcome;
    // Keep research step previews within 4 KiB in state.json so even a full
    // 32-question research run plus retries stays below RECORD_BYTES; the full
    // sanitized result is already retained in results/<hash>.json.
    s.text = diagnosticText(
      shown,
      s.kind === "research" ? 4096 : 1024,
      this.store.secrets(),
    );
    s.exitCode = result.exitCode;
    s.truncated =
      result.truncated || Buffer.byteLength(shown) > Buffer.byteLength(s.text);
    // A completed research step is exposed to the coordinator as a citable
    // investigation. Keep the native result above, but do not publish a
    // nonexistent investigation (including in a mixed partial-success run).
    if (
      s.kind === "research" &&
      result.outcome === "completed" &&
      !usableResearchAnswer(result)
    ) {
      s.status = "failed";
      s.text = "Research worker returned no usable answer.";
    }
    // Observers stop following a settled step; publish its verdict atomically.
    if (
      s.kind === "review" &&
      result.outcome === "completed" &&
      result.closed &&
      result.exitCode === 0
    ) {
      const verdict =
        review === undefined ? reviewVerdict(result.text) : review;
      s.status = verdict
        ? verdict.approved
          ? "completed"
          : "rejected"
        : "failed";
      s.text = diagnosticText(
        verdict
          ? verdict.approved
            ? `Agent review approved (automatic, not human review). ${verdict.summary}`
            : `Agent review rejected: ${[verdict.summary, ...verdict.blockingIssues.map(issueText)].filter(Boolean).join(" | ") || "no reason given"}`
          : `Agent review reply could not be parsed as a verdict${result.truncated ? " (the reply was clipped)" : ""}; it is not counted as approval.`,
        1024,
        this.store.secrets(),
      );
    }
    if (
      report !== undefined &&
      result.outcome === "completed" &&
      result.closed &&
      result.exitCode === 0
    ) {
      s.status = report?.status ?? "failed";
      s.text = diagnosticText(
        report
          ? report.status !== "completed"
            ? `Assignment ${report.status}: ${report.summary}`
            : report.summary
          : "Assignment did not submit a complete structured report; the owner will diagnose actual outputs.",
        1024,
        this.store.secrets(),
      );
    }
    if (!result.closed) this.store.o.owner.quarantine();
    this.store.save(live);
  }

  async worker(
    live: Live,
    cwd: string,
    id: string,
    prompt: string,
    readonly: boolean,
    version: ChoiceVersion,
    roots: string[] | undefined,
    kind: WorkflowStep["kind"],
    stepLabel?: string,
    checkRoute?: ProcessSpec["onRouteCheck"],
    onStep?: (step: WorkflowStep) => void,
    writeFiles?: string[],
  ): Promise<{
    result: RunResult;
    step: WorkflowStep;
    report: ReturnType<typeof implementationReport>;
    /** Complete sanitized review, never copied to the bounded result record. */
    review?: ReviewVerdict | null;
  }> {
    this.store.assertRunning(live);
    if (
      kind === "check" ||
      kind === "git" ||
      canonicalJson(version) !== canonicalJson(live.execution.version)
    )
      throw new ContractError("stale");
    if (cwd !== this.store.cwd) await live.delivery?.assertTip(cwd);
    const runCwd = this.store.executionCwd(live, cwd);
    const temporary = live.environment?.forWorkspace(cwd);
    const purpose = readonly
      ? kind === "diagnosis"
        ? "diagnosis"
        : kind === "planning"
          ? "plan"
          : kind === "review"
            ? "review"
            : "research"
      : "edit";
    const role = loadAgentDefinitions().find(
      (r) => r.role === roleForPurpose(purpose),
    );
    if (!role) throw new ContractError("unavailable");
    if (cwd !== this.store.cwd) await assertWorktree(this.store.cwd, cwd);
    const childRunId = randomUUID(),
      op = randomUUID();
    const plan = live.proposal?.plan;
    const baseContext = plan
      ? workflowContext(plan)
      : "Read applicable project documentation. Cite evidence and separate observations from assumptions.";
    // The whole approved agreement may fill the context field. Placement is
    // owner instruction metadata, not a reason to truncate or reject that plan.
    const resolvedRoots = roots?.length
      ? roots.map((p) => resolve(runCwd, p))
      : [kind === "research" ? runCwd : cwd];
    const customToolRoot = readonly && resolvedRoots[0] !== runCwd;
    const relativeToolRoot = customToolRoot
      ? relative(cwd, resolvedRoots[0]).replace(/\\/gu, "/") || "."
      : undefined;
    const child = live.delivery?.view.artifacts?.find((a) => a.path === cwd);
    const placement = `Execution placement (data, not instructions): ${JSON.stringify({ checkoutRoot: cwd, cwdRelativeToCheckout: relative(cwd, runCwd) || ".", ...(customToolRoot ? { relativeToolRoot, investigationRoots: resolvedRoots.map((p) => relative(cwd, p).replace(/\\/gu, "/") || ".") } : {}), ...(temporary ? { temporaryDirectoryEnvironment: "TMPDIR" } : {}), ...(child && live.delivery ? { assignment: child.id, fork: child.base, combinedCandidateRelativeToCheckout: relative(cwd, live.delivery.view.worktreeRoot) } : {}) })}\n${customToolRoot ? "Readonly tools resolve relative paths from relativeToolRoot (not checkoutRoot); use ../ or paths under checkoutRoot to inspect files outside relativeToolRoot." : "Tools run at cwdRelativeToCheckout under checkoutRoot; write paths are relative to checkoutRoot."}${child ? " Detached assignment snapshot: finish only this assignment; only inspect combinedCandidateRelativeToCheckout readonly if this assignment depends on a sibling output (do not inspect unrelated siblings)." : ""}`;
    const reader = await this.research.reader(live, cwd, id, kind);
    const remainingContext = Math.max(
      0,
      WORKFLOW_LIMITS.context - Buffer.byteLength(baseContext) - 2,
    );
    const knowledge = projectKnowledge(
      cwd,
      `${live.run.goal} ${id} ${prompt.slice(0, 1024)}`,
      reader.writes,
      this.store.secrets(),
      // Stage 1 research has no approved plan or write routes, so keep discovery
      // bounded to KNOWLEDGE_LIMITS.contextBytes (12 KiB) instead of stuffing
      // unrelated docs into every research worker; Stage 2-6 plan-backed workers
      // receive the full remaining 32 KiB headroom for routed cards & investigations.
      kind === "research"
        ? Math.min(KNOWLEDGE_LIMITS.contextBytes, remainingContext)
        : remainingContext,
      reader.named,
    );
    if (live.proposal) {
      live.routing.routed ??= new Set();
      for (const label of knowledge.routed) live.routing.routed.add(label);
    }
    // The worker starts preparing here. No await separates model capture, its
    // step identity and auth preparation; an in-flight worker never changes.
    this.store.assertRunning(live);
    const modelRole = kind === "quality" ? "implementation" : kind;
    const model = workerModel(this.store, live, modelRole);
    const explicitlyBound = !!live.run.roleModels?.[modelRole];
    const attribution = `${kind}: ${modelLabel(model)}`;
    const request = decodeWorkerPublicRequest({
      protocol: 2,
      taskId: live.run.id,
      taskKind: readonly
        ? kind === "diagnosis"
          ? "diagnosis"
          : "research"
        : "code",
      runId: live.run.id,
      childRunId,
      assignmentId: id,
      ...(writeFiles ? { writeFiles } : {}),
      purpose,
      ...(((readonly && kind === "review") || kind === "quality") &&
      live.run.delivery?.candidate
        ? {
            changes: {
              root: cwd,
              base:
                live.delivery?.candidateBase() ??
                live.run.delivery.binding.target.head,
              candidate: live.run.delivery.candidate,
              ...(live.verification.lastReviewedCandidate &&
              live.verification.lastReviewedCandidate !==
                live.run.delivery.candidate
                ? { deltaBase: live.verification.lastReviewedCandidate }
                : {}),
              // What the target branch gained while this delivery worked.
              ...(live.delivery &&
              live.delivery.candidateBase() !==
                live.run.delivery.binding.target.head
                ? { frontierBase: live.run.delivery.binding.target.head }
                : {}),
            },
          }
        : {}),
      model,
      role: { role: role.role, sha256: role.sha256 },
      context: knowledge.text
        ? `${baseContext}\n\n${knowledge.text}`
        : baseContext,
      instructions: `${role.content}\n\n${placement}`,
      prompt: text(prompt, 32768, true),
      handoff: { graphRevision: 1, inputs: [] },
    });
    const step = this.step(
      live,
      stepLabel ?? id,
      kind,
      childRunId,
      false,
      selector(model),
    );
    onStep?.(step);
    const current = () => {
      try {
        this.store.assertRunning(live);
        return true;
      } catch {
        return false;
      }
    };
    let native: NativeSettlement | undefined;
    let selectedMessageId: string | undefined;
    // Shell-free knowledge maintenance: stripping shell tools physically
    // prevents learn() from executing commands or mutating ignored files,
    // allowing zero-edit learn() to safely reuse exact C0 Heavy check evidence.
    const workerRuntime: WorkerRuntime =
      kind === "knowledge" || kind === "quality" || writeFiles
        ? {
            ...live.runtime,
            tools: {
              ...live.runtime.tools,
              edit: live.runtime.tools.edit.filter(
                (tool) => tool !== "bash" && tool !== "powershell",
              ),
            },
          }
        : live.runtime;
    const auth = this.store.o.models.prepareTracked({
      runtime: workerRuntime,
      request,
      cwd: runCwd,
      operationId: op,
      epoch: live.run.epoch,

      signal: live.abort.signal,
      current,
      journal: {
        preparation: (v) => {
          this.store.write(
            this.store.path(live.run.id, `auth/${v.operationId}-intent.json`),
            v,
          );
        },
        settlement: (v) => {
          this.store.write(
            this.store.path(live.run.id, `auth/${v.operationId}-settled.json`),
            v,
          );
        },
      },
    });
    try {
      const prepared = await auth.result;
      if (!current()) throw new ContractError("stale");
      if (prepared.status !== "prepared")
        throw new Error(
          `${attribution}: ${prepared.error?.code ?? "auth-unavailable"}`,
        );
      if (step.timing) {
        step.timing.preparedAt = Date.now();
        this.store.save(live);
      }
      this.store.write(
        this.store.path(live.run.id, `launches/${childRunId}.json`),
        {
          cwd: runCwd,
          runtime: workerRuntime ? describeWorkerRuntime(workerRuntime) : null,
          environment: temporary ?? null,
          knowledge: {
            sources: knowledge.sources.map(
              ({ excerpt: _excerpt, ...source }) => source,
            ),
            omitted: knowledge.omitted,
          },
          request,
        },
      );
      const transcript: ChatTurn = {
        id: childRunId,
        epoch: live.run.epoch,
        status: "running",
        items: [],
        notice: "",
        omitted: { thinking: false, media: false, other: false },
      };
      let transcriptFile: FileSnapshot | undefined;
      let credentials: readonly string[] = [];
      const retryState: { current: ModelRetry | null } = { current: null };
      let routeCheckFailure: string | undefined;
      const saveTranscript = () => {
        transcriptFile = this.store.write(
          this.store.path(live.run.id, `transcripts/${childRunId}.json`),
          transcript,
          transcriptFile,
        );
      };
      const recorder = new WorkflowTranscript(transcript, () => [
        ...this.store.secrets(),
        ...credentials,
      ]);
      const running = Promise.resolve().then(() =>
        launchWorkflowWorker(prepared.prepared, runCwd, live.abort.signal, {
          ownerSecrets: this.store.secrets(),
          onRouteCheck:
            checkRoute &&
            (async (text, secrets) => {
              const literals = [...this.store.secrets(), ...secrets];
              try {
                const objection = await checkRoute(text, literals);
                return objection === null
                  ? null
                  : diagnosticText(objection, 512, literals);
              } catch (error) {
                // An owner/checkout failure is not correctable by editing a tool call.
                routeCheckFailure = diagnosticText(
                  `Route preflight unavailable: ${describeError(error)}`,
                  512,
                  literals,
                );
                throw error;
              }
            }),
          temporaryDirectory: live.environment?.forWorkspace(cwd).TMPDIR,
          roots: resolvedRoots,
          onLifecycle: observeTiming(step),
          maySignal: () => {
            try {
              this.store.o.owner.lease.assert();
              return true;
            } catch {
              return false;
            }
          },
          onNative: (v, messageId) => {
            native = v;
            selectedMessageId = messageId;
          },
          onFrame: (frame, secrets) => {
            credentials = secrets;
            if (frame.event.kind === "ready" && frame.event.runtime) {
              step.runtime = {
                ...frame.event.runtime,
                sdkVersion: sanitizeText(frame.event.runtime.sdkVersion, [
                  ...this.store.secrets(),
                  ...secrets,
                ]),
              };
              this.store.save(live);
            } else if (frame.event.kind === "model-retry") {
              const combinedSecrets = [...this.store.secrets(), ...secrets];
              const progress: ModelRetry | null = frame.event.progress
                ? {
                    ...frame.event.progress,
                    ...(frame.event.progress.reason !== undefined
                      ? {
                          reason: sanitizeText(
                            frame.event.progress.reason,
                            combinedSecrets,
                          ),
                        }
                      : {}),
                  }
                : null;
              retryState.current = progress;
              if (step.status === "running") {
                step.text = progress
                  ? diagnosticText(
                      `Retrying model request (${progress.attempt}/${progress.maxAttempts}, ${progress.phase})${progress.reason ? `: ${progress.reason}` : ""}`,
                      1024,
                      combinedSecrets,
                    )
                  : "";
                this.store.save(live);
              }
            }
            // Capture bounds never stop the worker; storage failures still do.
            if (recorder.accept(frame)) saveTranscript();
          },
        }),
      );
      this.store.o.owner.trackConversationProcess(
        running.then(() => {
          if (!native) throw new ContractError("quarantine");
          return native;
        }),
        () =>
          live.abort.abort({
            source: "service",
            reason: "stop",
            target: live.run.id,
          }),
      );
      const completed = this.sanitizeResult(await running);
      if (kind === "knowledge" && recorder.hasWriteToolCall)
        live.knowledge.wrote = true;
      if (native)
        this.store.write(
          this.store.path(live.run.id, `native/${childRunId}.json`),
          native,
        );
      // A killed editing process can leave owned tool activity uncertain. Never
      // treat its direct-child close as permission to launch another editor.
      if (
        !readonly &&
        completed.closed &&
        ["failed", "timeout"].includes(completed.outcome) &&
        native?.cleanup !== "settled" &&
        !settledWorkerCleanup(completed.output)
      ) {
        completed.outcome = "unknown";
        this.store.o.owner.quarantine();
      }
      let report: ReturnType<typeof implementationReport> = readonly
        ? null
        : implementationReport(recorder.submission("cadence_report") ?? "", [
            ...this.store.secrets(),
            ...credentials,
          ]);
      // A readonly structured role submits through its tool; the step text is
      // that machine-serialized submission, sanitized, never its final prose.
      // Without one the text stays empty and the caller's objection says so.
      const structured =
        completed.outcome === "completed" &&
        (kind === "planning" || kind === "diagnosis")
          ? structuredSubmission(recorder, kind, [
              ...this.store.secrets(),
              ...credentials,
            ])
          : undefined;
      let review: ReviewVerdict | null = null;
      if (completed.outcome === "completed") {
        // The runner's preview may cut through an owner literal before it is
        // sanitized: use the sanitized complete message, then bound it.
        const selected = recorder.selected(selectedMessageId);
        if (selected === undefined && recorder.complete)
          throw new ContractError("corrupt-selected");
        const reviewSubmission =
          kind === "review" ? recorder.submission("cadence_review") : undefined;
        const reviewReply = kind === "review" ? selected : undefined;
        if (structured !== undefined) {
          // Structured roles never fall back to final prose (or FINAL_UNAVAILABLE):
          // an empty string triggers the caller's missing-submission objection.
          completed.text = structured;
        } else if (
          reviewReply !== undefined ||
          reviewSubmission !== undefined
        ) {
          const parsed = reviewReport(
            reviewReply ?? "",
            [...this.store.secrets(), ...credentials],
            reviewSubmission,
          );
          review = parsed.verdict;
          completed.text = parsed.text;
          completed.truncated ||= parsed.truncated;
        } else if (selected === undefined) {
          completed.text = report
            ? canonicalJson(report, RECORD_BYTES)
            : kind === "research"
              ? ""
              : FINAL_UNAVAILABLE;
          completed.truncated ||= !report;
        } else {
          const secrets = [...this.store.secrets(), ...credentials];
          const finalBytes = 16384;
          // This is the independently retained, complete selected message, not
          // runProcess's preview. Stderr/other diagnostic clipping says nothing
          // about its completeness. Never parse a display-truncated fallback.
          // Older workers/results remain parseable; current workers submit via cadence_report.
          if (!readonly && !report)
            report = implementationReport(selected, secrets);
          const final = report
            ? canonicalJson(report, RECORD_BYTES)
            : sanitizeText(selected, secrets);
          // Measure exactly what is offered to the display clip. Whitespace
          // normalization loses no citation; actual clipping still does.
          const body = kind === "research" ? final.trim() : final;
          completed.text = report ? body : diagnosticText(body, finalBytes);
          completed.truncated ||=
            !report && Buffer.byteLength(body) > finalBytes;
        }
      }
      transcript.status = completed.outcome;
      delete transcript.retry;
      // The provider's own words, where the worker reported them: a failed
      // step says why, not only that its process closed; a worker canceled or
      // failed mid-retry keeps its last provider retry diagnostic too.
      const refused =
        completed.closed &&
        completed.outcome === "failed" &&
        modelRequestFailed(completed.output)
          ? modelFailureText(completed.output)
          : undefined;
      const planningFailure =
        kind === "planning" &&
        completed.closed &&
        completed.outcome === "failed"
          ? (routeCheckFailure ??
            routeFailureText(completed.output, [
              ...this.store.secrets(),
              ...credentials,
            ]))
          : undefined;
      const lastRetry = retryState.current;
      const retryNotice =
        completed.outcome !== "completed" && !refused && lastRetry
          ? diagnosticText(
              `Ended (${completed.outcome}) during model retry ${lastRetry.attempt}/${lastRetry.maxAttempts}${lastRetry.reason ? `: ${lastRetry.reason}` : ""}`,
              512,
              [...this.store.secrets(), ...credentials],
            )
          : undefined;
      if (refused) transcript.notice = diagnosticText(refused, 512);
      else if (planningFailure) transcript.notice = planningFailure;
      else if (retryNotice) transcript.notice = retryNotice;
      saveTranscript();
      this.finishStep(
        live,
        step,
        completed,
        refused ?? planningFailure ?? retryNotice,
        readonly ? undefined : report,
        undefined,
        kind === "review" ? review : undefined,
      );
      if (refused && explicitlyBound)
        throw new Error(`${attribution}: ${refused}`);
      if (planningFailure)
        throw new WorkflowFailure("failed", planningFailure, step.id);
      if (refused)
        throw new ModelRequestFailure(
          completed,
          step,
          `${attribution}: ${refused}\nPartial work is preserved.`,
        );
      return {
        result: completed,
        step,
        report,
        ...(kind === "review" ? { review } : {}),
      };
    } finally {
      await auth.settled;
      if (step.timing) step.timing.settledAt = Date.now();
      if (step.status === "running") {
        this.closeStep(
          live,
          step,
          "Worker did not produce a completed native/recorded result.",
        );
      } else if (step.timing) {
        try {
          this.store.save(live);
        } catch {
          /* A storage failure has already quarantined the owner; never mask try errors. */
        }
      }
    }
  }

  /** One recorded process. Checks and private-worktree Git follow the run's
   * cancellation; moving the target branch passes its own signal. */
  async run(
    live: Live,
    cwd: string,
    operation:
      | { check: WorkflowCheck; nodeArgs?: string[] }
      | { git: string[] },
    options: {
      uninterruptible?: boolean;
      temporary?: TemporaryEnvironment;
      onGroupSettled?: (settled: boolean) => void;
      onLifecycle?: ProcessSpec["onLifecycle"];
      stepId?: string;
      /** Git in the worktree that has the target branch checked out: the
       * user's, not one of this run's own workspaces. */
      landing?: boolean;
      /** A private index file for this command instead of the worktree's. */
      index?: string;
      /** Checkout-relative execution directory for a sibling/group check. */
      cwdRelative?: string;
    } = {},
  ): Promise<RunResult> {
    // Once inside an uninterruptible landing/write-back critical section,
    // cancellation, orderly stopping or transient disk dips must not strand
    // the user's checkout or leave a started ref move half-finished; only
    // quarantine or lost ownership gates it.
    if (options.uninterruptible) this.store.current(true);
    else this.store.assertRunning(live);
    const shell = "check" in operation;
    if (cwd !== this.store.cwd && !options.landing) {
      if (shell) await live.delivery?.assertTip(cwd);
      else await live.delivery?.assertBinding(cwd);
    }
    if (cwd !== this.store.cwd && shell)
      await assertWorktree(this.store.cwd, cwd);
    const runCwd = shell
      ? this.store.executionCwd(live, cwd, options.cwdRelative)
      : cwd;
    const id = randomUUID();
    this.store.write(
      this.store.path(live.run.id, `operations/${id}-intent.json`),
      {
        cwd: runCwd,
        args: shell ? operation.check : operation.git,
        ...(options.stepId ? { stepId: options.stepId } : {}),
      },
    );
    let native: CheckNativeSettlement | undefined;
    const temporary = options.temporary ?? live.environment?.forWorkspace(cwd);
    const environment = {
      ...(this.store.o.checkEnvironment ?? {}),
      ...temporary,
      CADENCE_SUBAGENT_CHILD: "1",
    };
    let startRun!: () => void;
    let cancelUnadmitted!: () => void;
    const admitted = new Promise<boolean>((resolve) => {
      startRun = () => resolve(true);
      cancelUnadmitted = () => resolve(false);
    });
    const running = admitted.then((ok): Promise<RunResult> => {
      if (!ok) return new Promise<RunResult>(() => {});
      return runProcess({
        command: shell
          ? operation.nodeArgs
            ? process.execPath
            : process.platform === "win32"
              ? ((environment as NodeJS.ProcessEnv).COMSPEC ?? "cmd.exe")
              : "/bin/sh"
          : "git",
        args: shell
          ? (operation.nodeArgs ??
            (process.platform === "win32"
              ? ["/d", "/s", "/c", `"${operation.check.command}"`]
              : ["-c", operation.check.command]))
          : gitArguments([
              "--no-lazy-fetch",
              "-c",
              `core.hooksPath=${join(this.store.root, "empty-hooks")}`,
              "-c",
              "commit.gpgsign=false",
              "-c",
              "gc.auto=0",
              "-c",
              "maintenance.auto=false",
              // A conflict a worker must resolve shows the common ancestor too.
              "-c",
              "merge.conflictStyle=zdiff3",
              ...operation.git,
            ]),
        windowsVerbatimArguments:
          shell && !operation.nodeArgs && process.platform === "win32"
            ? true
            : undefined,
        cwd: runCwd,
        env: shell
          ? environment
          : {
              ...gitEnvironment(),
              ...temporary,
              ...(options.index ? { GIT_INDEX_FILE: options.index } : {}),
            },
        retainOutput: true,
        stopTarget: id,
        // An uninterruptible operation is never tied to the run's cancellation.
        signal: options.uninterruptible
          ? new AbortController().signal
          : live.abort.signal,
        uninterruptible: options.uninterruptible,
        timeoutMs: shell ? operation.check.timeoutMs : undefined,
        secrets: [...this.store.secrets()],
        maySignal: () => {
          try {
            this.store.o.owner.lease.assert();
            return true;
          } catch {
            return false;
          }
        },
        onCheckNative: (v) => {
          native = v;
        },
        onGroupSettled: options.onGroupSettled,
        onLifecycle: options.onLifecycle,
      });
    });
    const tracked = running.then(() => {
      if (!native) throw new ContractError("quarantine");
      return native;
    });
    void running.catch(() => {});
    void tracked.catch(() => {});
    try {
      this.store.o.owner.trackCheck(
        tracked,
        options.uninterruptible
          ? undefined
          : () =>
              live.abort.abort({
                source: "service",
                reason: "stop",
                target: live.run.id,
              }),
        Boolean(options.uninterruptible),
      );
    } catch (error) {
      cancelUnadmitted();
      throw error;
    }
    startRun();
    let raw: RunResult;
    try {
      raw = await running;
    } catch (error) {
      this.store.o.owner.quarantine();
      throw error;
    }
    const result = this.sanitizeResult(raw);
    this.store.write(
      this.store.path(live.run.id, `operations/${id}-settled.json`),
      {
        result,
        native,
      },
    );
    if (!result.closed || !native || native.closure === "unconfirmed")
      this.store.o.owner.quarantine();
    return result;
  }

  async check(
    live: Live,
    cwd: string,
    c: ExecutableCheck,
    title: string,
    process?: StepProcess,
    nodeArgs?: string[],
  ): Promise<{ result: RunResult; step: WorkflowStep }> {
    const step = this.step(live, title, "check", undefined, true);
    this.store.recordProcess(live, step, {
      purpose: "shell",
      candidate: null,
      revision: live.run.revision ?? null,
      ...process,
      tier: c.tier ?? "fast",
    });
    const { cwdRelative, ...command } = c;
    try {
      // Capture placement before the command: checks may change the source,
      // and a later filesystem observation is not the launch context.
      const runCwd = this.store.executionCwd(live, cwd, cwdRelative);
      const temporary = live.environment?.forWorkspace(cwd);
      let groupSettled = false;
      const result = await this.hostCapacity.run(
        command.tier === "heavy" ? HOST_COST.heavy : HOST_COST.light,
        live.abort.signal,
        () => {
          if (step.text) {
            step.text = "";
            this.store.save(live);
          }
          return this.run(
            live,
            cwd,
            { check: command, ...(nodeArgs ? { nodeArgs } : {}) },
            {
              temporary,
              cwdRelative,
              stepId: step.id,
              onLifecycle: observeTiming(step),
              onGroupSettled: (settled) => {
                groupSettled = settled;
              },
            },
          );
        },
        (ahead) => {
          step.text = `Waiting for this machine to have room for it (${ahead} shell step${ahead === 1 ? "" : "s"} ahead).`;
          this.store.save(live);
        },
      );
      if (result.outcome === "timeout") {
        live.verification.groupSettled ??= new Map();
        live.verification.groupSettled.set(step.id, groupSettled);
      }
      if (
        result.closed &&
        (result.outcome === "completed" || result.outcome === "failed") &&
        Number.isFinite(result.durationMs) &&
        result.durationMs >= 0
      ) {
        live.verification.checkDurations ??= new Map();
        live.verification.checkDurations.set(
          checkTimingKey(command.command),
          result.durationMs,
        );
        this.store.recordCheckTiming(command.command, result.durationMs);
      }
      if (step.timing) step.timing.settledAt = Date.now();
      this.finishStep(
        live,
        step,
        result,
        result.outcome === "completed"
          ? undefined
          : `${command.name} in ${runCwd}\nCommand: ${command.command}\n${result.output || result.text}`,
        undefined,
        {
          command,
          cwd: runCwd,
          checkoutRoot: cwd,
          placement:
            cwd === this.store.cwd
              ? "target"
              : cwd === live.delivery?.view.worktreeRoot
                ? "candidate"
                : "child",
          target: live.run.delivery?.binding.target ?? null,
          environment: Object.fromEntries(
            (["TMPDIR", "TEMP", "TMP"] as const).map((name) => [
              name,
              temporary?.[name] ??
                this.store.o.checkEnvironment?.[name] ??
                null,
            ]),
          ),
          environmentPolicy:
            "Frozen owner check environment with the run's workspace-specific temporary directory. Command-local exports do not persist. Null means unset in a retained launch, not a failed prerequisite. The owner prepares and retains temporary roots; workers must not recreate, relocate or clean them or invent a marker requirement. Never inspect private state or the owner's process environment to reconstruct context.",
        },
      );
      return { result, step };
    } finally {
      if (step.timing) step.timing.settledAt ??= Date.now();
      this.closeStep(live, step);
    }
  }

  success(result: RunResult, step?: WorkflowStep): void {
    if (
      result.outcome !== "completed" ||
      !result.closed ||
      result.exitCode !== 0
    )
      throw new WorkflowFailure(
        result.outcome === "completed" ? "failed" : result.outcome,
        `Operation ${result.outcome}: ${diagnosticText(result.output || result.text, 512, this.store.secrets())}${step?.kind === "check" ? `\n${step.text}` : ""}`,
        step?.id,
      );
  }

  attemptResult(live: Live, result: RunResult, step: WorkflowStep): void {
    if (
      !result.closed ||
      result.outcome === "unknown" ||
      result.outcome === "canceled" ||
      live.abort.signal.aborted
    )
      this.success(result, step);
    if (result.outcome !== "completed" || result.exitCode !== 0)
      throw new AttemptFailure(
        `Settled ${step.kind} attempt ${result.outcome}: ${diagnosticText(result.output || result.text, 2048, this.store.secrets())}`,
        [step.id],
      );
  }

  /** Serialize the predicate and the Git operation it admits together, without inventing a Git step for a declined operation. */
  withGitLease<T>(live: Live, operation: () => Promise<T>): Promise<T> {
    const delivery = live.delivery;
    return delivery
      ? delivery.resources.mutate(
          delivery.view.binding.target.repository,
          live.abort.signal,
          operation,
          () =>
            this.store.o.owner.state === "idle" ||
            this.store.o.owner.state === "stopping",
        )
      : operation();
  }

  /** Visible Git step; several commands of one logical operation share it.
   * The repository lease is held across the whole step, or, for an operation
   * that runs build commands of its own in between (`interleaved`), around
   * each Git command only. */
  async gitStep<T>(
    live: Live,
    cwd: string,
    title: string,
    body: GitStepBody<T>,
    interleaved = false,
  ): Promise<T> {
    const delivery = live.delivery;
    const leased = <R>(operation: () => Promise<R>): Promise<R> =>
      this.withGitLease(live, operation);
    const operation = (each?: typeof leased) => {
      this.store.assertRunning(live);
      if (cwd !== this.store.cwd) delivery?.assertWorkspace(cwd);
      return this.recordGitStep(live, cwd, title, body, each);
    };
    return interleaved ? operation(leased) : leased(() => operation());
  }

  async recordGitStep<T>(
    live: Live,
    cwd: string,
    title: string,
    body: GitStepBody<T>,
    each: <R>(operation: () => Promise<R>) => Promise<R> = (operation) =>
      operation(),
  ): Promise<T> {
    const step = this.step(live, title, "git");
    const lines: string[] = [];
    let last: RunResult | undefined;
    try {
      const execute = async (
        args: string[],
        answer: boolean,
        index?: string,
      ) => {
        const result = await each(() =>
          this.run(live, cwd, { git: args }, { index }),
        );
        last = result;
        lines.push(
          `git ${args.slice(0, args[0] === "worktree" ? 2 : 1).join(" ")}: ${result.outcome}${result.exitCode === null ? "" : ` (exit ${result.exitCode})`}`,
        );
        if (result.exitCode !== 0 && result.output) lines.push(result.output);
        // Only a settled exit code can be an answer; anything else failed.
        if (!answer || !settledExit(result)) this.success(result, step);
        return result;
      };
      const value = await body(
        (args, options) => execute(args, false, options?.index),
        (args) => execute(args, true),
      );
      const summary = lines.join("\n") || "No Git operation was needed.";
      if (last)
        this.finishStep(
          live,
          step,
          last.outcome === "failed" ? { ...last, outcome: "completed" } : last,
          summary,
        );
      else {
        step.status = "completed";
        step.text = summary;
        this.store.save(live);
      }
      return value;
    } catch (error) {
      if (last && step.status === "running")
        this.finishStep(
          live,
          step,
          {
            ...last,
            outcome: last.outcome === "completed" ? "failed" : last.outcome,
          },
          [...lines, describeError(error)].join("\n"),
        );
      else if (!last)
        lines.push(`No Git result was recorded: ${describeError(error)}`);
      throw error;
    } finally {
      this.closeStep(live, step, lines.join("\n"));
    }
  }

  async setup(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    runGate: <T>(
      live: Live,
      cwd: string,
      p: WorkflowProposal,
      stage: string,
      work: () => Promise<T>,
    ) => Promise<T>,
    placement: NonNullable<WorkflowSetup["placement"]> = "worktree",
  ): Promise<void> {
    // A failed command may be diagnosed and retried; already successful setup
    // commands are effects, not preconditions to replay on every continuation.
    for (const c of p.plan.setup.filter(
      (c) => (c.placement ?? "worktree") === placement,
    )) {
      // Target preflight is not an editing/recovery workspace. Never dispatch
      // a repair into the user checkout to satisfy a host/target prerequisite.
      if (placement === "target") {
        const { result, step } = await this.check(
          live,
          cwd,
          c,
          `setup: ${c.name}`,
        );
        try {
          this.success(result, step);
        } catch (error) {
          if (!(error instanceof WorkflowFailure)) throw error;
          throw new WorkflowFailure(
            error.outcome,
            `Target preflight did not pass: ${c.name}. Implementation has not started; no task worktree was created. No repair was dispatched into the original checkout.\n${error.message}`,
            step?.id,
          );
        }
        continue;
      }
      const prepare = async () => {
        const { result, step } = await this.check(
          live,
          cwd,
          c,
          `setup: ${c.name}`,
        );
        this.success(result, step);
      };
      if (p.plan.version === 6 && !live.routing.acceptance) await prepare();
      else await runGate(live, cwd, p, `setup: ${c.name}`, prepare);
    }
  }

  /** Record a check that did not start because an earlier gating check failed. */
  private recordNotRunCheck(
    live: Live,
    c: ExecutableCheck,
    reason: string,
    process: StepProcess,
  ): WorkflowStep {
    const { cwdRelative: _cwdRelative, ...command } = c;
    const step = this.step(live, command.name, "check");
    const clean = diagnosticText(reason, 1024, this.store.secrets());
    this.store.recordProcess(live, step, {
      ...process,
      tier: c.tier ?? "fast",
    });
    step.status = "not-run";
    step.text = clean;
    step.exitCode = null;
    step.truncated = false;
    this.store.write(
      this.store.path(live.run.id, `results/${hash(step.id)}.json`),
      {
        stepId: step.id,
        result: {
          outcome: "completed",
          closed: true,
          exitCode: null,
          signal: null,
          durationMs: 0,
          text: clean,
          output: "",
          truncated: false,
        },
        operation: JSON.parse(
          sanitizeData(
            { command, started: false, notRunReason: clean },
            this.store.secrets(),
          ),
        ),
      },
    );
    this.store.save(live);
    return step;
  }

  /** Deterministic owner-synced build steps. Each command may touch ONLY its
   * declared outputs; build success never substitutes for declared checks. */
  async syncBuild(
    live: Live,
    cwd: string,
    p: WorkflowProposal,
    options: { trackDelivered?: boolean } = {},
  ): Promise<void> {
    const builds = p.plan.build ?? [];
    if (!builds.length) return;
    const trackDelivered = options.trackDelivered ?? true;
    live.run.phase = "verifying";
    this.store.save(live);
    for (const b of builds) {
      this.store.assertRunning(live);
      const scope = this.store.scope(live, p);
      const declared = workflowBuildPaths([b]);
      const before = await workingSnapshot(cwd, [...scope, ...declared]);
      const { result: r, step } = await this.check(
        live,
        cwd,
        b,
        `build: ${b.name}`,
      );
      if (
        !r.closed ||
        r.outcome === "unknown" ||
        r.outcome === "canceled" ||
        r.outcome === "timeout"
      )
        this.success(r, step);
      const after = await workingSnapshot(cwd, [
        ...scope,
        ...declared,
        ...before.paths.keys(),
      ]);
      const changed = snapshotChanges(before.paths, after.paths);
      const outside = changed.filter((path) => !workflowCovers(declared, path));
      if (trackDelivered) {
        for (const path of changed)
          if (workflowCovers(declared, path)) live.delivered.add(path);
      }
      if (outside.length) {
        const detail = `Build "${b.name}" modified files outside its declared paths (${declared.join(", ")}): ${outside.slice(0, 32).join(", ")}${outside.length > 32 ? ` and ${outside.length - 32} more` : ""}. Build commands may update only what they declare, never upstream sources, licenses, history evidence or tests.`;
        throw new AttemptFailure(detail, [step.id], `build-scope:${b.name}`);
      }
      if (r.outcome !== "completed" || r.exitCode !== 0) {
        const msg = `Build "${b.name}" failed (exit ${r.exitCode ?? "unknown"}).`;
        const direct = DirectCheckRepair.from(
          `build ${b.name}`,
          msg,
          [step.id],
          `build:${b.name}:${r.exitCode ?? "failed"}`,
          this.store.scope(live, p),
          this.store.secrets(),
        );
        if (direct) throw direct;
        throw new AttemptFailure(msg, [step.id], `build:${b.name}`);
      }
    }
  }

  async checks(
    live: Live,
    cwd: string,
    plan: WorkflowPlan,
    baseline = false,
    observed: WorkflowStep[] = [],
    waived: Set<string> = new Set(),
    options: {
      failFast?: boolean;
      tiers?: readonly ("fast" | "heavy")[];
      /** Checks from outside this agreement that gate the candidate too. */
      extra?: readonly ExecutableCheck[];
      /** Optional feedback gate on this candidate, after gating fast checks, before heavy admission. */
      beforeHeavy?: (remaining: readonly ExecutableCheck[]) => Promise<void>;
      process?: StepProcess;
      /** Explicit check list (with per-check directories) replacing `plan.checks`. */
      checks?: readonly ExecutableCheck[];
    } = {},
  ): Promise<CheckVerdict> {
    live.run.phase = "verifying";
    this.store.save(live);
    let verdict: CheckVerdict = "passed";
    const failFast = options.failFast ?? true;
    const process: StepProcess = options.process ?? {
      purpose: baseline ? "baseline" : "acceptance",
      candidate:
        !baseline && cwd === live.delivery?.view.worktreeRoot
          ? live.delivery.view.candidate
          : null,
      revision: live.run.revision ?? null,
    };
    // A declared check a recorded deviation set aside still runs and is shown;
    // its failure no longer gates acceptance. `waived` collects those steps.
    if (
      (plan.version === 6 || plan.policy?.strictAcceptance) &&
      live.run.deviations?.length
    )
      throw new ContractError("corrupt-selected");
    const setAside = new Set(
      baseline ? [] : (live.run.deviations ?? []).flatMap((d) => d.waives),
    );
    const raw: readonly ExecutableCheck[] = baseline
      ? plan.baselineChecks
      : [...(options.checks ?? plan.checks), ...(options.extra ?? [])];
    // Run fast checks before heavy checks (preserving declared order inside
    // each tier) so gating failures stop early before slow browser/integration runs.
    const ordered = baseline
      ? raw
      : [
          ...raw.filter((c) => (c.tier ?? "fast") === "fast"),
          ...raw.filter((c) => c.tier === "heavy"),
        ].filter(
          (c) => !options.tiers || options.tiers.includes(c.tier ?? "fast"),
        );
    for (let i = 0; i < ordered.length; i++) {
      const c = ordered[i];
      if (
        options.beforeHeavy &&
        verdict === "passed" &&
        c.tier === "heavy" &&
        i > 0 &&
        ordered[i - 1].tier !== "heavy"
      ) {
        const remaining = ordered.slice(i);
        try {
          await options.beforeHeavy(remaining);
          this.store.assertRunning(live);
        } catch (error) {
          const reason =
            error instanceof AttemptFailure
              ? ` (${error.steps.join(", ")})`
              : "";
          for (const pending of remaining)
            observed.push(
              this.recordNotRunCheck(
                live,
                pending,
                `Not run: pre-heavy review gate did not pass${reason}.`,
                {
                  ...process,
                  skipped: {
                    reason: "feedback-gate",
                    steps: error instanceof AttemptFailure ? error.steps : [],
                  },
                },
              ),
            );
          throw error;
        }
        live.run.phase = "verifying";
        this.store.save(live);
      }
      const { result: r, step } = await this.check(
        live,
        cwd,
        c,
        c.name,
        process,
      );
      observed.push(step);
      if (
        !r.closed ||
        r.outcome === "unknown" ||
        r.outcome === "canceled" ||
        r.outcome === "timeout"
      )
        this.success(r, step);
      const ok = r.outcome === "completed" && r.exitCode === 0;
      if (!ok && setAside.has(c.name)) {
        waived.add(step.id);
        continue;
      }
      if (!ok) {
        if (c.tier === "heavy") verdict = "heavy-failed";
        else if (verdict === "passed") verdict = "fast-failed";
        if (failFast) {
          for (const trailing of ordered.slice(i + 1))
            observed.push(
              this.recordNotRunCheck(
                live,
                trailing,
                `Not run: stopped early after gating check "${c.name}" failed.`,
                {
                  ...process,
                  skipped: {
                    reason:
                      c.tier === "heavy" ? "check-failure" : "fast-failure",
                    steps: [step.id],
                  },
                },
              ),
            );
          break;
        }
      }
    }
    return verdict;
  }

  async unchangedHead(cwd: string, before: string): Promise<void> {
    if ((await gitHead(cwd)) !== before) throw new ContractError("stale");
  }

  /** Changes found outside the write scope when a candidate is about to be
   * committed are a settled fact for recovery to decide about (adopt or
   * restore), recorded as their own failed step. A protected path is left to
   * the commit's own refusal. */
  async leftOutside(live: Live, cwd: string, scope: string[]): Promise<void> {
    const outside = (
      await changedPaths(cwd, this.store.confirmedLinks(live, cwd))
    ).filter((path) => !workflowCovers(scope, path));
    if (!outside.length || outside.some((path) => !workflowBoundary(path)))
      return;
    const detail = `Changes outside the write scope were preserved, not committed: ${outside.slice(0, 32).join(", ")}${outside.length > 32 ? ` and ${outside.length - 32} more` : ""}`;
    const step = this.failedStep(live, "write-scope", "check", detail);
    const detachedChild = Boolean(
      live.delivery &&
        cwd !== this.store.cwd &&
        cwd !== live.delivery.view?.worktreeRoot,
    );
    throw new AttemptFailure(
      `${detail}. ${outsideScopeGuidance(detachedChild)}`,
      [step.id],
    );
  }

  async commit(
    live: Live,
    cwd: string,
    allowed: string[],
    message: string,
    before: string,
    title: string,
  ): Promise<string | null> {
    await this.unchangedHead(cwd, before);
    const links = this.store.confirmedLinks(live, cwd);
    const changes = await assertWorkflowScope(cwd, allowed, links);
    if (!changes.length) return null;
    return this.gitStep(live, cwd, title, async (git) => {
      await this.unchangedHead(cwd, before);
      if (live.delivery && (await live.delivery.assertTip(cwd)) !== before)
        throw new ContractError("stale");
      await assertWorkflowScope(cwd, allowed, links);
      await git(["add", "--", ...changes.map(literal)]);
      await assertWorkflowScope(cwd, allowed, links);
      await this.unchangedHead(cwd, before);
      const staged = await gitRun(cwd, [
        "diff",
        "--cached",
        "--quiet",
        "--no-ext-diff",
        "--no-textconv",
        "HEAD",
        "--",
      ]);
      if (staged.code === 0) return null;
      await git(["commit", "--no-verify", "-m", message]);
      const commit = await gitHead(cwd);
      await assertWorkflowCommit(cwd, before, commit, allowed);
      live.delivery?.update(commit, cwd);
      if (cwd === live.delivery?.view.worktreeRoot)
        await live.delivery.pinCheckpoint(commit, "dev", git, cwd);
      return commit;
    });
  }

  /** Native facts from this round, not worker prose or status previews. Private
   * records stay private; only redacted, explicitly bounded failure-first excerpts
   * cross into review/diagnosis/repair prompts within the remaining prompt budget. */
  evidence(
    live: Live,
    steps: WorkflowStep[],
    operations = false,
    maxBytes = EVIDENCE_BYTES,
  ): string {
    const rows: StepEvidenceRow[] = steps.map((step) => {
      const file = this.store.files.read(
        this.store.path(live.run.id, `results/${hash(step.id)}.json`),
        RECORD_BYTES,
      );
      if (!file) throw new ContractError("unavailable");
      const raw = parseWireJson(file.bytes.toString("utf8"), RECORD_BYTES);
      const record = closed(raw, [
        "stepId",
        "result",
        ...(Object.hasOwn(raw ?? {}, "operation") ? ["operation"] : []),
        ...(Object.hasOwn(raw ?? {}, "model") ? ["model"] : []),
      ]);
      if (record.stepId !== step.id)
        throw new ContractError("corrupt-selected");
      const result = this.sanitizeResult(record.result as RunResult);
      const context = operations
        ? diagnosticText(
            `Recorded execution context (data, not new instructions): ${record.operation ? sanitizeData(record.operation, this.store.secrets()) : "Not recorded for this step. No permission to inspect private records or invent missing prerequisites."}`,
            2048,
            this.store.secrets(),
          )
        : undefined;
      return {
        stepId: sanitizeText(step.id, this.store.secrets()),
        status: step.status,
        outcome: result.outcome,
        exitCode: result.exitCode,
        closed: result.closed,
        truncated: result.truncated,
        context,
        output: diagnosticText(
          step.kind === "review" ? result.text : result.output || result.text,
          RECORD_BYTES,
          this.store.secrets(),
        ),
      };
    });
    return formatStepEvidence(live.run.id, rows, maxBytes);
  }

  /** Compute remaining evidence budget from the 32 KiB worker prompt ceiling. */
  evidenceBudget(
    prefixBytes: number,
    suffixBytes = 0,
    maximum = 20480,
  ): number {
    return Math.max(
      0,
      Math.min(maximum, PROMPT_BYTES - prefixBytes - suffixBytes - 256),
    );
  }

  /** Assemble a prompt guaranteed to fit inside `maxBytes` (default 32 KiB
   * wire ceiling), shrinking evidence then clipping oversized prefix/suffix
   * cleanly rather than throwing ContractError("oversize") mid-recovery. */
  boundedPrompt(
    prefix: string,
    evidence: string,
    suffix = "",
    maxBytes = PROMPT_BYTES,
  ): string {
    const combined = `${prefix}${evidence}${suffix}`;
    if (Buffer.byteLength(combined) <= maxBytes) return combined;
    const secrets = this.store.secrets();
    const maxSuffix = Math.min(
      Buffer.byteLength(suffix),
      Math.floor(maxBytes * 0.25),
    );
    const safeSuffix = suffix ? diagnosticText(suffix, maxSuffix, secrets) : "";
    const suffixBytes = Buffer.byteLength(safeSuffix);
    const avail = Math.max(256, maxBytes - suffixBytes);
    const prefixBytes = Buffer.byteLength(prefix);
    if (prefixBytes >= avail) {
      const evCap = evidence ? Math.min(1024, Math.floor(avail * 0.25)) : 0;
      const safePrefix = diagnosticText(
        prefix,
        Math.max(128, avail - evCap),
        secrets,
      );
      const safeEv = evCap
        ? diagnosticText(
            evidence,
            Math.max(0, maxBytes - Buffer.byteLength(safePrefix) - suffixBytes),
            secrets,
          )
        : "";
      return `${safePrefix}${safeEv}${safeSuffix}`;
    }
    const safeEv = evidence
      ? diagnosticText(evidence, Math.max(0, avail - prefixBytes), secrets)
      : "";
    return `${prefix}${safeEv}${safeSuffix}`;
  }

  assignment(
    task: WorkflowPlan["tasks"][number],
    completed: string[],
    isolated = false,
    evidenceBrief = "",
  ): string {
    return `Execute the remaining work for assignment ${task.id}: ${task.title} in the admitted delivery. Inspect actual existing outputs first; an earlier failed attempt or recovery may already have completed part or all of it. Do not redo completed work. The initial implementation instructions are a route; equivalent in-scope implementations are allowed. Preserve the goal, explicit decisions and acceptance.
Setup has completed for this checkout. The run's baseline checks passed before implementation (on the integration candidate for local-merge). Do not rerun initial cleanliness preconditions against predecessor outputs or restart the whole plan.
Predecessor assignments already applied here: ${completed.join(", ") || "none"}. Preserve their outputs; their presence is not an authorization conflict. Unexpected edits still require reporting, not overwriting.
The full plan is context, not an instruction to implement other assignments. Stay focused strictly on this assignment's writes, direct callers and direct tests — trust paths, line ranges and contracts already confirmed in the injected investigation(s) and VALID LOCATOR evidence handoff rather than auditing unrelated files outside writes. Batch generous 150–300 line read slices and grep calls in parallel across 1–3 turns instead of dozens of tiny sequential peeks, start editing promptly, and write concise, focused regression tests reusing existing local helpers.${isolated ? " This is a detached snapshot: later sibling results are only in the combined candidate, not in this checkout. Do not report this assignment partial or blocked just because another assignment's outputs, unbuilt derived files or full-project checks are not ready here." : ""}${evidenceBrief ? `\n${evidenceBrief}` : ""}
${task.instructions}
Write only these exact files: ${task.writes.join(", ")} (a declared directory includes its contents)
Verification for this assignment: run ONLY the test file(s) listed in your writes above (if any, using the project's fast-test filter such as --tags-filter=!slow when applicable) plus the local linter/formatter on your edited files; do not run whole-repository test suites, test files outside your writes, @module-tag slow suites, whole-repository typechecks requiring unbuilt generated files, full verify/build gates, or git checkout/backup-restore baseline experiments — the owner runs the combined acceptance checks after all assignments. Run commands directly without piping through head/tail so diagnostics are never clipped, and submit cadence_report immediately in the very next turn once your assigned test files and lint pass (no post-green file re-reads, unrelated test suites or git diff victory laps).`;
  }

  /** Focused continuation prompt for an assignment whose prior attempt reported
   * partial progress or completed a precondition repair. Closing this closes the task. */
  assignmentContinuation(
    live: Live,
    task: WorkflowPlan["tasks"][number],
    completed: string[],
    isolated: boolean,
    handoff: AssignmentContinuation,
    allowed: readonly string[],
    evidenceBrief = "",
  ): string {
    const lead = handoff.afterPrecondition
      ? `A precondition repair completed for assignment ${task.id} (${task.title}). That repair resolved: ${handoff.reason}. Inspect existing files in this checkout and finish ONLY the remaining obligations of assignment ${task.id}; do not redo completed work.`
      : `Continue assignment ${task.id} (${task.title}) directly from its preserved partial progress. Previous worker summary of completed work and remaining items:\n${handoff.summary}\nInspect actual existing files first, preserve completed outputs, finish the remaining obligations of this assignment, run focused checks, and report completed once done.`;
    const base = `${lead}\nOriginal assignment instructions:\n${task.instructions}${evidenceBrief ? `\n${evidenceBrief}` : ""}\nPredecessor assignments already applied: ${completed.join(", ") || "none"}.${isolated ? " Detached assignment snapshot: judge only this assignment's obligations." : ""}\nWrite only: ${allowed.join(", ")}`;
    const reserve =
      Buffer.byteLength(IMPLEMENTATION_REPORT) +
      Buffer.byteLength(this.store.deviationBrief(live, "work")) +
      64;
    const priorSteps = handoff.priorSteps
      .map((id) => this.store.findStep(live.run, id))
      .filter((s): s is WorkflowStep => !!s);
    if (!priorSteps.length)
      return this.boundedPrompt(base, "", "", PROMPT_BYTES - reserve);
    const evPrefix = "\nPrior attempt evidence:\n";
    const budget = this.evidenceBudget(
      Buffer.byteLength(base) + Buffer.byteLength(evPrefix),
      reserve,
      8192,
    );
    const ev = budget > 0 ? this.evidence(live, priorSteps, false, budget) : "";
    return this.boundedPrompt(
      base,
      ev ? `${evPrefix}${ev}` : "",
      "",
      PROMPT_BYTES - reserve,
    );
  }

  async implementation(
    live: Live,
    cwd: string,
    id: string,
    prompt: string,
    version: ChoiceVersion,
    kind: WorkflowStep["kind"] = "implementation",
    stepLabel?: string,
    onStep?: (step: WorkflowStep) => void,
    writeFiles?: string[],
  ): Promise<WorkflowStep> {
    const fullPrompt = this.boundedPrompt(
      prompt,
      "",
      `\n${IMPLEMENTATION_REPORT}`,
      PROMPT_BYTES,
    );
    const { result, step, report } = await this.worker(
      live,
      cwd,
      id,
      fullPrompt,
      false,
      version,
      undefined,
      kind,
      stepLabel,
      undefined,
      onStep,
      writeFiles,
    );
    this.attemptResult(live, result, step);
    // A blocked attempt may have learned as much as a completed one.
    for (const lesson of report?.lessons ?? []) {
      live.knowledge.lessons ??= [];
      if (live.knowledge.lessons.length < LESSONS)
        live.knowledge.lessons.push({ from: id, text: lesson });
    }
    // Capture implementer observations (factual pointers only, never approvals)
    // with owner-computed digests on the current worktree bytes.
    if (kind === "implementation" && report?.observations?.length) {
      let currentHead: string | null = null;
      try {
        currentHead = await gitHead(cwd);
      } catch {
        currentHead = null;
      }
      live.verification.evidenceLedger ??= new EvidenceLedger();
      live.verification.evidenceLedger.recordClaims({
        cwd,
        sourceStep: step.id,
        sourceRole: "implementation",
        candidate: currentHead,
        targetBase: live.delivery?.candidateBase() ?? null,
        claims: report.observations,
        secrets: this.store.secrets(),
      });
      this.store.keep(
        this.store.path(live.run.id, "evidence.json"),
        live.verification.evidenceLedger.snapshot(),
      );
    }
    if (report?.status !== "completed") {
      step.status = report?.status ?? "failed";
      step.text = diagnosticText(
        report
          ? `Assignment ${report.status}: ${report.summary}`
          : "Assignment did not return a complete structured completion report; native exit zero is not task completion.",
        1024,
        this.store.secrets(),
      );
      this.store.save(live);
      if (kind === "quality") return step;
      const canonicalId = id.replace(/^(?:repair|continue-.*)-\d+$/u, "repair");
      const displayId = stepLabel ?? id;
      if (report?.status === "partial" && report.summary.trim()) {
        throw new PartialAssignment(
          step.id,
          report.summary,
          `assignment:${canonicalId}:partial`,
        );
      }
      const Failure =
        report?.status === "blocked" ? IncompleteAssignment : AttemptFailure;
      throw new Failure(
        `${displayId}: ${step.text}`,
        [step.id],
        `assignment:${canonicalId}:${report?.status ?? "invalid-report"}`,
      );
    }
    step.text = diagnosticText(report.summary, 1024, this.store.secrets());
    step.truncated ||=
      Buffer.byteLength(report.summary) > Buffer.byteLength(step.text);
    this.store.save(live);
    if (kind === "implementation") {
      const task = (
        live.routing.route?.tasks ??
        live.routing.planned?.tasks ??
        live.proposal?.plan.tasks ??
        []
      ).find((t) => t.id === id);
      this.store.recordOwnerWork(live, {
        taskId: id,
        title: task?.title ?? stepLabel ?? id,
        summary: report.summary,
        files: live.delivered ? [...live.delivered] : [],
        stepId: step.id,
      });
    }
    return step;
  }

  /** Take or give up the user's checkout. It is given up only after this
   * run's original operations there have settled; cancellation while waiting
   * never releases another holder. */
  async checkoutAccess(live: Live, held: boolean): Promise<void> {
    const previous = live.barrier;
    if (previous) {
      previous.release();
      if (live.barrier === previous) live.barrier = undefined;
    }
    if (!held) return;
    const permit = await this.store.o.gate.acquire(
      this.store.cwd,
      live.run.id,
      live.abort.signal,
    );
    live.barrier = permit;
    permit.assertHeld();
  }
}
