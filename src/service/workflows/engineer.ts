/** One editing process. A report is a synchronization point, never a receipt.
 * The child cannot proceed until the owner returns feedback or closes the call. */
import { randomBytes } from "node:crypto";
import type { EngineerTurn, OwnerFeedback } from "../../route-session.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type { WorkflowStep } from "../contracts/workflow.ts";
import type { FileSnapshot } from "../private-files.ts";
import { AcceptanceInputError } from "../workflow-acceptance.ts";
import { AttemptFailure, ConflictRepair } from "../workflow-controller.ts";
import { implementationReport } from "../workflow-report.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import { isDispatchAborted, type Live } from "./types.ts";

export const MAX_WARM_FEEDBACK_ROUNDS = 4;
export const MAX_SPEC_AMENDMENT_ROUNDS = 4;
export class EngineerExhausted extends Error {}
export class EngineerCrashed extends Error {}
export type Report = NonNullable<ReturnType<typeof implementationReport>>;

/** Same failure twice on different edits is useful feedback. A third identical
 * diagnostic or an unchanged submission is not progress. */
export function failureKey(text: string) {
  return text
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/giu, "#")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gu, "#")
    .replace(/\s+/gu, " ")
    .trim();
}

export class EngineerSession {
  private readonly store: WorkflowStore;
  private readonly runner: WorkflowRunner;
  private readonly live: Live;
  private readonly cwd: string;
  constructor(
    store: WorkflowStore,
    runner: WorkflowRunner,
    live: Live,
    cwd: string,
  ) {
    this.store = store;
    this.runner = runner;
    this.live = live;
    this.cwd = cwd;
  }

  async run<T>(
    id: string,
    prompt: string,
    boundaries: () => Omit<EngineerTurn, "prompt">,
    check: (report: Report) => Promise<T>,
    observedFiles?: () => readonly string[] | undefined,
  ) {
    const live = this.live,
      runner = this.runner,
      store = this.store,
      cwd = this.cwd;
    const initial = { prompt, ...boundaries() };
    const seen = new Map<string, number>();
    let rounds = 0;
    let exemptRounds = 0;
    const amendments: string[] = [];
    let done: { report: Report; value: T } | undefined;
    let failure: { error: unknown } | undefined;
    // Tickets live only in this launch. Losing one leaves an unknown receipt;
    // no later worker (including a retry of the same Wave) can finish it.
    const pending = new Map<
      string,
      { keyDigest: string; step: string; file: FileSnapshot }
    >();
    let checking = false;
    const checkpoint = async (
      text: string,
      secrets: readonly string[],
      stepId?: string,
    ): Promise<OwnerFeedback> => {
      if (done || failure || checking) throw new ContractError("stale");
      if (text.startsWith("generation:")) {
        store.assertRunning(live);
        if (
          !stepId ||
          !live.run.steps.some(
            (s) =>
              s.id === stepId &&
              s.kind === "implementation" &&
              s.status === "running",
          )
        )
          throw new ContractError("stale");
        const path = (digest: string) =>
          store.path(live.run.id, `generation/${digest}.json`);
        const keyDigest = /^generation:reserve:([a-f0-9]{64})$/u.exec(
          text,
        )?.[1];
        if (keyDigest) {
          // No await: the sole owner checks for any prior disposition and
          // exclusively creates + syncs the reservation before replying.
          const target = path(keyDigest);
          if (store.files.read(target))
            return { generation: "duplicate", prompt: "" };
          const ticket = randomBytes(16).toString("hex");
          const file = store.write(target, {
            keyDigest,
            step: stepId,
            status: "unknown",
          });
          pending.set(ticket, { keyDigest, step: stepId, file });
          return { generation: "reserved", ticket, prompt: "" };
        }
        const finish =
          /^generation:(succeeded|failed|unknown):([a-f0-9]{32})$/u.exec(text);
        if (!finish) throw new ContractError("stale");
        const claim = pending.get(finish[2]);
        if (!claim || claim.step !== stepId) throw new ContractError("stale");
        pending.delete(finish[2]);
        // An unexecuted nested call already has its durable unknown receipt.
        if (finish[1] !== "unknown")
          store.write(
            path(claim.keyDigest),
            { keyDigest: claim.keyDigest, step: stepId, status: finish[1] },
            claim.file,
          );
        return { generation: "recorded", prompt: "" };
      }
      if (pending.size) throw new ContractError("stale");
      checking = true;
      let feedback: string;
      let submitted = false;
      try {
        store.assertRunning(live);
        const report = implementationReport(text, secrets);
        if (!report)
          throw new AcceptanceInputError(
            "Report a summary and status completed, blocked or spec_dispute.",
          );
        if (report.status === "blocked")
          throw new Error("Engineer blocked: " + report.summary);
        submitted = true;
        done = { report, value: await check(report) };
        return null;
      } catch (error) {
        if (
          !(
            error instanceof AttemptFailure ||
            error instanceof AcceptanceInputError
          ) ||
          error instanceof ConflictRepair ||
          isDispatchAborted(live)
        ) {
          failure = { error };
          return null;
        }
        const steps =
          error instanceof AttemptFailure
            ? error.steps
                .map((key) => store.findStep(live.run, key))
                .filter((s): s is WorkflowStep => s?.status === "failed")
            : [];
        const evidence = steps.length
          ? runner.evidence(live, steps, true, 6144)
          : "";
        const diagnostic = diagnosticText(
          `${error.message}\n${evidence}`,
          8192,
          secrets,
        );
        const exempt =
          (error as { countTowardFeedbackLimit?: boolean })
            .countTowardFeedbackLimit === false;
        const record = runner.checkpoint(
          live,
          `${id}-feedback`,
          diagnostic,
          !exempt,
        );
        if (exempt) {
          if (++exemptRounds > MAX_SPEC_AMENDMENT_ROUNDS) {
            failure = {
              error: new EngineerExhausted(
                `Feedback stopped at ${record.id}: exceeded ${MAX_SPEC_AMENDMENT_ROUNDS} spec-amendment rounds. ${diagnostic}`,
              ),
            };
            return null;
          }
          amendments.push(diagnostic);
          feedback =
            'Apply the authorized change in this checkout and submit cadence_report with status "completed" for full verification.';
        } else {
          const key = failureKey(
            error.message + " " + steps.map((s) => s.text).join(" "),
          );
          const repeats = (seen.get(key) ?? 0) + 1;
          seen.set(key, repeats);
          if (++rounds >= MAX_WARM_FEEDBACK_ROUNDS || repeats >= 3) {
            failure = {
              error: new EngineerExhausted(
                `Feedback stopped at ${record.id}: ${diagnostic}`,
              ),
            };
            return null;
          }
          feedback = `Owner feedback ${rounds}/${MAX_WARM_FEEDBACK_ROUNDS}: ${diagnostic}\nCorrect the problem in this checkout and report again. Do not repeat unchanged work.`;
        }
        // The latest checkpoint must stand on its own after compaction. Only
        // the owner observed these files/steps. A report is not a test result.
        const files = submitted ? observedFiles?.() : undefined;
        const facts = diagnosticText(
          JSON.stringify({
            assignment: id,
            waveIndex: live.epic?.currentWave,
            checkpoint: record.id,
            failedSteps: steps.slice(0, 8).map((step) => step.id),
            changedFiles: files?.slice(0, 12),
            changedCount: files?.length,
          }),
          2048,
          secrets,
        );
        feedback = [
          `Owner checkpoint (observations only, not acceptance): ${facts}`,
          ...amendments,
          feedback,
        ].join("\n");
      } finally {
        checking = false;
      }
      const scope = boundaries();
      if (initial.writes && !scope.writes)
        feedback +=
          " Git conflicts are resolved. The temporary conflict-only restriction has ended. Fix remaining checks within the agreement; protected inputs still apply.";
      return { prompt: feedback, ...scope };
    };
    // Await the original launch, including stream draining, shutdown and native
    // closure. Never turn a canceled/unknown result into another editing attempt.
    const { result, step, report, cleanCrash } = await runner.worker(
      live,
      cwd,
      id,
      initial.prompt,
      false,
      live.execution.version,
      undefined,
      "implementation",
      undefined,
      checkpoint,
      initial,
    );
    store.assertRunning(live);
    if (cleanCrash && !failure && !done)
      throw new EngineerCrashed(
        step.text || "Engineer stopped after confirmed cleanup",
      );
    runner.success(result, step);
    if (failure) throw failure.error;
    if (
      !done ||
      !report ||
      canonicalJson(report) !== canonicalJson(done.report)
    )
      throw new Error(
        "Engineer closed without the acknowledged completion report",
      );
    return { step, summary: done.report.summary, value: done.value };
  }
}
