/** Serialized private child/owner bridge. Never a browser API or shell executor. */
import { createHash } from "node:crypto";
import { type TSchema, Type } from "typebox";
import type { KnowledgeLookup } from "./service/contracts/workbench.ts";
import {
  canonicalJson,
  closed,
  decodeId,
  knowledgeFields,
  LIMITS,
  PLAN_OUTCOME_INPUT,
} from "./worker-public.ts";

/** The parameters of the two tools a coordinator calls, declared once for the
 * native extension and the browser coordinator. They state shape only: counts,
 * sizes and references are checked by the service, which refuses naming the
 * field (`workflowPlanInput`, `researchInput`), so a call is never rejected
 * before the service has seen it for a bound the model could not know. */
const CHECK = Type.Object({
  name: Type.String(),
  command: Type.String(),
  timeoutMs: Type.Optional(
    Type.Integer({
      description: "Milliseconds, from 100. Leave out for no timeout.",
    }),
  ),
});
const PLAN_CHECK = Type.Object({
  ...CHECK.properties,
  tier: Type.Optional(
    Type.Union([Type.Literal("fast"), Type.Literal("heavy")], {
      description:
        "Cost tier: fast (default) runs before heavy and stops early on failure; heavy marks a slow whole-project, build, browser or integration suite, which the service also treats as needing a larger share of the machine when it decides how many shell steps run at once. Never put a check into fast if it requires Git-ignored build outputs or generated source files created only by a heavy check (including bundle --check scripts, root tsc importing generated .ts modules, or whole-repo test scripts whose suites import/spawn built bundles or dist/); in that case either run only genuinely build-independent targeted tests as fast, build in candidate setup, or declare the self-contained build+test verify gate alone.",
    }),
  ),
});
const BUILD = Type.Object({
  ...CHECK.properties,
  outputs: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Repository-relative paths this build derives as a whole from the sources (bundles, generated code); never tests, licenses or upstream provenance. They are rebuilt, never merged, when the delivery meets other changes.",
    }),
  ),
  refreshes: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Repository-relative files whose entries are maintained by hand and whose values this build only recomputes in place (a table of content hashes). A build names at least one path in outputs or refreshes.",
    }),
  ),
});
const SETUP_LINK = Type.Object({
  path: Type.String({
    description:
      "Checkout-relative path inside the worktree where the owner creates a managed symlink (e.g. node_modules or web/node_modules).",
  }),
  source: Type.Optional(
    Type.String({
      description:
        "Checkout-relative ignored dependency directory to copy privately into each workspace. Defaults to path.",
    }),
  ),
  placement: Type.Optional(
    Type.Union([Type.Literal("candidate"), Type.Literal("worktree")], {
      description:
        "candidate: link only in the stable candidate; worktree (default): link in the candidate and every detached child.",
    }),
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
const DESIGN_QUESTIONS = Type.Object({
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
          outcome: Type.Optional(
            Type.Object(
              {
                result: Type.String(),
                conditions: Type.Array(Type.String()),
                kind: Type.Optional(
                  Type.Union([
                    Type.Literal("behavior"),
                    Type.Literal("preserve"),
                    Type.Literal("command"),
                  ]),
                ),
              },
              {
                description:
                  "Exact observable consequence and all limits of selecting this option. Required when supplying agreement.",
              },
            ),
          ),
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
        Type.Union(
          [
            Type.Null(),
            Type.Object({ question: Type.String(), option: Type.String() }),
          ],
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
  goal: Type.String(),
  outcomes: Type.Optional(
    Type.Array(PLAN_OUTCOME_INPUT, {
      description:
        "List every independent observable result separately, including for ordinary plans. Required for a submitted design. These are the actual selected deliverables, each with all and only its applicable permissions, schedule, scope and limits as single lines of plain text in the user's language. Use [] for a result without conditions. These terms bind implementation; do not put alternatives or internal steps here.",
    }),
  ),
  design: Type.String({
    description:
      "High-level technical approach, architectural boundaries and key mechanisms. For a submitted browser design the selected results and their execution conditions belong in outcomes, not solely in this route.",
  }),
  decisions: Type.Optional(
    Type.String({ description: "Explicit decisions and non-goals." }),
  ),
  acceptance: Type.String(),
  acceptanceKind: Type.Optional(
    Type.Union(
      [
        Type.Literal("behavior"),
        Type.Literal("preserve"),
        Type.Literal("command"),
      ],
      {
        description:
          "New or corrected behavior requires an expected failing assertion before implementation. Use preserve for behavior-preserving changes with green baselines. Use command only for agreed document or build checks; include targeted fast commands in checks.",
      },
    ),
  ),
  assumptions: Type.Optional(
    Type.String({
      description:
        "What you decided on the user's behalf without asking; approval confirms it. Leave out when there is none.",
    }),
  ),
  areas: Type.Optional(
    Type.Array(
      Type.String({
        description:
          "Advisory checkout-relative code directories or files (at most 32, plain relative paths without leading/trailing slashes; prefer directories over enumerating every file) to point the post-approval route planner toward (not a hard write fence).",
      }),
      {
        description:
          "At most 32 advisory checkout-relative directories or files; prefer directories when many files belong to the same area.",
      },
    ),
  ),
  documents: Type.Optional(
    Type.Array(
      Type.String({
        description:
          "Existing project Markdown (.md) this delivery may update (never list .cadence/ files; the owner maintains project knowledge automatically).",
      }),
    ),
  ),
  policy: Type.Optional(
    Type.Object({
      installs: Type.Optional(
        Type.Boolean({
          description:
            "Whether a later revision may add dependency-installation commands. False unless the user agreed.",
        }),
      ),
    }),
  ),
  checks: Type.Array(PLAN_CHECK, {
    description:
      "The real acceptance commands: at least one, at most 16. Bind any authorized independent regression probe as an actual check on the candidate, not a baseline prerequisite or just design prose. Preserve the failing input, producer boundary and expected observable result; a smaller input exercising a different display limit is not equivalent. Inspect the actual script definitions in package.json (or equivalent manifest/verify script) before naming a script so fast checks never invoke unbuilt-bundle freshness checks (--check) or whole-repo test/typecheck suites that require bundles/dist built only by a heavy verify gate. Prefer declared local scripts (e.g. bun run ..., npm run ...) or installed binaries (node_modules/.bin/...) over package-downloading runners (bunx/npx/pnpm dlx) when policy.installs is false, and verify any explicit file path exists. The owner already injects a private TMPDIR/TEMP/TMP outside the repository; use $TMPDIR directly instead of creating ad-hoc mktemp directories under $HOME.",
  }),
  build: Type.Optional(
    Type.Array(BUILD, {
      description:
        "Owner-run build commands, run after edits before combined verification, at most eight; each names the exact repository-relative paths it may write. Omit (do not pass []) to bind the builds the repository declares in .cadence/derived.json (none when absent); pass a non-empty list to declare explicit builds.",
    }),
  ),
  links: Type.Optional(
    Type.Array(SETUP_LINK, {
      description:
        "Optional owner-managed symlinks to private per-worktree copies of ignored dependencies (e.g. node_modules), at most eight. Omit for local-merge (when policy.installs is false) to let the owner auto-discover ignored node_modules; pass [] to disable auto-discovery; pass an explicit list to override.",
    }),
  ),
  setup: Type.Optional(
    Type.Array(
      Type.Object({
        ...CHECK.properties,
        placement: Type.Union(
          [
            Type.Literal("target"),
            Type.Literal("candidate"),
            Type.Literal("worktree"),
          ],
          {
            description:
              "candidate: once in the stable candidate; worktree: prepare the candidate and every detached child. Only direct working-copy delivery permits target placement. Commands do not export environment into later processes.",
          },
        ),
      }),
      {
        description:
          "Explicit preparation commands with their execution placement, at most four. Run in target, candidate, then worktree stages, preserving order within each stage.",
      },
    ),
  ),
  baselineChecks: Type.Optional(
    Type.Array(CHECK, {
      description:
        "Optional green preconditions before planning (at most 16). Every command here must exit zero on the unchanged starting checkout. Omit (or pass []) unless the user needs a separate, already-passing precondition. Put the expected behavior in acceptance. After approval the owner fixes named tests and observes expected assertion failures before implementation. Never put that red test or a probe for the unfixed bug here. In local-merge delivery, fresh isolated worktrees do not contain Git-ignored derived build outputs (e.g. compiled bundles or dist/); never put unbuilt-bundle freshness checks (such as build:*:check or check scripts running --check on generated bundles) here unless a setup command generates them first.",
    }),
  ),
  delivery: Type.Union([
    Type.Literal("local-merge"),
    Type.Literal("working-copy"),
  ]),
});

export const DESIGN_PARAMETERS: TSchema = Type.Object({
  ...DESIGN_QUESTIONS.properties,
  agreement: Type.Optional(
    Type.Object(
      { ...PLAN_PARAMETERS.properties },
      {
        description:
          "Complete common plan when every option has a known independent effect. Include only invariant outcomes. Omit if choices change the authorized commands or boundaries, or need interpretation.",
      },
    ),
  ),
});

export interface CoordinatorToolResult {
  content: { type: "text"; text: string }[];
  details: { designId: string } | undefined;
}

export interface CoordinatorTool {
  name: string;
  label: string;
  description: string;
  parameters: TSchema;
  prepareArguments?: typeof knowledgeToolInput;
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

export function createCoordinatorTools(writerDelivery?: WriterObservation): {
  tools: CoordinatorTool[];
  close(): Promise<void>;
} {
  if (!process.send) throw new Error("Coordinator bridge unavailable");
  const pending = new Map<
    number,
    {
      resolve: (value: CoordinatorToolResult) => void;
      reject: (error: Error) => void;
      design: string | undefined;
      plan: boolean;
    }
  >();
  let counter = 0;
  let chain: Promise<unknown> = Promise.resolve();
  // Design validation refusals describe the arguments, not mutable project
  // state. Remember only the last one for this coordinator's lifetime.
  let invalidDesign: { key: string; notice: string } | undefined;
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
      ["auth", "input", "input-cancel"].includes(reply.kind)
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
      if (p.design || p.plan) {
        let value:
          | { refused?: unknown; notice?: unknown; designId?: unknown }
          | undefined;
        try {
          value = JSON.parse(reply.text);
          if (
            p.design &&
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
          if (p.design) invalidDesign = { key: p.design, notice: value.notice };
          return p.reject(new Error(value.notice));
        }
        if (p.design) invalidDesign = undefined;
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
      description:
        "Read current checkout preparation facts, a project heading, a literal in one source file, or a retained investigation with its citations rechecked.",
      parameters: KNOWLEDGE_PARAMETERS,
      prepareArguments: knowledgeToolInput,
    },
    {
      name: "cadence_design",
      description:
        "Publish one batch of unresolved choices that change the outcome or scope of approval. Skip this tool if there are none. End this turn after publication. Only the user submits answers; they request a plan, never authorize execution.",
      parameters: DESIGN_PARAMETERS,
    },
    {
      name: "cadence_research",
      description:
        "Investigate focused, independent project questions with readonly subagents (up to 4 concurrently); returns each question's recorded answer and its investigation identity. Keep initial questions cohesive (1–4) and omit roots unless scoping to one directory. Never edits.",
      parameters: RESEARCH_PARAMETERS,
    },
    {
      name: "cadence_plan",
      description:
        "Publish a complete delivery agreement after decisions are aligned. This never authorizes execution. The user sees an exact plan card; after approval the owner plans file-level parallel tasks automatically. goal, design, decisions, assumptions and acceptance together fit 32KiB, because every worker is given them.",
      parameters: PLAN_PARAMETERS,
    },
    {
      name: "cadence_status",
      description:
        "Read actual workflow progress, active design, a paginated retained step result (runId + stepId), or the full current pending proposal (proposal: true). Pass next unchanged for later pages. Never starts work.",
      parameters: Type.Object({
        proposal: Type.Optional(
          Type.Boolean({
            description:
              "Set true to read the current pending proposal in full (paginated via offset and digest).",
          }),
        ),
        runId: Type.Optional(Type.String()),
        stepId: Type.Optional(Type.String()),
        offset: Type.Optional(Type.Integer()),
        digest: Type.Optional(Type.String()),
      }),
    },
  ];
  let pinnedCommand: string | undefined;
  const exchange = (
    request: {
      id: number;
      name: string;
      args: unknown;
      writer?: WriterDelivery;
    },
    design?: string,
  ) =>
    new Promise<CoordinatorToolResult>((resolve, reject) => {
      pending.set(request.id, {
        resolve,
        reject,
        design,
        plan: request.name === "cadence_plan",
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
        args:
          tool.name === "cadence_knowledge" ? knowledgeToolInput(args) : args,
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
        const design =
          tool.name === "cadence_design"
            ? createHash("sha256")
                .update(canonicalJson(args, LIMITS.coordinatorBytes))
                .digest("hex")
            : undefined;
        if (design && invalidDesign?.key === design)
          throw new Error(
            `Unchanged invalid design was not sent. ${invalidDesign.notice}`,
          );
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
        return exchange({ ...request, writer: observation?.writer }, design);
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
