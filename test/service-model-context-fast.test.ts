// Fast in-process OwnerModelContext coverage: credential env validation,
// reload retention, auth.json priority, thinking projection and redaction
// literals. No owner processes and no child SDK workers.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { decodeModelCatalog } from "../src/service/contracts/models.ts";
import { sourceIdentity } from "../src/service/model-config.ts";
import { OwnerModelContext } from "../src/service/model-context.ts";
import type { ModelSelector } from "../src/service-contract.ts";

const seam = vi.hoisted(() => ({
  runtime: {} as Record<string, unknown>,
  models: {} as Record<string, unknown[]>,
  thinking: (_model: unknown): readonly string[] => ["off", "high"],
}));
vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-coding-agent")>()),
  ModelRuntime: { create: async () => seam.runtime },
}));
vi.mock("@earendil-works/pi-ai", () => ({
  InMemoryModelsStore: class {},
  getSupportedThinkingLevels: (model: unknown) => seam.thinking(model),
}));

const model = (id: string, provider = "fixture") => ({
  provider,
  id,
  api: "openai-completions",
  name: id,
  baseUrl: "http://127.0.0.1:9",
  reasoning: false,
  input: ["text"],
  contextWindow: 32000,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

interface Fixture {
  context: OwnerModelContext;
  agentDir: string;
  auth: string;
  models: string;
}

async function fixture(
  options: {
    auth?: Record<string, unknown>;
    models?: Record<string, unknown>;
    launch?: Record<string, string>;
  } = {},
): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), "cadence-model-context-fast-"));
  const agentDir = join(home, "agent"),
    cwd = join(home, "project");
  mkdirSync(agentDir, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  const auth = join(agentDir, "auth.json"),
    models = join(agentDir, "models.json");
  writeJson(
    auth,
    options.auth ?? { fixture: { type: "api_key", key: "fixture-key-000000" } },
  );
  writeJson(
    models,
    options.models ?? {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "m" }],
        },
      },
    },
  );
  const owner = {
    state: "idle",
    lease: { assert() {}, registration: { epoch: randomUUID() } },
    trackAuth() {},
  };
  const context = new OwnerModelContext({
    home,
    cwd,
    agentDir,
    environment: options.launch ?? {},
    owner,
    accounting: {},
    network: { initialize: async () => {}, assert() {}, literals: [] },
  } as unknown as ConstructorParameters<typeof OwnerModelContext>[0]);
  await context.load();
  return { context, agentDir, auth, models };
}

const selector = (provider: string, m: string): ModelSelector => ({
  provider,
  model: m,
  api: "openai-completions",
  thinking: "off",
});

beforeEach(() => {
  seam.models = { fixture: [model("m")] };
  seam.thinking = () => ["off", "high"];
  seam.runtime = {
    getError: () => undefined,
    getRegisteredNativeProvider: () => undefined,
    getRegisteredProviderConfig: () => undefined,
    getModels: (provider: string) => seam.models[provider] ?? [],
    getModel: (provider: string, id: string) =>
      (seam.models[provider] ?? []).find(
        (m) => (m as { id: string }).id === id,
      ),
    getProvider: () => ({ auth: { apiKey: {} } }),
  };
});

it("credential env values that exactly equal the recorded env skip process.env validation", async () => {
  delete process.env.CADENCE_FAST_EMPTY;
  const f = await fixture({
    auth: {
      fixture: {
        type: "api_key",
        key: "fixture-key-000000",
        env: { CADENCE_FAST_EMPTY: "" },
      },
    },
  });
  const selection = f.context.select(selector("fixture", "m"));
  expect(selection.model).toBe("m");
  expect(f.context.catalog().entries).toMatchObject([
    { model: "m", eligibility: "candidate" },
  ]);
  expect(f.context.redactionLiterals(selection)).toContain(
    "fixture-key-000000",
  );
});

it("drops a retained selection whose provider apiKey changed and keeps the unchanged one", async () => {
  const f = await fixture({
    models: {
      providers: {
        alpha: {
          apiKey: "alpha-key-000000",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "a" }],
        },
        beta: {
          apiKey: "beta-key-000000",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "b" }],
        },
      },
    },
  });
  seam.models = {
    alpha: [model("a", "alpha")],
    beta: [model("b", "beta")],
  };
  const a = f.context.retainSelection(selector("alpha", "a"));
  const b = f.context.retainSelection(selector("beta", "b"));
  writeJson(f.models, {
    providers: {
      alpha: {
        apiKey: "alpha-key-111111",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9",
        models: [{ id: "a" }],
      },
      beta: {
        apiKey: "beta-key-000000",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9",
        models: [{ id: "b" }],
      },
    },
  });
  await f.context.reloadCatalog();
  expect(f.context.observe().map((s) => s.model)).toEqual(["b"]);
  expect(() => f.context.redactionLiterals(a)).toThrow("stale");
  expect(f.context.redactionLiterals(b)).toContain("beta-key-000000");
});

it("drops a retained selection whose model headers no longer resolve, keeping the provider config check distinct", async () => {
  const f = await fixture({
    auth: {
      gamma: {
        type: "api_key",
        key: "gamma-key-000000",
        env: { GAMMA_TOKEN: "gamma-token-000000" },
      },
    },
    models: {
      providers: {
        gamma: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "g", headers: { "X-Gamma": "gamma-literal" } }],
        },
      },
    },
  });
  seam.models = { gamma: [model("g", "gamma")] };
  const g = f.context.retainSelection(selector("gamma", "g"));
  writeJson(f.models, {
    providers: {
      gamma: {
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:9",
        models: [{ id: "g", headers: { "X-Gamma": "$GAMMA_MISSING" } }],
      },
    },
  });
  await f.context.reloadCatalog();
  expect(f.context.observe()).toEqual([]);
  expect(() => f.context.redactionLiterals(g)).toThrow("stale");
});

it("ignores models.json apiKey templates while an auth.json credential exists", async () => {
  const f = await fixture({
    auth: { fixture: { type: "api_key", key: "fixture-key-000000" } },
    models: {
      providers: {
        fixture: {
          apiKey: "$CADENCE_FAST_MISSING",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "m" }],
        },
      },
    },
  });
  const selection = f.context.select(selector("fixture", "m"));
  expect(selection.model).toBe("m");
  expect(f.context.catalog().entries).toMatchObject([
    { model: "m", eligibility: "candidate" },
  ]);
});

it("still resolves models.json apiKey templates without a credential", async () => {
  const previous = process.env.CADENCE_FAST_LAUNCHED;
  process.env.CADENCE_FAST_LAUNCHED = "launched-key-000000";
  try {
    const f = await fixture({
      auth: {},
      models: {
        providers: {
          fixture: {
            apiKey: "$CADENCE_FAST_LAUNCHED",
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9",
            models: [{ id: "m" }],
          },
        },
      },
      launch: { CADENCE_FAST_LAUNCHED: "launched-key-000000" },
    });
    const selection = f.context.select(selector("fixture", "m"));
    expect(f.context.redactionLiterals(selection)).toContain(
      "launched-key-000000",
    );
  } finally {
    if (previous === undefined) delete process.env.CADENCE_FAST_LAUNCHED;
    else process.env.CADENCE_FAST_LAUNCHED = previous;
  }
});

it("projects only known thinking levels and marks fully unknown models unsupported", async () => {
  const f = await fixture({
    models: {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "m1" }, { id: "m2" }],
        },
      },
    },
  });
  seam.models = { fixture: [model("m1"), model("m2")] };
  seam.thinking = (m) =>
    (m as { id: string }).id === "m1" ? ["off", "turbo"] : ["turbo"];
  const preview = f.context.catalog();
  expect(preview.entries).toEqual([
    {
      provider: "fixture",
      model: "m1",
      api: "openai-completions",
      thinking: [{ level: "off", selectable: true }],
      images: false,
      contextWindow: 32000,
      authSource: "api_key",
      eligibility: "candidate",
    },
    {
      provider: "fixture",
      model: "m2",
      api: "openai-completions",
      thinking: [],
      images: false,
      contextWindow: 32000,
      eligibility: "unsupported",
    },
  ]);
  decodeModelCatalog({
    version: {
      epoch: randomUUID(),
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
    selected: null,
    remembered: null,
    ...preview,
  });
});

it("redacts the selected model's models.json definition and override headers", async () => {
  const f = await fixture({
    models: {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [{ id: "m", headers: { "X-Model": "model-header-000000" } }],
          modelOverrides: {
            m: { headers: { "X-Override": "override-header-000000" } },
          },
        },
      },
    },
  });
  const selection = f.context.select(selector("fixture", "m"));
  const literals = f.context.redactionLiterals(selection);
  expect(literals).toContain("model-header-000000");
  expect(literals).toContain("override-header-000000");
});

it("accepts OpenRouter OAuth empty refresh, ignores volatile OAuth refresh fields in sourceIdentity, and discovers ambient providers without auth.json", async () => {
  // 1. sourceIdentity keeps account identity while ignoring DPoP nonce & Copilot model-list churn.
  const baseUltra = {
    type: "oauth" as const,
    access: "tok-1",
    refresh: "ref-1",
    expires: 1000,
    dpopKey: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
    dpopNonce: "nonce-1",
  };
  const refreshedUltra = {
    ...baseUltra,
    access: "tok-2",
    expires: 2000,
    dpopNonce: "nonce-2",
  };
  const snap = (cred: unknown) =>
    ({
      credentials: { p: cred },
      providers: {},
    }) as Parameters<typeof sourceIdentity>[0];
  expect(sourceIdentity(snap(baseUltra), "p")).toBe(
    sourceIdentity(snap(refreshedUltra), "p"),
  );
  expect(
    sourceIdentity(
      snap({
        type: "oauth",
        access: "c1",
        refresh: "r1",
        expires: 1000,
        enterpriseUrl: "ghe.example.com",
        availableModelIds: ["a"],
      }),
      "p",
    ),
  ).toBe(
    sourceIdentity(
      snap({
        type: "oauth",
        access: "c2",
        refresh: "r1",
        expires: 2000,
        enterpriseUrl: "ghe.example.com",
        availableModelIds: ["a", "b"],
      }),
      "p",
    ),
  );

  // 2. OpenRouter OAuth (refresh: "") and google-ai-ultra (google-interactions) project as OAuth candidates.
  const ultraModel = {
    ...model("gemini-4-neon", "google-ai-ultra"),
    name: "Gemini Neon",
    api: "google-interactions",
  };
  const orModel = {
    ...model("anthropic/claude-sonnet-4", "openrouter"),
    name: "Claude Sonnet 4",
    api: "openai-completions",
  };
  seam.models = {
    "google-ai-ultra": [ultraModel],
    openrouter: [orModel],
  };
  seam.runtime.getProvider = (p: string) =>
    p === "google-ai-ultra"
      ? { auth: { oauth: {} } }
      : { auth: { oauth: {}, apiKey: {} } };
  const f = await fixture({
    auth: {
      "google-ai-ultra": baseUltra,
      openrouter: {
        type: "oauth",
        access: "or-key-000000",
        refresh: "",
        expires: Number.MAX_SAFE_INTEGER,
      },
    },
    models: { providers: {} },
  });
  const catalog = f.context.catalog();
  expect(catalog.entries).toMatchObject([
    {
      provider: "google-ai-ultra",
      model: "gemini-4-neon",
      name: "Gemini Neon",
      api: "google-interactions",
      authSource: "oauth",
      eligibility: "candidate",
    },
    {
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
      name: "Claude Sonnet 4",
      authSource: "oauth",
      eligibility: "candidate",
    },
  ]);

  // 3. Missing auth.json + ambient environment provider + provider.filterModels + Pi enabledModels scope.
  unlinkSync(f.auth);
  writeJson(join(f.agentDir, "settings.json"), {
    enabledModels: ["openai/gpt-5"],
  });
  const envModelA = model("gpt-5", "openai");
  const envModelB = model("gpt-hidden", "openai");
  seam.models = { openai: [envModelA, envModelB] };
  seam.runtime.getAvailableSnapshot = () => [envModelA];
  seam.runtime.hasConfiguredAuth = (p: string) => p === "openai";
  seam.runtime.getProviderAuthStatus = (p: string) =>
    p === "openai"
      ? { configured: true, source: "environment", label: "OPENAI_API_KEY" }
      : { configured: false };
  seam.runtime.getProvider = () => ({
    auth: { apiKey: {} },
    filterModels: (list: unknown[]) =>
      list.filter((m) => (m as { id: string }).id === "gpt-5"),
  });
  await f.context.reloadCatalog();
  const ambientCatalog = f.context.catalog();
  expect(ambientCatalog.entries).toMatchObject([
    {
      provider: "openai",
      model: "gpt-5",
      authSource: "environment",
      scoped: true,
      eligibility: "candidate",
    },
  ]);
});
