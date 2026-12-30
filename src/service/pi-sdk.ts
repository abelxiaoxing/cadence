/** Dynamic Pi SDK loader: prefers the agent directory's own managed Pi release
 * when present and contract-valid, falling back cleanly to the bundled SDK.
 * Imported only by SDK-bearing processes (service-host, model-preview, sdk-worker),
 * never by management CLI or gateway. */
import { pathToFileURL } from "node:url";
import type * as PiAiModule from "@earendil-works/pi-ai";
import type * as PiCodingAgentModule from "@earendil-works/pi-coding-agent";
import {
  type ManagedPiRelease,
  resolveManagedPiAiApiEntry,
  resolveManagedPiRelease,
} from "./pi-sdk-paths.ts";

export interface LoadedPiSdk {
  codingAgent: typeof PiCodingAgentModule;
  piAi: typeof PiAiModule;
  version: string | null;
  source: "managed" | "bundled";
  managed: ManagedPiRelease | null;
}

function readSdkVersion(mod: unknown): string | null {
  try {
    if (mod && typeof mod === "object" && Object.hasOwn(mod, "VERSION")) {
      const value = (mod as { VERSION?: unknown }).VERSION;
      return typeof value === "string" ? value : null;
    }
  } catch {
    /* Vitest partial mocks throw on absent exports. */
  }
  return null;
}

const managedCache = new Map<string, Promise<LoadedPiSdk | null>>();

function hasRequiredSurface(
  codingAgent: unknown,
  piAi: unknown,
): codingAgent is typeof PiCodingAgentModule {
  const ca = codingAgent as Record<string, unknown> | null | undefined;
  const ai = piAi as Record<string, unknown> | null | undefined;
  if (!ca || !ai) return false;
  const mr = ca.ModelRuntime as Record<string, unknown> | undefined;
  const sm = ca.SettingsManager as Record<string, unknown> | undefined;
  const sess = ca.SessionManager as Record<string, unknown> | undefined;
  return (
    typeof mr?.create === "function" &&
    typeof sm?.fromStorage === "function" &&
    typeof sm?.inMemory === "function" &&
    typeof sess?.create === "function" &&
    typeof sess?.open === "function" &&
    typeof sess?.inMemory === "function" &&
    typeof ca.ProjectTrustStore === "function" &&
    typeof ca.createAgentSession === "function" &&
    typeof ca.createAgentSessionRuntime === "function" &&
    typeof ca.createCodingTools === "function" &&
    typeof ca.createExtensionRuntime === "function" &&
    typeof ca.createLocalBashOperations === "function" &&
    typeof ca.createLocalPowerShellOperations === "function" &&
    typeof ca.createPowerShellTool === "function" &&
    typeof ca.createReadOnlyTools === "function" &&
    typeof ca.resizeImage === "function" &&
    typeof ca.estimateTokens === "function" &&
    typeof ca.DefaultResourceLoader === "function" &&
    typeof ca.createCodemodeExtension === "function" &&
    typeof ca.createMcpExtension === "function" &&
    typeof ca.createToolSearchExtension === "function" &&
    typeof ai.createProvider === "function" &&
    typeof ai.isContextOverflow === "function" &&
    typeof ai.retryDelayMs === "function" &&
    typeof ai.InMemoryCredentialStore === "function" &&
    typeof ai.InMemoryModelsStore === "function" &&
    typeof ai.getSupportedThinkingLevels === "function"
  );
}

async function loadManaged(
  release: ManagedPiRelease,
): Promise<LoadedPiSdk | null> {
  const key = `${release.codingAgentEntry}\0${release.piAiEntry}`;
  let pending = managedCache.get(key);
  if (!pending) {
    pending = (async (): Promise<LoadedPiSdk | null> => {
      try {
        const [codingAgent, piAi] = await Promise.all([
          import(pathToFileURL(release.codingAgentEntry).href),
          import(pathToFileURL(release.piAiEntry).href),
        ]);
        if (!hasRequiredSurface(codingAgent, piAi)) return null;
        return {
          codingAgent,
          piAi: piAi as typeof PiAiModule,
          version: readSdkVersion(codingAgent) ?? release.version,
          source: "managed",
          managed: release,
        };
      } catch {
        return null;
      }
    })();
    managedCache.set(key, pending);
  }
  const loaded = await pending;
  // Evict failed loads so a transient error or repaired release is retried on the next call.
  if (!loaded) managedCache.delete(key);
  return loaded;
}

export async function loadPiSdk(
  agentDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LoadedPiSdk> {
  const release = resolveManagedPiRelease(agentDir, env);
  if (release) {
    const managed = await loadManaged(release);
    if (managed) return managed;
  }
  const [codingAgent, piAi] = await Promise.all([
    import("@earendil-works/pi-coding-agent"),
    import("@earendil-works/pi-ai"),
  ]);
  return {
    codingAgent,
    piAi,
    version: readSdkVersion(codingAgent),
    source: "bundled",
    managed: null,
  };
}

/** Load one pi-ai chat API module from the active SDK (managed or bundled).
 * When a managed release is active, never fall through to the bundled SDK so a
 * single process never mixes modules across two Pi SDK versions. */
export async function loadPiAiApi(
  sdk: LoadedPiSdk,
  apiName: string,
): Promise<unknown> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(apiName)) return null;
  if (sdk.managed) {
    const entry = resolveManagedPiAiApiEntry(sdk.managed.piAiDir, apiName);
    if (!entry) return null;
    try {
      return await import(pathToFileURL(entry).href);
    } catch {
      return null;
    }
  }
  switch (apiName) {
    case "openai-completions":
      return import("@earendil-works/pi-ai/api/openai-completions");
    case "openai-responses":
      return import("@earendil-works/pi-ai/api/openai-responses");
    case "openai-codex-responses":
      return import("@earendil-works/pi-ai/api/openai-codex-responses");
    case "anthropic-messages":
      return import("@earendil-works/pi-ai/api/anthropic-messages");
    case "google-generative-ai":
      return import("@earendil-works/pi-ai/api/google-generative-ai");
    case "google-interactions":
      return import("@earendil-works/pi-ai/api/google-interactions");
    case "google-vertex":
      return import("@earendil-works/pi-ai/api/google-vertex");
    case "mistral-conversations":
      return import("@earendil-works/pi-ai/api/mistral-conversations");
    case "azure-openai-responses":
      return import("@earendil-works/pi-ai/api/azure-openai-responses");
    case "bedrock-converse-stream":
      return import("@earendil-works/pi-ai/api/bedrock-converse-stream");
    case "pi-messages":
      return import("@earendil-works/pi-ai/api/pi-messages");
    default: {
      const prefix = ["@earendil-works", "pi-ai", "api"].join("/");
      return import(`${prefix}/${apiName}`);
    }
  }
}
