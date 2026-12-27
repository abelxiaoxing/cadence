/** Decode the immutable execution DAG, never the approval agreement. */
import { ROUTE_INPUT_BYTES } from "../route-session.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeText } from "../worker-redaction.ts";
import {
  ContractError,
  closed,
  integer,
  list,
  oneOf,
  parseWireJson,
  text,
  utf8Bytes,
} from "./contracts/core.ts";
import {
  decodeAcceptanceSpec,
  decodeMilestoneId,
  decodeWriteScope,
} from "./contracts/epic.ts";
import {
  WORKFLOW_LIMITS,
  WorkflowInputError,
  type WorkflowTask,
  workflowBoundary,
  workflowCovers,
  workflowOrder,
  workflowPath,
  workflowTaskId,
} from "./contracts/workflow.ts";
/** Complete route submission from cadence_route. */
export const ROUTE_PLAN_BYTES = ROUTE_INPUT_BYTES;

/** A correctable submission refusal, delivered to the live planner. */
export class InvalidRoute extends Error {}

export interface RoutePlan {
  action: "plan" | "blocked";
  tasks: WorkflowTask[];
  reason: string;
  waveIndex?: number;
  milestones?: string[];
  hotspots?: string[];
  protectedTestPaths?: string[];
}

export function decodeRoutePlan(
  reply: string,
  options: {
    secrets?: readonly string[];
    agreementDocuments?: readonly string[];
    buildOutputs?: readonly string[];
    /** Only for a previously persisted owner route, never a worker submission. */
    stored?: boolean;
  } = {},
): RoutePlan {
  const secrets = options.secrets ?? [];
  function refuse(message: string): never {
    throw new InvalidRoute(message);
  }
  const noControl = (label: string, value: string) => {
    if (
      [...value].some(
        (c) =>
          (c.charCodeAt(0) < 32 && c !== "\n" && c !== "\t") ||
          c.charCodeAt(0) === 127 ||
          /[\u202a-\u202e\u2066-\u2069]/u.test(c),
      )
    )
      refuse(
        `${label} contains an invisible control character (only newline and tab are accepted)`,
      );
  };
  const clean = (label: string, value: unknown, maximum: number): string => {
    let raw: string;
    try {
      raw = text(value, maximum, true);
    } catch {
      refuse(`${label} must be non-empty text of at most ${maximum} bytes`);
    }
    noControl(label, raw);
    try {
      return text(sanitizeText(raw, secrets), maximum, true);
    } catch {
      refuse(`${label} exceeds ${maximum} bytes after sanitization`);
    }
  };
  try {
    // The cadence_route tool serialized this text itself; one complete object,
    // never prose, a fence or a hand-escaped reply.
    const raw = parseWireJson(reply, ROUTE_PLAN_BYTES);
    const has = (key: string) => Object.hasOwn((raw ?? {}) as object, key);
    const actionRaw = has("action")
      ? oneOf((raw as Record<string, unknown>).action, ["plan", "blocked"])
      : "plan";
    if (actionRaw === "blocked") {
      if (has("tasks"))
        refuse("tasks: omit assignments when action is blocked");
      if (!has("reason")) refuse("reason: describe the external blocker");
      const o = closed(raw, ["action", "reason"]);
      return {
        action: "blocked",
        tasks: [],
        reason: clean("reason", o.reason, 4096),
      };
    }
    if (!has("tasks")) refuse("tasks: provide the assignments for this plan");
    const o = closed(raw, [
      "tasks",
      ...[
        "action",
        "reason",
        "waveIndex",
        "milestones",
        "hotspots",
        "protectedTestPaths",
      ].filter(has),
    ]);
    // A planner can explain a DAG. Only a blocked route owns a reason.
    if (has("reason") && o.reason !== "") clean("reason", o.reason, 4096);
    const checkedPath = (p: unknown, label: string): string => {
      let normalized: string;
      try {
        normalized = workflowPath(p, true);
      } catch (error) {
        refuse(
          `${label}: ${error instanceof Error ? error.message : "invalid path"}`,
        );
      }
      if (!workflowBoundary(normalized))
        refuse(
          `${label} (${normalized}) cannot target credentials, keys, .env, .git or paths outside the repository`,
        );
      if (normalized === ".cadence" || normalized.startsWith(".cadence/"))
        refuse(
          `${label} (${normalized}) is managed automatically under .cadence/ and must not be listed in task writes`,
        );
      if (sanitizeText(normalized, secrets) !== normalized)
        refuse(`${label} names protected text`);
      return normalized;
    };
    const checkedPathList = (
      rawList: unknown,
      label: string,
      max: number,
    ): string[] => {
      const items = list(rawList, max, (p) => p).map((p, j) =>
        checkedPath(p, `${label}[${j}]`),
      );
      if (new Set(items).size !== items.length)
        refuse(`${label} lists a path twice`);
      return items;
    };
    const waveIndex =
      o.waveIndex === undefined
        ? undefined
        : (() => {
            try {
              return integer(o.waveIndex, 0, 1024);
            } catch {
              refuse("waveIndex must be a non-negative integer");
            }
          })();
    const milestones =
      o.milestones === undefined
        ? undefined
        : (() => {
            const items = list(o.milestones, 32, (m) => m).map((m, j) => {
              try {
                return decodeMilestoneId(m);
              } catch {
                return refuse(`milestones[${j}] is not a valid milestone id`);
              }
            });
            if (new Set(items).size !== items.length)
              refuse("milestones lists an id twice");
            return items;
          })();
    const hotspots =
      o.hotspots === undefined
        ? undefined
        : checkedPathList(o.hotspots, "hotspots", 64);
    const protectedTestPaths =
      o.protectedTestPaths === undefined
        ? undefined
        : checkedPathList(o.protectedTestPaths, "protectedTestPaths", 64);
    const tasks = list(o.tasks, WORKFLOW_LIMITS.tasks, (entry) => entry).map(
      (entry, index): WorkflowTask => {
        const prefix = `tasks[${index}]`;
        const hasField = (key: string) =>
          Object.hasOwn((entry ?? {}) as object, key);
        const t = closed(entry, [
          "id",
          "title",
          "instructions",
          "writes",
          ...[
            "after",
            "stage",
            "writeScope",
            "denyHotspots",
            "acceptance",
            "protectedTestPaths",
          ].filter(hasField),
        ]);
        let id = "";
        try {
          id = workflowTaskId(t.id);
        } catch {
          refuse(
            `${prefix}.id must be lowercase letters, digits and hyphens, starting with a letter, at most 48 characters`,
          );
        }
        const writes = checkedPathList(t.writes, `${prefix}.writes`, 128);
        if (!writes.length)
          refuse(
            `${prefix}.writes needs at least one repository-relative path`,
          );
        const after = hasField("after")
          ? list(t.after, WORKFLOW_LIMITS.tasks, (dep) => dep).map((dep, j) => {
              try {
                return workflowTaskId(dep);
              } catch {
                return refuse(
                  `${prefix}.after[${j}] is not a valid assignment id`,
                );
              }
            })
          : [];
        if (new Set(after).size !== after.length)
          refuse(`${prefix}.after lists an assignment twice`);
        const stage: 0 | 1 | 2 | undefined =
          t.stage === undefined
            ? undefined
            : (() => {
                try {
                  return integer(t.stage, 0, 2) as 0 | 1 | 2;
                } catch {
                  refuse(`${prefix}.stage must be 0, 1 or 2`);
                }
              })();
        const writeScope =
          t.writeScope === undefined
            ? undefined
            : (() => {
                let decoded: ReturnType<typeof decodeWriteScope>;
                try {
                  decoded = decodeWriteScope(t.writeScope);
                } catch {
                  refuse(
                    `${prefix}.writeScope must provide allow paths and optional denyHotspots`,
                  );
                }
                const allow = decoded.allow.map((p, j) =>
                  checkedPath(p, `${prefix}.writeScope.allow[${j}]`),
                );
                const deny = decoded.denyHotspots?.map((p, j) =>
                  checkedPath(p, `${prefix}.writeScope.denyHotspots[${j}]`),
                );
                return {
                  allow,
                  ...(deny ? { denyHotspots: deny } : {}),
                };
              })();
        const denyHotspots =
          t.denyHotspots === undefined
            ? undefined
            : checkedPathList(t.denyHotspots, `${prefix}.denyHotspots`, 64);
        const taskProtectedTestPaths =
          t.protectedTestPaths === undefined
            ? undefined
            : checkedPathList(
                t.protectedTestPaths,
                `${prefix}.protectedTestPaths`,
                64,
              );
        const acceptance =
          t.acceptance === undefined
            ? undefined
            : (() => {
                let decoded: ReturnType<typeof decodeAcceptanceSpec>;
                try {
                  decoded = decodeAcceptanceSpec(t.acceptance);
                } catch {
                  refuse(
                    `${prefix}.acceptance requires greenCriteria; a redBaseline probe needs command argv and outputAssertions.mustMatch naming the specific failure (expectedExitCode 1–125, default 1)`,
                  );
                }
                const greenDescription = clean(
                  `${prefix}.acceptance.greenCriteria.description`,
                  decoded.greenCriteria.description,
                  2048,
                );
                const greenCommand =
                  decoded.greenCriteria.command === undefined
                    ? undefined
                    : clean(
                        `${prefix}.acceptance.greenCriteria.command`,
                        decoded.greenCriteria.command,
                        4096,
                      );
                const redBaseline = decoded.redBaseline;
                if (redBaseline) {
                  const field = `${prefix}.acceptance.redBaseline`;
                  if (!options.stored && redBaseline.observed !== undefined)
                    refuse(`${field}.observed is recorded by the owner only`);
                  if (
                    !options.stored &&
                    typeof redBaseline.command === "string"
                  )
                    refuse(
                      `${field}.command must be an argv array, not shell text`,
                    );
                  redBaseline.description = clean(
                    `${field}.description`,
                    redBaseline.description,
                    2048,
                  );
                  for (const values of [
                    typeof redBaseline.command === "string"
                      ? [redBaseline.command]
                      : redBaseline.command,
                    redBaseline.outputAssertions?.mustMatch,
                    redBaseline.outputAssertions?.mustNotMatch,
                  ]) {
                    for (const value of values ?? []) {
                      noControl(field, value);
                      if (sanitizeText(value, secrets) !== value)
                        refuse(`${field} contains protected text`);
                    }
                  }
                }
                const accProtected = decoded.protectedTestPaths?.map((p, j) =>
                  checkedPath(
                    p,
                    `${prefix}.acceptance.protectedTestPaths[${j}]`,
                  ),
                );
                return {
                  ...(redBaseline ? { redBaseline } : {}),
                  greenCriteria: {
                    description: greenDescription,
                    ...(greenCommand === undefined
                      ? {}
                      : { command: greenCommand }),
                    ...(decoded.greenCriteria.outputAssertions === undefined
                      ? {}
                      : {
                          outputAssertions:
                            decoded.greenCriteria.outputAssertions,
                        }),
                  },
                  ...(accProtected ? { protectedTestPaths: accProtected } : {}),
                };
              })();
        if (!options.stored) {
          const locked = [
            ...(protectedTestPaths ?? []),
            ...(taskProtectedTestPaths ?? []),
            ...(acceptance?.protectedTestPaths ?? []),
          ];
          const conflict = writes.find((path) => workflowCovers(locked, path));
          if (conflict)
            refuse(
              `${prefix}.writes: ${conflict} is locked by protectedTestPaths. Keep existing regression tests read-only; protect new tests only in downstream tasks, not globally or in their creator.`,
            );
        }
        return {
          id,
          title: clean(`${prefix}.title`, t.title, 256),
          instructions: clean(`${prefix}.instructions`, t.instructions, 8192),
          writes,
          after,
          ...(stage === undefined ? {} : { stage }),
          ...(writeScope === undefined ? {} : { writeScope }),
          ...(denyHotspots === undefined ? {} : { denyHotspots }),
          ...(acceptance === undefined ? {} : { acceptance }),
          ...(taskProtectedTestPaths === undefined
            ? {}
            : { protectedTestPaths: taskProtectedTestPaths }),
        };
      },
    );
    if (!tasks.length) refuse("tasks needs at least one assignment");
    const ids = tasks.map((t) => t.id);
    for (const [i, t] of tasks.entries()) {
      if (ids.indexOf(t.id) !== i)
        refuse(
          `tasks[${i}].id (${t.id}) is already used by tasks[${ids.indexOf(t.id)}]`,
        );
      const unknown = t.after.find((dep) => !ids.includes(dep));
      if (unknown !== undefined)
        refuse(`tasks[${i}].after names "${unknown}", which is not in tasks`);
    }
    try {
      workflowOrder(tasks);
    } catch {
      refuse("tasks after dependencies form a cycle");
    }
    const allWrites = [
      ...new Set([
        ...tasks.flatMap((t) => t.writes),
        ...(options.agreementDocuments ?? []),
        ...(options.buildOutputs ?? []),
      ]),
    ];
    if (allWrites.length > WORKFLOW_LIMITS.scope)
      refuse(
        `combined write paths (${allWrites.length} entries) exceed the ${WORKFLOW_LIMITS.scope}-entry limit`,
      );
    const scopeBytes = utf8Bytes(allWrites.join(", "));
    if (scopeBytes > 16384)
      refuse(
        `combined write paths (${scopeBytes} bytes) exceed the 16384-byte limit`,
      );
    return {
      action: "plan",
      tasks,
      reason: "",
      ...(waveIndex === undefined ? {} : { waveIndex }),
      ...(milestones === undefined ? {} : { milestones }),
      ...(hotspots === undefined ? {} : { hotspots }),
      ...(protectedTestPaths === undefined ? {} : { protectedTestPaths }),
    };
  } catch (error) {
    if (error instanceof InvalidRoute) throw error;
    if (error instanceof WorkflowInputError)
      throw new InvalidRoute(error.message);
    if (error instanceof ContractError)
      throw new InvalidRoute(
        "The cadence_route submission is not the requested JSON object: one complete object with only the known fields, within its byte bound",
      );
    throw new InvalidRoute(
      error instanceof Error && error.message
        ? error.message
        : "The cadence_route submission was not the requested JSON object",
    );
  }
}

export class AttemptFailure extends Error {
  constructor(
    message: string,
    readonly steps: string[],
  ) {
    super(message);
  }
}
export class ConflictRepair extends AttemptFailure {
  constructor(
    message: string,
    step: string,
    readonly paths: string[],
    readonly instructions: string,
  ) {
    super(message, [step]);
  }
}

/** Only the native terminal diagnostic can establish SDK exhaustion. */
export function modelRequestFailed(output: string): boolean {
  for (const line of output.split("\n")) {
    try {
      const value = JSON.parse(line);
      if (
        value?.outcome === "failed" &&
        value.cleanupSettled === true &&
        value.cleanupFailures === 0 &&
        ((value.stage === "assistant-final" &&
          (value.class === "model-request-failed" ||
            value.class === "model-generation-stopped") &&
          value.terminalStopReason === "error") ||
          (value.stage === "auth-model" &&
            ["owner-auth-refused", "owner-auth-lost"].includes(value.class)))
      )
        return true;
    } catch {
      /* Only a complete diagnostic object is evidence. */
    }
  }
  return false;
}

/** The fixed first line of a terminal model-request failure, which clients
 * translate; the provider's own words follow on a line of their own. */
export const MODEL_REQUEST_FAILED =
  "The model request failed and automatic retries did not recover it.";
/** Why a terminal model-request failure happened, as the worker's diagnostic
 * line states it: how many automatic retries ran, the response status when one
 * arrived, and the provider's own words (already redacted and bounded by the
 * worker, then by the owner with the rest of the output). */
export function modelFailureText(output: string): string {
  let attempts = 0,
    status: unknown,
    reason = "";
  for (const line of output.split("\n")) {
    try {
      const value = JSON.parse(line);
      if (value?.outcome !== "failed" || typeof value.class !== "string")
        continue;
      if (
        value.class === "model-generation-stopped" &&
        value.stage === "assistant-final" &&
        value.terminalStopReason === "error" &&
        value.cleanupSettled === true &&
        value.cleanupFailures === 0
      )
        return "Cadence stopped sustained repetitive tool input before execution. No further automatic generation recovery is available.";
      if (Number.isSafeInteger(value.retryAttempts))
        attempts = value.retryAttempts;
      status = value.actualResponseStatus;
      if (typeof value.error === "string") reason = value.error.trim();
    } catch {
      /* Only a complete diagnostic object is evidence. */
    }
  }
  return `${MODEL_REQUEST_FAILED}\nProvider: ${reason || "no reason the worker could report"} (${attempts} automatic ${attempts === 1 ? "retry" : "retries"}${Number.isSafeInteger(status) ? `, HTTP ${status}` : ""})`;
}

/** A planning refusal is not a provider failure, cancellation or incomplete cleanup. */
export function routeFailureText(
  output: string,
  secrets: readonly string[] = [],
): string | undefined {
  for (const line of output.split("\n")) {
    try {
      const row = JSON.parse(line);
      if (
        row?.outcome === "failed" &&
        row.stage === "prompt" &&
        row.class === "route-not-accepted" &&
        row.cleanupSettled === true &&
        row.cleanupFailures === 0 &&
        typeof row.routeNotice === "string"
      )
        return diagnosticText(row.routeNotice, 512, secrets);
    } catch {
      /* Not a terminal diagnostic. */
    }
  }
  return undefined;
}

/** Direct child close alone does not establish that its owned tools settled. */
export function settledWorkerCleanup(output: string): boolean {
  for (const line of output.split("\n")) {
    try {
      const value = JSON.parse(line);
      if (
        value?.outcome === "failed" &&
        typeof value.stage === "string" &&
        typeof value.class === "string" &&
        value.cleanupSettled === true &&
        value.cleanupFailures === 0
      )
        return true;
    } catch {
      /* Only the worker's complete fixed diagnostic is used. */
    }
  }
  return false;
}
