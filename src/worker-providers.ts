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
import { sanitizeText } from "./worker-redaction.ts";

export const IMAGE_REQUEST_TIMEOUT_MS = 600_000;
export const IMAGE_TRANSIENT_MAX_RETRIES = 2;
const IMAGE_RETRY_BACKOFF_MS = [2_000, 5_000] as const;
const IMAGE_FAST_NETWORK_RETRY_WINDOW_MS = 30_000;

export function sanitizeImageErrorMessage(
  raw: string | undefined,
  secrets: readonly string[] = [],
): string {
  if (!raw?.trim()) return "";
  let text = sanitizeText(raw, secrets);
  text = text.replace(
    /\bhttps?:\/\/[^\s"'<>]+/gi,
    (url) => url.split(/[?#]/, 1)[0] ?? "[redacted-url]",
  );
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

export function isRetryableImageError(
  raw: string | undefined,
  elapsedMs: number,
): boolean {
  if (!raw) return false;
  if (
    /\b(?:429|502|503|504|529)\b/i.test(raw) ||
    /\b(?:rate[- ]?limit|too many requests|service unavailable|bad gateway|gateway timeout|overloaded)\b/i.test(
      raw,
    )
  )
    return true;
  if (
    /\b(?:UND_ERR_CONNECT_TIMEOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/i.test(
      raw,
    )
  )
    return true;
  if (
    elapsedMs < IMAGE_FAST_NETWORK_RETRY_WINDOW_MS &&
    /\b(?:fetch failed|ECONNRESET|socket hang up|ETIMEDOUT|UND_ERR_SOCKET)\b/i.test(
      raw,
    )
  )
    return true;
  return false;
}

function sleepWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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
  options?: {
    secrets?: () => readonly string[];
    retryBackoffMs?: readonly number[];
  },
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

  type ResolvedImageAuth = {
    auth: {
      apiKey?: OwnerAuthPayload["apiKey"];
      headers?: OwnerAuthPayload["headers"];
      baseUrl?: OwnerAuthPayload["baseUrl"];
    };
    env?: OwnerAuthPayload["env"];
  };
  const scope = new AsyncLocalStorage<{
    ticket: string;
    phase: "reserved" | "auth" | "spent";
    resolvedAuth?: Promise<ResolvedImageAuth>;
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
  // Cache within this single generate_once_ scope so bounded transient retries
  // reuse the single owner ticket without re-consuming it.
  const resolveImage = async () => {
    const operation = scope.getStore();
    if (!grant || operation?.phase !== "auth") return;
    if (!operation.resolvedAuth) {
      operation.resolvedAuth = grant
        .resolve(operation.ticket)
        .then((current) => ({
          auth: {
            apiKey: current.apiKey,
            headers: current.headers,
            baseUrl: current.baseUrl,
          },
          env: current.env,
        }));
    }
    return operation.resolvedAuth;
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
  const retryBackoff = options?.retryBackoffMs ?? IMAGE_RETRY_BACKOFF_MS;
  runtime.generateImages = async (model, context, reqOptions) => {
    const permit = scope.getStore();
    if (permit?.phase !== "reserved" || !image || !exact(model))
      return error(model, denied);
    if (!generate) {
      permit.phase = "spent";
      return error(image, unavailable);
    }
    const timeoutMs =
      typeof reqOptions?.timeoutMs === "number" &&
      Number.isFinite(reqOptions.timeoutMs) &&
      reqOptions.timeoutMs > IMAGE_REQUEST_TIMEOUT_MS
        ? reqOptions.timeoutMs
        : IMAGE_REQUEST_TIMEOUT_MS;
    let lastResult: AssistantImages | undefined;
    try {
      for (let attempt = 0; attempt <= IMAGE_TRANSIENT_MAX_RETRIES; attempt++) {
        permit.phase = "auth";
        const startedAt = Date.now();
        // Never use a caller's endpoint, credentials, fetch or header transform.
        const result = await request(image, context, {
          signal: reqOptions?.signal,
          size: reqOptions?.size,
          aspectRatio: reqOptions?.aspectRatio,
          sessionId: reqOptions?.sessionId,
          metadata: reqOptions?.metadata,
          timeoutMs,
          maxRetries: 0,
        });
        lastResult = result;
        if (result.stopReason === "stop") {
          permit.phase = "spent";
          return result;
        }
        const elapsedMs = Date.now() - startedAt;
        if (
          attempt >= IMAGE_TRANSIENT_MAX_RETRIES ||
          result.stopReason !== "error" ||
          reqOptions?.signal?.aborted ||
          !isRetryableImageError(result.errorMessage, elapsedMs)
        )
          break;
        const delayMs =
          retryBackoff[attempt] ?? retryBackoff[retryBackoff.length - 1] ?? 0;
        if (!(await sleepWithSignal(delayMs, reqOptions?.signal))) break;
      }
    } finally {
      permit.phase = "spent";
    }
    const detail = sanitizeImageErrorMessage(
      lastResult?.errorMessage,
      options?.secrets?.() ?? [],
    );
    return {
      ...error(image, detail ? `${unavailable}: ${detail}` : unavailable),
      stopReason: lastResult?.stopReason ?? "error",
    };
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
