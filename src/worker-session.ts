/** Resource discovery belongs to the disposable SDK child. The same bound
 * model, settings and SessionManager survive Pi loadout refreshes. */
import {
  type CreateAgentSessionOptions,
  createAgentSession,
  createAgentSessionRuntime,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ResourceLoader,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { WorkerToolkit } from "./worker-toolkit.ts";
import type { ToolIngress } from "./worker-tools.ts";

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
  engineer: boolean,
  toolkit: WorkerToolkit,
  implementing = false,
  ingress?: ToolIngress,
  nested?: (event: unknown) => Promise<void>,
) {
  const { agentDir, cwd, settingsManager, modelRuntime, sessionManager } =
    options;
  // The official MCP factory also consults getAgentDir() for config/logs.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const base = options.resourceLoader;
  const resources = SettingsManager.create(cwd, agentDir, {
    projectTrusted: settingsManager.isProjectTrusted(),
  });
  const builtin = (
    name: string,
    factory: ReturnType<typeof createToolSearchExtension>,
  ) => ({ name, factory, builtin: true as const, replaceable: true });
  let enabled = !engineer || implementing;
  const load = async () => {
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: resources,
      noExtensions: !enabled,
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
        for (const ext of result.extensions) {
          for (const [name, tool] of ext.tools) {
            // Pi registers SDK custom tools last. A display override for read
            // must not invalidate the session or replace its guarded executor.
            if (options.customTools?.some((t) => t.name === name)) continue;
            if (ingress) [tool.definition] = ingress.wrap([tool.definition]);
          }
        }
        return result;
      },
      extensionFactories: [
        ...(enabled
          ? [
              builtin("codemode", createCodemodeExtension()),
              builtin("tool_search", createToolSearchExtension()),
              builtin(
                "mcp",
                createMcpExtension({
                  openUrl() {
                    throw new Error("Sign in from interactive Pi first");
                  },
                }),
              ),
            ]
          : []),
        {
          name: "cadence-worker",
          hidden: true,
          factory: (pi) => {
            // Pi emits ctx.executeTool events on the extension runner, not
            // agent.subscribe. Await capture here, including update leases.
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
            pi.on("tool_call", (event) => {
              if (
                event.parentToolCallId &&
                event.toolName.startsWith("cadence_")
              )
                return { block: true, reason: "Submit directly to the owner" };
              if (
                engineer &&
                !enabled &&
                !toolkit.active().includes(event.toolName)
              )
                return {
                  block: true,
                  reason: "Not available during this owner step",
                };
            });
          },
        },
      ],
    });
    await loader.reload();
    return loader;
  };
  let current = await load();
  const resourceLoader: ResourceLoader = {
    getExtensions: () => current.getExtensions(),
    getSkills: () => current.getSkills(),
    getPrompts: () => current.getPrompts(),
    getThemes: () => current.getThemes(),
    getAgentsFiles: () => current.getAgentsFiles(),
    getSystemPrompt: () => current.getSystemPrompt(),
    getSystemPromptSource: () => current.getSystemPromptSource(),
    getAppendSystemPrompt: () => current.getAppendSystemPrompt(),
    getAppendSystemPromptSources: () => current.getAppendSystemPromptSources(),
    extendResources: (paths) => current.extendResources(paths),
    async reload() {
      current = await load();
    },
  };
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
  const runtime = await createAgentSessionRuntime(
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
  return Object.assign(runtime, {
    async selectImplementation(implementation: boolean) {
      if (enabled !== implementation) {
        enabled = implementation;
        await runtime.session.reload();
      }
      const active = toolkit.active();
      const available = runtime.session.getActiveToolNames();
      runtime.session.setActiveToolsByName(
        enabled
          ? [
              ...new Set([
                ...active,
                ...available.filter((name) => !options.tools.includes(name)),
              ]),
            ]
          : active,
      );
      if (
        active.some(
          (name) => !runtime.session.getActiveToolNames().includes(name),
        )
      )
        throw new Error("Configured Pi tool not available in this session");
    },
  });
}
