/** Shared readonly model projection and validation. No session, owner or auth call. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ContractError,
  decodeModelCandidate,
  decodeModelSelector,
  LIMITS,
  type ModelCandidate,
  type ModelSelection,
  type ModelSelector,
  modelApis,
  thinkingLevels,
} from "../service-contract.ts";
import { diagnosticText } from "../verification-diagnostics.ts";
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
  if (
    credential?.type === "api_key"
      ? !credential.key
      : !credential && !current.providers[input.provider]?.apiKey
  )
    throw new ContractError("auth-unavailable");
  const selected = {
    model,
    sourceIdentity: sourceIdentity(current, input.provider),
    credentialIdentity: stablePrivate(credential ?? null),
    env: selectedEnvironment(current, input.provider, input.model, launch),
  };
  // exactEnvironment only needs the provider, not an allocated source ID.
  exactEnvironment(launch, { ...selected, selection: input }, current);
  return selected;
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
  const providers = [
    ...new Set([
      ...Object.keys(current.credentials),
      ...Object.keys(current.providers),
    ]),
  ].sort();
  // Check counts before projecting/cloning any model list. No partial roster.
  let count = 0;
  for (const provider of providers) {
    if (
      runtime.getRegisteredNativeProvider(provider) ||
      runtime.getRegisteredProviderConfig(provider)
    )
      throw new ContractError("unsupported-context");
    count += runtime.getModels(provider).length;
    if (count > LIMITS.maxPageEntries)
      return { status: "capacity", entries: [], withheld: 0 };
  }
  const isPublicId = publicIdentifierChecker(literals);
  const entries: ModelCandidate[] = [];
  let withheld = 0;
  for (const provider of providers) {
    const models = runtime.getModels(provider);
    if (entries.length + withheld + models.length > LIMITS.maxPageEntries)
      throw new ContractError("capacity");
    const providerSafe = isPublicId(provider);
    for (const model of models) {
      if (model.provider !== provider)
        throw new ContractError("unsupported-context");
      // An ID that would reveal a credential literal (e.g. a remote provider
      // whose apiKey equals its provider ID) withholds only that entry.
      if (!providerSafe || !isPublicId(model.id)) {
        withheld++;
        continue;
      }
      const api = modelApis.find((api) => api === model.api) ?? null;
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
          eligibility,
        }),
      );
    }
  }
  return { status: "complete", entries, withheld };
}
