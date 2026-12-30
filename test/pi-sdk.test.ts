/** Direct unit coverage for managed Pi release resolution, safety bounds,
 * SDK surface validation, no cross-version API fallback, and managed schema constraints. */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  piSource,
  readPiModels,
  readPiRedactionLiterals,
} from "../src/service/model-config.ts";
import { loadPiAiApi, loadPiSdk } from "../src/service/pi-sdk.ts";
import {
  resolveManagedPiAiApiEntry,
  resolveManagedPiRelease,
} from "../src/service/pi-sdk-paths.ts";

function makeFakeRelease(
  baseDir: string,
  version: string,
  options?: {
    codingAgentCode?: string;
    piAiCode?: string;
    apiFiles?: Record<string, string>;
    modelsSchema?: unknown;
    piAiExports?: Record<string, unknown>;
  },
) {
  const installRoot = join(baseDir, "install");
  const releaseDir = join(installRoot, "releases", version);
  const scopeDir = join(releaseDir, "node_modules", "@earendil-works");
  const caDir = join(scopeDir, "pi-coding-agent");
  const aiDir = join(scopeDir, "pi-ai");
  mkdirSync(join(caDir, "dist"), { recursive: true });
  mkdirSync(join(aiDir, "dist", "api"), { recursive: true });
  writeFileSync(join(installRoot, "current-version"), `${version}\n`);
  writeFileSync(
    join(caDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      main: "./dist/index.js",
    }),
  );
  writeFileSync(
    join(caDir, "dist", "index.js"),
    options?.codingAgentCode ??
      `export const VERSION = ${JSON.stringify(version)};
export const ModelRuntime = { create() {} };
export const SettingsManager = { fromStorage() {}, inMemory() {} };
export const SessionManager = { create() {}, open() {}, inMemory() {} };
export class ProjectTrustStore {}
export function createAgentSession() {}
export function createAgentSessionRuntime() {}
export function createCodingTools() {}
export function createExtensionRuntime() {}
export function createLocalBashOperations() {}
export function createLocalPowerShellOperations() {}
export function createPowerShellTool() {}
export function createReadOnlyTools() {}
export function resizeImage() {}
export function estimateTokens() {}
export class DefaultResourceLoader {}
export function createCodemodeExtension() {}
export function createMcpExtension() {}
export function createToolSearchExtension() {}
`,
  );
  writeFileSync(
    join(aiDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-ai",
      exports: options?.piAiExports ?? { ".": "./dist/index.js" },
    }),
  );
  writeFileSync(
    join(aiDir, "dist", "index.js"),
    options?.piAiCode ??
      `export function createProvider() {}
export class InMemoryCredentialStore {}
export class InMemoryModelsStore {}
export function getSupportedThinkingLevels() { return ["off"]; }
export function isContextOverflow() {}
export function retryDelayMs() {}
`,
  );
  for (const [name, body] of Object.entries(options?.apiFiles ?? {})) {
    writeFileSync(join(aiDir, "dist", "api", `${name}.js`), body);
  }
  if (options?.modelsSchema !== undefined) {
    mkdirSync(join(caDir, "schemas"), { recursive: true });
    writeFileSync(
      join(caDir, "schemas", "models.schema.json"),
      JSON.stringify(options.modelsSchema),
    );
  }
  return { installRoot, releaseDir, caDir, aiDir };
}

it("resolveManagedPiRelease validates version names, honors agentDir over PI_MANAGED_INSTALL_ROOT, and blocks traversal", () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-pi-sdk-paths-"));
  const agent = join(root, "agent");
  const envInstall = join(root, "env-root");
  makeFakeRelease(agent, "1.11.0-test");
  makeFakeRelease(envInstall, "1.12.0-env");

  const resolved = resolveManagedPiRelease(agent, {
    PI_MANAGED_INSTALL_ROOT: join(envInstall, "install"),
  });
  expect(resolved?.version).toBe("1.11.0-test");
  // When agentDir is absent, PI_MANAGED_INSTALL_ROOT applies.
  const fromEnv = resolveManagedPiRelease(undefined, {
    PI_MANAGED_INSTALL_ROOT: join(envInstall, "install"),
  });
  expect(fromEnv?.version).toBe("1.12.0-env");

  // Invalid version names (traversal / slash / empty) are rejected.
  for (const bad of ["..", ".", "../escape", "1.0/bad", ""]) {
    writeFileSync(join(agent, "install", "current-version"), bad);
    expect(resolveManagedPiRelease(agent)).toBeNull();
  }

  // Package entry escaping its package root is refused.
  writeFileSync(join(agent, "install", "current-version"), "1.11.0-test");
  writeFileSync(join(root, "outside.js"), "export const x = 1;");
  const caDir = join(
    agent,
    "install",
    "releases",
    "1.11.0-test",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  writeFileSync(
    join(caDir, "package.json"),
    JSON.stringify({ main: "../../../../../../outside.js" }),
  );
  expect(resolveManagedPiRelease(agent)).toBeNull();
});

it.skipIf(process.platform === "win32")(
  "resolveManagedPiRelease refuses symlinked release files and intermediate symlink escapes",
  () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-pi-sdk-symlink-"));
    const agent = join(root, "agent");
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "evil.js"), "export const evil = true;");
    const { aiDir } = makeFakeRelease(agent, "1.11.0-sym");
    // Symlinked intermediate directory pointing outside pi-ai package root.
    symlinkSync(outside, join(aiDir, "dist", "escaped"));
    writeFileSync(
      join(aiDir, "package.json"),
      JSON.stringify({
        exports: {
          ".": "./dist/index.js",
          "./api/evil": "./dist/escaped/evil.js",
        },
      }),
    );
    expect(resolveManagedPiAiApiEntry(aiDir, "evil")).toBeNull();
  },
);

it("loadPiSdk validates full worker surface, falls back cleanly when incomplete, and loadPiAiApi never mixes managed and bundled SDKs", async () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-pi-sdk-load-"));
  const incompleteAgent = join(root, "incomplete");
  makeFakeRelease(incompleteAgent, "1.11.0-partial", {
    // Missing createAgentSession / SessionManager / ProjectTrustStore
    codingAgentCode: `export const VERSION = "1.11.0-partial";
export const ModelRuntime = { create() {} };
export const SettingsManager = { fromStorage() {} };
`,
  });
  const fallback = await loadPiSdk(incompleteAgent, {});
  expect(fallback.source).toBe("bundled");

  const noRecovery = join(root, "no-recovery");
  makeFakeRelease(noRecovery, "1.11.0-no-recovery", {
    piAiCode: `export function createProvider() {}
export class InMemoryCredentialStore {}
export class InMemoryModelsStore {}
export function getSupportedThinkingLevels() { return ["off"]; }`,
  });
  expect((await loadPiSdk(noRecovery, {})).source).toBe("bundled");

  // Full surface loads as managed, and loadPiAiApi loads only from managed pi-ai
  // without falling through to bundled @earendil-works/pi-ai/api/*.
  const goodAgent = join(root, "good");
  makeFakeRelease(goodAgent, "1.11.0-managed", {
    apiFiles: {
      "custom-api": "export const marker = 'managed-custom';",
    },
  });
  const managed = await loadPiSdk(goodAgent, {});
  expect(managed.source).toBe("managed");
  expect(managed.version).toBe("1.11.0-managed");
  expect(await loadPiAiApi(managed, "custom-api")).toMatchObject({
    marker: "managed-custom",
  });
  // openai-completions exists in bundled SDK, NOT in managed fake release -> must return null, never mix versions.
  expect(await loadPiAiApi(managed, "openai-completions")).toBeNull();
  // Invalid apiName is rejected.
  expect(await loadPiAiApi(managed, "../escape")).toBeNull();
});

it("managed models.schema.json enforces minLength, minimum, exclusiveMinimum, maximum, maxItems and readPiRedactionLiterals tolerates broken models.json", () => {
  const root = mkdtempSync(join(tmpdir(), "cadence-managed-schema-"));
  const agent = join(root, "agent");
  mkdirSync(agent, { recursive: true });
  makeFakeRelease(agent, "1.11.0-schema", {
    modelsSchema: {
      type: "object",
      required: ["providers"],
      properties: {
        providers: {
          type: "object",
          patternProperties: {
            "^.*$": {
              type: "object",
              properties: {
                baseUrl: { type: "string", minLength: 1 },
                apiKey: { type: "string", minLength: 1 },
                models: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["id"],
                    properties: {
                      id: { type: "string", minLength: 1 },
                      contextWindow: { type: "number", exclusiveMinimum: 0 },
                      quality: { type: "integer", minimum: 1, maximum: 100 },
                      fallbacks: {
                        type: "array",
                        maxItems: 3,
                        items: { type: "string", minLength: 1 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  const src = piSource(agent, root, root, {});
  const writeModels = (obj: unknown) =>
    writeFileSync(join(agent, "models.json"), JSON.stringify(obj));

  writeModels({
    providers: {
      p: {
        baseUrl: "https://example.invalid/v1",
        models: [
          { id: "ok", contextWindow: 1000, quality: 80, fallbacks: ["a", "b"] },
        ],
      },
    },
  });
  expect(Object.keys(readPiModels(src).providers)).toEqual(["p"]);

  const expectReason = (pattern: RegExp) => {
    try {
      readPiModels(src);
      expect.unreachable("expected PiSourceRefusal");
    } catch (error) {
      expect(
        (error as { problem?: { reason?: string } }).problem?.reason,
      ).toMatch(pattern);
    }
  };

  // Empty minLength string is refused.
  writeModels({ providers: { p: { baseUrl: "", models: [{ id: "ok" }] } } });
  expectReason(/non-empty/);

  // exclusiveMinimum: 0 refuses 0 and negative values.
  writeModels({
    providers: {
      p: {
        baseUrl: "https://a.invalid",
        models: [{ id: "ok", contextWindow: 0 }],
      },
    },
  });
  expectReason(/greater than 0/);

  // maximum: 100 and minimum: 1 enforced on integers.
  writeModels({
    providers: {
      p: { baseUrl: "https://a.invalid", models: [{ id: "ok", quality: 101 }] },
    },
  });
  expectReason(/at most 100/);
  writeModels({
    providers: {
      p: { baseUrl: "https://a.invalid", models: [{ id: "ok", quality: 0 }] },
    },
  });
  expectReason(/at least 1/);

  // maxItems: 3 refuses 4 entries.
  writeModels({
    providers: {
      p: {
        baseUrl: "https://a.invalid",
        models: [{ id: "ok", fallbacks: ["1", "2", "3", "4"] }],
      },
    },
  });
  expectReason(/more than 3/);

  // readPiRedactionLiterals extracts auth.json + raw models.json secrets even when models.json fails schema.
  writeFileSync(
    join(agent, "auth.json"),
    JSON.stringify({
      p: { type: "api_key", key: "auth-secret-literal-001" },
    }),
  );
  writeModels({
    providers: {
      broken: {
        apiKey: "models-secret-literal-002",
        unknownBadField: 123,
      },
    },
  });
  const literals = readPiRedactionLiterals(src, {}, ["extra-token-003"]);
  expect(literals).toContain("auth-secret-literal-001");
  expect(literals).toContain("models-secret-literal-002");
  expect(literals).toContain("extra-token-003");

  // Broken auth.json stays fail-closed.
  writeFileSync(join(agent, "auth.json"), "{corrupt");
  expect(() => readPiRedactionLiterals(src, {})).toThrow();
});
