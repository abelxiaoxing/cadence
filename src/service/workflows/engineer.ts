/** One editing process. A report is a synchronization point, never a receipt.
 * The child cannot proceed until the owner returns feedback or closes the call. */
import type { EngineerTurn, OwnerFeedback } from "../../route-session.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type { WorkflowStep } from "../contracts/workflow.ts";
import { AcceptanceInputError } from "../workflow-acceptance.ts";
import { AttemptFailure, ConflictRepair } from "../workflow-controller.ts";
import { implementationReport } from "../workflow-report.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";

export const MAX_WARM_FEEDBACK_ROUNDS = 4;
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
    check: (report: Report) => Promise<T | undefined>,
  ) {
    const live = this.live,
      runner = this.runner,
      store = this.store,
      cwd = this.cwd;
    const initial = { prompt, ...boundaries() };
    const seen = new Map<string, number>();
    let rounds = 0;
    let done: { report: Report; value: T } | undefined;
    let failure: { error: unknown } | undefined;
    let blocked: Report | undefined;
    const checkpoint = async (
      text: string,
      secrets: readonly string[],
    ): Promise<OwnerFeedback> => {
      if (done || failure) throw new ContractError("stale");
      let feedback = "";
      try {
        store.assertRunning(live);
        const report = implementationReport(text, secrets);
        if (!report)
          throw new AcceptanceInputError(
            "Report a summary and status baseline (with tests), completed or blocked.",
          );
        if (report.status === "blocked") {
          blocked = report;
          throw new Error("Engineer blocked: " + report.summary);
        }
        const value = await check(report);
        if (value !== undefined) {
          done = { report, value };
          return null;
        }
        feedback =
          "Baseline frozen. Implement the agreed behavior without changing the tests. Review the diff, update required documents and call cadence_report completed.";
      } catch (error) {
        if (
          !(
            error instanceof AttemptFailure ||
            error instanceof AcceptanceInputError
          ) ||
          error instanceof ConflictRepair ||
          live.abort.signal.aborted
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
        const key = failureKey(
          error.message + " " + steps.map((s) => s.text).join(" "),
        );
        const repeats = (seen.get(key) ?? 0) + 1;
        seen.set(key, repeats);
        const record = runner.checkpoint(
          live,
          `${id}-feedback`,
          diagnostic,
          true,
        );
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
      const scope = boundaries();
      if (initial.writes && !scope.writes)
        feedback +=
          " Git conflicts are resolved. The temporary conflict-only restriction has ended. Fix remaining checks within the agreement; frozen inputs still apply.";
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
    // Keep a suggestion only from the joined, acknowledged report. Never
    // edit or unprotect the source. Settlement validates before persistence.
    if (
      blocked?.defect &&
      report &&
      canonicalJson(blocked) === canonicalJson(report) &&
      live.delivery?.view.worktreeRoot === cwd &&
      live.routing.acceptance?.tests.length
    )
      live.routing.suggestion = blocked.defect;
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
