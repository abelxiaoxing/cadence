/** Shared readonly model projection and validation. No session, owner or auth call. */
import type { Api, ImageApi, ImageModel, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ContractError,
  decodeModelApi,
  decodeModelCandidate,
  decodeModelSelector,
  LIMITS,
  type ModelAuthSource,
  type ModelCandidate,
  type ModelSelection,
  type ModelSelector,
  thinkingLevels,
} from "../service-contract.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
import type { ImageModelSelector } from "../worker-public.ts";
import { sanitizeText, TextSanitizer } from "../worker-redaction.ts";
import {
  environment,
  type LaunchEnvironment,
  type PiSnapshot,
  selectedEnvironment,
  sourceIdentity,
  stablePrivate,
} from "./model-config.ts";
export type CatalogModels = Pick<
  ModelRuntime,
  | "getError"
  | "getRegisteredNativeProvider"
  | "getRegisteredProviderConfig"
  | "getModels"
  | "getModel"
  | "getProvider"
> &
  Partial<
    Pick<
      ModelRuntime,
      "getAvailableSnapshot" | "hasConfiguredAuth" | "getProviderAuthStatus"
    >
  >;
export type ModelThinking = (model: Model<Api>) => readonly string[];
export type PublicIdentifierCheck = (value: string) => boolean;
const UNSAFE_IDENTIFIER = /[\p{Cc}\p{Cf}\p{Cs}]/u;
const HEURISTIC_IDENTIFIER =
  /(?:Bearer\s+|(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret|token|authorization)\s*[:=]\s*|https?:\/\/)/i;
/** Pre-validated identifier checker for a batch of models sharing one secret
 * literal set: validates secret bounds once instead of per-model O(M*S). */
export function publicIdentifierChecker(
  literals: readonly string[],
): PublicIdentifierCheck {
  // Enforce the exact TextSanitizer secret validation and byte ceiling once.
  new TextSanitizer([...literals]);
  const prepared = [...new Set(literals)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return (value: string) => {
    if (UNSAFE_IDENTIFIER.test(value)) return false;
    if (
      Buffer.byteLength(value) <= 512 &&
      !HEURISTIC_IDENTIFIER.test(value) &&
      !prepared.some((secret) => value.includes(secret))
    )
      return true;
    return (
      diagnosticText(value, 512, prepared) === value &&
      sanitizeText(value, prepared) === value
    );
  };
}
export function publicModelIdentifier(
  value: string,
  literals: readonly string[],
): boolean {
  return (
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) &&
    diagnosticText(value, 512, literals) === value &&
    sanitizeText(value, literals) === value
  );
}
export function exactEnvironment(
  launch: LaunchEnvironment,
  selected: {
    selection: Pick<ModelSelection, "provider">;
    env: Record<string, string>;
  },
  snapshot: PiSnapshot,
): void {
  const scoped = snapshot.credentials[selected.selection.provider]?.env;
  const local = scoped === undefined ? {} : environment(scoped);
  // Auth configuration may resolve templates through process.env. Bind the
  // selected launch facts independently of getAuth overrides, without
  // mutating process.env. Empty/missing values never fall through to ambient.
  for (const [name, value] of Object.entries(selected.env)) {
    // A credential-provided value that exactly matches the recorded value
    // (including "") is authoritative; never re-validate it against process.env.
    if (Object.hasOwn(local, name) && local[name] === value) continue;
    const d = Object.getOwnPropertyDescriptor(process.env, name);
    if (!d || !("value" in d) || d.value !== value || launch[name] !== value)
      throw new ContractError("stale");
  }
}

function runtimeHasConfiguredAuth(
  runtime: CatalogModels,
  providerId: string,
): boolean {
  try {
    if (runtime.hasConfiguredAuth?.(providerId)) return true;
    const status = runtime.getProviderAuthStatus?.(providerId);
    if (status?.configured) return true;
  } catch {
    /* Optional on minimal mocks. */
  }
  return false;
}

function inferAuthSource(
  runtime: CatalogModels,
  current: PiSnapshot,
  providerId: string,
): ModelAuthSource | undefined {
  const credential = current.credentials[providerId];
  if (credential?.type === "oauth") return "oauth";
  if (credential?.type === "api_key") return "api_key";
  if (current.providers[providerId]?.apiKey) return "config";
  try {
    const status = runtime.getProviderAuthStatus?.(providerId);
    if (status?.configured) {
      if (status.source === "environment") return "environment";
      if (status.source === "stored") return "api_key";
      return "config";
    }
  } catch {
    /* Optional on minimal mocks. */
  }
  if (runtimeHasConfiguredAuth(runtime, providerId)) return "environment";
  return undefined;
}

export function validateCatalogModel(
  runtime: CatalogModels,
  thinking: ModelThinking,
  input: ModelSelector,
  current: PiSnapshot,
  launch: LaunchEnvironment,
  literals: readonly string[],
  checkIdentifier?: PublicIdentifierCheck,
) {
  if (!runtime || !thinking) throw new ContractError("unavailable");
  if (
    runtime.getError() ||
    runtime.getRegisteredNativeProvider(input.provider) ||
    runtime.getRegisteredProviderConfig(input.provider)
  )
    throw new ContractError("unsupported-context");
  const model = runtime.getModel(input.provider, input.model);
  if (
    !model ||
    model.api !== input.api ||
    model.provider !== input.provider ||
    model.id !== input.model ||
    !thinking(model).includes(input.thinking)
  )
    throw new ContractError("unsupported-context");
  return validateSource(
    runtime,
    model,
    input,
    current,
    launch,
    literals,
    checkIdentifier,
  );
}

/** An exact, private lookup. Never add image models to the chat catalog or
 * require an images transport in the owner: trusted extensions live in Pi's worker. */
export function validateImageModel(
  runtime: ModelRuntime,
  input: ImageModelSelector,
  current: PiSnapshot,
  launch: LaunchEnvironment,
  literals: readonly string[],
) {
  if (
    runtime.getError() ||
    runtime.getRegisteredNativeProvider(input.provider) ||
    runtime.getRegisteredProviderConfig(input.provider)
  )
    throw new ContractError("unsupported-context");
  const model = runtime.getModelOfType("image", input.provider, input.model);
  if (
    model?.type !== "image" ||
    model.api !== input.api ||
    model.provider !== input.provider ||
    model.id !== input.model ||
    !model.output.includes("image") ||
    !publicModelIdentifier(model.api, literals)
  )
    throw new ContractError("unsupported-context");
  return validateSource(runtime, model, input, current, launch, literals);
}

function validateSource<M extends Model<Api> | ImageModel<ImageApi>>(
  runtime: CatalogModels,
  model: M,
  input: Pick<ModelSelector, "provider" | "model">,
  current: PiSnapshot,
  launch: LaunchEnvironment,
  literals: readonly string[],
  checkIdentifier?: PublicIdentifierCheck,
) {
  const safeId = checkIdentifier
    ? checkIdentifier(input.provider) && checkIdentifier(input.model)
    : publicModelIdentifier(input.provider, literals) &&
      publicModelIdentifier(input.model, literals);
  if (!safeId) throw new ContractError("unsupported-context");
  const credential = current.credentials[input.provider];
  const provider = runtime.getProvider(input.provider);
  if (
    credential?.type === "oauth"
      ? !provider?.auth.oauth
      : !provider?.auth.apiKey
  )
    throw new ContractError("unsupported-context");
  const ambientConfigured = runtimeHasConfiguredAuth(runtime, input.provider);
  if (
    credential?.type === "api_key"
      ? !credential.key && !ambientConfigured
      : !credential &&
        !current.providers[input.provider]?.apiKey &&
        !ambientConfigured
  )
    throw new ContractError("auth-unavailable");
  const selected = {
    model,
    sourceIdentity: sourceIdentity(current, input.provider),
    credentialIdentity: stablePrivate(credential ?? null),
    env: selectedEnvironment(
      current,
      input.provider,
      input.model,
      launch,
      model.type,
    ),
  };
  // exactEnvironment only needs the provider, not an allocated source ID.
  exactEnvironment(launch, { ...selected, selection: input }, current);
  return selected;
}

function safeModelApi(value: unknown): string | null {
  try {
    return decodeModelApi(value);
  } catch {
    return null;
  }
}

const THINKING_SUFFIX_SET = new Set<string>(thinkingLevels);

function stripThinkingSuffix(pattern: string): string {
  const colon = pattern.lastIndexOf(":");
  if (colon <= 0) return pattern;
  const suffix = pattern.slice(colon + 1).toLowerCase();
  return THINKING_SUFFIX_SET.has(suffix) ? pattern.slice(0, colon) : pattern;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
    "i",
  );
}

/** Match Pi CLI's `enabledModels` (`/scoped-models`) patterns: exact
 * `provider/model` (with optional `:thinking`), bare `model`, or glob (`*`/`?`). */
function buildScopedMatcher(
  patterns: readonly string[] | undefined,
): ((provider: string, modelId: string) => boolean) | null {
  if (!patterns?.length) return null;
  const exactFull = new Set<string>();
  const exactModel = new Set<string>();
  const globs: RegExp[] = [];
  for (const raw of patterns) {
    const cleaned = stripThinkingSuffix(raw.trim());
    if (!cleaned) continue;
    if (cleaned.includes("*") || cleaned.includes("?")) {
      globs.push(globToRegExp(cleaned));
    } else if (cleaned.includes("/")) {
      exactFull.add(cleaned.toLowerCase());
    } else {
      exactModel.add(cleaned.toLowerCase());
    }
  }
  if (!exactFull.size && !exactModel.size && !globs.length) return null;
  return (provider: string, modelId: string) => {
    const full = `${provider}/${modelId}`;
    const fullLower = full.toLowerCase();
    const idLower = modelId.toLowerCase();
    if (exactFull.has(fullLower) || exactModel.has(idLower)) return true;
    return globs.some((re) => re.test(full) || re.test(modelId));
  };
}

export function projectModelCatalog(
  runtime: CatalogModels,
  supportedThinking: ModelThinking,
  current: PiSnapshot,
  literals: readonly string[],
  validate: (input: ModelSelector, current: PiSnapshot) => unknown,
): {
  status: "complete" | "capacity";
  entries: ModelCandidate[];
  withheld: number;
} {
  const availableSnapshot = runtime.getAvailableSnapshot?.() ?? [];
  const availableByProvider = new Map<string, readonly Model<Api>[]>();
  for (const model of availableSnapshot) {
    let bucket = availableByProvider.get(model.provider);
    if (!bucket) {
      bucket = [];
      availableByProvider.set(model.provider, bucket);
    }
    (bucket as Model<Api>[]).push(model);
  }
  const providers = [
    ...new Set([
      ...Object.keys(current.credentials),
      ...Object.keys(current.providers),
      ...availableByProvider.keys(),
    ]),
  ].sort();

  const modelsForProvider = (providerId: string): readonly Model<Api>[] => {
    const provider = runtime.getProvider(providerId);
    const raw = runtime.getModels(providerId);
    const credential = current.credentials[providerId];
    const filtered = provider?.filterModels
      ? provider.filterModels(raw, credential)
      : raw;
    const seen = new Set<string>();
    const unique: Model<Api>[] = [];
    for (const model of filtered) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      unique.push(model);
    }
    return unique;
  };

  // Check counts before projecting/cloning any model list. No partial roster.
  let count = 0;
  const providerModels = new Map<string, readonly Model<Api>[]>();
  for (const provider of providers) {
    if (
      runtime.getRegisteredNativeProvider(provider) ||
      runtime.getRegisteredProviderConfig(provider)
    )
      throw new ContractError("unsupported-context");
    const list = modelsForProvider(provider);
    providerModels.set(provider, list);
    count += list.length;
    if (count > LIMITS.maxCatalogEntries)
      return { status: "capacity", entries: [], withheld: 0 };
  }
  const isPublicId = publicIdentifierChecker(literals);
  const isScoped = buildScopedMatcher(current.enabledModels);
  const entries: ModelCandidate[] = [];
  let withheld = 0;
  for (const provider of providers) {
    const models = providerModels.get(provider) ?? [];
    if (entries.length + withheld + models.length > LIMITS.maxCatalogEntries)
      throw new ContractError("capacity");
    const providerSafe = isPublicId(provider);
    const authSource = inferAuthSource(runtime, current, provider);
    for (const model of models) {
      if (model.provider !== provider)
        throw new ContractError("unsupported-context");
      // An ID that would reveal a credential literal (e.g. a remote provider
      // whose apiKey equals its provider ID) withholds only that entry.
      if (!providerSafe || !isPublicId(model.id)) {
        withheld++;
        continue;
      }
      const api = safeModelApi(model.api);
      // The SDK may report levels outside the closed vocabulary; project only
      // known ones so decodeModelCandidate cannot refuse the whole catalog.
      const levels = supportedThinking(model).filter((level) =>
        thinkingLevels.some((t) => t === level),
      );
      if (levels.length > 7) throw new ContractError("unsupported-context");
      let eligibility: ModelCandidate["eligibility"] = "candidate";
      const thinking = levels.map((level) => ({
        level,
        selectable: api !== null,
      }));
      const supported = thinking.find((t) => t.selectable);
      if (!api || !supported) eligibility = "unsupported";
      else {
        try {
          validate(
            decodeModelSelector({
              provider,
              model: model.id,
              api,
              thinking: supported.level,
            }),
            current,
          );
        } catch (error) {
          if (!(error instanceof ContractError)) throw error;
          if (error.code === "auth-unavailable")
            eligibility = "auth-unavailable";
          else if (error.code === "unsupported-context")
            eligibility = "unsupported";
          else throw error;
        }
      }
      const rawName = typeof model.name === "string" ? model.name.trim() : "";
      const safeName =
        rawName &&
        rawName !== model.id &&
        rawName.length <= 256 &&
        isPublicId(rawName)
          ? rawName
          : undefined;
      const rawLabel =
        typeof (model as { label?: unknown }).label === "string"
          ? ((model as { label?: string }).label ?? "").trim()
          : "";
      const safeLabel =
        rawLabel && rawLabel.length <= 128 && isPublicId(rawLabel)
          ? rawLabel
          : undefined;
      const rawRank = (model as { rank?: unknown }).rank;
      const safeRank =
        Number.isSafeInteger(rawRank) &&
        (rawRank as number) >= 0 &&
        (rawRank as number) <= 10000
          ? (rawRank as number)
          : undefined;
      entries.push(
        decodeModelCandidate({
          provider,
          model: model.id,
          api,
          thinking: thinking.map((t) => ({
            ...t,
            selectable: t.selectable && eligibility === "candidate",
          })),
          images: model.input.includes("image"),
          // A source may state none, or zero for an unknown window.
          ...(Number.isSafeInteger(model.contextWindow) &&
          model.contextWindow > 0
            ? { contextWindow: model.contextWindow }
            : {}),
          ...(safeName ? { name: safeName } : {}),
          ...(safeLabel ? { label: safeLabel } : {}),
          ...(safeRank !== undefined ? { rank: safeRank } : {}),
          ...(authSource && eligibility === "candidate" ? { authSource } : {}),
          ...(isScoped &&
          eligibility === "candidate" &&
          isScoped(provider, model.id)
            ? { scoped: true }
            : {}),
          eligibility,
        }),
      );
    }
  }
  return { status: "complete", entries, withheld };
}
