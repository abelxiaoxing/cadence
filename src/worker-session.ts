/** One Pi loadout per editable worker. The owner can freeze additional paths,
 * never reload a running session or hand a plugin approval authority. */
import { resolve } from "node:path";
import {
  type CreateAgentSessionOptions,
  createAgentSession,
  createAgentSessionRuntime,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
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
  toolkit: WorkerToolkit,
  ingress?: ToolIngress,
  nested?: (event: unknown) => Promise<void>,
) {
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
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, {
      projectTrusted: settingsManager.isProjectTrusted(),
    }),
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
            if (!options.customTools?.some((t) => t.name === name))
              [tool.definition] = ingress.wrap([tool.definition]);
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
          pi.on("tool_call", (event) => {
            if (event.parentToolCallId && event.toolName.startsWith("cadence_"))
              return { block: true, reason: "Submit directly to the owner" };
            if (toolkit.settled())
              return { block: true, reason: "Engineer already closed" };
            if (event.toolName === "edit" || event.toolName === "write") {
              const path = event.input.path;
              if (
                typeof path !== "string" ||
                !toolkit.allows(resolve(cwd, path))
              )
                return {
                  block: true,
                  reason: "This path is protected or outside the assignment",
                };
            }
          });
          // This hook also covers tools registered after session_start (MCP).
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
        },
      },
    ],
  });
  await resourceLoader.reload();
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
