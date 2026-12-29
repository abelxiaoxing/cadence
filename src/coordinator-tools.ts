/** Serialized private child/owner bridge. Never a browser API or shell executor. */

import { type TSchema, Type } from "typebox";
import { normalizeDeliverArguments } from "./coordinator-deliver-normalize.ts";
import {
  CoordinatorGuard,
  statusToolInput,
  stepToolInput,
} from "./coordinator-status.ts";
import { normalizeDesignToolInput } from "./service/contracts/design.ts";
import {
  type AmendmentOperation,
  decodeAmendmentOperation,
  EPIC_LIMIT_BOUNDS,
  EPIC_MAX_WAVES,
} from "./service/contracts/epic.ts";
import {
  decodeWorkflowCheck,
  type WorkflowCheck,
} from "./service/contracts/workflow.ts";
import { closed, decodeId, knowledgeFields, LIMITS } from "./worker-public.ts";

/** Sampling is an optimization, never required for validation. Only applied to
 * single-required-field tools; multi-optional tools omit PREFER_STRICT so strict
 * mode never forces optional keys into `required` or breaks `{}`. */
export const PREFER_STRICT = { type: "json_schema", strict: "prefer" } as const;

const DELIVER_OUTPUT_ASSERTIONS = Type.Object(
  {
    mustMatch: Type.Optional(
      Type.Array(
        Type.String({
          description: "Regex pattern expected in check output.",
        }),
        {
          description: "Regex patterns that check output must match.",
        },
      ),
    ),
    mustNotMatch: Type.Optional(
      Type.Array(
        Type.String({
          description: "Regex pattern forbidden in check output.",
        }),
        {
          description: "Regex patterns that must not appear in check output.",
        },
      ),
    ),
  },
  {
    description: "Optional regex assertions evaluated against command output.",
  },
);

const DELIVER_CHECK = Type.Object(
  {
    name: Type.Optional(
      Type.String({
        description:
          "Optional short unique check name; derived from command when omitted.",
      }),
    ),
    command: Type.String({
      description: "Executable shell verification command.",
    }),
    timeoutMs: Type.Optional(
      Type.Integer({
        description: "Optional check timeout in milliseconds (100–2147483647).",
      }),
    ),
    tier: Type.Optional(
      Type.Union(
        [
          Type.Literal("fast"),
          Type.Literal("integration"),
          Type.Literal("heavy"),
        ],
        {
          description:
            'Execution tier: "fast" (default), "integration", or "heavy".',
        },
      ),
    ),
    scope: Type.Optional(
      Type.Union([Type.Literal("worktree"), Type.Literal("integration-only")], {
        description:
          'Where the check runs: "worktree" (default) or "integration-only".',
      }),
    ),
    exclusive: Type.Optional(
      Type.Boolean({
        description:
          "Set true if this check requires exclusive host execution.",
      }),
    ),
    resourceLock: Type.Optional(
      Type.String({
        description:
          "Optional named FIFO lock shared with contending checks (e.g. db or port-5432).",
      }),
    ),
    outputAssertions: Type.Optional(DELIVER_OUTPUT_ASSERTIONS),
  },
  {
    description: "Structured verification command entry.",
  },
);

const DELIVER_LIMITS = Type.Object(
  {
    maxWaves: Type.Optional(
      Type.Integer({
        description: `Maximum rolling waves (${EPIC_LIMIT_BOUNDS.maxWaves.min}–${EPIC_LIMIT_BOUNDS.maxWaves.max}); omit or use 0 for default.`,
      }),
    ),
    maxParallel: Type.Optional(
      Type.Integer({
        description: `Maximum parallel worktree assignments within a wave (${EPIC_LIMIT_BOUNDS.maxParallel.min}–${EPIC_LIMIT_BOUNDS.maxParallel.max}); omit or use 0 for default.`,
      }),
    ),
    maxTaskRetries: Type.Optional(
      Type.Integer({
        description: `Maximum retries per task assignment (${EPIC_LIMIT_BOUNDS.maxTaskRetries.min}–${EPIC_LIMIT_BOUNDS.maxTaskRetries.max}).`,
      }),
    ),
    maxWaveRetries: Type.Optional(
      Type.Integer({
        description: `Maximum retries for a wave (${EPIC_LIMIT_BOUNDS.maxWaveRetries.min}–${EPIC_LIMIT_BOUNDS.maxWaveRetries.max}).`,
      }),
    ),
    maxBudgetUsd: Type.Optional(
      Type.Number({
        description: `Optional USD budget cap (up to ${EPIC_LIMIT_BOUNDS.maxBudgetUsd.max}). Omit or use 0/null for no budget cap.`,
      }),
    ),
  },
  {
    description:
      "Optional execution bounds (e.g. maxWaves 1–64 for multi-wave Epics — auto-defaults to milestone count when omitted; maxParallel 1–16 for parallel worktree delivery). Omit for standard single-wave delivery.",
  },
);

export const RESEARCH_PARAMETERS: TSchema = Type.Object({
  goal: Type.String({
    description: "Concise goal of this readonly investigation batch.",
  }),
  questions: Type.Array(
    Type.String({
      description: "One focused, independent question.",
    }),
    {
      description:
        "Keep initial research to ONE cohesive batch of 1–4 concise design/contract/check questions. Never ask workers to quote verbatim code blocks or full test fixtures — route planning and implementation workers read exact source lines directly. The service runs up to 4 questions concurrently.",
    },
  ),
  roots: Type.Optional(
    Type.Array(
      Type.String({
        description:
          "Checkout-relative directory path to scope the investigation.",
      }),
      {
        description:
          "Optional narrow investigation directories relative to this conversation's cwd. Omit for multi-directory investigations so tools stay rooted at cwd.",
      },
    ),
  ),
});

const knowledgeExample = 'Use {"investigation":"<retained UUID>"}.';

/** Single-purpose retained investigation lookup validator. File/doc reads use
 * direct readonly tools (`read`/`grep`/`find`/`ls`), and Git/dependency facts
 * are injected in coordinator context. */
export function knowledgeToolInput(input: unknown): { investigation: string } {
  function bad(field: string, why: string): never {
    throw new Error(`${field}: ${why}. ${knowledgeExample}`);
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    bad("cadence_knowledge", "expected an object with investigation");
  const keys = Object.keys(input);
  let raw!: Record<string, unknown>;
  try {
    raw = closed(input, keys);
  } catch {
    bad("cadence_knowledge", "expected an object with investigation");
  }
  for (const key of keys) {
    if (key === "investigation") continue;
    if (key === "path" || key === "section" || key === "match")
      bad(
        key,
        "doc/source reading is removed from cadence_knowledge; use read/grep/find/ls directly",
      );
    if (key === "checkout")
      bad(
        "checkout",
        "checkout Git branch, HEAD, and ignored dependency directories are already injected in coordinator context",
      );
    bad(JSON.stringify(key.slice(0, 80)), "unknown field; omit it");
  }
  const value = raw.investigation;
  if (value === undefined || value === null || value === "")
    bad("investigation", "provide a retained investigation UUID");
  try {
    return { investigation: knowledgeFields.investigation(value) };
  } catch {
    bad("investigation", "give a retained investigation UUID");
  }
}

export const KNOWLEDGE_PARAMETERS: TSchema = Type.Object({
  investigation: Type.String({
    description:
      "Retained investigation UUID from a prior research step to recheck its cited sources and reuse the recorded answer.",
  }),
});

export const DESIGN_PARAMETERS: TSchema = Type.Object({
  next: Type.Optional(
    Type.Union(
      [Type.Literal("deliver"), Type.Literal("discuss"), Type.Null()],
      {
        description:
          'What happens after the user submits choices: "deliver" (default, for implementation requests — proceed straight to cadence_deliver) or "discuss" (for exploration/architecture discussion — continue discussing without implementing).',
      },
    ),
  ),
  questions: Type.Array(
    Type.Object({
      id: Type.String({
        description:
          'Short stable question identifier (lowercase letters, digits, hyphens, e.g. "scope").',
      }),
      question: Type.String({
        description:
          "One short question about one decision, in the user's language.",
      }),
      options: Type.Array(
        Type.Object({
          id: Type.String({
            description:
              "Short stable option identifier (lowercase letters, digits, hyphens).",
          }),
          label: Type.String({
            description:
              "Short label naming the distinct outcome or permission, not implementation steps.",
          }),
          cost: Type.String({
            description: "What the user gives up by choosing this option.",
          }),
        }),
        {
          description: "2–4 distinct choices for this question.",
        },
      ),
      recommended: Type.String({ description: "Recommended option ID." }),
      reason: Type.String({
        description: "Why the recommended option fits the user's goal.",
      }),
      acceptance: Type.String({
        description: "Acceptance item this decision affects.",
      }),
      when: Type.Optional(
        Type.Object(
          {
            question: Type.String({
              description: "Earlier question ID this question depends on.",
            }),
            option: Type.String({
              description:
                "Option ID on that earlier question that enables this question.",
            }),
          },
          {
            description:
              "Omit or use null for an independent question. For a conditional question give an earlier question ID and one of its option IDs.",
          },
        ),
      ),
    }),
    {
      description:
        "Batch of 1–4 unresolved product, scope, or authorization questions.",
    },
  ),
});

export const STATUS_PARAMETERS: TSchema = Type.Object({
  runId: Type.Optional(
    Type.String({
      description:
        "Optional recorded workflow run UUID. Omit to inspect current/recent runs, milestones/waves, inlined continuation status, and active design.",
    }),
  ),
});

export const STEP_PARAMETERS: TSchema = Type.Object({
  runId: Type.String({
    description: "Recorded workflow run UUID that owns the step.",
  }),
  stepId: Type.String({
    description:
      "Exact step ID from cadence_research or cadence_status output.",
  }),
  page: Type.Optional(
    Type.Integer({
      description:
        "1-based page number to read (defaults to 1). Use nextPage from the prior reply to continue.",
    }),
  ),
  transcript: Type.Optional(
    Type.Boolean({
      description:
        "Set true to read the step's retained worker transcript instead of step result output.",
    }),
  ),
});

export type CoordinatorObjectSchema = TSchema & {
  properties: Record<string, TSchema>;
};

/** Build the slim 6–7 field `cadence_deliver` schema. `continueFrom` is
 * dynamically pruned unless the current conversation has a continuable
 * failed/canceled run. */
export function deliverParameters(
  options: { continuable?: boolean } = {},
): CoordinatorObjectSchema {
  const continuable = options.continuable === true;
  const goalSchema = Type.String({
    description:
      "Concise statement of the user's requested implementation goal.",
  });
  const specSchema = Type.String({
    description:
      "Structured Markdown specification using ## Milestones (one item per wave for multi-wave work), ## Non-Goals, and ## Acceptance headings, plus key design constraints.",
  });
  return Type.Object({
    goal: continuable ? Type.Optional(goalSchema) : goalSchema,
    spec: continuable ? Type.Optional(specSchema) : specSchema,
    checks: Type.Optional(
      Type.Array(Type.Union([Type.String(), DELIVER_CHECK]), {
        description:
          "Optional verification commands (shell strings or structured check objects). Inspect package.json and avoid bunx/npx. Omit to use .cadence/config.json checks.",
      }),
    ),
    delivery: Type.Optional(
      Type.Union([Type.Literal("local-merge"), Type.Literal("working-copy")], {
        description:
          'Delivery mode: "local-merge" (default, isolated worktree & branch merge in Git) or "working-copy" (direct edits; ask via cadence_design first in a Git repo).',
      }),
    ),
    installs: Type.Optional(
      Type.Boolean({
        description:
          "Whether package installation commands are authorized (default false). Ask via cadence_design before setting true.",
      }),
    ),
    limits: Type.Optional(DELIVER_LIMITS),
    ...(continuable
      ? {
          continueFrom: Type.Optional(
            Type.String({
              description:
                "UUID of a retained continuable failed/canceled run in this conversation to continue from its preserved edits.",
            }),
          ),
        }
      : {}),
  }) as CoordinatorObjectSchema;
}

/** Default slim `cadence_deliver` schema (6 core fields; `continueFrom` pruned). */
export const PLAN_PARAMETERS: CoordinatorObjectSchema = deliverParameters({
  continuable: false,
});

/** Non-throwing inbound normalizer for `cadence_research`: strips benign
 * empty placeholders on optional `roots` (`null`, `""`, `false`, `[]`) before
 * schema validation while leaving real validation errors to `researchInput`. */
export function prepareResearchArguments(input: unknown): unknown {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(input))
  )
    return input;
  const raw = input as Record<string, unknown>;
  if (!Object.hasOwn(raw, "roots")) return input;
  const { roots } = raw;
  if (
    roots === undefined ||
    roots === null ||
    roots === "" ||
    roots === false ||
    (Array.isArray(roots) && roots.length === 0)
  ) {
    const { roots: _omitted, ...rest } = raw;
    return rest;
  }
  return input;
}

const AMEND_MILESTONE_INPUT = Type.Object(
  {
    id: Type.String({
      description:
        "Stable unique milestone ID (letters, digits, '.', '-', '_'; never reuse an already-executed milestoneId).",
    }),
    title: Type.String({ description: "Short milestone title." }),
    acceptance: Type.String({
      description: "Observable acceptance criteria for this wave.",
    }),
    dependsOn: Type.Optional(
      Type.Array(Type.String(), {
        description: "Optional earlier milestone IDs this wave depends on.",
      }),
    ),
  },
  { description: "Milestone definition for an insert operation." },
);

const AMEND_OPERATION = Type.Union(
  [
    Type.Object({
      op: Type.Literal("insert"),
      before: Type.Optional(
        Type.String({
          description: "Insert immediately before this milestone ID.",
        }),
      ),
      after: Type.Optional(
        Type.String({
          description: "Insert immediately after this milestone ID.",
        }),
      ),
      milestone: AMEND_MILESTONE_INPUT,
    }),
    Type.Object({
      op: Type.Literal("update"),
      id: Type.String({
        description: "Uncompleted milestone ID to update.",
      }),
      changes: Type.Object({
        title: Type.Optional(Type.String()),
        acceptance: Type.Optional(Type.String()),
        dependsOn: Type.Optional(Type.Array(Type.String())),
      }),
    }),
    Type.Object({
      op: Type.Literal("remove"),
      id: Type.String({
        description: "Uncompleted milestone ID to remove.",
      }),
    }),
    Type.Object({
      op: Type.Literal("move"),
      id: Type.String({
        description: "Uncompleted milestone ID to reorder.",
      }),
      before: Type.Optional(
        Type.String({
          description: "Move immediately before this milestone ID.",
        }),
      ),
      after: Type.Optional(
        Type.String({
          description: "Move immediately after this milestone ID.",
        }),
      ),
    }),
  ],
  {
    description:
      "Incremental wave operation by stable milestoneId (never by numeric index). Completed waves are immutable.",
  },
);

export const AMEND_EPIC_PARAMETERS: TSchema = Type.Object({
  runId: Type.Optional(
    Type.String({
      description:
        "Optional paused Epic runId. Omit to target this conversation's paused Epic automatically.",
    }),
  ),
  summary: Type.String({
    description:
      "Concise summary of the proposed plan amendment shown on the user's AmendmentCard.",
  }),
  operations: Type.Optional(
    Type.Array(AMEND_OPERATION, {
      description:
        "Ordered incremental milestone operations (insert/update/remove/move by milestoneId).",
    }),
  ),
  goal: Type.Optional(
    Type.String({ description: "Optional updated top-level goal." }),
  ),
  globalSpec: Type.Optional(
    Type.String({
      description:
        "Optional updated global specification outside the Milestones list (max 32 KiB).",
    }),
  ),
  nonGoals: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional replacement list of Non-Goals.",
    }),
  ),
  checks: Type.Optional(
    Type.Array(Type.Union([Type.String(), DELIVER_CHECK]), {
      description:
        "Optional replacement verification checks. Keep repository gates from .cadence/config.json first, in their original order with every field unchanged. New or modified commands are highlighted for user confirmation.",
    }),
  ),
  installs: Type.Optional(
    Type.Boolean({
      description:
        "Optional updated installs permission (true highlights elevated permission on AmendmentCard).",
    }),
  ),
  limits: Type.Optional(DELIVER_LIMITS),
});

export interface PreparedAmendEpicInput {
  runId?: string;
  summary: string;
  operations?: AmendmentOperation[];
  goal?: string;
  globalSpec?: string;
  nonGoals?: string[];
  checks?: WorkflowCheck[];
  installs?: boolean;
  limits?: Record<string, number>;
}

const AMEND_FORBIDDEN_FIELDS: Record<string, string> = {
  delivery: "delivery mode cannot be changed by an amendment",
  targetBranch: "targetBranch cannot be changed by an amendment",
  cwd: "cwd cannot be changed by an amendment",
  allowAutoPush: "allowAutoPush is permanently false and cannot be amended",
  testFile: "testFile is owner-bound and cannot be amended",
  testFiles: "testFiles is owner-bound and cannot be amended",
  runnerInputs: "runnerInputs is owner-bound and cannot be amended",
  baseRevision: "omit baseRevision; the owner binds the current revision",
  baseContractDigest:
    "omit baseContractDigest; the owner binds the current contract digest",
};

const AMEND_ALLOWED_KEYS = new Set([
  "runId",
  "summary",
  "operations",
  "goal",
  "globalSpec",
  "nonGoals",
  "checks",
  "installs",
  "limits",
]);

function deriveAmendCheckName(cmd: string, used: Set<string>, index: number) {
  const slug = cmd
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
  let name = slug || `check-${index + 1}`;
  let suffix = 2;
  while (used.has(name)) {
    name = `${slug.slice(0, 26) || "check"}-${suffix++}`;
  }
  used.add(name);
  return name;
}

/** Validate and normalize inbound `cadence_amend_epic` arguments before sending
 * to the Owner. Names the exact field at fault so CoordinatorGuard self-corrects. */
export function prepareAmendEpicArguments(
  input: unknown,
): PreparedAmendEpicInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(
      "cadence_amend_epic: expected an object with summary and operations or top-level changes",
    );
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (AMEND_FORBIDDEN_FIELDS[key]) {
      throw new Error(`${key}: ${AMEND_FORBIDDEN_FIELDS[key]}`);
    }
    if (!AMEND_ALLOWED_KEYS.has(key)) {
      throw new Error(
        `${JSON.stringify(key.slice(0, 64))}: unknown field; omit it`,
      );
    }
  }
  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    throw new Error("summary: must be non-empty text summarizing the changes");
  }
  const out: PreparedAmendEpicInput = {
    summary: raw.summary.trim(),
  };
  if (raw.runId !== undefined && raw.runId !== null && raw.runId !== "") {
    if (typeof raw.runId !== "string") {
      throw new Error("runId: must be a UUID string or omitted");
    }
    try {
      out.runId = decodeId(raw.runId.trim());
    } catch {
      throw new Error("runId: must be a valid workflow UUID");
    }
  }
  if (raw.operations !== undefined && raw.operations !== null) {
    if (!Array.isArray(raw.operations)) {
      throw new Error("operations: must be an array of amendment operations");
    }
    if (raw.operations.length > EPIC_MAX_WAVES * 2) {
      throw new Error(
        `operations: at most ${EPIC_MAX_WAVES * 2} operations per amendment`,
      );
    }
    if (raw.operations.length > 0) {
      out.operations = raw.operations.map((op, i) => {
        try {
          return decodeAmendmentOperation(op);
        } catch {
          throw new Error(
            `operations[${i}]: invalid operation; use insert/update/remove/move with valid milestoneId fields`,
          );
        }
      });
    }
  }
  if (raw.goal !== undefined && raw.goal !== null && raw.goal !== "") {
    if (typeof raw.goal !== "string" || !raw.goal.trim()) {
      throw new Error("goal: must be non-empty text");
    }
    out.goal = raw.goal.trim();
  }
  if (raw.globalSpec !== undefined && raw.globalSpec !== null) {
    if (typeof raw.globalSpec !== "string") {
      throw new Error("globalSpec: must be text");
    }
    out.globalSpec = raw.globalSpec;
  }
  if (raw.nonGoals !== undefined && raw.nonGoals !== null) {
    if (
      !Array.isArray(raw.nonGoals) ||
      !raw.nonGoals.every((n) => typeof n === "string" && n.trim().length > 0)
    ) {
      throw new Error("nonGoals: must be an array of non-empty strings");
    }
    out.nonGoals = raw.nonGoals.map((n) => (n as string).trim());
  }
  if (raw.checks !== undefined && raw.checks !== null) {
    if (!Array.isArray(raw.checks) || raw.checks.length === 0) {
      throw new Error("checks: must be a non-empty array of check commands");
    }
    const usedNames = new Set<string>();
    out.checks = raw.checks.map((item, i) => {
      if (typeof item === "string") {
        const command = item.trim();
        if (!command) throw new Error(`checks[${i}]: must not be empty`);
        return decodeWorkflowCheck(
          { name: deriveAmendCheckName(command, usedNames, i), command },
          `checks[${i}]`,
        );
      }
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const obj = { ...(item as Record<string, unknown>) };
        if (typeof obj.command !== "string" || !obj.command.trim()) {
          throw new Error(`checks[${i}].command: must be non-empty text`);
        }
        if (typeof obj.name !== "string" || !obj.name.trim()) {
          obj.name = deriveAmendCheckName(obj.command, usedNames, i);
        } else {
          usedNames.add(obj.name.trim());
        }
        return decodeWorkflowCheck(obj, `checks[${i}]`, true);
      }
      throw new Error(`checks[${i}]: must be a command string or check object`);
    });
  }
  if (raw.installs !== undefined && raw.installs !== null) {
    if (typeof raw.installs !== "boolean") {
      throw new Error("installs: must be true or false");
    }
    out.installs = raw.installs;
  }
  if (raw.limits !== undefined && raw.limits !== null) {
    if (typeof raw.limits !== "object" || Array.isArray(raw.limits)) {
      throw new Error("limits: must be an object of numeric limit fields");
    }
    const limits: Record<string, number> = {};
    for (const [k, v] of Object.entries(
      raw.limits as Record<string, unknown>,
    )) {
      if (!(k in EPIC_LIMIT_BOUNDS)) {
        throw new Error(`limits.${k}: unknown limit field`);
      }
      if (v === undefined || v === null || v === 0) continue;
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`limits.${k}: must be a finite number`);
      }
      limits[k] = v;
    }
    if (Object.keys(limits).length > 0) out.limits = limits;
  }

  const hasChange = Boolean(
    out.operations?.length ||
      out.goal !== undefined ||
      out.globalSpec !== undefined ||
      out.nonGoals !== undefined ||
      out.checks !== undefined ||
      out.installs !== undefined ||
      out.limits !== undefined,
  );
  if (!hasChange) {
    throw new Error(
      "cadence_amend_epic: supply at least one operation or top-level change (goal, globalSpec, nonGoals, checks, installs, limits)",
    );
  }
  return out;
}

/** Normalize inbound `cadence_deliver` arguments before Pi schema validation,
 * preserving semantic and security-boundary refusals. */
export function preparePlanArguments(input: unknown): Record<string, unknown> {
  return normalizeDeliverArguments(input, { synthesizeSpecFromLegacy: true });
}

export interface CoordinatorToolResult {
  content: { type: "text"; text: string }[];
  details: { designId: string } | undefined;
}

export interface CoordinatorTool {
  name: string;
  label: string;
  description: string;
  parameters: TSchema;
  constrainedSampling?: typeof PREFER_STRICT;
  prepareArguments?: (args: unknown) => unknown;
  execute(
    callId: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<CoordinatorToolResult>;
}

/** Private launch metadata, never model arguments or tool results. */
export interface WriterDelivery {
  run: string;
  command: string;
  user: string;
  /** Exclusive-create proof for a new session; existing files are pinned at acceptance. */
  source: string | null;
}

// Private IPC prelude for generation-less files, never a registered tool.
export const WRITER_PIN = "pin-first-delivery";
export type WriterObservation = () =>
  | { writer: WriterDelivery; pinned: boolean }
  | undefined;

export function createCoordinatorTools(
  writerDelivery?: WriterObservation,
  guard = new CoordinatorGuard(),
  options: { continuable?: boolean } = {},
): {
  tools: CoordinatorTool[];
  close(): Promise<void>;
} {
  if (!process.send) throw new Error("Coordinator bridge unavailable");
  const continuable = options.continuable ?? guard.continuable;
  const pending = new Map<
    number,
    {
      resolve: (value: CoordinatorToolResult) => void;
      reject: (error: Error) => void;
      tool: string;
    }
  >();
  let counter = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let disconnected = false;
  let retiring = false;
  let retirement: Promise<void> | undefined;
  const closedChannel = () => {
    disconnected = true;
    for (const p of pending.values())
      p.reject(new Error("Coordinator disconnected"));
    pending.clear();
  };
  process.on("disconnect", closedChannel);
  const receive = (raw: unknown) => {
    const reply = raw as {
      kind?: unknown;
      id?: unknown;
      ok?: unknown;
      text?: unknown;
      code?: unknown;
    } | null;
    // Credential replies and messages for the running reply share the private
    // transport, never the tool channel.
    if (
      typeof reply?.kind === "string" &&
      ["auth", "input", "input-part", "input-cancel"].includes(reply.kind)
    )
      return;
    if (
      !reply ||
      typeof reply !== "object" ||
      Buffer.byteLength(JSON.stringify(reply)) > LIMITS.coordinatorBytes
    )
      return closedChannel();
    if (typeof reply.id !== "number") return;
    const p = pending.get(reply.id);
    if (!p) return;
    pending.delete(reply.id);
    if (reply.ok === true && typeof reply.text === "string") {
      let details: CoordinatorToolResult["details"];
      if (p.tool !== WRITER_PIN) {
        let value:
          | { refused?: unknown; notice?: unknown; designId?: unknown }
          | undefined;
        try {
          value = JSON.parse(reply.text);
          if (
            p.tool === "cadence_design" &&
            value &&
            !("refused" in value) &&
            value.designId !== undefined
          )
            details = { designId: decodeId(value.designId) };
        } catch {
          /* Not a structured owner publication. */
        }
        if (
          (value?.refused === "invalid" || value?.refused === "invalid-plan") &&
          typeof value.notice === "string"
        ) {
          return p.reject(
            new Error(`Invalid coordinator input: ${value.notice}`),
          );
        }
      }
      p.resolve({
        content: [{ type: "text", text: reply.text }],
        details,
      });
    } else
      p.reject(
        new Error(
          typeof reply.code === "string" && /^[a-z-]{1,40}$/.test(reply.code)
            ? `The service refused this call (${reply.code}); nothing was started or published.`
            : "The service refused this call; nothing was started or published.",
        ),
      );
  };
  process.on("message", receive);
  const specs: Omit<CoordinatorTool, "label" | "execute">[] = [
    {
      name: "cadence_knowledge",
      constrainedSampling: PREFER_STRICT,
      description:
        "Recheck a retained investigation by UUID ({ investigation }) against its cited sources to reuse the recorded answer. For reading project files, docs, or configs, use read/grep/find/ls directly.",
      parameters: KNOWLEDGE_PARAMETERS,
      prepareArguments: (raw) =>
        guard.prepare("cadence_knowledge", raw, knowledgeToolInput),
    },
    {
      name: "cadence_design",
      description:
        'Publish one batch of unresolved product or design choices (with costs, recommendations, and acceptance). Set next: "discuss" when exploring without implementing yet, or omit / "deliver" to start implementation after the user submits. Skip this tool if there are no material ambiguities. End this turn after publication.',
      parameters: DESIGN_PARAMETERS,
      prepareArguments: normalizeDesignToolInput,
    },
    {
      name: "cadence_research",
      description:
        "Delegate broad, multi-module, or parallel readonly investigations to subagents (up to 4 concurrently); returns each question's recorded answer and investigation identity. For quick targeted lookups in the project, use read/grep/find/ls directly. Keep batches cohesive (1–4) and omit roots unless scoping to one directory. Never edits.",
      parameters: RESEARCH_PARAMETERS,
      prepareArguments: prepareResearchArguments,
    },
    {
      name: "cadence_deliver",
      description:
        "Validate and immediately start background implementation, verification, and agreed delivery under the persistent owner. Provide goal and structured Markdown spec (use ## Milestones, ## Non-Goals, and ## Acceptance headings) plus optional checks, delivery, installs, and limits (e.g. maxWaves/maxParallel for multi-wave or parallel delivery); the owner auto-derives builds, dependency links, test commands, and any submitted design choices. Call only for explicit implementation requests once aligned. Once accepted, report the started status and end your turn immediately without polling cadence_status.",
      parameters: deliverParameters({ continuable }),
      prepareArguments: (raw) =>
        guard.prepare("cadence_deliver", raw, preparePlanArguments),
    },
    {
      name: "cadence_amend_epic",
      description:
        "Stage an immutable plan amendment draft for a paused cadence-epic/2 run (never applies or starts execution directly; the user confirms once on the AmendmentCard). Use incremental operations (insert/update/remove/move by stable milestoneId) and/or top-level changes (goal, globalSpec, nonGoals, checks, installs, limits). Omit runId to target this conversation's paused Epic automatically. Completed waves and repository-protected gates cannot be modified. After staging, summarize the owner-computed diff and any permission/candidate impacts, then end your turn.",
      parameters: AMEND_EPIC_PARAMETERS,
      prepareArguments: (raw) =>
        guard.prepare("cadence_amend_epic", raw, prepareAmendEpicArguments),
    },
    {
      name: "cadence_status",
      prepareArguments: (raw) =>
        guard.prepare("cadence_status", raw, statusToolInput),
      description:
        "Read actual workflow progress, milestones/waves summary, inlined continuation candidates, and active design for the current conversation or one recorded runId. Never starts work.",
      parameters: STATUS_PARAMETERS,
    },
    {
      name: "cadence_step",
      prepareArguments: (raw) =>
        guard.prepare("cadence_step", raw, stepToolInput),
      description:
        "Read one workflow step's paginated retained result (1-based page, defaulting to 1) or worker transcript (transcript: true) by exact { runId, stepId }. Never starts work.",
      parameters: STEP_PARAMETERS,
    },
  ];
  let pinnedCommand: string | undefined;
  const exchange = (request: {
    id: number;
    name: string;
    args: unknown;
    writer?: WriterDelivery;
  }) =>
    new Promise<CoordinatorToolResult>((resolve, reject) => {
      pending.set(request.id, {
        resolve,
        reject,
        tool: request.name,
      });
      const unavailable = () => {
        pending.delete(request.id);
        reject(new Error("Coordinator request unavailable"));
      };
      try {
        if (!process.send) return unavailable();
        process.send(request, (error: Error | null) => {
          if (error) unavailable();
        });
      } catch {
        unavailable();
      }
    });
  const tools: CoordinatorTool[] = specs.map((tool) => ({
    ...tool,
    label: tool.name,
    execute: async (callId, args, signal) => {
      if (retiring) throw new Error("Coordinator closed");
      if (signal?.aborted) throw new Error("Coordinator canceled");
      const observation = writerDelivery?.();
      const preparedArgs = tool.prepareArguments
        ? tool.prepareArguments(args)
        : args;
      guard.observeCall(tool.name, preparedArgs, callId);
      const request = {
        id: ++counter,
        name: tool.name,
        args: preparedArgs,
      };
      if (Buffer.byteLength(JSON.stringify(request)) > LIMITS.coordinatorBytes)
        throw new Error(
          `This call is larger than ${LIMITS.coordinatorBytes} bytes and was not sent; nothing happened.`,
        );
      const original = chain.then(async () => {
        const check = () => {
          if (signal?.aborted) throw new Error("Coordinator canceled");
          if (disconnected) throw new Error("Coordinator disconnected");
          if (retiring) throw new Error("Coordinator closed");
        };
        check();
        // The real request is sent only after the owner has taken (or
        // declined) the pin. A queued IPC frame from a dead worker alone
        // can therefore never certify an inode that has since been reused.
        if (
          observation?.pinned &&
          pinnedCommand !== observation.writer.command
        ) {
          const reply = await exchange({
            id: ++counter,
            name: WRITER_PIN,
            args: {},
            writer: observation.writer,
          });
          // A read gap declines this offer, not the rest of this Send.
          if (reply.content[0]?.text === "true")
            pinnedCommand = observation.writer.command;
          check();
        }
        return exchange({ ...request, writer: observation?.writer });
      });
      chain = original.catch(() => {});
      return original;
    },
  }));
  return {
    tools,
    close() {
      retiring = true;
      // Already-sent calls still own their original reply/disconnect lifetime.
      // Queued calls refuse before sending; listeners stay until that joins.
      retirement ??= chain
        .finally(() => {
          process.removeListener("disconnect", closedChannel);
          process.removeListener("message", receive);
        })
        .then(() => {});
      return retirement;
    },
  };
}
