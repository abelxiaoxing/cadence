// Fast in-process OwnerModelContext coverage: credential env validation,
// reload retention, auth.json priority, thinking projection and redaction
// literals. No owner processes and no child SDK workers.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { decodeModelCatalog } from "../src/service/contracts/models.ts";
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
