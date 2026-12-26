/** Deterministic workflow inspection, independent of model availability and mode. */
import { randomUUID } from "node:crypto";
import { type NativeViews, pretty, value } from "./native-history.ts";
import {
  formatBreakerCliPrompt,
  formatEpicCliReport,
} from "./native-workflow-summary.ts";
import type { CircuitBreakerDecision } from "./service/contracts/epic.ts";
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

async function resolveBreakerAction(
  client: ServiceClient,
  ui: NativeViews,
  run: WorkflowRun,
): Promise<void> {
  const breaker = run.epic?.activeBreaker;
  if (!breaker) return;
  const prompt = formatBreakerCliPrompt(run);
  if (prompt) await ui.show(prompt);
  const decision = await ui.select(
    `Circuit breaker • wave ${breaker.waveIndex + 1} (${breaker.reason})`,
    [...breaker.options, "Return"],
  );
  if (
    !decision ||
    decision === "Return" ||
    !breaker.options.includes(decision as CircuitBreakerDecision)
  )
    return;
  const note = await ui.input(
    "Optional resolution note (leave empty for none)",
  );
  ui.current();
  const confirmed = await ui.confirm(
    `Confirm circuit breaker decision: ${decision}?`,
    `Run ${run.id}\nWave ${breaker.waveIndex + 1} (${breaker.reason})\nDecision: ${decision}${note?.trim() ? `\nNote: ${note.trim()}` : ""}`,
  );
  if (!confirmed) return;
  const reply = await client.workbenchCommand(
    {
      kind: "workflow-resume",
      commandId: randomUUID(),
      epoch: run.epoch,
      runId: run.id,
      breakerId: breaker.id,
      decision: decision as CircuitBreakerDecision,
      ...(note?.trim() ? { note: note.trim() } : {}),
    },
    ui.signal,
  );
  ui.current();
  if (reply.kind === "error") {
    ui.notify(`Circuit breaker decision refused: ${reply.error.code}`);
  } else {
    ui.notify(`Circuit breaker decision "${decision}" accepted.`);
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
      epoch: run.epoch,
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
    const hasBreaker = Boolean(run.epic?.activeBreaker);
    const hasCheckpoints = Boolean(
      run.epic?.waves.some((w) => w.checkpointRef && w.checkpointCommit),
    );
    const labels = run.steps.map(
      (s, i) => `${i + 1}. ${s.kind} • ${s.id} • ${s.status}`,
    );
    const selected = await ui.select(
      hasBreaker || run.status === "paused"
        ? "Workflow details • paused (circuit breaker)"
        : "Workflow details • readonly",
      [
        ...(hasBreaker ? ["Resolve circuit breaker"] : []),
        ...(hasCheckpoints ? ["Rollback to wave checkpoint"] : []),
        ...labels,
        ...((run.stepsBefore ?? 0) > 0 ? ["Earlier steps"] : []),
        ...(before !== undefined ? ["Latest steps"] : []),
        "Refresh",
        "Return",
      ],
    );
    if (selected === "Resolve circuit breaker") {
      await resolveBreakerAction(client, ui, run);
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
