/** Serialized private child/owner bridge. Never a browser API or shell executor. */

import { type Static, type TSchema, Type } from "typebox";
import {
  browserStatusToolInput,
  CoordinatorGuard,
} from "./coordinator-status.ts";
import type { KnowledgeLookup } from "./service/contracts/workbench.ts";
import {
  closed,
  decodeId,
  knowledgeFields,
  LIMITS,
  PLAN_OUTCOME_INPUT,
} from "./worker-public.ts";

/** Sampling is an optimization, never required for validation. Plan retains
 * explicit array/null unions for providers without strict tool support. */
export const PREFER_STRICT = { type: "json_schema", strict: "prefer" } as const;
const CHECK = Type.Object({
  name: Type.String(),
  command: Type.String(),
  timeoutMs: Type.Optional(
    Type.Union([Type.Integer(), Type.Null()], {
      description: "100..2147483647 ms; null = no limit.",
    }),
  ),
});
const PLAN_CHECK = Type.Object({
  ...CHECK.properties,
  tier: Type.Optional(
    Type.Union([Type.Literal("fast"), Type.Literal("heavy"), Type.Null()], {
      description: "Fast: must not need heavy build output.",
    }),
  ),
});
const BUILD = Type.Object({
  ...CHECK.properties,
  outputs: Type.Optional(
    Type.Array(Type.String(), {
      description: "Rebuild; never merge.",
    }),
  ),
  refreshes: Type.Optional(
    Type.Array(Type.String(), {
      description: "Files with derived values.",
    }),
  ),
});
const SETUP_LINK = Type.Object({
  path: Type.String({
    description: "Checkout-relative dependency.",
  }),
  source: Type.Optional(
    Type.Union([Type.String(), Type.Null()], {
      description: "Ignored source; null uses path.",
    }),
  ),
  placement: Type.Optional(
    Type.Union(
      [Type.Literal("candidate"), Type.Literal("worktree"), Type.Null()],
      {
        description: "Default: worktree.",
      },
    ),
  ),
});
export const RESEARCH_PARAMETERS: TSchema = Type.Object({
  goal: Type.String(),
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
          "Optional narrow investigation directories, relative to this conversation's cwd. Omit for multi-directory investigations so tools stay rooted at cwd: roots[0] replaces the worker's relative working directory. Avoid filesystem roots and broad parent trees.",
      }),
    ),
  ),
});
const lookupExample =
  'Use {checkout:["node_modules"]}, {checkout:[]}, {path:"docs.md"} with optional section or match, or {investigation:"<retained UUID>"}.';
/** Only model arguments may contain empty placeholders. Validate before the SDK
 * coerces scalar types, and again at direct tool entry (no caller is trusted). */
export function knowledgeToolInput(input: unknown): KnowledgeLookup {
  function bad(field: string, why: string): never {
    throw new Error(`${field}: ${why}. ${lookupExample}`);
  }
  const keys = Object.keys((input as object | null) ?? {});
  let raw!: Record<string, unknown>;
  try {
    raw = closed(input, keys);
  } catch {
    bad("cadence_knowledge", "expected an object with named lookup fields");
  }
  const fields: {
    checkout?: string[];
    path?: string;
    section?: string;
    match?: string;
    investigation?: string;
  } = Object.create(null);
  for (const key of keys) {
    if (!Object.hasOwn(knowledgeFields, key))
      bad(JSON.stringify(key.slice(0, 80)), "unknown field; omit it");
    if (raw[key] === undefined || raw[key] === null) continue;
    if (key !== "checkout" && raw[key] === "") continue;
    try {
      const k = key as keyof typeof knowledgeFields;
      if (k === "checkout") fields.checkout = knowledgeFields.checkout(raw[k]);
      else fields[k] = knowledgeFields[k](raw[k]);
    } catch {
      bad(
        key,
        key === "checkout"
          ? "give an array of up to eight nonempty dependency paths (each at most 1024 bytes)"
          : key === "investigation"
            ? "give a retained investigation UUID"
            : "give a nonblank string within the field limit",
      );
    }
  }
  const { checkout, path, section, match, investigation } = fields;
  if ((section || match) && !path)
    bad(
      section ? "section/path" : "match/path",
      "name the source file in path",
    );
  if (section && match) bad("section/match", "choose one selector");
  if (checkout?.length && (path || investigation))
    bad("checkout", "cannot combine dependencies with path or investigation");
  if (investigation && path) bad("investigation/path", "choose one source");
  const relative = (name: string) =>
    !/[\\:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) &&
    name
      .split("/")
      .every(
        (part) =>
          part &&
          part !== "." &&
          part !== ".." &&
          part.toLowerCase() !== ".git",
      );
  if (path && !relative(path))
    bad("path", "give a plain checkout-relative file path");
  if (
    checkout?.some(
      (name) =>
        !relative(name) || name.split("/").some((part) => part.startsWith(".")),
    )
  )
    bad("checkout", "give plain checkout-relative dependency names");
  if (investigation) return { investigation };
  if (path)
    return match ? { path, match } : section ? { path, section } : { path };
  if (checkout) return { checkout };
  bad("path/checkout/investigation", "no lookup selected");
}
export const KNOWLEDGE_PARAMETERS: TSchema = Type.Object({
  checkout: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Instead of other fields, give up to eight checkout-relative dependency directory names (e.g. node_modules and web/node_modules), or [] for Git placement only. Observe the original checkout, Git branch and HEAD, and whether each named entry is a directory, symlink or absent. Never follows a dependency link.",
    }),
  ),
  path: Type.Optional(
    Type.String({
      description:
        "One checkout-relative Markdown document (.cadence/knowledge/*.md, AGENTS.md, docs/*.md) or package.json to read whole, or one exact source file paired with a literal match selector.",
    }),
  ),
  section: Type.Optional(
    Type.String({
      description: "Exact Markdown heading. Use either section or match.",
    }),
  ),
  match: Type.Optional(
    Type.String({
      description:
        "A literal on a line of this file (e.g. a build script or constant). Do not use repeated match calls to read source/test files piece-by-piece — use one cadence_research call or leave file details to route planning.",
    }),
  ),
  investigation: Type.Optional(
    Type.String({
      description:
        "Instead of path/section, supply a retained investigation ID to recheck its sources and reuse the answer.",
    }),
  ),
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
      id: Type.String(),
      question: Type.String({
        description:
          "One short question about one decision, in the user's language.",
      }),
      options: Type.Array(
        Type.Object({
          id: Type.String(),
          label: Type.String({
            description:
              "Short label naming the distinct outcome or permission, not implementation steps.",
          }),
          cost: Type.String({
            description: "What the user gives up by choosing this option.",
          }),
        }),
      ),
      recommended: Type.String({ description: "Recommended option ID" }),
      reason: Type.String({
        description: "Why the recommended option fits the user's goal.",
      }),
      acceptance: Type.String({
        description: "Acceptance item this decision affects",
      }),
      when: Type.Optional(
        Type.Object(
          { question: Type.String(), option: Type.String() },
          {
            description:
              "Omit or use null for an independent question. For a conditional question give an earlier question ID and one of its option IDs.",
          },
        ),
      ),
    }),
  ),
});
export const PLAN_PARAMETERS = Type.Object({
  goal: Type.Optional(Type.String({ description: "Required." })),
  outcomes: Type.Optional(
    Type.Array(PLAN_OUTCOME_INPUT, {
      description: "Binding deliverables.",
    }),
  ),
  design: Type.Optional(
    Type.String({ description: "Required. Conditions belong in outcomes." }),
  ),
  decisions: Type.Optional(Type.String()),
  acceptance: Type.Optional(Type.String({ description: "Required." })),
  parallel: Type.Optional(Type.Boolean({ description: "Parallel worktrees." })),
  continueFrom: Type.Optional(
    Type.Union([Type.String(), Type.Null()], {
      description: "Prior failed/canceled run UUID.",
    }),
  ),
  amendment: Type.Optional(
    Type.Union([
      Type.Object({}, { additionalProperties: true }),
      Type.Literal("unchanged"),
    ]),
  ),
  acceptanceKind: Type.Optional(
    Type.Union(
      [
        Type.Literal("behavior"),
        Type.Literal("preserve"),
        Type.Literal("command"),
        Type.Null(),
      ],
      { description: "behavior | preserve | command." },
    ),
  ),
  verificationMode: Type.Optional(
    Type.Union(
      [Type.Literal("verify-green"), Type.Literal("red-green"), Type.Null()],
      { description: 'Default "verify-green"; "red-green" for strict TDD.' },
    ),
  ),
  assumptions: Type.Optional(Type.String()),
  areas: Type.Optional(Type.Array(Type.String())),
  documents: Type.Optional(Type.Array(Type.String())),
  policy: Type.Optional(
    Type.Object({
      installs: Type.Optional(Type.Boolean()),
    }),
  ),
  checks: Type.Optional(
    Type.Array(PLAN_CHECK, {
      description: "Inspect package.json; avoid bunx/npx. >=1 check.",
    }),
  ),
  build: Type.Optional(
    Type.Union([Type.Array(BUILD), Type.Null()], {
      description: "Omit for project builds.",
    }),
  ),
  links: Type.Optional(
    Type.Union([Type.Array(SETUP_LINK), Type.Null()], {
      description: "Omit to auto-link node_modules; [] disables.",
    }),
  ),
  setup: Type.Optional(
    Type.Array(
      Type.Object({
        ...CHECK.properties,
        placement: Type.Union([
          Type.Literal("target"),
          Type.Literal("candidate"),
          Type.Literal("worktree"),
        ]),
      }),
    ),
  ),
  baselineChecks: Type.Optional(
    Type.Array(PLAN_CHECK, {
      description: "Omit (or pass []) unless needed; required for preserve.",
    }),
  ),
  delivery: Type.Union([
    Type.Literal("local-merge"),
    Type.Literal("working-copy"),
  ]),
});

/** Pi coerces before execute (including scalars to arrays, true to "true",
 * fractions to integers and false to null). Protect execution semantics at
 * the raw boundary only. Required fields, paths and cross-field constraints
 * still belong to Pi and the owner's workflowPlanInput. */
export function preparePlanArguments(
  input: unknown,
): Static<typeof PLAN_PARAMETERS> {
  const object = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  const fail = (field: string, reason: string): never => {
    throw new Error(`${field}: ${reason}`);
  };
  const strings = (v: unknown, path: string) => {
    if (
      v != null &&
      (!Array.isArray(v) || v.some((s) => typeof s !== "string"))
    )
      fail(path, "must be a list of strings");
  };
  const choice = (v: unknown, path: string, allowed: readonly string[]) => {
    if (v != null && (typeof v !== "string" || !allowed.includes(v)))
      fail(path, `use ${allowed.join(" or ")}`);
  };
  const kinds = ["behavior", "preserve", "command"];
  if (!object(input)) return fail("plan", "must be an object");
  if (input.policy != null) {
    if (!object(input.policy)) return fail("policy", "must be an object");
    if (
      input.policy.installs != null &&
      typeof input.policy.installs !== "boolean"
    )
      fail("policy.installs", "must be true or false");
  }
  if (input.parallel != null && typeof input.parallel !== "boolean")
    fail("parallel", "must be true or false");
  if (input.continueFrom != null && typeof input.continueFrom !== "string")
    fail("continueFrom", "must be a retained run UUID or null");
  if (
    input.amendment != null &&
    input.amendment !== "unchanged" &&
    !object(input.amendment)
  )
    fail("amendment", 'use an exact defect object or "unchanged"');
  choice(input.delivery, "delivery", ["local-merge", "working-copy"]);
  choice(input.acceptanceKind, "acceptanceKind", kinds);
  choice(input.verificationMode, "verificationMode", [
    "verify-green",
    "red-green",
  ]);
  strings(input.documents, "documents");
  strings(input.investigations, "investigations");
  for (const key of [
    "checks",
    "baselineChecks",
    "setup",
    "build",
    "links",
    "outcomes",
  ]) {
    const rows = input[key];
    if (rows == null) continue;
    if (!Array.isArray(rows)) return fail(key, "must be a list or null");
    for (const [i, row] of rows.entries()) {
      const path = `${key}[${i}]`;
      if (!object(row)) return fail(path, "must be an object");
      if (key === "links") {
        if (typeof row.path !== "string") fail(`${path}.path`, "must be text");
        if (
          row.source != null &&
          (typeof row.source !== "string" || row.source === "")
        )
          fail(
            `${path}.source`,
            "use a path, or omit or use null for the default",
          );
        choice(row.placement, `${path}.placement`, ["candidate", "worktree"]);
      } else if (key === "outcomes") {
        choice(row.kind, `${path}.kind`, kinds);
        strings(row.conditions, `${path}.conditions`);
        strings(row.forQuestions, `${path}.forQuestions`);
      } else {
        if (typeof row.command !== "string")
          fail(`${path}.command`, "must be text");
        if (row.timeoutMs != null && !Number.isSafeInteger(row.timeoutMs))
          fail(
            `${path}.timeoutMs`,
            "use whole milliseconds, or omit or use null for no timeout",
          );
        if (key === "build") {
          strings(row.outputs, `${path}.outputs`);
          strings(row.refreshes, `${path}.refreshes`);
        } else if (key === "setup")
          choice(row.placement, `${path}.placement`, [
            "target",
            "candidate",
            "worktree",
          ]);
        else choice(row.tier, `${path}.tier`, ["fast", "heavy"]);
      }
    }
  }
  const normalized =
    Array.isArray(input.outcomes) &&
    input.outcomes.some((row) => object(row) && row.conditions == null)
      ? {
          ...input,
          outcomes: input.outcomes.map((row) =>
            object(row) && row.conditions == null
              ? { ...row, conditions: [] }
              : row,
          ),
        }
      : input;
  if (
    normalized.continueFrom &&
    normalized.goal == null &&
    normalized.delivery == null
  )
    return { ...normalized, delivery: "local-merge" } as Static<
      typeof PLAN_PARAMETERS
    >;
  return normalized as Static<typeof PLAN_PARAMETERS>;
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
): {
  tools: CoordinatorTool[];
  close(): Promise<void>;
} {
  if (!process.send) throw new Error("Coordinator bridge unavailable");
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
        "Read current checkout dependency/Git placement facts ({checkout}), recheck a retained investigation with its citations ({investigation}), or read a project doc/literal. Prefer read/grep/find/ls directly for ordinary source inspection.",
      parameters: KNOWLEDGE_PARAMETERS,
      prepareArguments: (raw) =>
        guard.prepare("cadence_knowledge", raw, knowledgeToolInput),
    },
    {
      name: "cadence_design",
      constrainedSampling: PREFER_STRICT,
      description:
        'Publish one batch of unresolved product or design choices (with costs, recommendations, and acceptance). Set next: "discuss" when exploring without implementing yet, or omit / "deliver" to start implementation after the user submits. Skip this tool if there are no material ambiguities. End this turn after publication.',
      parameters: DESIGN_PARAMETERS,
    },
    {
      name: "cadence_research",
      constrainedSampling: PREFER_STRICT,
      description:
        "Delegate broad, multi-module, or parallel readonly investigations to subagents (up to 4 concurrently); returns each question's recorded answer and investigation identity. For quick targeted lookups in the project, use read/grep/find/ls directly. Keep batches cohesive (1–4) and omit roots unless scoping to one directory. Never edits.",
      parameters: RESEARCH_PARAMETERS,
    },
    {
      name: "cadence_deliver",
      description:
        "Validate and immediately start implementation, verification, and agreed delivery under the persistent owner. Call only for explicit implementation requests once requirements are aligned (never for discussion, review, or read-only requests). goal, design, decisions, assumptions and acceptance together fit 32KiB, because every worker is given them.",
      parameters: PLAN_PARAMETERS,
      prepareArguments: (raw) =>
        guard.prepare("cadence_deliver", raw, preparePlanArguments),
    },
    {
      name: "cadence_status",
      constrainedSampling: PREFER_STRICT,
      prepareArguments: (raw) =>
        guard.prepare("cadence_status", raw, browserStatusToolInput),
      description:
        "Read actual workflow progress, active design, a continuation summary (runId + continuation: true), or a paginated retained step result (runId + stepId). Pass next unchanged for later pages. Never starts work.",
      parameters: Type.Object({
        runId: Type.Optional(Type.String()),
        continuation: Type.Optional(Type.Boolean()),
        stepId: Type.Optional(Type.String()),
        offset: Type.Optional(Type.Integer()),
        digest: Type.Optional(Type.String()),
      }),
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
    execute: async (_callId, args, signal) => {
      if (retiring) throw new Error("Coordinator closed");
      if (signal?.aborted) throw new Error("Coordinator canceled");
      const observation = writerDelivery?.();
      const request = {
        id: ++counter,
        name: tool.name,
        args: tool.prepareArguments ? tool.prepareArguments(args) : args,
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
