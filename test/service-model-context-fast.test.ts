// Fast in-process OwnerModelContext coverage: credential env validation,
// reload retention, auth.json priority, thinking projection and redaction
// literals. No owner processes and no child SDK workers.
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
import { beforeEach, expect, it, vi } from "vitest";
import { decodeModelCatalog } from "../src/service/contracts/models.ts";
import { sourceIdentity } from "../src/service/model-config.ts";
import {
  type ModelPreparationInput,
  OwnerModelContext,
  type ServerModelEnvelope,
} from "../src/service/model-context.ts";
import type {
  ModelSelection,
  ModelSelector,
  WorkerPublicRequest,
} from "../src/service-contract.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const seam = vi.hoisted(() => ({
  runtime: {} as Record<string, unknown>,
  models: {} as Record<string, unknown[]>,
  thinking: (_model: unknown): readonly string[] => ["off", "high"],
  create: undefined as
    | ((options?: CreateModelRuntimeOptions) => Promise<unknown>)
    | undefined,
  realCreate: undefined as
    | ((options?: CreateModelRuntimeOptions) => Promise<unknown>)
    | undefined,
  realThinking: undefined as
    | ((model: unknown) => readonly string[])
    | undefined,
  createCalls: [] as (CreateModelRuntimeOptions | undefined)[],
}));
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
  const mod =
    await original<typeof import("@earendil-works/pi-coding-agent")>();
  seam.realCreate = mod.ModelRuntime.create.bind(mod.ModelRuntime);
  return {
    ...mod,
    ModelRuntime: {
      create: async (options?: CreateModelRuntimeOptions) => {
        seam.createCalls.push(options);
        if (seam.create) return seam.create(options);
        return seam.runtime;
      },
    },
  };
});
vi.mock("@earendil-works/pi-ai", async (original) => {
  const mod = await original<typeof import("@earendil-works/pi-ai")>();
  seam.realThinking = mod.getSupportedThinkingLevels as (
    model: unknown,
  ) => readonly string[];
  return {
    ...mod,
    InMemoryModelsStore: class {},
    getSupportedThinkingLevels: (model: unknown) => seam.thinking(model),
  };
});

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
  epoch: string;
}

async function fixture(
  options: {
    auth?: Record<string, unknown> | null;
    models?: Record<string, unknown> | null;
    launch?: Record<string, string>;
    load?: boolean;
  } = {},
): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), "cadence-model-context-fast-"));
  const agentDir = join(home, "agent"),
    cwd = join(home, "project");
  mkdirSync(agentDir, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  const auth = join(agentDir, "auth.json"),
    models = join(agentDir, "models.json");
  if (options.auth !== null) {
    writeJson(
      auth,
      options.auth ?? {
        fixture: { type: "api_key", key: "fixture-key-000000" },
      },
    );
  }
  if (options.models !== null) {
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
  }
  const epoch = randomUUID();
  const owner = {
    state: "idle",
    lease: { assert() {}, registration: { epoch } },
    trackAuth() {},
    assertQuiescent() {},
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
  if (options.load !== false) await context.load();
  return { context, agentDir, auth, models, epoch };
}

function workerRequest(selection: ModelSelection): WorkerPublicRequest {
  return {
    protocol: 2,
    taskId: randomUUID(),
    taskKind: "code",
    runId: randomUUID(),
    childRunId: randomUUID(),
    assignmentId: "one",
    purpose: "research",
    model: selection,
    role: { role: "design-explorer", sha256: "a".repeat(64) },
    context: "Selected fabricated context",
    instructions: "Read only",
    prompt: "Inspect",
    handoff: { graphRevision: 1, inputs: [] },
  };
}

async function prepareApiKey(
  f: Fixture,
  selection: ModelSelection,
): Promise<string | undefined> {
  const preparation = f.context.prepareTracked({
    runtime: fixtureRuntime(),
    request: workerRequest(selection),
    operationId: randomUUID(),
    epoch: f.epoch,
    signal: new AbortController().signal,
    current: () => true,
    journal: { preparation() {}, settlement() {} },
  });
  const result = await preparation.result;
  await preparation.settled;
  expect(result.status).toBe("prepared");
  if (result.status !== "prepared") throw new Error("expected prepared");
  let apiKey: string | undefined;
  result.prepared.consume(
    (material) => {
      apiKey = material.auth.apiKey;
      return JSON.stringify(material);
    },
    () => {},
  );
  return apiKey;
}

const selector = (provider: string, m: string): ModelSelector => ({
  provider,
  model: m,
  api: "openai-completions",
  thinking: "off",
});

beforeEach(() => {
  seam.create = undefined;
  seam.createCalls = [];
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

function editInput(f: Fixture, provider = "fixture") {
  const request = workerRequest(
    f.context.retainSelection(selector("fixture", "m")),
  );
  request.purpose = "edit";
  request.role.role = "implementation-worker";
  return {
    request,
    runtime: fixtureRuntime(),
    imageModel: { provider, model: "m", api: "fixture-images" },
    operationId: randomUUID(),
    epoch: f.epoch,
    signal: new AbortController().signal,
    current: () => true,
    journal: { preparation: vi.fn(), settlement: vi.fn() },
  } satisfies ModelPreparationInput;
}

async function launch(f: Fixture, input: ModelPreparationInput) {
  const tracked = f.context.prepareTracked(input);
  const result = await tracked.result;
  await tracked.settled;
  if (result.status !== "prepared") throw new Error(JSON.stringify(result));
  const envelope = result.prepared.consume(
    JSON.stringify,
    (encoded) => JSON.parse(encoded) as ServerModelEnvelope,
  );
  return { envelope, prepared: result.prepared };
}

it.each(["fixture", "art"])(
  "Pi resolves private image auth for %s without replacing same-ID chat or publishing an image candidate",
  async (provider) => {
    seam.create = (options) => seam.realCreate!(options);
    const image = {
      type: "image",
      id: "m",
      api: "fixture-images",
      baseUrl: "http://127.0.0.1:9/pixels",
      headers: { "X-Image": "$PIXELS" },
    };
    const art = {
      imageModelOverrides: { m: { headers: { "X-Override": "$STYLE" } } },
    };
    const chat = {
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:9/chat",
      models: [{ id: "m", headers: { "X-Chat": "chat-header-only" } }],
    };
    const models = {
      providers:
        provider === "fixture"
          ? { fixture: { ...chat, ...art, models: [image, ...chat.models] } }
          : { fixture: chat, art: { ...art, models: [image] } },
    };
    const f = await fixture({
      auth: {
        fixture: { type: "api_key", key: "fixture-chat-key" },
        [provider]: {
          type: "api_key",
          key: `${provider}-key-000000`,
          env: { PIXELS: "image-only-header", STYLE: "image-override" },
        },
      },
      models,
    });
    const input = editInput(f, provider);
    const { envelope, prepared } = await launch(f, input);
    expect(envelope.model.baseUrl).toBe(chat.baseUrl);
    expect(envelope.auth.headers).toEqual({ "X-Chat": "chat-header-only" });
    expect(envelope.imageModel).toMatchObject({
      provider,
      type: "image",
      api: image.api,
      id: image.id,
      baseUrl: image.baseUrl,
    });
    expect(envelope.imageModel).not.toHaveProperty("headers");
    expect(JSON.stringify(envelope.imageModel)).not.toContain("key-000000");
    expect(f.context.observe()).toEqual([input.request.model]);
    expect(f.context.catalog().entries.map((m) => m.api)).toEqual([chat.api]);
    input.imageModel.provider = "unapproved";
    expect(await prepared.refreshImageAuth!()).toMatchObject({
      apiKey: `${provider}-key-000000`,
      headers: {
        "X-Image": "image-only-header",
        "X-Override": "image-override",
      },
    });
    expect(await prepared.refreshAuth()).toEqual(envelope.auth);
    expect(input.journal.preparation).toHaveBeenCalledTimes(3);
    expect(input.journal.settlement).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(input.journal.settlement.mock.calls)).not.toContain(
      "key-000000",
    );

    image.baseUrl = "http://127.0.0.1:9/replaced";
    writeJson(f.models, models);
    await f.context.reloadCatalog();
    await expect(prepared.refreshImageAuth!()).rejects.toThrow(
      /^auxiliary-model-unavailable$/,
    );
    expect(await prepared.refreshAuth()).toEqual(envelope.auth);
  },
);

it("requires edit authorization and an exact image lookup before any auth operation", async () => {
  const getAuth = vi.fn(async () => ({ auth: { apiKey: "chat-only-key" } }));
  seam.runtime.getAuth = getAuth;
  const f = await fixture();
  const input = editInput(f);
  const request = workerRequest(input.request.model);
  await expect(f.context.prepare({ ...input, request })).resolves.toMatchObject(
    {
      status: "refused",
      error: { code: "forbidden" },
    },
  );
  for (const [purpose, role] of [
    ["plan", "route-planner"],
    ["verify", "independent-verifier"],
  ] as const) {
    await expect(
      f.context.prepare({
        ...input,
        request: { ...request, purpose, role: { ...request.role, role } },
      }),
    ).resolves.toMatchObject({
      status: "refused",
      error: { code: "forbidden" },
    });
  }
  const imageModel = { ...input.imageModel, baseUrl: "untrusted" };
  await expect(
    f.context.prepare({ ...input, imageModel }),
  ).resolves.toMatchObject({ status: "refused", error: { code: "invalid" } });
  for (const getModel of [
    () => undefined,
    () => model("m"),
    () => ({ ...model("m"), type: "image", output: ["image"] }),
    () => {
      throw new Error("fixture-secret-from-sdk");
    },
  ]) {
    seam.runtime.getModelOfType = getModel;
    const result = await f.context.prepare(input);
    expect(result).toMatchObject({
      status: "refused",
      error: {
        code: "auth-unavailable",
        detail: "auxiliary-model-unavailable",
      },
    });
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
  }
  expect(getAuth).not.toHaveBeenCalled();
  expect(input.journal.preparation).not.toHaveBeenCalled();
  const plain = await launch(f, { ...input, imageModel: undefined });
  expect(plain.prepared).not.toHaveProperty("refreshImageAuth");
  expect(plain.envelope).not.toHaveProperty("imageModel");
});

it("shares observed OAuth renewal with chat, rejects unobserved rotation and forbidden image auth env", async () => {
  const credential = {
    type: "oauth",
    access: "initial-access-token",
    refresh: "fixture-refresh-token",
    expires: Number.MAX_SAFE_INTEGER,
  };
  const f = await fixture({ auth: { fixture: credential } });
  seam.runtime.getProvider = () => ({ auth: { oauth: {} } });
  seam.runtime.getModelOfType = () => ({
    ...model("m"),
    type: "image",
    api: "fixture-images",
    output: ["image"],
    headers: { "X-Secret": "image-only-header" },
  });
  let forbidden = false;
  const getAuth = vi.fn(async (m: { type?: string }) => {
    if (m.type === "image") {
      if (forbidden)
        return { auth: { apiKey: "bad-env" }, env: { TOKEN_FILE: "/secret" } };
      credential.access = "renewed-token";
      writeJson(f.auth, { fixture: credential });
    }
    return { auth: { apiKey: credential.access } };
  });
  seam.runtime.getAuth = getAuth;
  const input = editInput(f);
  const { envelope, prepared } = await launch(f, input);
  expect(envelope.imageModel).not.toHaveProperty("headers");
  expect(envelope.auth.apiKey).toBe("initial-access-token");
  const [image, chat] = await Promise.all([
    prepared.refreshImageAuth!(),
    prepared.refreshAuth(),
  ]);
  expect(image.apiKey).toBe("renewed-token");
  expect(chat.apiKey).toBe("renewed-token");
  forbidden = true;
  await expect(prepared.refreshImageAuth!()).rejects.toThrow(
    /^auxiliary-model-unavailable$/,
  );
  expect(input.journal.settlement.mock.lastCall?.[0].outcome).toBe("refused");
  writeJson(f.auth, { fixture: { ...credential, access: "unobserved-token" } });
  await expect(prepared.refreshImageAuth!()).rejects.toThrow(
    /^auxiliary-model-unavailable$/,
  );
  await expect(prepared.refreshAuth()).rejects.toThrow("stale");
  expect(getAuth).toHaveBeenCalledTimes(4);
});

it("never resolves image-only header templates for the matching chat ID", async () => {
  seam.create = (options) => seam.realCreate!(options);
  const f = await fixture({
    models: {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [
            {
              type: "image",
              id: "m",
              api: "fixture-images",
              headers: { "X-Image": "$MISSING_IMAGE_TOKEN" },
            },
            { id: "m" },
          ],
        },
      },
    },
  });
  const input = editInput(f);
  expect(await prepareApiKey(f, input.request.model)).toBe(
    "fixture-key-000000",
  );
  await expect(f.context.prepare(input)).resolves.toMatchObject({
    status: "refused",
    error: { detail: "auxiliary-model-unavailable" },
  });
});

it("cancellation waits for the original image auth and its settlement journal", async () => {
  const f = await fixture();
  const input = editInput(f);
  const controller = new AbortController();
  const gate = new EventEmitter();
  seam.runtime.getModelOfType = () => ({
    ...model("m"),
    type: "image",
    api: "fixture-images",
    output: ["image"],
  });
  seam.runtime.getAuth = async (m: { type?: string }) => {
    if (m.type === "image") {
      gate.emit("started");
      await once(gate, "release");
    }
    return { auth: { apiKey: "fabricated-token" } };
  };
  const { prepared } = await launch(f, { ...input, signal: controller.signal });
  const started = once(gate, "started");
  const renewal = prepared.refreshImageAuth!();
  await started;
  controller.abort();
  expect(f.context.pending).toBe(1);
  expect(input.journal.settlement).toHaveBeenCalledTimes(1);
  gate.emit("release");
  await expect(renewal).rejects.toThrow(/^auxiliary-model-unavailable$/);
  expect(f.context.pending).toBe(0);
  expect(input.journal.settlement.mock.lastCall?.[0]).toMatchObject({
    operationId: input.journal.preparation.mock.lastCall?.[0].operationId,
    admissionClosed: true,
  });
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

it("loads with real ModelRuntime when auth.json is absent without creating auth.json or failing stale", async () => {
  seam.create = (options) => seam.realCreate!(options);
  seam.thinking = (m) => seam.realThinking!(m);
  const f = await fixture({
    auth: null,
    models: {
      providers: {
        magpie: {
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "magpie",
          models: [
            {
              id: "abel/LocalModel",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: null,
                medium: null,
                high: null,
                xhigh: "xhigh",
                max: null,
              },
            },
          ],
        },
      },
    },
    load: false,
  });
  expect(existsSync(f.auth)).toBe(false);
  await f.context.load();
  expect(existsSync(f.auth)).toBe(false);
  expect(existsSync(`${f.auth}.lock`)).toBe(false);
  expect(existsSync(join(f.agentDir, "models-store.json"))).toBe(false);

  const call = seam.createCalls.at(-1);
  expect(call?.authPath).toBeUndefined();
  expect(call?.credentials).toBeDefined();
  expect(call?.modelsPath).toBe(f.models);
  expect(await call?.credentials?.read("magpie")).toBeUndefined();
  expect(await call?.credentials?.list()).toEqual([]);
  await expect(
    call?.credentials?.modify("magpie", async () => undefined),
  ).rejects.toThrow("forbidden");
  await expect(call?.credentials?.delete("magpie")).rejects.toThrow(
    "forbidden",
  );

  const catalog = f.context.catalog();
  expect(catalog.entries).toContainEqual(
    expect.objectContaining({
      provider: "magpie",
      model: "abel/LocalModel",
      api: "openai-responses",
      authSource: "config",
      eligibility: "candidate",
      thinking: [{ level: "xhigh", selectable: true }],
    }),
  );
  const selection = f.context.select({
    provider: "magpie",
    model: "abel/LocalModel",
    api: "openai-responses",
    thinking: "xhigh",
  });
  expect(await prepareApiKey(f, selection)).toBe("magpie");
  expect(existsSync(f.auth)).toBe(false);

  // An agentDir missing both auth.json and models.json also loads cleanly and creates neither.
  const empty = await fixture({ auth: null, models: null, load: false });
  await empty.context.load();
  expect(existsSync(empty.auth)).toBe(false);
  expect(existsSync(empty.models)).toBe(false);
});

it("detects real concurrent auth.json creation and modification during load with stale", async () => {
  seam.thinking = (m) => seam.realThinking!(m);

  // 1. Initially absent auth.json created concurrently during load.
  const absent = await fixture({
    auth: null,
    models: {
      providers: {
        magpie: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKey: "magpie",
          models: [{ id: "local" }],
        },
      },
    },
    load: false,
  });
  seam.create = async (options) => {
    const runtime = await seam.realCreate!(options);
    writeJson(absent.auth, {
      fixture: { type: "api_key", key: "concurrent-create-000000" },
    });
    return runtime;
  };
  await expect(absent.context.load()).rejects.toThrow("stale");

  // 2. Existing auth.json modified concurrently during load.
  const present = await fixture({ load: false });
  seam.create = async (options) => {
    const runtime = await seam.realCreate!(options);
    writeJson(present.auth, {
      fixture: { type: "api_key", key: "concurrent-modify-000000" },
    });
    return runtime;
  };
  await expect(present.context.load()).rejects.toThrow("stale");
});

it("preserves existing auth.json loading and transitions cleanly when auth.json is created or removed later", async () => {
  seam.create = (options) => seam.realCreate!(options);
  seam.thinking = (m) => seam.realThinking!(m);

  // 1. Existing auth.json continues to pass authPath and resolve credentials.
  const existing = await fixture();
  expect(seam.createCalls.at(-1)?.authPath).toBe(existing.auth);
  expect(seam.createCalls.at(-1)?.credentials).toBeUndefined();
  const initialSelection = existing.context.select(selector("fixture", "m"));
  expect(await prepareApiKey(existing, initialSelection)).toBe(
    "fixture-key-000000",
  );

  // Removing auth.json fences the authPath-backed runtime before getAuth can recreate it.
  unlinkSync(existing.auth);
  expect(() => existing.context.assertCurrent(initialSelection)).toThrow(
    "stale",
  );
  expect(existsSync(existing.auth)).toBe(false);
  await existing.context.reloadCatalog();
  expect(seam.createCalls.at(-1)?.authPath).toBeUndefined();
  expect(seam.createCalls.at(-1)?.credentials).toBeDefined();
  expect(existsSync(existing.auth)).toBe(false);

  // 2. Starting without auth.json, then creating auth.json externally and reloading.
  const late = await fixture({
    auth: null,
    models: {
      providers: {
        magpie: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKey: "magpie",
          models: [{ id: "local" }],
        },
        fixture: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          models: [{ id: "m" }],
        },
      },
    },
  });
  const magpieSelection = late.context.retainSelection(
    selector("magpie", "local"),
  );
  writeJson(late.auth, {
    fixture: { type: "api_key", key: "late-auth-key-000000" },
  });
  // Unrelated retained selection stays live and newly written secrets are redacted immediately.
  expect(() => late.context.assertCurrent(magpieSelection)).not.toThrow();
  expect(late.context.viewRedactionLiterals()).toContain(
    "late-auth-key-000000",
  );
  // Before reload, catalog stays aligned with the absent-auth runtime and new selections require reload.
  expect(
    late.context
      .catalog()
      .entries.find((e) => e.provider === "fixture" && e.model === "m")
      ?.eligibility,
  ).toBe("auth-unavailable");
  expect(() => late.context.select(selector("fixture", "m"))).toThrow("stale");

  // Reload upgrades to authPath while preserving the unaffected retained selection.
  await late.context.reloadCatalog();
  expect(seam.createCalls.at(-1)?.authPath).toBe(late.auth);
  expect(seam.createCalls.at(-1)?.credentials).toBeUndefined();
  expect(late.context.observe()).toEqual([magpieSelection]);
  const fixtureSelection = late.context.select(selector("fixture", "m"));
  expect(await prepareApiKey(late, fixtureSelection)).toBe(
    "late-auth-key-000000",
  );
});
