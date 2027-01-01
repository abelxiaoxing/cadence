/** Trusted capability composition. No discovery, plugin claims or model-selected
 * permissions. Role prompts do not grant tools; the validated owner request does. */
import { relative, resolve, sep } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  type createLocalBashOperations,
  type createLocalPowerShellOperations,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  createCoordinatorTools,
  type WriterObservation,
} from "./coordinator-tools.ts";
import {
  createResearchTools,
  RESEARCH_INSTRUCTIONS,
} from "./research-tools.ts";
import type { EngineerTurn } from "./route-session.ts";
import { ROUTE_INPUT_BYTES } from "./route-session.ts";
import {
  workflowBoundary,
  workflowCovers,
} from "./service/contracts/workflow.ts";
import { decodeRoutePlan } from "./service/workflow-controller.ts";
import {
  decodeAssignmentReport,
  decodeVerifierVerdict,
} from "./service/workflow-report.ts";
import type { CaptureQueue } from "./worker-capture.ts";
import type { WorkerRuntime } from "./worker-model.ts";
import { canonicalJson, type Purpose } from "./worker-public.ts";
import { sanitizeData } from "./worker-redaction.ts";
import { captureShell } from "./worker-tools.ts";
import type { VisualReview } from "./worker-visual.ts";
import {
  scopedFileOperations,
  type WorkerWorkspace,
} from "./worker-workspace.ts";

export interface WorkerToolkitOptions {
  runtime: WorkerRuntime;
  workspace: WorkerWorkspace;
  purpose: Purpose;
  coordinator?: boolean;
  visual?: VisualReview;
  guard?: import("./coordinator-status.ts").CoordinatorGuard;
  writerDelivery?: WriterObservation;
  reporting?: boolean;
  checkRoute?: (
    text: string,
    signal?: AbortSignal,
  ) => Promise<EngineerTurn | undefined | void>;
  initial?: EngineerTurn;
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
  wrap(tools: ToolDefinition[]): ToolDefinition[];
  definitions(): ToolDefinition[];
  active(): string[];
  settled(): boolean;
  close(): Promise<void>;
}

/** Maximum number of successful image reads allowed for the same normalized
 * file path within a single worker session before blocking repeated re-reads
 * (prevents alternating image read loops when a model varies limit/offset). */
export const MAX_REPEATED_IMAGE_READS = 3;

export function createWorkerToolkit(
  options: WorkerToolkitOptions,
): WorkerToolkit {
  const { purpose, coordinator = false } = options;
  if (
    !["edit", "research", "plan", "verify"].includes(purpose) ||
    (coordinator && purpose !== "research")
  )
    throw new Error("Invalid worker capability selection");
  const runtime = options.runtime;
  if (!runtime) throw new Error("Worker runtime settings are required");
  const readonly = purpose !== "edit";
  const names = [...runtime.tools[readonly ? "readonly" : "edit"]];
  const owned: { close?: () => void | Promise<void> }[] = [];
  const customTools: ToolDefinition[] = [];
  let turn = options.initial;
  let settled = false;
  const active = () => names;
  const allows = (absolute: string) => {
    if (!turn) return true;
    const path = relative(options.workspace.roots[0], absolute)
      .split(sep)
      .join("/");
    return (
      !settled &&
      workflowBoundary(path) &&
      (!turn.writes || workflowCovers(turn.writes, path)) &&
      !workflowCovers(turn.protected, path)
    );
  };
  if (turn) {
    if (!options.checkRoute || readonly || coordinator)
      throw new Error("Invalid engineer binding");
    const ops = scopedFileOperations(options.workspace, allows);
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
    const observation = createResearchTools(
      options.workspace,
      names,
      runtime.settings,
    );
    const bridge = createCoordinatorTools(
      options.writerDelivery,
      options.guard,
    );
    owned.push(bridge);
    customTools.push(...observation.tools, ...bridge.tools);
    names.splice(
      0,
      names.length,
      ...observation.tools.map((tool) => tool.name),
      ...bridge.tools.map((tool) => tool.name),
    );
  } else if (readonly) {
    const observation = createResearchTools(
      options.workspace,
      names,
      runtime.settings,
    );
    for (const tool of observation.tools) {
      customTools.push(
        purpose === "verify" && options.visual && tool.name === "read"
          ? options.visual.bindRead(tool)
          : tool,
      );
    }
    if (purpose === "plan") {
      customTools.push(createRouteTool(options.secrets, options.checkRoute));
      names.push("cadence_route");
    } else if (purpose === "verify") {
      customTools.push(
        createVerdictTool(options.secrets, options.checkRoute, options.visual),
      );
      names.push("cadence_verdict");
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
  if (options.reporting && !coordinator && !readonly) {
    names.push("cadence_report");
    customTools.push({
      name: "cadence_report",
      label: "Report to the owner",
      description:
        "Call alone. Report completed after review, listing changed executable test files in tests (exclude helpers and fixtures). For blocked, summarize the concrete obstacle.",
      parameters: REPORT_PARAMETERS,
      prepareArguments: prepareReportArguments,
      async execute(_id, input, signal) {
        const args = prepareReportArguments(input);
        // Bound the whole envelope, including redaction expansion. Decode the
        // originals so only the summary may change, never exact inputs.
        if (
          Buffer.byteLength(canonicalJson(args)) > 16384 ||
          Buffer.byteLength(sanitizeData(args, options.secrets ?? [])) > 16384
        )
          throw new Error("Assignment report exceeds bound");
        const report = decodeAssignmentReport(args, options.secrets);
        if (settled) throw new Error("Report already submitted");
        const next = turn
          ? await options.checkRoute!(canonicalJson(report, 16384), signal)
          : undefined;
        if (next) turn = next;
        else settled = !!turn;
        return {
          ...(settled ? { terminate: true } : {}),
          content: [
            {
              type: "text",
              text: next ? next.prompt : "Assignment report submitted.",
            },
          ],
          details: report,
        };
      },
    } as ToolDefinition);
  }
  if (new Set(names).size !== names.length)
    throw new Error("Duplicate worker tool");
  const originals = new Set<Promise<unknown>>();
  const imageReadCounts = new Map<string, number>();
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
    active,
    settled: () => settled,
    definitions() {
      // Pi rebuilds its loadout before every provider call. Bind the actual
      // admission/settlement and streaming guards at registration instead.
      const builtins = {
        read: () =>
          createReadToolDefinition(options.workspace.cwd, {
            autoResizeImages: runtime.settings.images.autoResize,
          }),
        grep: () => createGrepToolDefinition(options.workspace.cwd),
        find: () => createFindToolDefinition(options.workspace.cwd),
        ls: () => createLsToolDefinition(options.workspace.cwd),
        write: () => createWriteToolDefinition(options.workspace.cwd),
        edit: () => createEditToolDefinition(options.workspace.cwd),
      };
      const definitions = [...customTools];
      for (const name of names) {
        if (
          Object.hasOwn(builtins, name) &&
          !definitions.some((tool) => tool.name === name)
        )
          definitions.push(
            builtins[name as keyof typeof builtins]() as ToolDefinition,
          );
      }
      return this.wrap(definitions);
    },
    wrap(tools: ToolDefinition[]): ToolDefinition[] {
      if (closed) throw new Error("Worker tools closed");
      return tools.map((tool) => {
        if (!names.includes(tool.name))
          throw new Error("Unexpected worker tool");
        return {
          ...tool,
          execute: (toolCallId, params, signal, onUpdate, ctx) => {
            if (closed) return Promise.reject(new Error("Worker tools closed"));
            const original = Promise.resolve().then(async () => {
              if (closed) throw new Error("Worker tools closed");
              if (signal?.aborted) throw new Error("Worker tool canceled");
              if (settled)
                throw new Error("Worker already submitted its final result");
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
              // child close on abort, so preserve its stop signal like shell.
              const forwardedSignal =
                fileTool && tool.name !== "grep" ? undefined : signal;
              const rawReadPath =
                tool.name === "read" &&
                params &&
                typeof params === "object" &&
                "path" in params &&
                typeof (params as { path?: unknown }).path === "string"
                  ? (params as { path: string }).path
                  : undefined;
              const readPathKey = rawReadPath
                ? resolve(options.workspace.cwd, rawReadPath).toLowerCase()
                : undefined;
              if (readPathKey) {
                const prior = imageReadCounts.get(readPathKey) ?? 0;
                if (prior >= MAX_REPEATED_IMAGE_READS)
                  throw new Error(
                    `Repeated image read blocked for ${rawReadPath} (already read ${prior} times in this worker). Do not re-read the same image repeatedly or vary limit/offset on binary images; at most 2 recent distinct tool images remain visible at once. Record your observations in text and proceed.`,
                  );
              }
              const result = await tool.execute(
                toolCallId,
                params,
                forwardedSignal,
                onUpdate,
                ctx,
              );
              if (
                readPathKey &&
                Array.isArray(result.content) &&
                result.content.some(
                  (block) =>
                    block &&
                    typeof block === "object" &&
                    "type" in block &&
                    block.type === "image",
                )
              ) {
                imageReadCounts.set(
                  readPathKey,
                  (imageReadCounts.get(readPathKey) ?? 0) + 1,
                );
              }
              if (
                ((purpose === "plan" && tool.name === "cadence_route") ||
                  (purpose === "verify" && tool.name === "cadence_verdict")) &&
                result.terminate
              )
                settled = true;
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

export const REPORT_PARAMETERS = Type.Object(
  {
    status: Type.Enum(["completed", "blocked", "spec_dispute"]),
    tests: Type.Optional(Type.Array(Type.String())),
    summary: Type.String(),
    dispute: Type.Optional(
      Type.Object({
        kind: Type.String(),
        protectedPath: Type.Optional(Type.String()),
        expected: Type.String(),
        observed: Type.String(),
        proposal: Type.String(),
      }),
    ),
  },
  { additionalProperties: false },
);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(v))
  );
}

function isEmptyPlaceholderValue(v: unknown): boolean {
  return (
    v === undefined ||
    v === null ||
    v === "" ||
    (Array.isArray(v) && v.length === 0)
  );
}

function isAllEmptyRecord(v: unknown): boolean {
  if (!isPlainRecord(v)) return false;
  const values = Object.values(v);
  return (
    values.length === 0 ||
    values.every((item) => item === undefined || item === null || item === "")
  );
}

const ROUTE_TASK_ID_RE = /^[a-z][a-z0-9-]{0,47}$/u;
function coerceRouteTaskId(v: unknown): unknown {
  if (typeof v !== "string") return v;
  if (ROUTE_TASK_ID_RE.test(v)) return v;
  const coerced = v
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return ROUTE_TASK_ID_RE.test(coerced) ? coerced : v;
}

export function prepareReportArguments(input: unknown): unknown {
  if (!isPlainRecord(input)) return input;
  const report: Record<string, unknown> = { ...input };
  if ("tests" in report && isEmptyPlaceholderValue(report.tests)) {
    delete report.tests;
  }
  if ("dispute" in report) {
    if (
      report.dispute == null ||
      report.dispute === "" ||
      (report.status !== "spec_dispute" && isAllEmptyRecord(report.dispute))
    ) {
      delete report.dispute;
    } else if (isPlainRecord(report.dispute)) {
      const dispute: Record<string, unknown> = { ...report.dispute };
      if (dispute.protectedPath == null || dispute.protectedPath === "") {
        delete dispute.protectedPath;
      }
      report.dispute = dispute;
    }
  }
  return report;
}
const paths = Type.Array(Type.String());
// Keep the model-facing DAG compact; decodeRoutePlan validates the complete
// scope, dependencies and output assertions both here and at the owner.
export const ROUTE_PLAN_PARAMETERS = Type.Object(
  {
    action: Type.Optional(Type.Enum(["plan", "blocked"])),
    reason: Type.Optional(Type.String()),
    hotspots: Type.Optional(paths),
    protectedTestPaths: Type.Optional(paths),
    tasks: Type.Optional(
      Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.String(),
          instructions: Type.String(),
          writes: paths,
          after: Type.Optional(paths),
          stage: Type.Optional(Type.Enum([0, 1, 2])),
          denyHotspots: Type.Optional(paths),
          acceptance: Type.Optional(
            Type.Object({
              redBaseline: Type.Optional(
                Type.Object({
                  command: paths,
                  outputAssertions: Type.Object({
                    mustMatch: paths,
                    mustNotMatch: Type.Optional(paths),
                  }),
                  expectedExitCode: Type.Optional(
                    Type.Integer({ minimum: 1, maximum: 125 }),
                  ),
                }),
              ),
              greenCriteria: Type.Optional(
                Type.Object({
                  command: Type.String(),
                  outputAssertions: Type.Optional(
                    Type.Object({
                      mustMatch: Type.Optional(paths),
                      mustNotMatch: Type.Optional(paths),
                    }),
                  ),
                }),
              ),
            }),
          ),
          protectedTestPaths: Type.Optional(paths),
        }),
      ),
    ),
  },
  { additionalProperties: false },
);

function cleanRouteOutputAssertions(v: unknown): unknown {
  if (isEmptyPlaceholderValue(v) || isAllEmptyRecord(v)) return undefined;
  if (!isPlainRecord(v)) return v;
  const out: Record<string, unknown> = { ...v };
  for (const key of ["mustMatch", "mustNotMatch"] as const) {
    if (Object.hasOwn(out, key) && isEmptyPlaceholderValue(out[key]))
      delete out[key];
  }
  return Object.keys(out).length ? out : undefined;
}

// The title labels extra checks in the execution record. Never synthesize a
// command or failure evidence. Empty optional objects are provider padding.
function cleanRouteAcceptance(v: unknown, title: unknown) {
  if (isEmptyPlaceholderValue(v) || isAllEmptyRecord(v)) return undefined;
  if (!isPlainRecord(v)) return v;
  const out = { ...v };
  for (const key of ["redBaseline", "greenCriteria"]) {
    if (isEmptyPlaceholderValue(out[key])) {
      delete out[key];
      continue;
    }
    if (!isPlainRecord(out[key])) continue;
    const probe = { ...out[key] };
    if (isEmptyPlaceholderValue(probe.command)) delete probe.command;
    const assertions = cleanRouteOutputAssertions(probe.outputAssertions);
    if (assertions === undefined) delete probe.outputAssertions;
    else probe.outputAssertions = assertions;
    if (
      key === "redBaseline" &&
      (probe.expectedExitCode == null ||
        probe.expectedExitCode === "" ||
        (!probe.command &&
          !assertions &&
          !probe.description &&
          (probe.expectedExitCode === 0 || probe.expectedExitCode === 1)))
    )
      delete probe.expectedExitCode;
    if (isAllEmptyRecord(probe)) delete out[key];
    else {
      if (probe.description == null || probe.description === "")
        probe.description = title;
      out[key] = probe;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function prepareRouteArguments(input: unknown) {
  if (!isPlainRecord(input)) return input;
  const plan: Record<string, unknown> = { ...input };
  if (plan.reason == null || plan.reason === "") delete plan.reason;
  if (plan.action == null || plan.action === "") delete plan.action;
  for (const key of ["hotspots", "protectedTestPaths"]) {
    if (isEmptyPlaceholderValue(plan[key])) delete plan[key];
  }
  if (
    plan.tasks == null ||
    plan.tasks === "" ||
    (plan.action === "blocked" &&
      Array.isArray(plan.tasks) &&
      !plan.tasks.length)
  )
    delete plan.tasks;
  if (Array.isArray(plan.tasks))
    plan.tasks = plan.tasks.map((t) => {
      if (!isPlainRecord(t)) return t;
      const task: Record<string, unknown> = { ...t };
      if (Object.hasOwn(task, "id")) task.id = coerceRouteTaskId(task.id);
      if (task.after === null || task.after === "") task.after = [];
      else if (Array.isArray(task.after))
        task.after = task.after.map(coerceRouteTaskId);
      if (task.stage == null || task.stage === "") delete task.stage;
      for (const key of ["denyHotspots", "protectedTestPaths"]) {
        if (isEmptyPlaceholderValue(task[key])) delete task[key];
      }
      if (Object.hasOwn(task, "acceptance")) {
        const cleaned = cleanRouteAcceptance(task.acceptance, task.title);
        if (cleaned === undefined) delete task.acceptance;
        else task.acceptance = cleaned;
      }
      return task;
    });
  return plan;
}
export function createRouteTool(
  secrets: readonly string[] = [],
  check?: WorkerToolkitOptions["checkRoute"],
): ToolDefinition {
  return {
    name: "cadence_route",
    label: "Plan independent assignments",
    description:
      "Call alone. Submit tasks with dependencies or blocked with a reason. Correct refusals here.",
    parameters: ROUTE_PLAN_PARAMETERS,
    prepareArguments: prepareRouteArguments,
    async execute(_id, input, signal) {
      const payload = prepareRouteArguments(input);
      if (!isPlainRecord(payload)) throw new Error("Submit one route object");
      if (Array.isArray(payload.tasks)) {
        for (const task of payload.tasks) {
          if (!isPlainRecord(task) || !isPlainRecord(task.acceptance)) continue;
          // A negative probe can use the existing project gates as its green check.
          if (
            task.acceptance.redBaseline &&
            !Object.hasOwn(task.acceptance, "greenCriteria")
          )
            task.acceptance.greenCriteria = { description: task.title };
        }
      }
      const text = JSON.stringify(payload);
      if (Buffer.byteLength(text) > ROUTE_INPUT_BYTES)
        throw new Error("Route exceeds 64 KiB");
      const route = decodeRoutePlan(text, { secrets });
      if (route.action === "plan") delete payload.reason;
      const clean = sanitizeData(payload, secrets);
      if (Buffer.byteLength(clean) > ROUTE_INPUT_BYTES)
        throw new Error("Sanitized route exceeds 64 KiB");
      if (await check?.(clean, signal))
        throw new Error("Unexpected assignment for planner");
      return {
        ...(check ? { terminate: true } : {}),
        content: [{ type: "text", text: "Route plan submitted." }],
        details: JSON.parse(clean),
      };
    },
  } as ToolDefinition;
}

const VERDICT_INPUT_BYTES = 32768;

export const VERDICT_PARAMETERS = Type.Object(
  {
    verdict: Type.Enum(["approved", "changes_requested", "escalate"]),
    summary: Type.String(),
    contractDrift: Type.Optional(Type.String()),
    findings: Type.Array(
      Type.Object(
        {
          severity: Type.Enum(["blocker", "major", "minor"]),
          path: Type.Optional(Type.String()),
          detail: Type.String(),
          acceptanceRef: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    checkedCommands: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

export function prepareVerdictArguments(input: unknown): unknown {
  if (!isPlainRecord(input)) return input;
  const verdict: Record<string, unknown> = { ...input };
  if (verdict.contractDrift == null || verdict.contractDrift === "")
    delete verdict.contractDrift;
  if (isEmptyPlaceholderValue(verdict.checkedCommands))
    delete verdict.checkedCommands;
  if (verdict.findings == null || verdict.findings === "")
    verdict.findings = [];
  if (Array.isArray(verdict.findings)) {
    verdict.findings = verdict.findings.map((entry) => {
      if (!isPlainRecord(entry)) return entry;
      const f: Record<string, unknown> = { ...entry };
      if (f.path == null || f.path === "") delete f.path;
      if (f.acceptanceRef == null || f.acceptanceRef === "")
        delete f.acceptanceRef;
      return f;
    });
  }
  return verdict;
}

export function createVerdictTool(
  secrets: readonly string[] = [],
  check?: WorkerToolkitOptions["checkRoute"],
  visual?: VisualReview,
): ToolDefinition {
  return {
    name: "cadence_verdict",
    label: "Submit independent verification verdict",
    description:
      "Call alone. Submit approved, changes_requested, or escalate with concrete findings.",
    parameters: VERDICT_PARAMETERS,
    prepareArguments: prepareVerdictArguments,
    async execute(_id, input, signal) {
      const prepared = prepareVerdictArguments(input);
      const rawText = canonicalJson(prepared);
      if (Buffer.byteLength(rawText) > VERDICT_INPUT_BYTES)
        throw new Error("Verdict exceeds 32 KiB");
      const decoded = decodeVerifierVerdict(prepared, secrets);
      visual?.bindFindings(decoded);
      const clean = sanitizeData(decoded, secrets);
      if (Buffer.byteLength(clean) > VERDICT_INPUT_BYTES)
        throw new Error("Sanitized verdict exceeds 32 KiB");
      if (await check?.(clean, signal))
        throw new Error("Unexpected assignment for verifier");
      return {
        ...(check ? { terminate: true } : {}),
        content: [{ type: "text", text: "Verifier verdict submitted." }],
        details: JSON.parse(clean),
      };
    },
  } as ToolDefinition;
}
