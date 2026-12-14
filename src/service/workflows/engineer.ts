/** A parked tool call, not a second workflow. The owner runs the same
 * scoped steps, baselines and gates whether a tree has one turn or several.
 * Only one submission may be outstanding. One native launch, one join. */
import type { EngineerTurn, OwnerFeedback } from "../../route-session.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type { WorkflowStep } from "../contracts/workflow.ts";
import {
  IncompleteAssignment,
  InvalidRoute,
  PartialAssignment,
} from "../workflow-controller.ts";
import { implementationReport } from "../workflow-report.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { Live } from "./types.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Validate = (text: string, secrets: readonly string[]) => Promise<unknown>;
export class EngineerSession {
  private submitted = deferred<string>();
  private parked?: ReturnType<typeof deferred<OwnerFeedback>>;
  private closing = false;
  private joined = false;
  private original?: Promise<void>;
  private step?: WorkflowStep;
  private report?: NonNullable<ReturnType<typeof implementationReport>>;
  private feedback = "";
  private readonly runner: WorkflowRunner;
  private readonly live: Live;
  readonly cwd: string;

  constructor(runner: WorkflowRunner, live: Live, cwd: string) {
    this.runner = runner;
    this.live = live;
    this.cwd = cwd;
  }

  private launch(
    id: string,
    prompt: string,
    validate?: Validate,
    initial?: EngineerTurn,
  ) {
    const { live, runner, cwd } = this;
    const checkpoint = async (
      text: string,
      secrets: readonly string[],
    ): Promise<OwnerFeedback> => {
      if (this.closing || this.parked || !this.step)
        throw new ContractError("stale");
      if (validate) {
        try {
          await validate(text, secrets);
        } catch (error) {
          if (error instanceof InvalidRoute) return error.message;
          throw error;
        }
        validate = undefined;
      } else {
        const report = implementationReport(text, secrets);
        if (!report)
          return "Invalid cadence_report: supply status and summary.";
        this.report = report;
        if (!live.routing.acceptance) live.routing.draftCases = report.cases;
      }
      this.parked = deferred<OwnerFeedback>();
      this.submitted.resolve(text);
      return this.parked.promise;
    };
    this.original = runner
      .worker(
        live,
        cwd,
        id,
        prompt,
        false,
        live.execution.version,
        undefined,
        "implementation",
        undefined,
        checkpoint,
        (step) => {
          this.step = step;
        },
        undefined,
        initial,
      )
      .then(({ result, step, report }) => {
        runner.success(result, step);
        if (
          !this.closing ||
          (this.report && canonicalJson(report) !== canonicalJson(this.report))
        )
          throw new Error(
            "Engineer closed without its acknowledged submission",
          );
      });
    // A process may settle while the owner checks files. Always join the
    // original, even when an IPC response cannot reach the child.
    void this.original.catch(() => {});
  }

  private async wait(): Promise<string> {
    try {
      const text = await Promise.race([this.submitted.promise, this.original]);
      if (typeof text !== "string") throw new ContractError("stale");
      return text;
    } catch (error) {
      // Only original can reject. Its outcome has already reached the owner;
      // never try to deliver a recovery turn into a closed child or rethrow
      // its old error after an independent, successful repair.
      this.joined = true;
      throw error;
    }
  }

  get available() {
    return !this.joined && !this.closing;
  }

  async plan(prompt: string, validate: Validate) {
    this.launch("engineer", prompt, validate);
    return this.wait();
  }

  launchStep() {
    if (!this.step) throw new ContractError("stale");
    return this.step;
  }

  get summary() {
    return this.report?.summary ?? "";
  }
  correct(diagnostic: string) {
    this.feedback = diagnostic;
  }

  async resume(id: string, turn: EngineerTurn): Promise<WorkflowStep> {
    if (this.closing) throw new ContractError("stale");
    if (!this.original)
      this.launch(id, turn.prompt, undefined, { ...turn, prompt: "" });
    else {
      if (!this.parked) throw new ContractError("stale");
      this.report = undefined;
      this.submitted = deferred<string>();
      this.parked.resolve(
        this.feedback ? { ...turn, prompt: this.feedback } : turn,
      );
      this.feedback = "";
      this.parked = undefined;
    }
    const report = implementationReport(await this.wait());
    if (!report) throw new ContractError("stale");
    const step = this.launchStep();
    if (report.status === "partial")
      throw new PartialAssignment(step.id, report.summary);
    if (report.status === "blocked")
      throw new IncompleteAssignment(report.summary, [step.id]);
    return step;
  }

  async close() {
    this.closing = true;
    this.parked?.resolve(null);
    this.parked = undefined;
    if (!this.joined) await this.original;
  }
}
