/** Instance-local adapter for Pi's mutually replacing native/config registrations.
 * Extensions contribute implementations, never the owner's catalog or auth. */
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  Api,
  AssistantImages,
  createProvider,
  ImageApi,
  ImageModel,
  Model,
  Provider,
  ProviderImages,
} from "@earendil-works/pi-ai";
import type {
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { OwnerAuthPayload } from "./worker-model.ts";

type Image = ImageModel<ImageApi>;
type ImageGrant = {
  model: Image;
  resolve: (ticket: string) => Promise<OwnerAuthPayload>;
};

export interface EngineerProviders {
  protect(
    tool: ToolDefinition,
    reservation: (id: string) => string | undefined,
  ): ToolDefinition;
  preflight(): Promise<void>;
}

export function engineerProviders(
  runtime: ModelRuntime,
  chat: Model<Api>,
  provider: Provider,
  create: typeof createProvider,
  grant: ImageGrant | undefined,
  fail: (category: string) => void,
): EngineerProviders {
  Object.freeze(chat);
  const image = grant && Object.freeze(grant.model);
  const bound = (id: string) => id === chat.provider || id === image?.provider;
  const conflict = () => fail("provider-registration-conflict");
  const register = runtime.registerProvider.bind(runtime);
  const native = runtime.registerNativeProvider.bind(runtime);
  const unregister = runtime.unregisterProvider.bind(runtime);
  let generate: ProviderImages["generateImages"] | undefined;
  const builtin = image && runtime.getProvider(image.provider);
  if (image && builtin?.imageApis?.includes(image.api))
    generate = builtin.generateImages?.bind(builtin);

  // Pi flushes factory registrations in bindCore and accepts later registrations
  // (including session_start) through the same public methods. Never give a
  // config overlay the chance to evict a pinned native provider, even briefly.
  runtime.registerProvider = (id, config) => {
    if (!bound(id)) return register(id, config);
    if (
      Object.entries(config).some(
        ([key, value]) =>
          value !== undefined && key !== "images" && key !== "name",
      )
    )
      return conflict();
    if (
      !image ||
      id !== image.provider ||
      !config.images ||
      !Object.hasOwn(config.images, image.api)
    )
      return;
    const next = config.images[image.api]?.generateImages;
    if (typeof next !== "function" || (generate && next !== generate))
      return conflict();
    generate = next;
  };
  runtime.registerNativeProvider = (entry) =>
    bound(entry.id) ? conflict() : native(entry);
  runtime.unregisterProvider = (id) =>
    bound(id) ? conflict() : unregister(id);
  for (const id of new Set([
    chat.provider,
    ...(image ? [image.provider] : []),
  ])) {
    const prior = runtime.getRegisteredProviderConfig(id);
    if (prior) runtime.registerProvider(id, prior);
    if (runtime.getRegisteredNativeProvider(id)) conflict();
  }

  const scope = new AsyncLocalStorage<{
    ticket: string;
    phase: "reserved" | "auth" | "spent";
  }>();
  const denied = "auxiliary-model-not-authorized";
  const unavailable = "auxiliary-model-unavailable";
  const error = (model: Image, errorMessage: string): AssistantImages => ({
    api: model.api,
    provider: model.provider,
    model: model.id,
    output: [],
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  });
  const exact = (model: Image) =>
    image &&
    model.type === "image" &&
    model.provider === image.provider &&
    model.id === image.id &&
    model.api === image.api &&
    model.baseUrl === image.baseUrl;
  // The provider-level resolver has no model argument. Route the *image*
  // request separately even when both operations share one provider ID.
  const resolveImage = async () => {
    const operation = scope.getStore();
    if (!grant || operation?.phase !== "auth") return;
    const current = await grant.resolve(operation.ticket);
    return {
      auth: {
        apiKey: current.apiKey,
        headers: current.headers,
        baseUrl: current.baseUrl,
      },
      env: current.env,
    };
  };
  const auth = runtime.getAuth.bind(runtime);
  runtime.getAuth = async (target, options) => {
    if (typeof target === "string")
      return target === chat.provider ? auth(target, options) : undefined;
    if (target.type === "image")
      return exact(target) ? resolveImage() : undefined;
    if (
      target.type === "classifier" ||
      target.id !== chat.id ||
      target.provider !== chat.provider ||
      target.api !== chat.api ||
      target.baseUrl !== chat.baseUrl
    )
      return;
    return auth(chat, options);
  };
  const dispatch: ProviderImages["generateImages"] = async (
    selected,
    context,
    options,
  ) => {
    const operation = scope.getStore();
    if (
      !image ||
      !generate ||
      operation?.phase !== "auth" ||
      selected.id !== image.id ||
      selected.provider !== image.provider ||
      selected.api !== image.api
    )
      return error(selected, denied);
    operation.phase = "spent";
    return generate(selected, context, options);
  };
  if (image && image.provider !== chat.provider) {
    native(
      create({
        id: image.provider,
        models: [image],
        images: { [image.api]: { generateImages: dispatch } },
        auth: {
          apiKey: {
            name: "Owner image grant",
            // Catalog checks are side-effect free. Only generateImages resolves
            // request credentials, not catalog enumeration or plain provider reads.
            check: async () => (generate ? { type: "api_key" } : undefined),
            resolve: resolveImage,
          },
        },
      }),
    );
  }
  const same = image && image.provider === chat.provider;
  const catalog = Object.freeze(same ? [chat, image] : [chat]);
  native({
    ...provider,
    getAllModels: () => catalog,
    imageApis: same ? [image.api] : [],
    generateImages: same ? dispatch : undefined,
  });
  const models = runtime.getModelsOfType.bind(runtime);
  const find = runtime.getModelOfType.bind(runtime);
  runtime.getModelsOfType = (type, id) =>
    type !== "image"
      ? models(type, id)
      : image && (!id || id === image.provider)
        ? models(type, image.provider)
        : [];
  runtime.getModelOfType = (type, id, key) =>
    type !== "image" || (id === image?.provider && key === image.id)
      ? find(type, id, key)
      : undefined;
  const available = runtime.getAvailableOfType.bind(runtime);
  runtime.getAvailableOfType = (type, id, options) => {
    if (type !== "image") return available(type, id, options);
    if (!image || !generate || (id && id !== image.provider)) {
      if (scope.getStore()?.phase === "reserved")
        return Promise.reject(new Error(denied));
      return Promise.resolve([]);
    }
    return available(type, image.provider, options);
  };
  const request = runtime.generateImages.bind(runtime);
  runtime.generateImages = async (model, context, options) => {
    const permit = scope.getStore();
    if (permit?.phase !== "reserved" || !image || !exact(model))
      return error(model, denied);
    permit.phase = "auth";
    if (!generate) return error(image, unavailable);
    // Never use a caller's endpoint, credentials, fetch or header transform.
    const result = await request(image, context, {
      signal: options?.signal,
      size: options?.size,
      aspectRatio: options?.aspectRatio,
      sessionId: options?.sessionId,
      metadata: options?.metadata,
      maxRetries: 0,
    });
    permit.phase = "spent";
    return result.stopReason === "stop"
      ? result
      : { ...error(image, unavailable), stopReason: result.stopReason };
  };
  return {
    // Pi invokes execute only after GenerationClaims has obtained the owner's
    // durable ticket. Concurrent calls must not borrow one another's ticket.
    protect(tool, reservation) {
      if (!tool.name.startsWith("generate_once_")) return tool;
      return {
        ...tool,
        execute: (...args) => {
          const ticket = reservation(args[0]);
          if (!ticket) throw new Error(denied);
          return scope.run({ ticket, phase: "reserved" }, async () => {
            try {
              return await tool.execute(...args);
            } finally {
              scope.getStore()!.phase = "spent";
            }
          });
        },
      };
    },
    async preflight() {
      const registered = runtime.getModel(chat.provider, chat.id);
      if (!registered) return fail("model-not-registered");
      if (
        registered.api !== chat.api ||
        registered.baseUrl !== chat.baseUrl ||
        runtime.getRegisteredNativeProvider(chat.provider)?.auth !==
          provider.auth
      )
        return conflict();
      if (
        image &&
        (!generate ||
          !runtime.getModelOfType("image", image.provider, image.id))
      )
        return fail(unavailable);
      try {
        if (
          !runtime.hasConfiguredAuth(chat.provider) &&
          !(await runtime.checkAuth(chat.provider))
        )
          fail("model-auth-unavailable");
      } catch {
        fail("model-auth-unavailable");
      }
    },
  };
}
