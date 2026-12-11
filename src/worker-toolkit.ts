/** Trusted capability composition. No discovery, plugin claims or model-selected
 * permissions. Role prompts do not grant tools; the validated owner request does. */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  type createLocalBashOperations,
  type createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type ChangeBinding, createChangeTools } from "./change-tools.ts";
import {
  createCoordinatorTools,
  type WriterObservation,
} from "./coordinator-tools.ts";
import {
  decodeEvidenceClaims,
  EVIDENCE_LIMITS,
  prepareEvidenceArguments,
} from "./evidence-handoff.ts";
import {
  createResearchTools,
  RESEARCH_INSTRUCTIONS,
} from "./research-tools.ts";
import {
  CASE_EVIDENCE_BYTES,
  CASE_LIMIT,
  CASE_REF,
  verifiedCases,
} from "./review-cases.ts";
import { ROUTE_INPUT_BYTES } from "./route-session.ts";
import type { CaptureQueue } from "./worker-capture.ts";
import type { WorkerRuntime } from "./worker-model.ts";
import type { Purpose } from "./worker-public.ts";
import { sanitizeData, sanitizeText } from "./worker-redaction.ts";
import { captureShell } from "./worker-tools.ts";
import {
  scopedFileOperations,
  type WorkerWorkspace,
} from "./worker-workspace.ts";

/** The structured submission of each readonly role that has one; the role's
 * final prose then carries no JSON. */
const SUBMISSION: Partial<Record<Purpose, string>> = Object.freeze({
  plan: "cadence_route",
  diagnosis: "cadence_recovery",
  review: "cadence_review",
});

export interface WorkerToolkitOptions {
  runtime: WorkerRuntime;
  workspace: WorkerWorkspace;
  purpose: Purpose;
  assignmentId?: string;
  writeFiles?: string[];
  changes?: ChangeBinding;
  coordinator?: boolean;
  writerDelivery?: WriterObservation;
  reporting?: boolean;
  checkRoute?: (text: string, signal?: AbortSignal) => Promise<void>;
  secrets?: string[];
  fail: () => void;
  createLocalBashOperations: typeof createLocalBashOperations;
  createLocalPowerShellOperations: typeof createLocalPowerShellOperations;
  queue: CaptureQueue;
}

export interface WorkerToolkit {
  instructions: string;
  sessionOptions: {
    cwd: string;
    tools: string[];
    customTools: ToolDefinition[];
  };
  wrap(tools: AgentTool[]): AgentTool[];
  close(): Promise<void>;
}

export function createWorkerToolkit(
  options: WorkerToolkitOptions,
): WorkerToolkit {
  const { purpose, coordinator = false } = options;
  if (
    !["edit", "research", "plan", "diagnosis", "review"].includes(purpose) ||
    (coordinator && purpose !== "research")
  )
    throw new Error("Invalid worker capability selection");
  if (
    options.changes &&
    ((purpose !== "review" &&
      !(purpose === "edit" && options.assignmentId === "quality-cleanup")) ||
      coordinator ||
      options.changes.root !== options.workspace.roots[0])
  )
    throw new Error("Invalid review capability binding");
  const runtime = options.runtime;
  if (!runtime) throw new Error("Worker runtime settings are required");
  const readonly = purpose !== "edit";
  const names = runtime.tools[readonly ? "readonly" : "edit"].filter(
    (name) => !options.writeFiles || !["bash", "powershell"].includes(name),
  );

  const owned: { close?: () => void | Promise<void> }[] = [];
  const customTools: ToolDefinition[] = [];
  if (options.writeFiles) {
    if (readonly || coordinator)
      throw new Error("Invalid restricted edit binding");
    const ops = scopedFileOperations(options.workspace, options.writeFiles);
    if (names.includes("write"))
      customTools.push(
        createWriteToolDefinition(options.workspace.cwd, {
          operations: ops,
        }) as ToolDefinition,
      );
    if (names.includes("edit"))
      customTools.push(
        createEditToolDefinition(options.workspace.cwd, {
          operations: ops,
        }) as ToolDefinition,
      );
  }
  if (coordinator) {
    const bridge = createCoordinatorTools(options.writerDelivery);
    owned.push(bridge);
    customTools.push(...bridge.tools);
    names.splice(0, names.length, ...bridge.tools.map((tool) => tool.name));
  } else if (readonly) {
    const observation = createResearchTools(
      options.workspace,
      names,
      runtime.settings,
    );
    customTools.push(...observation.tools);
    const submission = createSubmissionTools(
      options.secrets ?? [],
      options.checkRoute,
    ).find((tool) => tool.name === SUBMISSION[purpose]);
    if (submission) {
      customTools.push(submission);
      names.push(submission.name);
    }
  } else {
    for (const name of names.filter((toolName) =>
      ["bash", "powershell"].includes(toolName),
    )) {
      const bash = name === "bash";
      const definition = (
        bash ? createBashToolDefinition : createPowerShellToolDefinition
      )(options.workspace.cwd);
      const operations = () =>
        bash
          ? options.createLocalBashOperations({
              shellPath: runtime.settings.shellPath,
            })
          : options.createLocalPowerShellOperations();
      customTools.push(
        captureShell(
          options.workspace.cwd,
          options.secrets ?? [],
          options.fail,
          operations,
          options.queue,
          definition,
          bash ? runtime.settings.shellCommandPrefix : undefined,
        ) as unknown as ToolDefinition,
      );
    }
  }
  if (options.changes) {
    const changes = createChangeTools(options.changes);
    owned.push(changes);
    customTools.push(...changes.tools);
    names.push(...changes.tools.map((tool) => tool.name));
  }
  if (options.reporting && !coordinator && purpose === "edit")
    customTools.push({
      name: "cadence_report",
      label: "Report assignment outcome",
      description:
        "Submit this assignment's structured result after all work. Completed means assigned work is done, the owner runs and verifies the required checks. Use partial when useful work is preserved but assigned work remains, or blocked when a concrete prerequisite prevents further progress. Neither is an execution crash or passing verification. Then give a brief final answer; no JSON formatting is required in that answer. Any later editing, shell or unknown tool call requires a new report; readonly inspection does not invalidate it.",
      parameters: Type.Object({
        status: Type.Union([
          Type.Literal("completed"),
          Type.Literal("partial"),
          Type.Literal("blocked"),
        ]),
        summary: Type.String({ minLength: 1, maxLength: 8192 }),
        lessons: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 400 }), {
            maxItems: 5,
            description:
              "Usually omitted. Only what this work taught that the code does not show and a later worker here would have to rediscover: a constraint between parts, a trap you hit, a convention. One sentence each, naming the file or symbol. The owner checks each before keeping it.",
          }),
        ),
        observations: Type.Optional(IMPLEMENTER_OBSERVATIONS),
      }),
      prepareArguments: prepareReportArguments,
      async execute(_id, input) {
        const record = prepareReportArguments(input) as {
          status?: unknown;
          summary?: unknown;
          lessons?: unknown;
          observations?: unknown;
        } | null;
        if (
          !record ||
          typeof record.status !== "string" ||
          !["completed", "partial", "blocked"].includes(record.status) ||
          typeof record.summary !== "string" ||
          !record.summary.trim() ||
          Object.keys(record).some(
            (key) =>
              !["status", "summary", "lessons", "observations"].includes(key),
          ) ||
          (record.lessons !== undefined &&
            (!Array.isArray(record.lessons) ||
              record.lessons.length > 5 ||
              record.lessons.some(
                (lesson) =>
                  typeof lesson !== "string" ||
                  !lesson.trim() ||
                  lesson.length > 400,
              )))
        )
          throw new Error("Invalid assignment report");
        const observations = decodeEvidenceClaims(record.observations, {
          label: "report.observations",
          implementerOnly: true,
          secrets: options.secrets ?? [],
        });
        const lessons = record.lessons as string[] | undefined;
        const report = {
          status: record.status,
          summary: sanitizeText(record.summary, options.secrets ?? []),
          ...(lessons?.length
            ? {
                lessons: lessons.map((lesson) =>
                  sanitizeText(lesson, options.secrets ?? []),
                ),
              }
            : {}),
          ...(observations?.length
            ? {
                observations: observations.map(
                  ({ kind: _kind, ...rest }) => rest,
                ),
              }
            : {}),
        };
        const text = JSON.stringify(report);
        if (
          !report.summary.trim() ||
          report.lessons?.some(
            (lesson) => !lesson.trim() || lesson.length > 400,
          ) ||
          Buffer.byteLength(text) > 16384
        )
          throw new Error("Assignment report exceeds bound");
        return {
          content: [{ type: "text", text: "Assignment report submitted." }],
          details: report,
        };
      },
    } as ToolDefinition);
  if (options.reporting && !coordinator && purpose === "edit")
    names.push("cadence_report");
  if (new Set(names).size !== names.length)
    throw new Error("Duplicate worker tool");
  const originals = new Set<Promise<unknown>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  return {
    instructions: readonly && !coordinator ? RESEARCH_INSTRUCTIONS : "",
    // Explicit allowlists are required by the installed public Pi SDK. Omitting
    // one would enable its defaults, not mean "only our custom capabilities".
    sessionOptions: {
      cwd: options.workspace.cwd,
      tools: [...names],
      customTools,
    },
    wrap(tools: AgentTool[]): AgentTool[] {
      if (closed) throw new Error("Worker tools closed");
      return tools.map((tool) => {
        if (!names.includes(tool.name))
          throw new Error("Unexpected worker tool");
        return {
          ...tool,
          execute: (toolCallId, params, signal, onUpdate) => {
            if (closed) return Promise.reject(new Error("Worker tools closed"));
            const original = Promise.resolve().then(async () => {
              if (closed) throw new Error("Worker tools closed");
              if (signal?.aborted) throw new Error("Worker tool canceled");
              const fileTool = [
                "read",
                "grep",
                "find",
                "ls",
                "write",
                "edit",
              ].includes(tool.name);
              // Stock file tools may reject an abort observer before their real
              // I/O finishes. Join this admitted call to its actual settlement,
              // then suppress its result if canceled. Pi grep already waits for
              // child close on abort, so preserve its stop signal like shell and
              // changes; no mutation is replayed.
              const forwardedSignal =
                fileTool && tool.name !== "grep" ? undefined : signal;
              const result = await tool.execute(
                toolCallId,
                params,
                forwardedSignal,
                onUpdate,
              );
              if (fileTool && signal?.aborted)
                throw new Error(
                  "Worker tool canceled; its original operation settled and may have completed",
                );
              return result;
            });
            const tracked = original.finally(() => originals.delete(tracked));
            originals.add(tracked);
            return tracked;
          },
        };
      });
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      // Start all owned closes, and join every original, including stock SDK
      // tools. Session abort is requested separately by the runtime; a timeout
      // or an observer's rejection never substitutes for actual tool settlement.
      closing = (async () => {
        const outcomes = await Promise.allSettled([
          ...originals,
          ...owned.map((bundle) =>
            Promise.resolve().then(() => bundle.close?.()),
          ),
        ]);
        // Tool execution errors belong to their original caller; only resource
        // disposal errors make the toolkit's cleanup itself fail.
        if (
          outcomes
            .slice(outcomes.length - owned.length)
            .some((outcome) => outcome.status === "rejected")
        )
          throw new Error("Worker tool cleanup failed");
      })();
      return closing;
    },
  };
}

/** Structured submissions a worker hands the owner through a tool instead of
 * its final prose, beside cadence_report: one per readonly structured role.
 * The parameters state the shape and the bounds a model can check itself; the
 * installed SDK validates a call before `execute` and returns field-named
 * errors into the same session, so a correction costs one turn, not a new
 * worker that reads the repository again. `execute` closes what the schema
 * leaves open and serializes the accepted call itself: a hand-escaped reply is
 * never parsed. Plan commentary stays out of the submitted route. Every gate
 * that needs owner knowledge (secrets, recorded investigations, Git-ignore
 * rules, managed links, run scope) stays with the owner on decode. */

/** Bounds mirrored from the owner contract (`src/service/contracts/workflow.ts`,
 * `src/service/workflow-controller.ts`); `test/worker-structure.test.mjs` pins
 * them equal. Bytes are the owner's measure; the schema states characters. */
export const SUBMISSION_LIMITS = Object.freeze({
  tasks: 16,
  readings: 16,
  documents: 16,
  writes: 128,
  idLength: 48,
  title: 256,
  instructions: 8192,
  section: 256,
  readingReason: 512,
  routeReason: 4096,
  routeBytes: ROUTE_INPUT_BYTES,
  evidence: 32,
  evidenceId: 160,
  scope: 64,
  work: 16,
  routeDrop: 48,
  waive: 128,
  cause: 2048,
  strategy: 4096,
  deviationField: 4096,
  recoveryBytes: 32768,
  reviewSummary: 8192,
  reviewIssues: 32,
  reviewEvidence: 4096,
  reviewVerify: 2048,
  reviewSource: 128,
  reviewFamilySummary: 256,
  reviewClosedFamilies: 64,
  reviewPendingBrowser: 32,
  reviewBytes: 32768,
  handoffEvidence: EVIDENCE_LIMITS.perSubmission,
});

const TASK_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/u;
const ID = Type.String({
  pattern: TASK_ID_PATTERN.source,
  description:
    "Assignment ID and worktree name: lowercase letters, digits and hyphens, starting with a letter, at most 48 characters.",
});
const PATH = Type.String({
  minLength: 1,
  description:
    "Checkout-relative repository path; never .git, .env, credentials, keys or a managed link.",
});
const text = (maximum: number, description: string) =>
  Type.String({ minLength: 1, maxLength: maximum, description });
const READING = Type.Union(
  [
    Type.Object(
      {
        path: PATH,
        section: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: SUBMISSION_LIMITS.section,
            description:
              "Exact Markdown heading; use either section or nothing.",
          }),
        ),
        reason: text(
          SUBMISSION_LIMITS.readingReason,
          "Why this should be read before the work starts.",
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        research: Type.String({
          minLength: 1,
          description: "The investigation value of a completed research step.",
        }),
        reason: text(
          SUBMISSION_LIMITS.readingReason,
          "Why this investigation should be read before the work starts.",
        ),
      },
      { additionalProperties: false },
    ),
  ],
  {
    description: "A file (optionally one heading) or a recorded investigation.",
  },
);

const EVIDENCE_REF = Type.Object(
  {
    path: PATH,
    symbol: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: EVIDENCE_LIMITS.symbolBytes,
        description:
          "Optional symbol name or line range (e.g. latencySample:20-45).",
      }),
    ),
  },
  { additionalProperties: false },
);

const evidenceSchema = (implementerOnly: boolean) =>
  Type.Array(
    Type.Object(
      {
        acceptance: text(
          EVIDENCE_LIMITS.acceptanceBytes,
          "Acceptance item or non-goal this observation traces to (e.g. AC-1).",
        ),
        ...(!implementerOnly
          ? {
              kind: Type.Optional(
                Type.Union(
                  [Type.Literal("fact"), Type.Literal("counterexample")],
                  {
                    description:
                      'Defaults to "fact". Use "counterexample" for a falsifying finding.',
                  },
                ),
              ),
            }
          : {}),
        scope: Type.Union([Type.Literal("locator"), Type.Literal("behavior")], {
          description:
            '"locator" for structural facts reusable whenever the cited file blob is unchanged; "behavior" for runtime/test conclusions invalidated if refs, callers, inputs, rules, tests or target branch change.',
        }),
        summary: text(
          EVIDENCE_LIMITS.summaryBytes,
          implementerOnly
            ? "Concrete factual observation of where behavior and tests live; never an approval verdict."
            : "Concrete observed fact or counterexample.",
        ),
        refs: Type.Array(EVIDENCE_REF, {
          minItems: 1,
          maxItems: EVIDENCE_LIMITS.refs,
          description:
            "Exact checkout-relative code or test files this entry rests on (the owner hashes their blobs).",
        }),
        dependsOn: Type.Optional(
          Type.Array(PATH, {
            maxItems: EVIDENCE_LIMITS.dependsOn,
            description:
              "Caller, input or test paths whose change invalidates a behavior conclusion.",
          }),
        ),
        dependenciesComplete: Type.Optional(
          Type.Boolean({
            description:
              "True only when all relevant callers/inputs/tests are listed in refs + dependsOn; omit/false when uncertain so changes trigger recheck.",
          }),
        ),
        invalidatedWhen: Type.Optional(
          text(
            EVIDENCE_LIMITS.invalidatedBytes,
            "Concise description of what change invalidates this fact.",
          ),
        ),
      },
      { additionalProperties: false },
    ),
    {
      maxItems: EVIDENCE_LIMITS.perSubmission,
      description: implementerOnly
        ? "Optional factual observations handing off exact acceptance-to-code/test pointers and dependencies (never approval conclusions)."
        : "Optional structured evidence handoff (locator facts for unchanged blobs and verified behavior facts/counterexamples) for downstream workers.",
    },
  );

const IMPLEMENTER_OBSERVATIONS = evidenceSchema(true);
const STRUCTURED_EVIDENCE = evidenceSchema(false);

const REQUIRED_CASE_FIELDS = {
  task: Type.Union([ID, Type.Null()], {
    description: "null for overall acceptance, otherwise the assignment id",
  }),
  expectation: Type.String({
    description: "The observable result this case or command proves",
  }),
  inputs: Type.Array(PATH, {
    description:
      "Extra immutable test fixtures and runner helpers only. Usually []. Exclude implementation files and documentation to be edited.",
  }),
};

export const ROUTE_PLAN_PARAMETERS = Type.Object(
  {
    action: Type.Optional(
      Type.Union([Type.Literal("plan"), Type.Literal("blocked")], {
        description:
          'Omit for a plan. "blocked" only when the approved agreement cannot be fulfilled inside the repository; then give reason and nothing else.',
      }),
    ),
    reason: Type.Optional(
      Type.String({
        maxLength: SUBMISSION_LIMITS.routeReason,
        description:
          "Optional explanation for a plan; does not change the route. Required for blocked: give concrete evidence why the agreement cannot be fulfilled.",
      }),
    ),
    tasks: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: ID,
            title: Type.String({
              minLength: 1,
              maxLength: SUBMISSION_LIMITS.title,
              description: "Short imperative title.",
            }),
            instructions: Type.String({
              minLength: 1,
              maxLength: SUBMISSION_LIMITS.instructions,
              description:
                "The complete assignment. Name files, symbols and conventions; reference code by path, section or investigation instead of pasting it.",
            }),
            writes: Type.Array(PATH, {
              minItems: 1,
              maxItems: SUBMISSION_LIMITS.writes,
              description:
                "Every file this assignment creates or edits. Assignments that run side by side never share a write path.",
            }),
            after: Type.Optional(
              Type.Array(ID, {
                maxItems: SUBMISSION_LIMITS.tasks,
                description: "IDs of assignments that must integrate first.",
              }),
            ),
            reads: Type.Optional(
              Type.Array(READING, {
                maxItems: SUBMISSION_LIMITS.readings,
                description:
                  "What the implementation worker should read first.",
              }),
            ),
          },
          { additionalProperties: false },
        ),
        {
          minItems: 1,
          maxItems: SUBMISSION_LIMITS.tasks,
          description:
            "Assignments with disjoint writes run side by side; wire cross-module integration through after.",
        },
      ),
    ),
    required: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Object(
            {
              ...REQUIRED_CASE_FIELDS,
              runner: Type.Optional(
                Type.Union([Type.Literal("node"), Type.Literal("vitest")]),
              ),
              file: Type.String({
                description:
                  "Repository-relative .test or .spec file containing the case; may be authored before implementation",
              }),
              name: Type.String({
                description: "Exact registered test name including suite names",
              }),
              config: Type.Optional(PATH),
              red: Type.Optional(
                Type.String({
                  description:
                    "For new behavior, the expected assertion message substring. The test author can supply this explicit message in the assertion.",
                }),
              ),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              ...REQUIRED_CASE_FIELDS,
              check: Type.String({
                description:
                  "Exact NAME of an approved fast command for a command-only obligation",
              }),
            },
            { additionalProperties: false },
          ),
        ]),
        {
          maxItems: 32,
          description:
            "Overall (task:null) and per-assignment behavior. For Vitest (default) or node:test (runner=node), give a test file, exact full case name, optional config and expected AssertionError substring (red for a new behavior). Include key fixtures, setup and runner config in inputs. For a command-only obligation reference its approved fast check name and exact script inputs.",
        },
      ),
    ),
    supportingReads: Type.Optional(
      Type.Array(READING, {
        maxItems: SUBMISSION_LIMITS.readings,
        description: "At most 16 supporting reads for the integrated change.",
      }),
    ),
    documents: Type.Optional(
      Type.Array(Type.String({ pattern: "\\.md$", minLength: 1 }), {
        maxItems: SUBMISSION_LIMITS.documents,
        description:
          "Existing Markdown documents the agreement requires updating; never under .cadence/.",
      }),
    ),
    evidence: Type.Optional(STRUCTURED_EVIDENCE),
  },
  { additionalProperties: false },
);

export const RECOVERY_LEVELS = Object.freeze([
  "repair",
  "replan",
  "deviate",
] as const);
export const RECOVERY_BLOCKERS = Object.freeze([
  "model",
  "authentication",
  "storage",
  "installation",
  "tool",
] as const);
const ASSIGNMENT = (maxItems: number, description: string) =>
  Type.Array(
    Type.Object(
      {
        id: ID,
        accepts: Type.Optional(
          Type.String({
            description:
              "For a new assignment in a test-based route revision, name the original task whose fixed acceptance it must pass.",
          }),
        ),
        title: Type.String({
          minLength: 1,
          maxLength: SUBMISSION_LIMITS.title,
        }),
        instructions: Type.String({
          minLength: 1,
          maxLength: SUBMISSION_LIMITS.instructions,
        }),
        writes: Type.Array(PATH, {
          minItems: 1,
          maxItems: SUBMISSION_LIMITS.writes,
        }),
        after: Type.Array(ID, { maxItems: SUBMISSION_LIMITS.tasks }),
      },
      { additionalProperties: false },
    ),
    { maxItems, description },
  );

export const RECOVERY_PARAMETERS = Type.Object(
  {
    action: Type.Union([Type.Literal("continue"), Type.Literal("blocked")], {
      description:
        '"blocked" only for a condition outside the repository that no route can remove.',
    }),
    level: Type.Optional(
      Type.Union(
        RECOVERY_LEVELS.map((level) => Type.Literal(level)),
        {
          description:
            "Least departure that can work: repair inside the current scope, replan with a different approach or split, deviate from an acceptance item. Omit for repair.",
        },
      ),
    ),
    cause: text(
      SUBMISSION_LIMITS.cause,
      "Evidence-based cause of the settled failure.",
    ),
    evidence: Type.Array(
      Type.String({ minLength: 1, maxLength: SUBMISSION_LIMITS.evidenceId }),
      {
        minItems: 1,
        maxItems: SUBMISSION_LIMITS.evidence,
        description:
          "Exact failed step IDs from the supplied current evidence; explanations go in cause or strategy.",
      },
    ),
    strategy: text(
      SUBMISSION_LIMITS.strategy,
      "The specific changed approach, or the concrete outside condition. Explanation only; executable repair actions go in work.",
    ),
    work: Type.Array(
      Type.Object(
        {
          title: Type.String({
            minLength: 1,
            maxLength: SUBMISSION_LIMITS.title,
          }),
          instructions: Type.String({
            minLength: 1,
            maxLength: SUBMISSION_LIMITS.instructions,
          }),
          writes: Type.Array(PATH, {
            minItems: 1,
            maxItems: SUBMISSION_LIMITS.writes,
            description:
              "At least one editing path inside the current write scope (plus scope); check-only work items are omitted.",
          }),
        },
        { additionalProperties: false },
      ),
      {
        maxItems: SUBMISSION_LIMITS.work,
        description:
          "Remaining editing assignments (executed sequentially in the same checkout: default to ONE cohesive item covering coupled source, test and doc/knowledge edits instead of a serial source -> test -> doc chain). [] only for a safe retry of the original operation.",
      },
    ),
    scope: Type.Optional(
      Type.Array(PATH, {
        maxItems: SUBMISSION_LIMITS.scope,
        description:
          "Further repository paths this decision brings into the write scope (level replan).",
      }),
    ),
    route: Type.Optional(
      Type.Union(
        [
          Type.Null(),
          Type.Object(
            {
              drop: Type.Optional(
                Type.Array(ID, {
                  maxItems: SUBMISSION_LIMITS.routeDrop,
                  description: "IDs of assignments that have not started.",
                }),
              ),
              add: Type.Optional(
                ASSIGNMENT(
                  SUBMISSION_LIMITS.tasks,
                  "New assignments, or a waiting one given again under its own ID to rewrite it.",
                ),
              ),
            },
            { additionalProperties: false },
          ),
        ],
        { description: "Only while assignments are still waiting to start." },
      ),
    ),
    deviation: Type.Optional(
      Type.Union(
        [
          Type.Null(),
          Type.Object(
            {
              item: Type.String({ minLength: 1, maxLength: 2048 }),
              reason: Type.String({
                minLength: 1,
                maxLength: SUBMISSION_LIMITS.deviationField,
              }),
              delivered: Type.String({
                minLength: 1,
                maxLength: SUBMISSION_LIMITS.deviationField,
              }),
              waives: Type.Optional(
                Type.Array(
                  Type.String({
                    minLength: 1,
                    maxLength: SUBMISSION_LIMITS.waive,
                  }),
                  {
                    maxItems: SUBMISSION_LIMITS.documents,
                    description:
                      "Names of declared acceptance checks this sets aside.",
                  },
                ),
              ),
            },
            { additionalProperties: false },
          ),
        ],
        {
          description:
            "Exactly when level is deviate: the acceptance item or decision that cannot be met, the evidence, and what is delivered instead.",
        },
      ),
    ),
    blocker: Type.Optional(
      Type.Union(
        [
          Type.Null(),
          ...RECOVERY_BLOCKERS.map((blocker) => Type.Literal(blocker)),
        ],
        { description: "Named only by a blocked decision." },
      ),
    ),
    completesStage: Type.Optional(
      Type.Boolean({
        description:
          "True only when finishing work fulfills every remaining obligation of the assignment.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const REVIEW_PARAMETERS = Type.Object(
  {
    approved: Type.Boolean({
      description:
        "True only when every agreed requirement, decision and acceptance check holds with zero blocking issues.",
    }),
    summary: Type.String({
      minLength: 1,
      maxLength: SUBMISSION_LIMITS.reviewSummary,
      description:
        "Concise summary of verified evidence, non-blocking notes, or why the candidate is rejected.",
    }),
    blockingIssues: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.String({
              pattern: TASK_ID_PATTERN.source,
              description:
                "Stable ID of this concrete counterexample. Reuse it if it still fails; use a fresh ID for a genuinely different condition.",
            }),
            source: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: SUBMISSION_LIMITS.reviewSource,
                description:
                  "Acceptance item or invariant this finding violates (e.g. AC-1).",
              }),
            ),
            family: Type.Optional(
              Type.String({
                pattern: "^(?:new|F[0-9]{2,4})$",
                description:
                  'Existing ledger family ID (e.g. "F01") or "new" for a newly found behavior family.',
              }),
            ),
            familySummary: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: SUBMISSION_LIMITS.reviewFamilySummary,
                description:
                  "Short behavior description when reporting a new family.",
              }),
            ),
            evidence: text(
              SUBMISSION_LIMITS.reviewEvidence,
              "Which agreed requirement fails, under what condition, and exact file/symbol evidence.",
            ),
            verify: text(
              SUBMISSION_LIMITS.reviewVerify,
              "Observable closing condition that proves this issue is fixed.",
            ),
            writes: Type.Optional(
              Type.Array(PATH, {
                maxItems: SUBMISSION_LIMITS.writes,
                description:
                  "Checkout-relative starting file hints for repair; empty [] when unclear.",
              }),
            ),
          },
          { additionalProperties: false },
        ),
        {
          maxItems: SUBMISSION_LIMITS.reviewIssues,
          description:
            "Blocking agreement violations only. Required and non-empty with unique ids when approved is false; must be empty when approved is true.",
        },
      ),
    ),
    verifiedCases: Type.Optional(
      Type.Array(
        Type.Object(
          {
            ref: Type.String({ pattern: CASE_REF.source }),
            evidence: text(
              CASE_EVIDENCE_BYTES,
              "Current file/symbol or regression assertion proving this specific prior case now passes.",
            ),
          },
          { additionalProperties: false },
        ),
        {
          maxItems: CASE_LIMIT,
          description:
            "Prior cases independently verified fixed on this candidate, including when other cases in that family still block.",
        },
      ),
    ),
    closedFamilies: Type.Optional(
      Type.Array(
        Type.String({
          pattern: "^F[0-9]{2,4}$",
          description: "Previously open ledger family ID confirmed fixed.",
        }),
        {
          maxItems: SUBMISSION_LIMITS.reviewClosedFamilies,
          description:
            "Previously open family IDs verified fixed in this round.",
        },
      ),
    ),
    pendingBrowser: Type.Optional(
      Type.Array(
        Type.String({
          minLength: 1,
          maxLength: 256,
        }),
        {
          maxItems: SUBMISSION_LIMITS.reviewPendingBrowser,
          description:
            "Pre-review only: behaviors awaiting real heavy/browser verification.",
        },
      ),
    ),
    evidence: Type.Optional(STRUCTURED_EVIDENCE),
  },
  { additionalProperties: false },
);

const only = (
  input: Record<string, unknown>,
  label: string,
  keys: readonly string[],
): void => {
  for (const key of Object.keys(input))
    if (!keys.includes(key))
      throw new Error(
        `${label}: unknown field ${JSON.stringify(key)}; omit it`,
      );
};
const shapeError = (label: string, why: string): Error =>
  new Error(`${label}: ${why}`);
const serialize = (
  input: unknown,
  label: string,
  maximum: number,
  secrets: readonly string[] = [],
): string => {
  const text = JSON.stringify(input);
  if (Buffer.byteLength(text) > maximum)
    throw shapeError(
      label,
      `the submission exceeds ${maximum} bytes; shorten instructions and cite files instead of pasting them`,
    );
  if (secrets.length) {
    let sanitized: string;
    try {
      sanitized = sanitizeData(input, secrets);
    } catch {
      throw shapeError(
        label,
        `the submission exceeds ${maximum} bytes after sanitization; shorten instructions and cite files instead of pasting them`,
      );
    }
    if (Buffer.byteLength(sanitized) > maximum)
      throw shapeError(
        label,
        `the submission exceeds ${maximum} bytes after sanitization; shorten instructions and cite files instead of pasting them`,
      );
  }
  return text;
};

const INVESTIGATION_PATTERN =
  /^(?:research-[0-9]{1,4}-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const noControl = (value: string, label: string): void => {
  if (
    [...value].some(
      (c) =>
        (c.charCodeAt(0) < 32 && c !== "\n" && c !== "\t") ||
        c.charCodeAt(0) === 127 ||
        /[\u202a-\u202e\u2066-\u2069]/u.test(c),
    )
  )
    throw shapeError(
      label,
      "contains an invisible control character (only newline and tab are accepted)",
    );
};

const checkTextBounds = (
  value: string,
  label: string,
  maxBytes: number,
): void => {
  const bytes = Buffer.byteLength(value);
  if (bytes > maxBytes)
    throw shapeError(label, `is ${bytes} bytes; at most ${maxBytes}`);
  noControl(value, label);
};

const boundedText = (
  value: unknown,
  label: string,
  maxBytes: number,
  why = "cannot be empty",
): string => {
  if (typeof value !== "string" || !value.trim()) throw shapeError(label, why);
  checkTextBounds(value, label, maxBytes);
  return value;
};

const checkTaskId = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !TASK_ID_PATTERN.test(value))
    throw shapeError(
      label,
      "must be lowercase letters, digits and hyphens, starting with a letter, at most 48 characters",
    );
  return value;
};

const checkRepoPath = (
  value: unknown,
  label: string,
  options: { forbidCadence?: boolean; markdownOnly?: boolean } = {},
): string => {
  if (typeof value !== "string" || !value.trim())
    throw shapeError(label, "cannot be empty");
  if (Buffer.byteLength(value) > 1024)
    throw shapeError(label, "exceeds 1024 bytes");
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    [...value].some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === ":",
    ) ||
    /[\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
    value
      .split("/")
      .some(
        (s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git",
      ) ||
    /(^|\/)\.env(?:\.|$)/iu.test(value)
  )
    throw shapeError(
      label,
      "must be a plain repository-relative path with forward slashes (no . or .. segment, no colon, not .git or .env)",
    );
  if (
    value
      .split("/")
      .some(
        (name) =>
          /^\.(?:ssh|aws|azure|gnupg|kube|npmrc|pypirc|netrc|pi)$/iu.test(
            name,
          ) ||
          /^(?:auth|models|credentials|service-account)\.json$/iu.test(name) ||
          /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/iu.test(name) ||
          /\.(?:pem|key|p12|pfx)$/iu.test(name),
      )
  )
    throw shapeError(
      label,
      "cannot target credentials, keys, .env, .git or paths outside the repository",
    );
  if (
    options.forbidCadence &&
    (value === ".cadence" || value.startsWith(".cadence/"))
  )
    throw shapeError(
      label,
      "is managed automatically under .cadence/ and must not be listed here",
    );
  if (options.markdownOnly && !value.endsWith(".md"))
    throw shapeError(label, "must be a Markdown file (.md)");
  return value;
};

interface ReadingInput {
  reason?: unknown;
  path?: unknown;
  section?: unknown;
  research?: unknown;
}

const checkReadings = (
  readings: readonly ReadingInput[] | undefined,
  label: string,
): void => {
  if (readings === undefined) return;
  for (const [i, entry] of readings.entries()) {
    boundedText(
      entry?.reason,
      `${label}[${i}].reason`,
      SUBMISSION_LIMITS.readingReason,
    );
    if (entry && "path" in entry) {
      checkRepoPath(entry.path, `${label}[${i}].path`);
      if (entry.section !== undefined)
        boundedText(
          entry.section,
          `${label}[${i}].section`,
          SUBMISSION_LIMITS.section,
        );
    } else if (entry && "research" in entry) {
      if (
        typeof entry.research !== "string" ||
        !INVESTIGATION_PATTERN.test(entry.research)
      )
        throw shapeError(
          `${label}[${i}].research`,
          'must be the "investigation" UUID of a completed research step',
        );
    }
  }
};

const hasCycle = (
  tasks: readonly { id: string; after?: readonly string[] }[],
): boolean => {
  const remaining = new Map(tasks.map((t) => [t.id, new Set(t.after ?? [])]));
  let progressed = true;
  while (remaining.size && progressed) {
    progressed = false;
    for (const [id, deps] of remaining) {
      if ([...deps].every((dep) => !remaining.has(dep))) {
        remaining.delete(id);
        progressed = true;
      }
    }
  }
  return remaining.size > 0;
};

interface RouteTaskInput {
  id: string;
  title?: unknown;
  instructions?: unknown;
  writes?: string[];
  after?: string[];
  reads?: ReadingInput[];
}

interface RouteSubmissionInput {
  action?: unknown;
  reason?: unknown;
  tasks?: RouteTaskInput[];
  supportingReads?: ReadingInput[];
  documents?: unknown[];
  evidence?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const omitNullishKeys = (
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source))
    if (!keys.includes(key) || (value !== null && value !== undefined))
      out[key] = value;
  return out;
};

const prepareReading = (entry: unknown): unknown => {
  if (!isRecord(entry)) return entry;
  const out = omitNullishKeys(entry, ["section"]);
  if (
    "path" in out &&
    out.path !== null &&
    out.path !== undefined &&
    (out.research === null || out.research === undefined)
  )
    delete out.research;
  else if (
    "research" in out &&
    out.research !== null &&
    out.research !== undefined &&
    (out.path === null || out.path === undefined)
  )
    delete out.path;
  return out;
};

/** Normalize optional null/undefined placeholders before Pi SDK schema coercion
 * so models that explicitly emit `null` for optional fields are not coerced
 * into `"null"` or `["null"]` inside TypeBox unions. */
export function prepareReportArguments(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const out = omitNullishKeys(input, ["lessons", "observations"]);
  if (out.observations !== undefined)
    out.observations = prepareEvidenceArguments(out.observations);
  return out;
}

export function prepareRouteArguments(input: unknown): unknown {
  if (!isRecord(input)) return input;
  // Bound the entire input before removing commentary or optional placeholders.
  if (Buffer.byteLength(JSON.stringify(input)) > SUBMISSION_LIMITS.routeBytes)
    throw shapeError(
      "route",
      `the submission exceeds ${SUBMISSION_LIMITS.routeBytes} bytes; shorten instructions and cite files instead of pasting them`,
    );
  const out = omitNullishKeys(input, [
    "action",
    "reason",
    "tasks",
    "required",
    "supportingReads",
    "documents",
    "evidence",
  ]);
  if (out.evidence !== undefined)
    out.evidence = prepareEvidenceArguments(out.evidence);
  if (out.reason !== undefined) {
    if (typeof out.reason !== "string")
      throw shapeError("route.reason", "must be text");
    if (out.action === undefined || out.action === "plan") {
      checkTextBounds(
        out.reason,
        "route.reason",
        SUBMISSION_LIMITS.routeReason,
      );
      delete out.reason; // Non-executing commentary, not a reading or blocker reason.
    }
  }
  if (Array.isArray(out.required))
    out.required = out.required.map((probe) =>
      isRecord(probe)
        ? omitNullishKeys(probe, [
            "check",
            "file",
            "name",
            "runner",
            "config",
            "red",
          ])
        : probe,
    );
  if (Array.isArray(out.tasks))
    out.tasks = out.tasks.map((task) => {
      if (!isRecord(task)) return task;
      const clean = omitNullishKeys(task, ["after", "reads"]);
      if (Array.isArray(clean.reads))
        clean.reads = clean.reads.map(prepareReading);
      return clean;
    });
  if (Array.isArray(out.supportingReads))
    out.supportingReads = out.supportingReads.map(prepareReading);
  return out;
}

export function prepareRecoveryArguments(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const out = omitNullishKeys(input, [
    "level",
    "scope",
    "route",
    "deviation",
    "blocker",
    "completesStage",
  ]);
  if (isRecord(out.route)) {
    const cleanRoute = omitNullishKeys(out.route, ["drop", "add"]);
    if (Array.isArray(cleanRoute.add))
      cleanRoute.add = cleanRoute.add.map((task) => {
        if (!isRecord(task)) return task;
        if (task.after === null || task.after === undefined)
          return { ...task, after: [] };
        return task;
      });
    out.route = cleanRoute;
  }
  if (isRecord(out.deviation))
    out.deviation = omitNullishKeys(out.deviation, ["waives"]);
  return out;
}

export function prepareReviewArguments(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const out = omitNullishKeys(input, [
    "blockingIssues",
    "verifiedCases",
    "closedFamilies",
    "pendingBrowser",
    "evidence",
  ]);
  if (out.evidence !== undefined)
    out.evidence = prepareEvidenceArguments(out.evidence);
  if (Array.isArray(out.blockingIssues))
    out.blockingIssues = out.blockingIssues.map((entry) => {
      if (!isRecord(entry)) return entry;
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(entry)) {
        if (
          ["source", "family", "familySummary"].includes(key) &&
          (value === null ||
            value === undefined ||
            (typeof value === "string" && !value.trim()))
        )
          continue;
        if (key === "writes" && (value === null || value === undefined)) {
          clean.writes = [];
          continue;
        }
        clean[key] = value;
      }
      if (!("writes" in clean)) clean.writes = [];
      return clean;
    });
  return out;
}

const REVIEW_FAMILY_PATTERN = /^(?:new|F[0-9]{2,4})$/u;
const REVIEW_CLOSED_FAMILY_PATTERN = /^F[0-9]{2,4}$/u;

/** The review verdict as the owner will decode it, or a field-named error. */
export function reviewSubmission(input: unknown): Record<string, unknown> {
  const normalized = prepareReviewArguments(input);
  if (!isRecord(normalized)) throw shapeError("review", "expected one object");
  only(normalized, "review", [
    "approved",
    "summary",
    "blockingIssues",
    "verifiedCases",
    "closedFamilies",
    "pendingBrowser",
    "evidence",
  ]);
  if (typeof normalized.approved !== "boolean")
    throw shapeError("review.approved", "must be true or false");
  boundedText(
    normalized.summary,
    "review.summary",
    SUBMISSION_LIMITS.reviewSummary,
  );
  const rawIssues = normalized.blockingIssues ?? [];
  if (!Array.isArray(rawIssues))
    throw shapeError("review.blockingIssues", "must be a list");
  if (rawIssues.length > SUBMISSION_LIMITS.reviewIssues)
    throw shapeError(
      "review.blockingIssues",
      `at most ${SUBMISSION_LIMITS.reviewIssues} issues`,
    );
  const seenIds = new Map<string, number>();
  const blockingIssues = rawIssues.map((entry, i) => {
    const label = `review.blockingIssues[${i}]`;
    if (!isRecord(entry)) throw shapeError(label, "expected an object");
    only(entry, label, [
      "id",
      "source",
      "family",
      "familySummary",
      "evidence",
      "verify",
      "writes",
    ]);
    const id = checkTaskId(entry.id, `${label}.id`);
    const first = seenIds.get(id);
    if (first !== undefined)
      throw shapeError(
        `${label}.id`,
        `duplicates review.blockingIssues[${first}].id ("${id}"); every blocking issue must have a unique id`,
      );
    seenIds.set(id, i);
    const evidence = boundedText(
      entry.evidence,
      `${label}.evidence`,
      SUBMISSION_LIMITS.reviewEvidence,
    );
    const verify = boundedText(
      entry.verify,
      `${label}.verify`,
      SUBMISSION_LIMITS.reviewVerify,
    );
    const rawWrites = entry.writes ?? [];
    if (!Array.isArray(rawWrites))
      throw shapeError(`${label}.writes`, "must be a list of paths");
    if (rawWrites.length > SUBMISSION_LIMITS.writes)
      throw shapeError(
        `${label}.writes`,
        `at most ${SUBMISSION_LIMITS.writes} paths`,
      );
    const writes = rawWrites.map((p, j) =>
      checkRepoPath(p, `${label}.writes[${j}]`),
    );
    const source =
      entry.source === undefined
        ? undefined
        : boundedText(
            entry.source,
            `${label}.source`,
            SUBMISSION_LIMITS.reviewSource,
          );
    let family: string | undefined;
    if (entry.family !== undefined) {
      if (
        typeof entry.family !== "string" ||
        !REVIEW_FAMILY_PATTERN.test(entry.family)
      )
        throw shapeError(
          `${label}.family`,
          'must be an existing family ID (e.g. "F01") or "new"',
        );
      family = entry.family;
    }
    const familySummary =
      entry.familySummary === undefined
        ? undefined
        : boundedText(
            entry.familySummary,
            `${label}.familySummary`,
            SUBMISSION_LIMITS.reviewFamilySummary,
          );
    return {
      id,
      ...(source !== undefined ? { source } : {}),
      ...(family !== undefined ? { family } : {}),
      ...(familySummary !== undefined ? { familySummary } : {}),
      evidence,
      verify,
      writes,
    };
  });
  if (normalized.approved && blockingIssues.length > 0)
    throw shapeError(
      "review.approved",
      "cannot be true while blockingIssues is non-empty; set approved to false or remove non-blocking items",
    );
  if (!normalized.approved && blockingIssues.length === 0)
    throw shapeError(
      "review.blockingIssues",
      "must list at least one concrete blocking issue when approved is false; set approved to true if no blocking issue remains",
    );
  const verified = verifiedCases(normalized.verifiedCases);
  for (const [index, { ref }] of (verified ?? []).entries()) {
    if (blockingIssues.some((issue) => `${issue.family}/${issue.id}` === ref))
      throw shapeError(
        `review.verifiedCases[${index}].ref`,
        "a case that still blocks cannot be verified fixed",
      );
  }
  let closedFamilies: string[] | undefined;
  if (normalized.closedFamilies !== undefined) {
    if (!Array.isArray(normalized.closedFamilies))
      throw shapeError("review.closedFamilies", "must be a list");
    if (
      normalized.closedFamilies.length > SUBMISSION_LIMITS.reviewClosedFamilies
    )
      throw shapeError(
        "review.closedFamilies",
        `at most ${SUBMISSION_LIMITS.reviewClosedFamilies} family IDs`,
      );
    closedFamilies = [
      ...new Set(
        normalized.closedFamilies.map((id, i) => {
          if (typeof id !== "string" || !REVIEW_CLOSED_FAMILY_PATTERN.test(id))
            throw shapeError(
              `review.closedFamilies[${i}]`,
              'must be an existing family ID such as "F01"',
            );
          return id;
        }),
      ),
    ];
  }
  let pendingBrowser: string[] | undefined;
  if (normalized.pendingBrowser !== undefined) {
    if (!Array.isArray(normalized.pendingBrowser))
      throw shapeError("review.pendingBrowser", "must be a list");
    if (
      normalized.pendingBrowser.length > SUBMISSION_LIMITS.reviewPendingBrowser
    )
      throw shapeError(
        "review.pendingBrowser",
        `at most ${SUBMISSION_LIMITS.reviewPendingBrowser} items`,
      );
    pendingBrowser = normalized.pendingBrowser.map((item, i) =>
      boundedText(item, `review.pendingBrowser[${i}]`, 256),
    );
  }
  const evidence = decodeEvidenceClaims(normalized.evidence, {
    label: "review.evidence",
  });
  return {
    approved: normalized.approved,
    summary: normalized.summary,
    blockingIssues,
    ...(verified?.length ? { verifiedCases: verified } : {}),
    ...(closedFamilies !== undefined ? { closedFamilies } : {}),
    ...(pendingBrowser !== undefined ? { pendingBrowser } : {}),
    ...(evidence?.length ? { evidence } : {}),
  };
}

/** The route plan as the owner will decode it, or a field-named error. */
export function routeSubmission(input: unknown): Record<string, unknown> {
  const normalized = prepareRouteArguments(input);
  if (!isRecord(normalized)) throw shapeError("route", "expected one object");
  const record = normalized as RouteSubmissionInput & Record<string, unknown>;
  const blocked = record.action === "blocked";
  only(
    record,
    "route",
    blocked
      ? ["action", "reason"]
      : [
          "tasks",
          "action",
          "supportingReads",
          "documents",
          "evidence",
          "required",
        ],
  );
  if (!blocked && record.action !== undefined && record.action !== "plan")
    throw shapeError("route.action", 'give "plan", "blocked" or omit it');
  if (blocked) {
    boundedText(
      record.reason,
      "route.reason",
      SUBMISSION_LIMITS.routeReason,
      "a blocked plan names concrete source evidence",
    );
    return record;
  }
  const tasks = record.tasks;
  if (!Array.isArray(tasks) || !tasks.length)
    throw shapeError("route.tasks", "a plan needs at least one assignment");
  const ids = tasks.map((task, i) => checkTaskId(task?.id, `tasks[${i}].id`));
  const combinedWrites = new Set<string>();
  for (const [i, task] of tasks.entries()) {
    const label = `tasks[${i}]`;
    boundedText(task.title, `${label}.title`, SUBMISSION_LIMITS.title);
    boundedText(
      task.instructions,
      `${label}.instructions`,
      SUBMISSION_LIMITS.instructions,
    );
    if (!task.writes?.length)
      throw shapeError(
        `${label}.writes`,
        "needs at least one repository-relative path",
      );
    for (const [j, path] of task.writes.entries())
      combinedWrites.add(
        checkRepoPath(path, `${label}.writes[${j}]`, { forbidCadence: true }),
      );
    if (new Set(task.writes).size !== task.writes.length)
      throw shapeError(`${label}.writes`, "lists a path twice");
    if (ids.indexOf(task.id) !== i)
      throw shapeError(
        `${label}.id`,
        `(${task.id}) is already used by tasks[${ids.indexOf(task.id)}]`,
      );
    const after = task.after ?? [];
    for (const [j, dep] of after.entries())
      checkTaskId(dep, `${label}.after[${j}]`);
    if (new Set(after).size !== after.length)
      throw shapeError(`${label}.after`, "lists an assignment twice");
    const unknown = after.find((dep) => !ids.includes(dep));
    if (unknown !== undefined)
      throw shapeError(`${label}.after`, `"${unknown}" is not in tasks`);
    checkReadings(task.reads, `${label}.reads`);
  }
  if (hasCycle(tasks))
    throw shapeError("route.tasks", "after dependencies form a cycle");
  checkReadings(record.supportingReads, "route.supportingReads");
  if (record.documents !== undefined) {
    for (const [i, doc] of record.documents.entries())
      combinedWrites.add(
        checkRepoPath(doc, `route.documents[${i}]`, {
          forbidCadence: true,
          markdownOnly: true,
        }),
      );
    if (new Set(record.documents).size !== record.documents.length)
      throw shapeError("route.documents", "lists a path twice");
  }
  const scopeBytes = Buffer.byteLength([...combinedWrites].join(", "));
  if (scopeBytes > 16384)
    throw shapeError(
      "route.tasks",
      `combined write paths (${scopeBytes} bytes) exceed the 16384-byte limit`,
    );
  if (record.evidence !== undefined) {
    const evidence = decodeEvidenceClaims(record.evidence, {
      label: "route.evidence",
    });
    if (evidence?.length) record.evidence = evidence;
    else delete record.evidence;
  }
  return record;
}

interface RecoverySubmissionInput {
  action?: unknown;
  level?: unknown;
  cause?: unknown;
  evidence?: unknown[];
  strategy?: unknown;
  work?: { title?: unknown; instructions?: unknown; writes?: unknown[] }[];
  scope?: unknown[];
  route?: {
    drop?: unknown[];
    add?: {
      id?: unknown;
      title?: unknown;
      instructions?: unknown;
      writes?: unknown[];
      after?: unknown[];
    }[];
  } | null;
  deviation?: {
    item?: unknown;
    reason?: unknown;
    delivered?: unknown;
    waives?: unknown[];
  } | null;
  blocker?: unknown;
  completesStage?: unknown;
}

/** The recovery decision as the owner will decode it, or a field-named error. */
export function recoverySubmission(input: unknown): Record<string, unknown> {
  const normalized = prepareRecoveryArguments(input);
  if (!isRecord(normalized))
    throw shapeError("recovery", "expected one object");
  const record = normalized as RecoverySubmissionInput &
    Record<string, unknown>;
  only(record, "recovery", [
    "action",
    "level",
    "cause",
    "evidence",
    "strategy",
    "work",
    "scope",
    "route",
    "deviation",
    "blocker",
    "completesStage",
  ]);
  boundedText(record.cause, "recovery.cause", SUBMISSION_LIMITS.cause);
  boundedText(record.strategy, "recovery.strategy", SUBMISSION_LIMITS.strategy);
  if (!record.evidence?.length)
    throw shapeError(
      "recovery.evidence",
      "cite at least one exact failed step ID from the supplied evidence",
    );
  for (const [i, id] of record.evidence.entries())
    boundedText(
      id,
      `recovery.evidence[${i}]`,
      SUBMISSION_LIMITS.evidenceId,
      "must be an exact failed step ID",
    );
  if (record.scope !== undefined) {
    for (const [i, path] of record.scope.entries())
      checkRepoPath(path, `recovery.scope[${i}]`);
  }
  if (!Array.isArray(record.work))
    throw shapeError(
      "recovery.work",
      "expected an array of remaining editing assignments",
    );
  for (const [i, item] of record.work.entries()) {
    boundedText(
      item?.title,
      `recovery.work[${i}].title`,
      SUBMISSION_LIMITS.title,
    );
    boundedText(
      item?.instructions,
      `recovery.work[${i}].instructions`,
      SUBMISSION_LIMITS.instructions,
    );
    if (!item?.writes?.length)
      throw shapeError(
        `recovery.work[${i}].writes`,
        "name at least one editing path; omit check-only work items",
      );
    for (const [j, path] of item.writes.entries())
      checkRepoPath(path, `recovery.work[${i}].writes[${j}]`);
  }
  if (record.route) {
    const drop = (record.route.drop ?? []).map((id, i) =>
      checkTaskId(id, `recovery.route.drop[${i}]`),
    );
    const add = record.route.add ?? [];
    if (!drop.length && !add.length)
      throw shapeError(
        "recovery.route",
        "a route revision drops or adds at least one assignment",
      );
    if (new Set(drop).size !== drop.length)
      throw shapeError("recovery.route.drop", "lists an assignment twice");
    const addTasks: { id: string; after: string[] }[] = [];
    for (const [i, task] of add.entries()) {
      const label = `recovery.route.add[${i}]`;
      const id = checkTaskId(task?.id, `${label}.id`);
      if (drop.includes(id))
        throw shapeError(
          `${label}.id`,
          `(${id}) cannot be both dropped and added`,
        );
      boundedText(task?.title, `${label}.title`, SUBMISSION_LIMITS.title);
      boundedText(
        task?.instructions,
        `${label}.instructions`,
        SUBMISSION_LIMITS.instructions,
      );
      if (!task?.writes?.length)
        throw shapeError(
          `${label}.writes`,
          "needs at least one repository-relative path",
        );
      for (const [j, path] of task.writes.entries())
        checkRepoPath(path, `${label}.writes[${j}]`);
      if (new Set(task.writes).size !== task.writes.length)
        throw shapeError(`${label}.writes`, "lists a path twice");
      const after = (task.after ?? []).map((dep, j) =>
        checkTaskId(dep, `${label}.after[${j}]`),
      );
      if (new Set(after).size !== after.length)
        throw shapeError(`${label}.after`, "lists an assignment twice");
      addTasks.push({ id, after });
    }
    const addIds = addTasks.map((t) => t.id);
    if (new Set(addIds).size !== addIds.length)
      throw shapeError("recovery.route.add", "lists an assignment ID twice");
    if (hasCycle(addTasks))
      throw shapeError("recovery.route.add", "after dependencies form a cycle");
  }
  const level = record.level ?? "repair";
  if ((level === "deviate") !== Boolean(record.deviation))
    throw shapeError(
      level === "deviate" ? "recovery.deviation" : "recovery.level",
      'a deviation is recorded exactly when level is "deviate"',
    );
  if (record.deviation) {
    boundedText(record.deviation.item, "recovery.deviation.item", 2048);
    boundedText(
      record.deviation.reason,
      "recovery.deviation.reason",
      SUBMISSION_LIMITS.deviationField,
    );
    boundedText(
      record.deviation.delivered,
      "recovery.deviation.delivered",
      SUBMISSION_LIMITS.deviationField,
    );
    if (record.deviation.waives !== undefined) {
      for (const [i, name] of record.deviation.waives.entries())
        boundedText(
          name,
          `recovery.deviation.waives[${i}]`,
          SUBMISSION_LIMITS.waive,
        );
    }
  }
  if (record.action === "blocked") {
    if (!record.blocker)
      throw shapeError(
        "recovery.blocker",
        "a blocked decision names the outside condition",
      );
    if (
      record.work.length ||
      record.scope?.length ||
      record.route ||
      record.deviation
    )
      throw shapeError(
        "recovery",
        "a blocked decision cannot dispatch work; give blocker, cause, evidence and strategy only",
      );
  } else if (record.blocker)
    throw shapeError(
      "recovery.blocker",
      "only a blocked decision names a blocker",
    );
  return record;
}

/** The submission tools, one per readonly structured role. */
export function createSubmissionTools(
  secrets: readonly string[] = [],
  checkRoute?: WorkerToolkitOptions["checkRoute"],
): ToolDefinition[] {
  return [
    {
      name: "cadence_route",
      label: "Submit the route plan",
      description:
        "Submit the complete route plan once, after inspecting the agreement and the repository. The parameters state the required shape and bounds; a refused call names the field to fix, and you may call it again with the correction. Your final answer may then be a brief summary; no JSON formatting is required in it.",
      parameters: ROUTE_PLAN_PARAMETERS,
      prepareArguments: prepareRouteArguments,
      async execute(_id, input, signal) {
        const text = serialize(
          routeSubmission(input),
          "route",
          SUBMISSION_LIMITS.routeBytes,
          secrets,
        );
        await checkRoute?.(text, signal);
        return {
          content: [{ type: "text", text: "Route plan submitted." }],
          details: JSON.parse(text),
        };
      },
    } as ToolDefinition,
    {
      name: "cadence_recovery",
      label: "Submit the recovery decision",
      description:
        "Submit the recovery decision once, after diagnosing the settled failure from actual files and the supplied native facts. The parameters state the required shape and bounds; a refused call names the field to fix, and you may call it again with the correction. Your final answer may then be a brief summary; no JSON formatting is required in it.",
      parameters: RECOVERY_PARAMETERS,
      prepareArguments: prepareRecoveryArguments,
      async execute(_id, input) {
        const prepared = prepareRecoveryArguments(input);
        if (
          Buffer.byteLength(JSON.stringify(prepared)) >
          SUBMISSION_LIMITS.recoveryBytes
        )
          throw shapeError(
            "recovery",
            `the submission exceeds ${SUBMISSION_LIMITS.recoveryBytes} bytes; shorten instructions and cite files instead of pasting them`,
          );
        const text = serialize(
          recoverySubmission(prepared),
          "recovery",
          SUBMISSION_LIMITS.recoveryBytes,
          secrets,
        );
        return {
          content: [{ type: "text", text: "Recovery decision submitted." }],
          details: JSON.parse(text),
        };
      },
    } as ToolDefinition,
    {
      name: "cadence_review",
      label: "Submit the automatic review verdict",
      description:
        "Submit the automatic Agent review verdict once, after inspecting the candidate diff, agreed acceptance and check evidence. The parameters state the required shape and bounds; a refused call names the field to fix, and you may call it again with the correction. Your final answer may then be a brief summary; no JSON formatting is required in it.",
      parameters: REVIEW_PARAMETERS,
      prepareArguments: prepareReviewArguments,
      async execute(_id, input) {
        const prepared = prepareReviewArguments(input);
        if (
          Buffer.byteLength(JSON.stringify(prepared)) >
          SUBMISSION_LIMITS.reviewBytes
        )
          throw shapeError(
            "review",
            `the submission exceeds ${SUBMISSION_LIMITS.reviewBytes} bytes; keep evidence concise and cite files instead of pasting large excerpts`,
          );
        const text = serialize(
          reviewSubmission(prepared),
          "review",
          SUBMISSION_LIMITS.reviewBytes,
          secrets,
        );
        return {
          content: [{ type: "text", text: "Review verdict submitted." }],
          details: JSON.parse(text),
        };
      },
    } as ToolDefinition,
  ];
}
