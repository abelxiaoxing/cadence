import {
  createProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import * as api from "@earendil-works/pi-ai/api/openai-responses";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { engineerProviders } from "../src/worker-providers.ts";

const chat = {
  provider: "codex",
  id: "gpt-6.3-astra",
  name: "Offline chat",
  api: "openai-responses",
  baseUrl: "https://chat.invalid/v1",
  input: ["text", "image"],
  contextWindow: 32000,
  maxTokens: 1024,
  reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const image = {
  provider: chat.provider,
  type: "image",
  id: "gpt-image-2.6-sunburst",
  name: "Offline image",
  api: "openai-images",
  baseUrl: "https://image.invalid/v1",
  input: ["text"],
  output: ["image"],
  cost: chat.cost,
};
const context = { input: [{ type: "text", text: "offline" }] };
async function isolated() {
  return ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
}
function native(authenticated = true) {
  return createProvider({
    id: chat.provider,
    models: [chat],
    api,
    auth: {
      apiKey: {
        name: "Owner",
        resolve: async () =>
          authenticated ? { auth: { apiKey: "fixture-chat" } } : undefined,
      },
    },
  });
}

it.each(["before", "after", "separate"])(
  "Pi registry pins chat and routes a protected image exactly once (%s)",
  async (order) => {
    const runtime = await isolated();
    const registry = new ModelRegistry(runtime);
    const model = {
      ...image,
      provider: order === "separate" ? "paint" : chat.provider,
    };
    const generateImages = vi.fn(async () => ({
      ...model,
      model: model.id,
      stopReason: "stop",
      timestamp: 0,
      output: [{ type: "image", data: "Zml4dHVyZQ==", mimeType: "image/png" }],
    }));
    const register = () =>
      registry.registerProvider(model.provider, {
        images: { [image.api]: { generateImages } },
      });
    if (order === "before") register();
    const fail = vi.fn();
    const resolve = vi.fn(async () => ({
      ok: true,
      apiKey: "fixture-image",
      headers: { "x-test": "only-image" },
    }));
    const binding = engineerProviders(
      runtime,
      chat,
      native(),
      createProvider,
      { model, resolve },
      fail,
    );
    if (order !== "before") register();
    registry.registerProvider("unrelated", {
      images: {
        [image.api]: {
          generateImages: () => {
            throw Error("wrong provider");
          },
        },
      },
    });
    try {
      await binding.preflight();
      expect(fail).not.toHaveBeenCalled();
      expect(registry.find(chat.provider, chat.id)).toEqual(chat);
      expect((await runtime.getAuth(chat)).auth.apiKey).toBe("fixture-chat");
      expect(
        await registry.getAvailableOfType("image", model.provider),
      ).toEqual([model]);
      expect(await registry.getAvailableOfType("image", "unrelated")).toEqual(
        [],
      );
      expect(await runtime.getAuth(model)).toBeUndefined();
      expect((await registry.generateImages(model, context)).errorMessage).toBe(
        "auxiliary-model-not-authorized",
      );
      const tool = binding.protect(
        {
          name: "generate_once_render",
          async execute() {
            for (const change of [
              { id: "other" },
              { provider: "unrelated" },
              { api: "other" },
              { baseUrl: "https://wrong.invalid" },
            ]) {
              expect(
                (
                  await registry.generateImages(
                    { ...model, ...change },
                    context,
                  )
                ).errorMessage,
              ).toBe("auxiliary-model-not-authorized");
            }
            expect(resolve).not.toHaveBeenCalled();
            const response = await registry.generateImages(model, context, {
              maxRetries: 7,
              apiKey: "injected",
              headers: { "x-test": "injected" },
              fetch: () => {
                throw Error("unexpected fetch");
              },
            });
            expect(
              (await registry.generateImages(model, context)).errorMessage,
            ).toBe("auxiliary-model-not-authorized");
            return response;
          },
        },
        (id) => (id === "reserved" ? "a".repeat(32) : undefined),
      );
      expect(() => tool.execute("unreserved")).toThrow(
        "auxiliary-model-not-authorized",
      );
      expect((await tool.execute("reserved")).output[0].data).toBe(
        "Zml4dHVyZQ==",
      );
      expect(generateImages).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledWith("a".repeat(32));
      expect(generateImages.mock.calls[0][2]).toMatchObject({
        apiKey: "fixture-image",
        headers: { "x-test": "only-image" },
        maxRetries: 0,
      });
      expect(generateImages.mock.calls[0][2].fetch).toBeUndefined();
      expect((await runtime.getAuth(chat)).auth).toEqual({
        apiKey: "fixture-chat",
      });
      expect(registry.findOfType("image", model.provider, model.id)).toEqual(
        model,
      );
      expect(fail).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  },
);

it("without a grant the same extension cannot erase chat or activate images; a plain Pi instance retains Pi semantics", async () => {
  const runtime = await isolated();
  const ordinary = await isolated();
  const fail = vi.fn();
  const generateImages = vi.fn();
  try {
    const binding = engineerProviders(
      runtime,
      chat,
      native(),
      createProvider,
      undefined,
      fail,
    );
    ordinary.registerNativeProvider(native());
    await binding.preflight();
    expect(await runtime.checkAuth(chat.provider)).toBeTruthy();
    for (const pi of [runtime, ordinary])
      pi.registerProvider(chat.provider, {
        images: { [image.api]: { generateImages } },
      });
    await binding.preflight();
    expect(await runtime.checkAuth(chat.provider)).toBeTruthy();
    expect(ordinary.getRegisteredNativeProvider(chat.provider)).toBeUndefined();
    expect(await runtime.getAvailableOfType("image")).toEqual([]);
    expect((await runtime.generateImages(image, context)).errorMessage).toBe(
      "auxiliary-model-not-authorized",
    );
    expect(generateImages).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    runtime.registerProvider(chat.provider, { apiKey: "private-fault-canary" });
    runtime.registerNativeProvider(native());
    runtime.unregisterProvider(chat.provider);
    expect(fail.mock.calls).toEqual(
      Array(3).fill(["provider-registration-conflict"]),
    );
    expect((await runtime.getAuth(chat)).auth.apiKey).toBe("fixture-chat");
  } finally {
    await Promise.all([runtime.dispose(), ordinary.dispose()]);
  }
});

it("preflight differentiates missing implementation, model, duplicate registration and failed authentication without dispatch", async () => {
  const runtime = await isolated();
  const fail = vi.fn();
  const resolve = vi.fn();
  try {
    const binding = engineerProviders(
      runtime,
      chat,
      native(false),
      createProvider,
      { model: { ...image }, resolve },
      fail,
    );
    await binding.preflight();
    runtime.registerProvider(chat.provider, {
      images: { [image.api]: { generateImages: vi.fn() } },
    });
    await binding.preflight();
    runtime.registerProvider(chat.provider, {
      images: { [image.api]: { generateImages: vi.fn() } },
    });
    vi.spyOn(runtime, "getModel").mockReturnValueOnce(undefined);
    await binding.preflight();
    expect(fail.mock.calls.flat()).toEqual([
      "auxiliary-model-unavailable",
      "model-auth-unavailable",
      "provider-registration-conflict",
      "model-not-registered",
    ]);
    expect(resolve).not.toHaveBeenCalled();
  } finally {
    await runtime.dispose();
  }
});
