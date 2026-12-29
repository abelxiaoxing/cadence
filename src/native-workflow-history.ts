/** Deterministic workflow inspection, independent of model availability and mode. */
import { randomUUID } from "node:crypto";
import { type NativeViews, pretty, value } from "./native-history.ts";
import {
  formatAmendmentCliSummary,
  formatBreakerCliPrompt,
  formatEpicCliReport,
} from "./native-workflow-summary.ts";
import {
  type AmendmentDecision,
  type CircuitBreakerDecision,
  currentAmendment,
} from "./service/contracts/epic.ts";
import { modelLabel, readableRoleModels } from "./service/contracts/models.ts";
import type { WorkbenchResult } from "./service/contracts/workbench.ts";
import {
  hasReviewHistory,
  readableDeliveryRun,
  type WorkflowRun,
  workflowDiagnostics,
} from "./service/contracts/workflow.ts";
import type { ServiceClient } from "./service-client.ts";
import { ContractError } from "./service-contract.ts";
import { diagnosticText } from "./verification-diagnostics.ts";

async function resolveBreakerAction(
  client: ServiceClient,
  ui: NativeViews,
  run: WorkflowRun,
): Promise<void> {
  const active = run.epic?.activeBreaker ?? run.epic?.activePause;
  if (!active) return;
  const hasPendingDraft = Boolean(run.epic?.pendingDraft);
  const prompt = formatBreakerCliPrompt(run);
  if (prompt) await ui.show(prompt);
  const allowedOptions = hasPendingDraft
    ? active.options.filter((opt) => opt === "abort")
    : active.options;
  const decision = await ui.select(
    `Paused workflow • wave ${active.waveIndex + 1} (${active.reason})`,
    [...allowedOptions, "Return"],
  );
  if (
    !decision ||
    decision === "Return" ||
    !allowedOptions.includes(decision as CircuitBreakerDecision)
  )
    return;
  const note = await ui.input(
    "Optional resolution note (leave empty for none)",
  );
  ui.current();
  const confirmed = await ui.confirm(
    `Confirm decision: ${decision}?`,
    `Run ${run.id}\nWave ${active.waveIndex + 1} (${active.reason})\nDecision: ${decision}${note?.trim() ? `\nNote: ${note.trim()}` : ""}`,
  );
  if (!confirmed) return;
  const reply = await client.workbenchCommand(
    {
      kind: "workflow-resume",
      commandId: randomUUID(),
      runId: run.id,
      breakerId: active.id,
      decision: decision as CircuitBreakerDecision,
      ...(note?.trim() ? { note: note.trim() } : {}),
      ...(run.epic?.controlRevision !== undefined
        ? { controlRevision: run.epic.controlRevision }
        : {}),
    },
    ui.signal,
  );
  ui.current();
  const isBreaker = Boolean(run.epic?.activeBreaker);
  if (reply.kind === "error") {
    ui.notify(
      `${isBreaker ? "Circuit breaker" : "Pause"} decision refused: ${reply.error.code}`,
    );
  } else {
    ui.notify(
      `${isBreaker ? "Circuit breaker" : "Pause"} decision "${decision}" accepted.`,
    );
  }
}

async function resolveAmendmentAction(
  client: ServiceClient,
  ui: NativeViews,
  run: WorkflowRun,
): Promise<void> {
  if (!run.epic?.pendingDraft) return;
  const replyRead = await client.workbenchRead(
    { kind: "workflow-amendment", id: run.id },
    ui.signal,
  );
  ui.current();
  const read = replyRead.kind === "ok" ? replyRead.value : undefined;
  const view =
    read?.kind === "workflow-amendment" && read.runId === run.id
      ? read.amendment
      : undefined;
  const review = currentAmendment(run.epic, view);
  if (!review) {
    ui.notify(
      `Amendment draft unavailable: ${view?.diagnostic ?? "Draft changed or details incomplete. Refresh and review again."}`,
    );
    return;
  }
  const pointer = review.pending;
  const summaryText = formatAmendmentCliSummary(run, review);
  if (diagnosticText(summaryText, Number.MAX_SAFE_INTEGER) !== summaryText) {
    ui.notify("Amendment details require redaction; confirmation is disabled.");
    return;
  }
  await ui.show(summaryText);
  const choice = await ui.select(
    `Plan amendment R${pointer.baseRevision} -> R${pointer.baseRevision + 1}`,
    ["Apply & Resume", "Apply (stay paused)", "Dismiss", "Return"],
  );
  if (!choice || choice === "Return") return;
  const decision: AmendmentDecision =
    choice === "Apply & Resume"
      ? "apply-and-resume"
      : choice === "Apply (stay paused)"
        ? "apply"
        : "dismiss";
  const confirmed = await ui.confirm(
    `Confirm "${choice}" for R${pointer.baseRevision} -> R${pointer.baseRevision + 1}?`,
    summaryText,
  );
  if (!confirmed) return;
  const reply = await client.workbenchCommand(
    {
      kind: "workflow-amend-decision",
      commandId: randomUUID(),
      runId: run.id,
      draftDigest: pointer.draftDigest,
      decision,
      ...(run.epic?.controlRevision !== undefined
        ? { controlRevision: run.epic.controlRevision }
        : {}),
    },
    ui.signal,
  );
  ui.current();
  if (reply.kind === "error") {
    ui.notify(`Amendment decision refused: ${reply.error.code}`);
    return;
  }
  const receipt =
    reply.value.kind === "workflow" ? reply.value.receipt : undefined;
  if (
    decision === "apply-and-resume" &&
    receipt?.resumeStatus === "not-started"
  ) {
    ui.notify(
      `Revision R${receipt.appliedContractRevision} applied, but resume did not start: ${receipt.resumeError ?? "unknown reason"}`,
    );
  } else {
    ui.notify(`Amendment "${choice}" accepted.`);
  }
}

async function pauseWorkflowAction(
  client: ServiceClient,
  ui: NativeViews,
  run: WorkflowRun,
  mode: "after-wave" | "now" | "cancel-pending",
): Promise<void> {
  const reply = await client.workbenchCommand(
    {
      kind: "workflow-pause",
      commandId: randomUUID(),
      runId: run.id,
      mode,
      ...(run.epic?.activeExecutionId
        ? { executionId: run.epic.activeExecutionId }
        : {}),
      ...(run.epic?.controlRevision !== undefined
        ? { controlRevision: run.epic.controlRevision }
        : {}),
    },
    ui.signal,
  );
  ui.current();
  if (reply.kind === "error") {
    ui.notify(`Pause request refused: ${reply.error.code}`);
  } else {
    ui.notify(
      mode === "after-wave"
        ? "Will pause after current wave finishes."
        : mode === "now"
          ? "Immediate pause requested; settling at nearest safe point."
          : "Pending pause canceled.",
    );
  }
}

async function toggleBreakpointAction(
  client: ServiceClient,
  ui: NativeViews,
  run: WorkflowRun,
): Promise<void> {
  const epic = run.epic;
  if (!epic || epic.schema !== "cadence-epic/2") return;
  const pendingWaves = epic.waves.filter(
    (w) => w.status === "pending" && w.milestoneIds[0],
  );
  if (!pendingWaves.length) return;
  const current = new Set(epic.breakpoints ?? []);
  const labels = pendingWaves.map((w) => {
    const mid = w.milestoneIds[0];
    return `${current.has(mid) ? "[BP] " : "[  ] "}Wave ${w.index + 1} • ${mid}`;
  });
  const selected = await ui.select("Toggle wave breakpoint", [
    ...labels,
    "Return",
  ]);
  if (!selected || !labels.includes(selected)) return;
  const mid = pendingWaves[labels.indexOf(selected)].milestoneIds[0];
  if (current.has(mid)) current.delete(mid);
  else current.add(mid);
  const reply = await client.workbenchCommand(
    {
      kind: "workflow-breakpoints",
      commandId: randomUUID(),
      runId: run.id,
      breakpoints: [...current],
      ...(epic.controlRevision !== undefined
        ? { controlRevision: epic.controlRevision }
        : {}),
    },
    ui.signal,
  );
  ui.current();
  if (reply.kind === "error") {
    ui.notify(`Breakpoint update refused: ${reply.error.code}`);
  } else {
    ui.notify(
      current.has(mid)
        ? `Breakpoint set before ${mid}.`
        : `Breakpoint removed from ${mid}.`,
    );
  }
}

async function rollbackWaveAction(
  client: ServiceClient,
  ui: NativeViews,
  run: WorkflowRun,
): Promise<void> {
  const checkpoints = (run.epic?.waves ?? []).filter(
    (wave) => wave.checkpointRef && wave.checkpointCommit,
  );
  if (!checkpoints.length) return;
  const labels = checkpoints.map(
    (wave) =>
      `Wave ${wave.index + 1} • ${wave.checkpointRef} @ ${wave.checkpointCommit?.slice(0, 7)}`,
  );
  const selected = await ui.select("Select wave checkpoint to restore", [
    ...labels,
    "Return",
  ]);
  if (!selected || !labels.includes(selected)) return;
  const wave = checkpoints[labels.indexOf(selected)];
  const confirmed = await ui.confirm(
    `Rollback target branch to Wave ${wave.index + 1}?`,
    `Run ${run.id}\nCheckpoint: ${wave.checkpointRef}\nCommit: ${wave.checkpointCommit}\nWaves after Wave ${wave.index + 1} will be reset to pending.`,
  );
  if (!confirmed) return;
  const reply = await client.workbenchCommand(
    {
      kind: "workflow-rollback",
      commandId: randomUUID(),
      runId: run.id,
      waveIndex: wave.index,
    },
    ui.signal,
  );
  ui.current();
  if (reply.kind === "error") {
    ui.notify(`Wave rollback refused: ${reply.error.code}`);
  } else {
    ui.notify(`Wave ${wave.index + 1} rollback accepted.`);
  }
}

export async function workflowDetails(
  client: ServiceClient,
  ui: NativeViews,
  id: string,
): Promise<void> {
  let before: number | undefined;
  for (;;) {
    const view = value(
      await client.workbenchRead(
        { kind: "workflow", id, ...(before === undefined ? {} : { before }) },
        ui.signal,
      ),
    );
    ui.current();
    if (
      view.kind !== "workflow" ||
      view.response.type !== "run" ||
      view.response.run.id !== id
    )
      throw new ContractError("invalid");
    const run = view.response.run;
    const epicReport = formatEpicCliReport(run);
    await ui.show(
      `${run.goal}\n${run.id} • ${run.status} / ${run.stage ? `${run.stage} · ` : ""}${run.phase}\n${run.notice}${epicReport ? `\n\n${epicReport}` : ""}\n${workflowDiagnostics(run)}\n${readableRoleModels(run.roleModels, run.execution?.model ? modelLabel(run.execution.model) : "not recorded", !!run.roleModels?.review)}\nModel changes: ${pretty(run.modelChanges ?? [])}\n${readableDeliveryRun(run)}\nMerged commit: ${run.mergedCommit ?? "none"}\n${hasReviewHistory(run) ? "Automatic Agent review is not human review." : run.quality ? `Quality cleanup: ${pretty(run.quality)}.` : ""} Step summaries are previews; select a step for its retained result.\n${pretty(run.steps)}`,
    );
    const hasPendingAmendment = Boolean(run.epic?.pendingDraft);
    const hasBreaker = Boolean(run.epic?.activeBreaker);
    const hasPause = Boolean(run.epic?.activePause);
    const pauseActionLabel = hasBreaker
      ? "Resolve circuit breaker"
      : hasPause
        ? "Resolve pause / resume"
        : null;
    const isRunningV2 =
      run.status === "running" && run.epic?.schema === "cadence-epic/2";
    const hasPendingPause = run.epic?.pauseRequest?.mode === "after-wave";
    const isSettlingPauseNow = run.epic?.pauseRequest?.mode === "now";
    const canEditBreakpoints =
      run.epic?.schema === "cadence-epic/2" &&
      (run.status === "running" || run.status === "paused") &&
      run.epic.waves.some((w) => w.status === "pending" && w.milestoneIds[0]);
    const hasCheckpoints = Boolean(
      run.epic?.waves.some((w) => w.checkpointRef && w.checkpointCommit),
    );
    const labels = run.steps.map(
      (s, i) => `${i + 1}. ${s.kind} • ${s.id} • ${s.status}`,
    );
    const selected = await ui.select(
      hasBreaker || hasPause || run.status === "paused"
        ? "Workflow details • paused"
        : "Workflow details • readonly",
      [
        ...(hasPendingAmendment ? ["Review pending plan amendment"] : []),
        ...(pauseActionLabel ? [pauseActionLabel] : []),
        ...(isRunningV2 && !isSettlingPauseNow
          ? [
              hasPendingPause
                ? "Cancel pending pause"
                : "Pause after current wave",
              "Pause now",
            ]
          : []),
        ...(canEditBreakpoints ? ["Toggle wave breakpoint"] : []),
        ...(hasCheckpoints ? ["Rollback to wave checkpoint"] : []),
        ...labels,
        ...((run.stepsBefore ?? 0) > 0 ? ["Earlier steps"] : []),
        ...(before !== undefined ? ["Latest steps"] : []),
        "Refresh",
        "Return",
      ],
    );
    if (selected === "Review pending plan amendment") {
      await resolveAmendmentAction(client, ui, run);
      continue;
    }
    if (pauseActionLabel && selected === pauseActionLabel) {
      await resolveBreakerAction(client, ui, run);
      continue;
    }
    if (selected === "Pause after current wave") {
      await pauseWorkflowAction(client, ui, run, "after-wave");
      continue;
    }
    if (selected === "Pause now") {
      await pauseWorkflowAction(client, ui, run, "now");
      continue;
    }
    if (selected === "Cancel pending pause") {
      await pauseWorkflowAction(client, ui, run, "cancel-pending");
      continue;
    }
    if (selected === "Toggle wave breakpoint") {
      await toggleBreakpointAction(client, ui, run);
      continue;
    }
    if (selected === "Rollback to wave checkpoint") {
      await rollbackWaveAction(client, ui, run);
      continue;
    }
    if (selected === "Earlier steps") {
      before = run.stepsBefore;
      continue;
    }
    if (selected === "Latest steps") {
      before = undefined;
      continue;
    }
    if (selected === "Refresh") continue;
    if (!selected || !labels.includes(selected)) return;
    const step = run.steps[labels.indexOf(selected)];
    const choice = await ui.select("Retained step evidence", [
      "Full result",
      ...(step.childRunId ? ["Subagent transcript"] : []),
      "Return",
    ]);
    if (choice === "Full result") {
      const result = value(
        await client.workbenchRead(
          { kind: "workflow-detail", id, stepId: step.id },
          ui.signal,
        ),
      );
      ui.current();
      if (result.kind !== "file" || result.path !== `workflow/${id}/${step.id}`)
        throw new ContractError("invalid");
      await ui.show(
        `${result.limited ? "Limited retained result" : "Retained result"}\n${result.text}`,
      );
    } else if (choice === "Subagent transcript") {
      const result = value(
        await client.workbenchRead(
          { kind: "workflow-transcript", id, stepId: step.id },
          ui.signal,
        ),
      );
      ui.current();
      if (
        result.kind !== "workflow-transcript" ||
        result.runId !== id ||
        result.stepId !== step.id
      )
        throw new ContractError("invalid");
      const turn = result.turn;
      await ui.show(
        turn
          ? `${turn.status}\n${turn.notice}\nOmitted content: ${pretty(turn.omitted)}\n${turn.items.map((item) => `${item.role} ${item.name}${item.error ? " (error)" : ""}\n${item.args}\n${item.text}`).join("\n\n")}`
          : "Transcript unavailable; no outcome inferred.",
      );
    }
  }
}
export async function workflowHistory(
  client: ServiceClient,
  ui: NativeViews,
): Promise<void> {
  let after: string | null = null;
  let scan: string | undefined;
  const previous: (string | null)[] = [];
  for (;;) {
    const page: WorkbenchResult = value(
      await client.workbenchRead(
        { kind: "workflow-history", after, ...(scan ? { scan } : {}) },
        ui.signal,
      ),
    );
    ui.current();
    if (page.kind === "workflow-history-progress") {
      if (page.after !== after) throw new ContractError("invalid");
      const choice = await ui.select(
        "Scanning workflow IDs • no complete page yet",
        ["Continue scanning", "Return"],
      );
      if (choice !== "Continue scanning") return;
      scan = page.scan;
      continue;
    }
    if (page.kind !== "workflow-history") throw new ContractError("invalid");
    scan = undefined;
    const labels = page.entries.map((e, i) => {
      const epic = e.run?.epic;
      const epicTag = epic
        ? ` • wave ${Math.min(epic.currentWave + 1, Math.max(1, epic.totalWaves))}/${Math.max(1, epic.totalWaves)}${epic.activeBreaker ? ` (${epic.activeBreaker.reason})` : ""}`
        : "";
      return `${i + 1}. ${e.run?.goal ?? e.id} • ${e.run?.status ?? "unavailable"}${epicTag}`;
    });
    const selected = await ui.select(
      "Workflow history • ID order; listing may change, selected IDs never rebase",
      [
        ...labels,
        ...(page.next ? ["Next page"] : []),
        ...(previous.length ? ["Previous page"] : []),
        "Return",
      ],
    );
    if (selected === "Next page" && page.next) {
      previous.push(after);
      after = page.next;
    } else if (selected === "Previous page") after = previous.pop() ?? null;
    else if (selected && labels.includes(selected)) {
      const entry = page.entries[labels.indexOf(selected)];
      if (entry.run) await workflowDetails(client, ui, entry.id);
      else
        await ui.show(
          `Workflow ${entry.id} is unreadable. Retained bytes are untouched; no outcome inferred.`,
        );
    } else return;
  }
}
