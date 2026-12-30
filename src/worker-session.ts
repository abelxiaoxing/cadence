/** One Pi loadout per editable worker. The owner can freeze additional paths,
 * never reload a running session or hand a plugin approval authority. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  CreateAgentSessionOptions,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import * as defaultPiCodingAgent from "@earendil-works/pi-coding-agent";
import {
  GenerationClaims,
  type GenerationOwner,
} from "./worker-generation-claims.ts";
import type { EngineerProviders } from "./worker-providers.ts";
import type { EngineerRecovery } from "./worker-recovery.ts";
import type { WorkerToolkit } from "./worker-toolkit.ts";
import type { ToolIngress } from "./worker-tools.ts";

const CADENCE_PACKAGE = "@abelxiaoxing/cadence";
const CADENCE_NPM_SPEC = /^npm:@abelxiaoxing\/cadence(?:@|$)/;

function expandLocalPath(spec: string, baseDir: string): string | null {
  if (/^(?:npm:|git:|https?:\/\/|ssh:\/\/|builtin:)/i.test(spec)) return null;
  if (spec === "~") return homedir();
  if (spec.startsWith("~/") || spec.startsWith("~\\"))
    return join(homedir(), spec.slice(2));
  return isAbsolute(spec) ? spec : resolve(baseDir, spec);
}

function isCadencePackageDir(dir: string): boolean {
  try {
    const manifest = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    ) as { name?: unknown };
    return manifest?.name === CADENCE_PACKAGE;
  } catch {
    return false;
  }
}

function isCadencePackageSource(source: string, baseDir: string): boolean {
  if (CADENCE_NPM_SPEC.test(source)) return true;
  const resolved = expandLocalPath(source, baseDir);
  return resolved !== null && isCadencePackageDir(resolved);
}

function isCadenceExtensionEntry(entry: string, baseDir: string): boolean {
  if (/^[!+-]/.test(entry)) return false;
  const resolved = expandLocalPath(entry, baseDir);
  if (!resolved) return false;
  if (
    basename(resolved) !== "index.ts" ||
    basename(dirname(resolved)) !== "src"
  )
    return false;
  return isCadencePackageDir(dirname(dirname(resolved)));
}

/** Cadence's own Pi extension (`src/index.ts`) exits immediately when
 * `CADENCE_SUBAGENT_CHILD=1`, so transpiling its full TypeScript graph via
 * jiti on every worker boot is wasted work. Disable only Cadence's extension
 * in the worker's readonly resource-discovery settings while keeping its
 * skills and all other user packages/extensions intact. */
export function filterCadenceExtensionSettings(
  raw: string | undefined,
  baseDir: string,
): string | undefined {
  if (!raw) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return raw;
  const record = { ...(parsed as Record<string, unknown>) };
  let changed = false;
  if (Array.isArray(record.packages)) {
    const nextPackages = record.packages.map((entry) => {
      const source =
        typeof entry === "string"
          ? entry
          : entry &&
              typeof entry === "object" &&
              typeof (entry as { source?: unknown }).source === "string"
            ? (entry as { source: string }).source
            : null;
      if (!source || !isCadencePackageSource(source, baseDir)) return entry;
      changed = true;
      return typeof entry === "string"
        ? { source: entry, extensions: [] }
        : { ...(entry as Record<string, unknown>), extensions: [] };
    });
    if (changed) record.packages = nextPackages;
  }
  if (Array.isArray(record.extensions)) {
    const nextExtensions = record.extensions.filter((entry) => {
      if (typeof entry !== "string") return true;
      if (!isCadenceExtensionEntry(entry, baseDir)) return true;
      changed = true;
      return false;
    });
    if (changed) record.extensions = nextExtensions;
  }
  return changed ? JSON.stringify(record) : raw;
}

function createWorkerLoaderSettings(
  cwd: string,
  agentDir: string,
  projectTrusted: boolean,
  SettingsManagerClass: typeof defaultPiCodingAgent.SettingsManager,
): SettingsManager {
  const readSettings = (file: string, baseDir: string): string | undefined => {
    try {
      return filterCadenceExtensionSettings(
        readFileSync(file, "utf8"),
        baseDir,
      );
    } catch {
      return undefined;
    }
  };
  const projectBase = join(cwd, ".pi");
  return SettingsManagerClass.fromStorage(
    {
      withLock(scope, fn) {
        if (scope === "global")
          fn(readSettings(join(agentDir, "settings.json"), agentDir));
        else if (projectTrusted)
          fn(readSettings(join(projectBase, "settings.json"), projectBase));
        else fn(undefined);
      },
    },
    { projectTrusted },
  );
}

type Options = Required<
  Pick<
    CreateAgentSessionOptions,
    | "cwd"
    | "agentDir"
    | "modelRuntime"
    | "sessionManager"
    | "settingsManager"
    | "resourceLoader"
    | "tools"
  >
> &
  CreateAgentSessionOptions;

export async function openWorkerSession(
  options: Options,
  conversation: boolean,
  toolkit: WorkerToolkit,
  ingress?: ToolIngress,
  nested?: (event: unknown) => Promise<void>,
  recovery?: EngineerRecovery,
  piModule: typeof defaultPiCodingAgent = defaultPiCodingAgent,
  generationOwner?: GenerationOwner,
  providers?: EngineerProviders,
) {
  const {
    createAgentSession,
    createAgentSessionRuntime,
    createCodemodeExtension,
    createMcpExtension,
    createToolSearchExtension,
    DefaultResourceLoader,
    SettingsManager: SettingsManagerClass,
  } = piModule;
  const {
    agentDir,
    cwd,
    settingsManager,
    modelRuntime,
    sessionManager,
    resourceLoader: base,
  } = options;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const builtin = (
    name: string,
    factory: ReturnType<typeof createToolSearchExtension>,
  ) => ({ name, factory, builtin: true as const, replaceable: true });
  let guarded = false;
  let generation: GenerationClaims | undefined;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: createWorkerLoaderSettings(
      cwd,
      agentDir,
      settingsManager.isProjectTrusted(),
      SettingsManagerClass,
    ),
    noThemes: true,
    noPromptTemplates: true,
    ...(conversation
      ? {
          appendSystemPromptOverride: (current) => [
            ...current,
            ...base.getAppendSystemPrompt(),
          ],
        }
      : {
          systemPromptOverride: base.getSystemPrompt,
          appendSystemPromptOverride: () => [],
        }),
    extensionsOverride: (result) => {
      // Reserve static streaming results synchronously, before Pi enqueues
      // updates. SDK custom tools take precedence over display overrides.
      if (ingress)
        for (const ext of result.extensions)
          for (const [name, tool] of ext.tools) {
            if (!options.customTools?.some((t) => t.name === name)) {
              const definition = providers
                ? providers.protect(tool.definition, (id) =>
                    generation?.reservation(id, name),
                  )
                : tool.definition;
              [tool.definition] = ingress.wrap([definition]);
            }
          }
      return result;
    },
    extensionFactories: [
      builtin("codemode", createCodemodeExtension()),
      builtin("tool-search", createToolSearchExtension()),
      builtin(
        "mcp",
        createMcpExtension({
          openUrl() {
            throw new Error("Sign in from interactive Pi first");
          },
        }),
      ),
      {
        name: "cadence-worker",
        hidden: true,
        factory: (pi) => {
          if (recovery)
            pi.on("agent_before_settle", (event) =>
              recovery.beforeSettle(event),
            );
          generation = conversation
            ? undefined
            : new GenerationClaims(pi, toolkit, generationOwner);
          pi.on("tool_call", (event, ctx) => {
            if (event.parentToolCallId && event.toolName.startsWith("cadence_"))
              return { block: true, reason: "Submit directly to the owner" };
            if (toolkit.settled())
              return { block: true, reason: "Engineer already closed" };
            // Pi resolves file arguments (including @ and Unicode spaces).
            // scopedFileOperations authorizes the actual absolute path.
            return generation?.before(event, ctx.signal);
          });
          // This hook also covers tools registered after session_start (MCP).
          if (generation) {
            pi.on("tool_result", (event, ctx) =>
              generation?.after(event, ctx.signal),
            );
            pi.on("tool_execution_end", (event, ctx) =>
              generation?.after(event, ctx.signal),
            );
          }
          if (ingress) pi.on("tool_result", (event) => ingress.result(event));
          if (nested) {
            pi.on("tool_execution_start", (e) =>
              e.parentToolCallId ? nested(e) : undefined,
            );
            pi.on("tool_execution_update", (e) =>
              e.parentToolCallId ? nested(e) : undefined,
            );
            pi.on("tool_execution_end", (e) =>
              e.parentToolCallId ? nested(e) : undefined,
            );
          }
          guarded = true;
        },
      },
    ],
  });
  await resourceLoader.reload();
  // Pi collects extension load errors rather than rejecting reload().
  if (
    !conversation &&
    (!guarded || resourceLoader.getExtensions().errors.length)
  )
    throw new Error("Worker extension initialization failed");
  const excluded = [
    "bash",
    "powershell",
    "edit",
    "write",
    "read",
    "find",
    "grep",
    "ls",
  ].filter((name) => !options.tools.includes(name));
  settingsManager.applyOverrides({ defaultTools: options.tools });
  return createAgentSessionRuntime(
    async () => {
      const result = await createAgentSession({
        ...options,
        tools: undefined,
        excludeTools: excluded,
        resourceLoader,
      });
      return {
        ...result,
        services: {
          cwd,
          agentDir,
          settingsManager,
          modelRuntime,
          resourceLoader,
          diagnostics: [],
        },
        diagnostics: [],
      };
    },
    { cwd, agentDir, sessionManager },
  );
}
