/** Recorded investigations, question-answer reuse, worker reading lists, and research execution. */
import { isAbsolute, join, relative, resolve } from "node:path";
import type { RunResult } from "../../task-types.ts";
import { diagnosticText } from "../../verification-diagnostics.ts";
import {
  closed,
  decodeId,
  list,
  parseWireJson,
  text,
} from "../contracts/core.ts";
import {
  decodeModelSelector,
  type ModelSelector,
} from "../contracts/domain.ts";
import type { ChoiceVersion } from "../contracts/models.ts";
import {
  investigationId,
  type WorkflowReading,
  type WorkflowRequest,
  type WorkflowStep,
} from "../contracts/workflow.ts";
import {
  type CitedFile,
  changedFiles,
  citedFiles,
  INVESTIGATIONS,
  questionKey,
} from "../investigations.ts";
import { hash } from "../private-files.ts";
import type { KnowledgeNamed } from "../project-knowledge.ts";
import { gitHead } from "../workflow-git.ts";
import { usableResearchAnswer } from "../workflow-result.ts";
import type { WorkflowStore } from "./store.ts";
import {
  clipBytes,
  type Live,
  ModelRequestFailure,
  RECORD_BYTES,
  WorkflowFailure,
} from "./types.ts";

interface ResearchRunnerPort {
  step(
    live: Live,
    id: string,
    kind: WorkflowStep["kind"],
    childRunId?: string,
  ): WorkflowStep;
  finishStep(live: Live, s: WorkflowStep, original: RunResult): void;
  worker(
    live: Live,
    cwd: string,
    id: string,
    prompt: string,
    readonly: boolean,
    version: ChoiceVersion,
    roots: string[] | undefined,
    kind: WorkflowStep["kind"],
  ): Promise<{ result: RunResult; step: WorkflowStep }>;
}

/** Default cap on concurrent Stage 1 research workers so local and
 * rate-limited inference backends stay responsive instead of saturating. */
export const MAX_PARALLEL_RESEARCH = 4;

interface Observation {
  model?: ModelSelector;
  run: string;
  step: string;
  commit: string | null;
  at: number;
  files: CitedFile[];
}

/** Evaluate relative citations at their consuming checkout; expiry applies even to uncited historical leads. */
function freshness(
  r: Observation,
  cwd: string,
): "expired" | "uncited" | "current" | string[] {
  if (Date.now() - r.at > INVESTIGATIONS.reuseMs) return "expired";
  if (!r.files.length) return "uncited";
  const changed = changedFiles(cwd, r.files);
  return changed.length ? changed : "current";
}

export class WorkflowResearch {
  constructor(
    private readonly store: WorkflowStore,
    private readonly maxParallel = MAX_PARALLEL_RESEARCH,
  ) {}

  /** What one worker reads first: the agreement's list for its assignment (or
   * for the review), any recorded investigation that list cites, and the write
   * paths the route table is matched against. */
  async reader(
    live: Live,
    cwd: string,
    id: string,
    kind: WorkflowStep["kind"],
  ): Promise<{ writes: string[]; named: KnowledgeNamed }> {
    const p = live.proposal;
    if (!p) return { writes: [], named: {} };
    const task =
      kind === "implementation"
        ? (
            live.routing.route?.tasks ??
            live.routing.planned?.tasks ??
            p.plan.tasks
          ).find((t) => t.id === id)
        : undefined;
    const groupMembers =
      kind === "review" ? live.landing.together?.members : undefined;
    const reads: WorkflowReading[] =
      kind === "review" || kind === "quality"
        ? groupMembers
          ? groupMembers.flatMap((member) => [
              ...(member.proposal.plan.reviewReads ?? []),
              ...(member.live.routing.planned?.supportingReads ?? []),
            ])
          : [
              ...(p.plan.reviewReads ?? []),
              ...(live.routing.planned?.supportingReads ?? []),
            ]
        : kind === "planning"
          ? (p.plan.investigations ?? []).map((research) => ({
              research,
              reason: "Recorded investigation linked by the delivery agreement",
            }))
          : (task?.reads ?? []);
    const extra: NonNullable<KnowledgeNamed["extra"]>[number][] = [];
    const loadedInvestigations = new Set<string>();
    for (const reading of reads)
      if ("research" in reading) {
        loadedInvestigations.add(reading.research);
        const found = await this.investigation(reading.research, cwd);
        extra.push({
          label: `investigation ${reading.research}`,
          reason: `Recorded investigation, named by the agreement: ${reading.reason}`,
          // Said, not skipped: the worker then knows to read the code itself.
          body:
            found ??
            "No investigation is recorded under this identity, so there is no answer to give here. Read the code as it is now.",
        });
      }
    // Repair and diagnosis workers (not matched to a specific Stage 3 task) still
    // inherit freshness-checked V5 agreement investigations so they never re-audit
    // already-investigated modules from scratch.
    if (
      (kind === "diagnosis" ||
        kind === "quality" ||
        (kind === "implementation" && !task)) &&
      p.plan.investigations?.length
    ) {
      for (const research of p.plan.investigations) {
        if (loadedInvestigations.has(research)) continue;
        loadedInvestigations.add(research);
        const found = await this.investigation(research, cwd);
        if (found)
          extra.push({
            label: `investigation ${research}`,
            reason:
              "Recorded investigation linked by the agreement (rechecked against current files)",
            body: found,
          });
      }
    }
    return {
      writes: task
        ? (live.routing.owned?.get(cwd) ?? task.writes)
        : kind === "planning"
          ? [
              ...new Set([
                ...this.store.scope(live, p),
                ...(p.plan.areas ?? []),
              ]),
            ]
          : groupMembers
            ? [...new Set(groupMembers.flatMap((member) => member.scope))]
            : this.store.scope(live, p),
      named: { reads, extra },
    };
  }

  /** Whether an answer is recorded under this investigation identity. */
  investigated(id: string): boolean {
    return this.recordedInvestigation(id) !== null;
  }

  /** Give the coordinator reusable evidence only while its cited files match. */
  investigationSummary(id: string) {
    const r = this.recordedInvestigation(id);
    if (!r) return { investigation: id, notice: "No retained answer." };
    if (freshness(r, this.store.cwd) !== "current")
      return {
        investigation: id,
        question: r.question,
        notice:
          "Historical lead only. Check current sources before relying on it.",
      };
    return {
      investigation: id,
      question: r.question,
      answer: r.answer,
      sources: r.files,
      observedAt: r.at,
    };
  }

  private investigationPath(id: string): string {
    return join(this.store.root, "investigations", `${decodeId(id)}.json`);
  }

  private recordedInvestigation(
    id: string,
  ): (Observation & { question: string; answer: string }) | null {
    try {
      const index = this.store.files.read(
        this.investigationPath(id),
        RECORD_BYTES,
      );
      if (!index) return null;
      const raw = parseWireJson(index.bytes.toString("utf8"));
      const record = closed(raw, [
        "run",
        "step",
        "question",
        "commit",
        "at",
        ...(Object.hasOwn((raw ?? {}) as object, "files") ? ["files"] : []),
      ]);
      const result = this.store.files.read(
        this.store.path(
          decodeId(record.run),
          `results/${hash(text(record.step, 160, true))}.json`,
        ),
        RECORD_BYTES,
      );
      if (!result) return null;
      const stored = parseWireJson(
        result.bytes.toString("utf8"),
        RECORD_BYTES,
      ) as { model?: unknown; result?: { text?: unknown } };
      const answer = diagnosticText(
        typeof stored.result?.text === "string"
          ? stored.result.text.trim()
          : "",
        6144,
        this.store.secrets(),
      );
      if (!answer.trim()) return null;
      return {
        ...(stored.model === undefined
          ? {}
          : { model: decodeModelSelector(stored.model) }),
        run: decodeId(record.run),
        step: text(record.step, 160, true),
        question: diagnosticText(
          text(record.question, 8192),
          512,
          this.store.secrets(),
        ),
        answer,
        commit: typeof record.commit === "string" ? record.commit : null,
        at: typeof record.at === "number" ? record.at : 0,
        files:
          record.files === undefined
            ? []
            : list(record.files, INVESTIGATIONS.cited, (value) => {
                const file = closed(value, ["path", "digest"]);
                return {
                  path: text(file.path, 512, true),
                  digest: text(file.digest, 64, true),
                };
              }),
      };
    } catch {
      return null;
    }
  }

  /** A recorded investigation's answer for a worker in `cwd`. When a file it
   * cites no longer reads as it did, only a pointer saying so is given; one
   * that cites no file carries a caution once the checkout has moved. Absent
   * or unreadable ones are simply not there. */
  async investigation(id: string, cwd: string): Promise<string | null> {
    const record = this.recordedInvestigation(id);
    if (!record) return null;
    const changed = freshness(record, cwd);
    if (changed === "expired")
      return `Question: ${record.question}\nHistorical lead only: the original observation has expired. Check current sources before relying on it.`;
    if (changed === "current")
      return `Question: ${record.question}\n${record.answer}`;
    if (Array.isArray(changed))
      return `Question: ${record.question}\nThis recorded investigation is out of date: ${changed.slice(0, 8).join(", ")}${changed.length > 8 ? ` and ${changed.length - 8} more` : ""} changed since it was made, so its answer is not given here. Read the code as it is now.`;
    let head: string | null = null;
    try {
      head = await gitHead(cwd);
    } catch {
      /* Not a Git checkout: nothing to compare with. */
    }
    const moved =
      !record.files.length && record.commit && head && record.commit !== head
        ? `Recorded at commit ${record.commit.slice(0, 12)}; the checkout has changed since. Verify before relying on it.\n`
        : "";
    return `Question: ${record.question}\n${moved}${record.answer}`;
  }

  private questionPath(question: string, roots: string[] | undefined): string {
    return join(
      this.store.root,
      "investigations",
      "questions",
      `${questionKey(question, roots)}.json`,
    );
  }

  /** The recorded answer to this same question, when it is recent and every
   * file it cites still reads as it did: the investigation need not run again. */
  answered(question: string, roots: string[] | undefined) {
    try {
      const index = this.store.files.read(
        this.questionPath(question, roots),
        RECORD_BYTES,
      );
      if (!index) return null;
      const id = decodeId(
        closed(parseWireJson(index.bytes.toString("utf8")), ["id"]).id,
      );
      const record = this.recordedInvestigation(id);
      if (!record || freshness(record, this.store.cwd) !== "current")
        return null;
      return { id, record };
    } catch {
      return null;
    }
  }

  /** Resolve effective investigation roots against the conversation's `runCwd`
   * so cache keys distinguish subdirectories and relative citations normalize
   * back to checkout-root paths. */
  private effectiveRoots(
    live: Live,
    roots: string[] | undefined,
  ): { keyRoots: string[] | undefined; citationBases: string[] } {
    const runCwd = this.store.executionCwd(live, this.store.cwd);
    const toCanonical = (target: string): string => {
      if (target === this.store.cwd) return ".";
      const rel = relative(this.store.cwd, target).replace(/\\/gu, "/");
      return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : target;
    };
    const resolved = roots?.length
      ? roots.map((p) => resolve(runCwd, p))
      : [runCwd];
    const canonical = [...new Set(resolved.map(toCanonical))];
    const keyRoots =
      canonical.length === 1 && canonical[0] === "." ? undefined : canonical;
    const baseCandidates = [
      ...canonical,
      ...(runCwd !== this.store.cwd ? [toCanonical(runCwd)] : []),
    ];
    const citationBases = [
      ...new Set(
        baseCandidates.filter(
          (entry) =>
            entry !== "." && !entry.startsWith("..") && !isAbsolute(entry),
        ),
      ),
    ];
    return { keyRoots, citationBases };
  }

  /** One research run. Each question is asked by its own readonly worker (or
   * answered from a record that still holds), bounded to `maxParallel`
   * concurrent workers so local and rate-limited backends stay responsive, and
   * every answer is recorded the moment it settles, whatever becomes of the
   * others. A question whose worker failed is asked once more, by itself,
   * after the rest: nothing was changed by the first attempt, and providers
   * that refuse concurrent requests answer a lone one. The run completes when
   * any question was answered. */
  async investigate(
    live: Live,
    request: Extract<WorkflowRequest, { action: "research" }>,
    runner: ResearchRunnerPort,
  ): Promise<void> {
    type Answer = { result: RunResult; step: WorkflowStep };
    const answered = ({ result }: Answer) => usableResearchAnswer(result);
    const { keyRoots, citationBases } = this.effectiveRoots(
      live,
      request.roots,
    );
    let commit: string | null = null;
    try {
      commit = await gitHead(this.store.cwd);
    } catch {
      /* Not a Git checkout. */
    }
    const ask = async (i: number): Promise<Answer> => {
      const question = request.questions[i];
      const known = this.answered(question, keyRoots);
      let answer: Answer;
      if (known) {
        // Asked before, and nothing it rests on has changed: no worker.
        const step = runner.step(live, `research-${i + 1}`, "research");
        const result: RunResult = {
          outcome: "completed",
          closed: true,
          exitCode: 0,
          signal: null,
          durationMs: 0,
          truncated: false,
          output: "",
          text: `Reused recorded investigation ${known.id} of ${new Date(known.record.at).toISOString().slice(0, 10)}: the question is the same and the files it cites have not changed.\n${known.record.answer}`,
        };
        if (known.record.model) step.model = known.record.model;
        runner.finishStep(live, step, result);
        answer = { result, step };
      } else
        try {
          answer = await runner.worker(
            live,
            this.store.cwd,
            `research-${i + 1}`,
            `Goal: ${request.goal}\nInvestigation: ${question}\nRead only. Batch independent grep/find/ls and targeted read slices in parallel to answer this specific question quickly — do not audit unrelated modules or re-read files unnecessarily. Cite exact checkout-relative file:line references, symbol names, contracts and key findings concisely (target under ~4 KiB; do NOT paste long verbatim source-code dumps or full test fixtures, since Stage 2/3 workers read exact code directly). Distinguish verified evidence from assumptions, user decisions and environment prerequisites, and return concisely once answered.`,
            true,
            request.model,
            request.roots,
            "research",
          );
        } catch (error) {
          if (!(error instanceof ModelRequestFailure)) throw error;
          answer = { result: error.result, step: error.step };
        }
      if (!answered(answer)) return answer;
      // An agreement can name this answer as something to read first, by the
      // step's investigation identity or by the step's own id. A reused answer
      // keeps the original verified citation set instead of re-parsing truncated text;
      // a fresh truncated answer records empty citations so it is never falsely
      // reused as complete without re-checking.
      const { childRunId, id } = answer.step;
      const files = known
        ? known.record.files
        : answer.result.truncated
          ? []
          : citedFiles(this.store.cwd, answer.result.text, citationBases);
      const stepId = investigationId(id);
      for (const identity of [childRunId, stepId])
        if (identity)
          this.store.write(this.investigationPath(identity), {
            run: known ? known.record.run : live.run.id,
            step: known ? known.record.step : id,
            question,
            commit: known ? known.record.commit : commit,
            at: known ? known.record.at : Date.now(),
            files,
          });
      // Only a successfully indexed answer is handed off. A cache hit has
      // its own step alias, but cites the original observation.
      const canonical = known?.id ?? childRunId ?? stepId;
      if (canonical) {
        answer.step.investigation = canonical;
        this.store.save(live);
      }
      if (childRunId && files.length)
        this.store.keep(this.questionPath(question, keyRoots), {
          id: childRunId,
        });
      return answer;
    };
    // Bounded parallel pool: keeps local and rate-limited inference backends
    // responsive while still answering independent questions concurrently, and
    // joins every in-flight worker before surfacing a failure.
    const limit = Math.max(
      1,
      Math.min(this.maxParallel, request.questions.length),
    );
    const first: PromiseSettledResult<Answer>[] = new Array(
      request.questions.length,
    );
    let next = 0;
    let failed = false;
    const lane = async (): Promise<void> => {
      while (!failed) {
        const i = next++;
        if (i >= request.questions.length) return;
        try {
          first[i] = { status: "fulfilled", value: await ask(i) };
        } catch (reason) {
          failed = true;
          first[i] = { status: "rejected", reason };
        }
      }
    };
    await Promise.all(Array.from({ length: limit }, () => lane()));
    const answers: Answer[] = [];
    for (const a of first) {
      if (!a) continue;
      if (a.status === "rejected") throw a.reason;
      answers.push(a.value);
    }
    const reasked = new Set<number>();
    for (const [i, a] of answers.entries()) {
      // Only a settled failure is asked again: an unknown closure, a timeout
      // or a cancellation is never grounds for another worker.
      if (answered(a) || a.result.outcome !== "failed" || !a.result.closed)
        continue;
      if (this.store.o.owner.state !== "idle") break;
      this.store.assertRunning(live);
      reasked.add(i);
      answers[i] = await ask(i);
    }
    const unanswered = answers.flatMap((a, i) =>
      answered(a)
        ? []
        : [
            `Question ${i + 1} was not answered (${reasked.has(i) ? "2 attempts" : "1 attempt"}): ${a.result.outcome === "completed" ? "no usable answer" : clipBytes(a.step.text.replace(/\s+/gu, " "), 384)}`,
          ],
    );
    if (!unanswered.length) return;
    if (unanswered.length === answers.length)
      throw new WorkflowFailure(
        answers[0].result.outcome === "completed"
          ? "failed"
          : answers[0].result.outcome,
        unanswered.join("\n"),
        answers[0].step.id,
      );
    live.notes.push(
      `${answers.length - unanswered.length} of ${answers.length} questions were answered.`,
      ...unanswered,
    );
  }
}
