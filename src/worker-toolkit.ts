/** Trusted capability composition. No discovery, plugin claims or model-selected
 * permissions. Role prompts do not grant tools; the validated owner request does. */
import { relative, sep } from "node:path";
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
import { decodeAssignmentReport } from "./service/workflow-report.ts";
import type { CaptureQueue } from "./worker-capture.ts";
import type { WorkerRuntime } from "./worker-model.ts";
import { canonicalJson, type Purpose } from "./worker-public.ts";
import { sanitizeData } from "./worker-redaction.ts";
import { captureShell } from "./worker-tools.ts";
import {
  scopedFileOperations,
  type WorkerWorkspace,
} from "./worker-workspace.ts";

export interface WorkerToolkitOptions {
  runtime: WorkerRuntime;
  workspace: WorkerWorkspace;
  purpose: Purpose;
  coordinator?: boolean;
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

export function createWorkerToolkit(
  options: WorkerToolkitOptions,
): WorkerToolkit {
  const { purpose, coordinator = false } = options;
  if (
    !["edit", "research", "plan"].includes(purpose) ||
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
    customTools.push(...observation.tools);
    if (purpose === "plan") {
      customTools.push(createRouteTool(options.secrets, options.checkRoute));
      names.push("cadence_route");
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
        'Call alone. In verify-green mode report completed (with changed executable test files in tests, excluding helpers/fixtures). In red-green mode report baseline with changed tests before product edits, then completed. blocked names an obstacle; for a frozen test bug include defect={kind:"frozen-test-defect",reason,evidence,preservation,changes:[{path,oldText,newText}]}.',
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
        if (report.status === "baseline" && !turn)
          throw new Error(
            "status: baseline requires an active Engineer checkpoint",
          );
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
              const result = await tool.execute(
                toolCallId,
                params,
                forwardedSignal,
                onUpdate,
                ctx,
              );
              if (
                purpose === "plan" &&
                tool.name === "cadence_route" &&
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
    status: Type.Union([
      Type.Literal("baseline"),
      Type.Literal("completed"),
      Type.Literal("blocked"),
    ]),
    tests: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), {
        maxItems: 32,
        description: "Baseline paths only.",
      }),
    ),
    summary: Type.String({ minLength: 1, maxLength: 8192 }),
    defect: Type.Optional(Type.Object({}, { additionalProperties: true })),
  },
  { additionalProperties: false },
);

export function prepareReportArguments(input: unknown): unknown {
  if (
    input &&
    typeof input === "object" &&
    "defect" in input &&
    input.defect == null
  ) {
    const { defect, ...rest } = input;
    return prepareReportArguments(rest);
  }
  if (
    input &&
    typeof input === "object" &&
    "tests" in input &&
    (input.tests == null || (Array.isArray(input.tests) && !input.tests.length))
  ) {
    const { tests, ...rest } = input;
    return rest;
  }
  return input;
}
const id = Type.String({ pattern: "^[a-z][a-z0-9-]{0,47}$" });
export const ROUTE_PLAN_PARAMETERS = Type.Object(
  {
    action: Type.Optional(
      Type.Union([Type.Literal("plan"), Type.Literal("blocked")]),
    ),
    reason: Type.Optional(
      Type.String({
        maxLength: 4096,
        description: "Required for blocked. Omit for a plan.",
      }),
    ),
    tasks: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id,
            title: Type.String({ minLength: 1, maxLength: 256 }),
            instructions: Type.String({ minLength: 1, maxLength: 8192 }),
            writes: Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), {
              minItems: 1,
              maxItems: 128,
            }),
            after: Type.Optional(Type.Array(id, { maxItems: 16 })),
          },
          { additionalProperties: false },
        ),
        { maxItems: 16 },
      ),
    ),
  },
  { additionalProperties: false },
);

export function prepareRouteArguments(input: unknown) {
  if (!input || typeof input !== "object") return input;
  const plan = { ...input } as Record<string, unknown>;
  if (plan.reason == null || plan.reason === "") delete plan.reason;
  if (plan.action == null) delete plan.action;
  if (
    plan.tasks == null ||
    (plan.action === "blocked" &&
      Array.isArray(plan.tasks) &&
      !plan.tasks.length)
  )
    delete plan.tasks;
  if (Array.isArray(plan.tasks))
    plan.tasks = plan.tasks.map((t) =>
      t?.after === null ? { ...t, after: [] } : t,
    );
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
      const text = JSON.stringify(prepareRouteArguments(input));
      if (Buffer.byteLength(text) > ROUTE_INPUT_BYTES)
        throw new Error("Route exceeds 64 KiB");
      const route = decodeRoutePlan(text, { secrets });
      const payload = JSON.parse(text);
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
