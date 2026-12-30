import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type {
  Api,
  AuthResult,
  CredentialStore,
  ImageApi,
  ImageModel,
  Model,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { networkKeys } from "../sdk-network.ts";
import {
  assertWorkerEnvelopeSize,
  ContractError,
  canonicalJson,
  decodeCommittedBatch,
  decodeId,
  decodeModelSelection,
  decodeModelSelector,
  decodeWorkerPublicRequest,
  LIMITS,
  type ModelCandidate,
  type ModelSdkInfo,
  type ModelSelection,
  type ModelSelector,
  type PublicError,
  publicError,
  type WorkerPublicRequest,
} from "../service-contract.ts";
import { decodeWorkerRuntime, type WorkerRuntime } from "../worker-model.ts";
import {
  decodeImageModelSelector,
  type ImageModelSelector,
} from "../worker-public.ts";
import { isLoopbackPlaceholderApiKey } from "../worker-redaction.ts";
import type { AuthNetwork } from "./auth-network.ts";
import {
  exactEnvironment,
  type PublicIdentifierCheck,
  projectModelCatalog,
  validateCatalogModel,
  validateImageModel,
} from "./model-catalog.ts";
import {
  captureEnvironment,
  clonePrivate,
  createReadOnlyModelsStore,
  data,
  environment,
  isHeuristicEnvSecret,
  type LaunchEnvironment,
  type PiSnapshot,
  type PiSource,
  PiSourceRefusal,
  piSource,
  readPiAuth,
  readPiSettings,
  readPiSnapshot,
  sameAuth,
  sameModels,
  sameModelsStore,
  sameSettings,
  sdkRefusal,
  selectedEnvironment,
  selectedModelHeaders,
  snapshotLiterals,
  sourceIdentity,
  stablePrivate,
} from "./model-config.ts";
import type { ServiceOwner } from "./owner.ts";
import { type LoadedPiSdk, loadPiSdk } from "./pi-sdk.ts";
import type {
  AuthAccountingPort,
  AuthPreparationIntent,
  AuthPreparationSettlement,
  PersistenceResult,
} from "./ports.ts";
import { readWorkerRuntime } from "./worker-settings.ts";

export interface ModelContextOptions {
  /** Explicit service-launch inputs, never browser or per-request overrides. */
  agentDir?: string;
  home: string;
  cwd: string;
  environment: LaunchEnvironment;
  owner: ServiceOwner;
  /** Optional fallback journal for callers that omit per-request `journal`. */
  accounting?: AuthAccountingPort;
  /** Real host-owned process route; absent adapters retain DIRECT-only refusal. */
  network?: AuthNetwork;
}
interface SourcePin {
  sourceIdentity: string;
  credential: { identity: string };
  env: Record<string, string>;
}
interface Selected extends SourcePin {
  selection: ModelSelection;
  model: Model<Api>;
}
interface SelectedImage extends SourcePin {
  selection: ImageModelSelector;
  model: ImageModel<ImageApi>;
  providerConfig: string;
}
/** Server-only material. It must never be passed to a history/client/logging port. */
export interface ServerModelEnvelope {
  runtime?: WorkerRuntime;
  request: WorkerPublicRequest;
  cwd: string;
  model: Model<Api>;
  imageModel?: ImageModel<ImageApi>;
  auth: {
    ok: true;
    apiKey?: string;
    headers?: Record<string, string | null>;
    baseUrl?: string;
    env?: Record<string, string>;
  };
}
/** Not a PreparedWorkerPort and not a launcher. W2 must supply its real encoder
 * and native spawn in one synchronous consumption, checking the ACTUAL string.
 * No accepting worker/fallback is wired by this module. JSON emits no secrets. */
export interface PreparedModelContext {
  /** Re-resolve the same pinned source at an SDK request boundary, including compaction. */
  refreshAuth(): Promise<ServerModelEnvelope["auth"]>;
  /** No worker-supplied selector. Only an authorized Engineer receives this capability. */
  refreshImageAuth?(): Promise<ServerModelEnvelope["auth"]>;
  consume<T>(
    encode: (material: ServerModelEnvelope) => string,
    use: (serialized: string) => T,
  ): T;
}
export interface ModelPreparationInput {
  /** Admission-owned preferences; later workers/refreshes never reload them. */
  runtime?: WorkerRuntime;
  request: WorkerPublicRequest;
  imageModel?: ImageModelSelector;
  operationId: string;
  epoch: string;
  signal: AbortSignal;
  /** Validated by the admitting conversation/workflow; never inferred from the owner default. */
  cwd?: string;
  current: () => boolean;
  /** Ordinary chat has its own durable turn, not a fabricated task admission.
   * These synchronous private writes must flush before returning, and fence on
   * uncertainty. They never receive resolved credentials. */
  journal?: {
    preparation(intent: AuthPreparationIntent): void;
    settlement(result: AuthPreparationSettlement): void;
  };
}
interface Tracked<T> {
  result: Promise<T>;
  /** This preparation's original SDK AND accounting completion; no auth material. */
  settled: Promise<void>;
}
export type TrackedModelPreparation = Tracked<ModelPreparation>;
type Refused = { status: "refused"; error: PublicError };
export type ModelPreparation =
  | { status: "prepared"; prepared: PreparedModelContext }
  | Refused;
type ImageRenewal =
  | { status: "renewed"; take(): ServerModelEnvelope["auth"] }
  | Refused;

const AUXILIARY_UNAVAILABLE = "auxiliary-model-unavailable";
class ImageUnavailable extends Error {
  constructor() {
    super(AUXILIARY_UNAVAILABLE);
  }
}

function imageProjection(model: ImageModel<ImageApi>): ImageModel<ImageApi> {
  // Deliberate allowlist: Pi resolves headers only on the private auth path.
  return {
    type: model.type,
    id: model.id,
    provider: model.provider,
    api: model.api,
    baseUrl: model.baseUrl,
    name: model.name,
    input: model.input,
    output: model.output,
    cost: model.cost,
    inputLimits: model.inputLimits,
  };
}

function committed(result: PersistenceResult): void {
  if (result.status !== "committed")
    throw new ContractError("recording-exhausted");
  decodeCommittedBatch(result.batch);
}
function refusal(
  error: unknown,
  effect: PublicError["effect"] = "none",
): Refused {
  return {
    status: "refused",
    error: publicError(
      error instanceof ContractError ? error.code : "auth-unavailable",
      effect,
      error instanceof ImageUnavailable ? AUXILIARY_UNAVAILABLE : undefined,
    ),
  };
}
/** Isolated adapters without the host's real route retain DIRECT-only behavior. */
function directAuthRoute(
  launch: LaunchEnvironment,
  scoped: Record<string, string>,
): void {
  for (const name of networkKeys) {
    if (
      Object.hasOwn(launch, name) ||
      Object.hasOwn(scoped, name) ||
      Object.getOwnPropertyDescriptor(process.env, name) !== undefined
    )
      throw new ContractError("unsupported-context");
  }
}
const CLOUD_CHAIN_APIS = new Set(["bedrock-converse-stream", "google-vertex"]);
function authProjection(
  value: AuthResult | undefined,
  modelApi?: string,
): ServerModelEnvelope["auth"] {
  if (!value) throw new ContractError("auth-unavailable");
  const snapshot = data(clonePrivate(value));
  if (
    Object.keys(snapshot).some(
      (key) => !["auth", "env", "source"].includes(key),
    )
  )
    throw new ContractError("unsupported-context");
  const auth = data(snapshot.auth);
  if (
    Object.keys(auth).some(
      (key) => !["apiKey", "headers", "baseUrl"].includes(key),
    )
  )
    throw new ContractError("unsupported-context");
  for (const key of ["apiKey", "baseUrl"])
    if (
      auth[key] !== undefined &&
      (typeof auth[key] !== "string" || !auth[key] || auth[key].includes("\0"))
    )
      throw new ContractError("auth-unavailable");
  const headers: Record<string, string | null> = Object.create(null);
  if (auth.headers !== undefined) {
    for (const [name, entry] of Object.entries(data(auth.headers))) {
      if (
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) ||
        (entry !== null &&
          (typeof entry !== "string" || /[\r\n\0]/.test(entry)))
      )
        throw new ContractError("auth-unavailable");
      headers[name] = entry;
    }
  }
  const hasTokenOrHeader =
    !!auth.apiKey ||
    Object.values(headers).some((v) => typeof v === "string" && v);
  if (!hasTokenOrHeader && !(modelApi && CLOUD_CHAIN_APIS.has(modelApi)))
    throw new ContractError("auth-unavailable");
  return {
    ok: true,
    ...(auth.apiKey === undefined ? {} : { apiKey: auth.apiKey as string }),
    ...(auth.baseUrl === undefined ? {} : { baseUrl: auth.baseUrl as string }),
    ...(auth.headers === undefined ? {} : { headers }),
    ...(snapshot.env === undefined ? {} : { env: environment(snapshot.env) }),
  };
}

/** One explicit owner-selected runtime, no inference/session/resources. Passive
 * observe() only projects previously selected secret-free IDs, never touches SDK
 * storage, refresh, probes or files. All raw identities remain private RAM. */
const canonicalSelection = (v: ModelSelection) =>
  JSON.stringify(decodeModelSelection(v));
/** Readonly empty credential store used when `auth.json` is absent so
 * `ModelRuntime.create` does not eagerly materialize an empty `{}` file. */
const ABSENT_CREDENTIALS: CredentialStore = Object.freeze<CredentialStore>({
  async read(_providerId, options) {
    options?.signal?.throwIfAborted();
    return undefined;
  },
  async list(options) {
    options?.signal?.throwIfAborted();
    return [];
  },
  async modify() {
    throw new ContractError("forbidden");
  },
  async delete() {
    throw new ContractError("forbidden");
  },
});
const runtimeOwners = new WeakMap<ServiceOwner, OwnerModelContext>();

export class OwnerModelContext {
  #options: ModelContextOptions;
  #launch: LaunchEnvironment;
  #source?: PiSource;
  #snapshot?: PiSnapshot;
  #sdk?: LoadedPiSdk;
  #runtime?: ModelRuntime;
  #readSettings?: (
    cwd: string,
    model: { provider: string; id: string },
  ) => WorkerRuntime;
  #thinking?: (model: Model<Api>) => readonly string[];
  #selected = new Map<string, Selected>();
  // Image grants never enter #selected. Only an observed SDK renewal may
  // advance the same OAuth credential for other workers and model types.
  #oauthPins = new Map<string, SourcePin["credential"]>();
  #retained = new Set<string>();
  #pending = 0;
  #loading = false;
  #tail: Promise<void> = Promise.resolve();
  #generation = 0;
  #reload?: Promise<void>;
  #previousLiterals: readonly string[] = [];
  #catalogCache?: {
    key: string;
    providers: readonly string[];
    envNames: readonly string[];
    result: {
      status: "complete" | "capacity";
      entries: ModelCandidate[];
      withheld: number;
      sdk?: ModelSdkInfo;
    };
  };
  get catalogGeneration(): number {
    return this.#generation;
  }
  get sdkInfo(): ModelSdkInfo | undefined {
    return this.#sdk?.version
      ? { version: this.#sdk.version, source: this.#sdk.source }
      : undefined;
  }
  constructor(options: ModelContextOptions) {
    this.#options = options;
    this.#launch = captureEnvironment(options.environment);
  }
  /** The owner's selected Pi directory, never inferred from a worker checkout. */
  get agentDirectory(): string | undefined {
    return this.#source?.directory;
  }
  workerSettings(cwd: string, selection: ModelSelection): WorkerRuntime {
    this.assertCurrent(selection);
    if (!this.#readSettings) throw new ContractError("unavailable");
    return this.#readSettings(cwd, {
      provider: selection.provider,
      id: selection.model,
    });
  }
  observe(): ModelSelection[] {
    return [...this.#selected.values()].map((entry) => ({
      ...entry.selection,
    }));
  }
  /** Readonly selected-source freshness, never getAuth or inference. */
  assertCurrent(
    selection: ModelSelection,
    source: "installed" | "disk" = "disk",
  ): void {
    const selected = this.#selected.get(selection.sourceSelectionId);
    if (
      !selected ||
      canonicalSelection(selected.selection) !== canonicalSelection(selection)
    )
      throw new ContractError("stale");
    this.fresh(
      selected,
      false,
      source === "installed" ? this.catalogSource(true) : undefined,
    );
  }
  /** Owner-only known literals from validated private sources. No getAuth,
   * interpolation, refresh, credential write or public secret-derived identity. */
  redactionLiterals(selection: ModelSelection): readonly string[] {
    const selected = this.#selected.get(selection.sourceSelectionId);
    if (
      !selected ||
      canonicalSelection(selected.selection) !== canonicalSelection(selection)
    )
      throw new ContractError("stale");
    const snapshot = this.fresh(selected);
    const credential = snapshot.credentials[selection.provider];
    const strings = (value: unknown): string[] => {
      if (typeof value === "string") return [value];
      if (!value || typeof value !== "object") return [];
      return Object.values(data(value)).flatMap(strings);
    };
    const config = snapshot.providers[selection.provider];
    const literals = [
      ...(this.#options.network?.literals ?? []),
      ...strings(credential && "key" in credential ? credential.key : null),
      ...strings(credential?.type === "oauth" ? credential.access : null),
      ...strings(credential?.type === "oauth" ? credential.refresh : null),
      ...strings(credential?.env),
      ...(credential ||
      !isLoopbackPlaceholderApiKey(
        selection.provider,
        config?.apiKey,
        config?.baseUrl ?? selected.model.baseUrl,
      )
        ? strings(config?.apiKey)
        : []),
      ...strings(config?.headers),
      ...selectedModelHeaders(config, selection.model, "chat").flatMap(strings),
      ...strings(selected.model.headers),
      ...Object.values(selected.env),
      ...Object.entries(this.#launch).flatMap(([key, value]) =>
        /(?:KEY|TOKEN|SECRET|PASS|AUTH|COOKIE)/i.test(key) &&
        value &&
        isHeuristicEnvSecret(value)
          ? [value]
          : [],
      ),
    ].filter(Boolean);
    if (
      literals.reduce((n, s) => n + Buffer.byteLength(s), 0) >
      LIMITS.workerRequestBytes * 2
    )
      throw new ContractError("oversize");
    return [...new Set(literals)];
  }
  #redactionCache: {
    key: string;
    literals: readonly string[];
  } | null = null;
  /** File-stat fingerprint for auth.json + models.json so 25Hz live streaming
   * skips redundant disk reads/JSON parses when config files are unchanged,
   * while still detecting on-disk credential changes immediately. */
  #redactionFingerprint(source: "installed" | "text"): string {
    const statOf = (path: string) => {
      try {
        const s = lstatSync(path);
        return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      } catch {
        return "missing";
      }
    };
    const src = this.#source;
    return [
      source,
      src ? statOf(src.directory) : "",
      src ? statOf(src.authPath) : "",
      src ? statOf(src.modelsPath) : "",
      src ? statOf(src.modelsStorePath) : "",
      this.#previousLiterals.length,
      this.#options.network?.literals.length ?? 0,
      this.#snapshot?.auth?.stamp ?? "",
      this.#snapshot?.models?.stamp ?? "",
      this.#snapshot?.modelsStore?.stamp ?? "",
    ].join("|");
  }
  /** Owner-only readonly literals for current text before any model is selected.
   * Also needed while originals settle after Stop/quarantine. Retain source and
   * lease checks, but do not require admission to still be open. */
  viewRedactionLiterals(
    source: "installed" | "text" = "installed",
  ): readonly string[] {
    this.#options.owner.lease.assert();
    if (!this.#source || !this.#snapshot)
      throw new ContractError("unavailable");
    const fp = this.#redactionFingerprint(source);
    if (this.#redactionCache?.key === fp) return this.#redactionCache.literals;
    // Project with the installed model configuration, not the file the user
    // might be editing. Auth is independent (including live OAuth renewal).
    const current =
      source === "text" ? readPiSnapshot(this.#source) : undefined;
    const { auth, credentials } = current ?? readPiAuth(this.#source);
    const installed = snapshotLiterals(
      { ...this.#snapshot, auth, credentials },
      this.#launch,
      [...this.#previousLiterals, ...(this.#options.network?.literals ?? [])],
    );
    // Untrusted file/session/worker text can contain credentials from disk even
    // before a picker installs them. This is redaction only, not SDK discovery.
    const literals =
      current && !sameModels(current, this.#snapshot)
        ? snapshotLiterals(current, this.#launch, installed)
        : installed;
    this.#redactionCache = { key: fp, literals };
    return literals;
  }
  get loading(): boolean {
    return this.#loading;
  }
  /** Bounded credential-free catalog. No selection, availability/auth probe or refresh. */
  catalog(): {
    status: "complete" | "capacity";
    entries: ModelCandidate[];
    withheld: number;
    sdk?: ModelSdkInfo;
  } {
    try {
      const current = this.catalogSource(true);
      const runtime = this.#runtime;
      if (!runtime || !this.#thinking) throw new ContractError("unavailable");
      const cacheKey = this.catalogCacheKey(current);
      const cached = this.#catalogCache;
      if (
        cached &&
        cached.key === cacheKey &&
        !runtime.getError() &&
        cached.providers.every(
          (provider) =>
            !runtime.getRegisteredNativeProvider(provider) &&
            !runtime.getRegisteredProviderConfig(provider),
        ) &&
        cached.envNames.every((name) => {
          const d = Object.getOwnPropertyDescriptor(process.env, name);
          return !!d && "value" in d && d.value === this.#launch[name];
        })
      ) {
        const after = this.catalogSource(true);
        if (!sameAuth(current, after)) throw new ContractError("stale");
        return structuredClone(cached.result);
      }
      const literals = this.catalogLiterals(current);
      const envNames = new Set<string>();
      const projected = projectModelCatalog(
        runtime,
        this.#thinking,
        current,
        literals,
        (input, snapshot) => {
          // projectModelCatalog already verified provider & model identifiers
          // against the same `literals` set via publicIdentifierChecker.
          const validated = this.validateModel(
            input,
            snapshot,
            literals,
            () => true,
          );
          const scoped = snapshot.credentials[input.provider]?.env;
          const local = scoped === undefined ? {} : environment(scoped);
          for (const name of Object.keys(validated.env))
            if (!Object.hasOwn(local, name)) envNames.add(name);
          return validated;
        },
      );
      const catalog = {
        ...projected,
        ...(this.sdkInfo ? { sdk: this.sdkInfo } : {}),
      };
      // Re-read original selected sources before returning the projection.
      const after = this.catalogSource(true);
      if (!sameAuth(current, after)) throw new ContractError("stale");
      this.#catalogCache = {
        key: cacheKey,
        providers: [
          ...new Set([
            ...Object.keys(current.credentials),
            ...Object.keys(current.providers),
            ...(runtime.getAvailableSnapshot?.() ?? []).map((m) => m.provider),
          ]),
        ].sort(),
        envNames: [...envNames],
        result: structuredClone(catalog),
      };
      return catalog;
    } catch (error) {
      throw new ContractError(
        error instanceof ContractError ? error.code : "corrupt-selected",
      );
    }
  }
  private catalogCacheKey(snapshot: PiSnapshot): string {
    const hash = createHash("sha256");
    hash.update(String(this.#generation));
    hash.update("\0");
    hash.update(snapshot.auth?.identity ?? "");
    hash.update("\0");
    hash.update(snapshot.auth?.stamp ?? "");
    hash.update("\0");
    hash.update(snapshot.models?.identity ?? "");
    hash.update("\0");
    hash.update(snapshot.models?.stamp ?? "");
    hash.update("\0");
    hash.update(snapshot.modelsStore?.identity ?? "");
    hash.update("\0");
    hash.update(snapshot.modelsStore?.stamp ?? "");
    hash.update("\0");
    hash.update(snapshot.settings?.identity ?? "");
    hash.update("\0");
    hash.update(snapshot.settings?.stamp ?? "");
    for (const literal of this.#options.network?.literals ?? []) {
      hash.update("\0");
      hash.update(literal);
    }
    return hash.digest("hex");
  }
  private catalogSource(installedOnly = false): PiSnapshot {
    this.alive();
    if (
      this.#loading ||
      !this.#runtime ||
      !this.#snapshot ||
      !this.#source ||
      !this.#thinking
    )
      throw new ContractError("unavailable");
    if (this.#runtime.getError()) throw new ContractError("corrupt-selected");
    if (installedOnly)
      return {
        ...this.#snapshot,
        ...(this.#snapshot.auth ? readPiAuth(this.#source) : {}),
        ...readPiSettings(this.#source),
      };
    const current = readPiSnapshot(this.#source);
    if (
      !sameModels(this.#snapshot, current) ||
      Boolean(this.#snapshot.auth) !== Boolean(current.auth)
    )
      throw new ContractError("stale");
    return current;
  }
  private catalogLiterals(snapshot: PiSnapshot): readonly string[] {
    return snapshotLiterals(
      snapshot,
      this.#launch,
      this.#options.network?.literals,
    );
  }
  /** Explicit picker read, never observation polling. Build locally: an invalid
   * edit cannot discard the installed runtime or change any choice version. */
  async reloadCatalog(options?: { refreshNetwork?: boolean }): Promise<void> {
    this.alive();
    if (this.#reload) return this.#reload;
    const source = this.#source,
      installed = this.#snapshot;
    if (!source || !installed || this.#loading)
      throw new ContractError("unavailable");
    const refreshNetwork = options?.refreshNetwork === true;
    const before = readPiSnapshot(source);
    if (
      !refreshNetwork &&
      sameModels(installed, before) &&
      sameAuth(installed, before) &&
      sameModelsStore(installed, before) &&
      sameSettings(installed, before)
    )
      return;
    this.#reload = (async () => {
      const sdk = await loadPiSdk(source.directory, this.#launch);
      const runtime = await this.createRuntime(source, before, sdk, {
        refreshNetwork,
      });
      // Chain the swap behind any in-flight auth preparation so active
      // prepareTracked() calls settle against their pinned snapshot first.
      let finishSwap!: () => void;
      const swapDone = new Promise<void>((resolve) => {
        finishSwap = resolve;
      });
      const previous = this.#tail;
      this.#tail = swapDone;
      try {
        await previous;
        this.alive();
        const after = readPiSnapshot(source);
        if (
          !sameModels(before, after) ||
          (!refreshNetwork && !sameAuth(before, after)) ||
          Boolean(before.auth) !== Boolean(after.auth) ||
          this.#snapshot !== installed
        )
          throw new ContractError("stale");
        // Keep earlier known literals protected in retained text. snapshotLiterals
        // deduplicates and bounds the union before installing either change.
        const previousLiterals = snapshotLiterals(
          installed,
          this.#launch,
          this.#previousLiterals,
        );
        snapshotLiterals(after, this.#launch, previousLiterals);
        this.#previousLiterals = previousLiterals;
        this.#sdk = sdk;
        this.#thinking = sdk.piAi.getSupportedThinkingLevels;
        this.#readSettings = (cwd, model) =>
          readWorkerRuntime(cwd, source.directory, model, sdk.codingAgent);
        this.#runtime = runtime;
        this.#snapshot = after;
        this.#catalogCache = undefined;
        // Preserve retained conversation/run selections whose pinned provider,
        // credential, and model definition remain unchanged in the new catalog
        // so unrelated model-picker reloads never break in-flight workers'
        // refreshAuth() calls.
        const keptSelected = new Map<string, Selected>();
        const keptRetained = new Set<string>();
        for (const id of this.#retained) {
          const entry = this.#selected.get(id);
          if (!entry) continue;
          const provider = entry.selection.provider;
          const model =
            runtime.getError() ||
            runtime.getRegisteredNativeProvider(provider) ||
            runtime.getRegisteredProviderConfig(provider)
              ? undefined
              : runtime.getModel(provider, entry.selection.model);
          let retain =
            !!model &&
            sourceIdentity(after, provider) === entry.sourceIdentity &&
            stablePrivate(after.credentials[provider] ?? null) ===
              entry.credential.identity &&
            JSON.stringify(clonePrivate(model)) === JSON.stringify(entry.model);
          if (retain) {
            // Provider-level apiKey/headers templates and the re-resolved
            // selected environment must also be unchanged; otherwise the
            // retained selection re-resolves stale.
            const beforeConfig = installed.providers[provider];
            const afterConfig = after.providers[provider];
            retain =
              stablePrivate(beforeConfig?.apiKey) ===
                stablePrivate(afterConfig?.apiKey) &&
              stablePrivate(beforeConfig?.headers) ===
                stablePrivate(afterConfig?.headers);
            if (retain) {
              try {
                retain =
                  stablePrivate(
                    selectedEnvironment(
                      after,
                      provider,
                      entry.selection.model,
                      this.#launch,
                    ),
                  ) === stablePrivate(entry.env);
              } catch {
                retain = false;
              }
            }
          }
          if (retain) {
            keptSelected.set(id, entry);
            keptRetained.add(id);
          }
        }
        for (const [provider, pin] of this.#oauthPins) {
          if (
            stablePrivate(after.credentials[provider] ?? null) !== pin.identity
          )
            this.#oauthPins.delete(provider);
        }
        this.#selected.clear();
        for (const [id, entry] of keptSelected) this.#selected.set(id, entry);
        this.#retained.clear();
        for (const id of keptRetained) this.#retained.add(id);
        ++this.#generation;
      } finally {
        finishSwap();
      }
    })();
    try {
      await this.#reload;
    } finally {
      this.#reload = undefined;
    }
  }
  private async createRuntime(
    source: PiSource,
    snapshot: PiSnapshot,
    sdk?: LoadedPiSdk,
    options?: { refreshNetwork?: boolean },
  ) {
    const active =
      sdk ?? this.#sdk ?? (await loadPiSdk(source.directory, this.#launch));
    const { ModelRuntime } = active.codingAgent;
    const allowNetwork =
      options?.refreshNetwork === true &&
      this.#launch.PI_OFFLINE === undefined &&
      process.env.PI_OFFLINE === undefined;
    const runtime = await ModelRuntime.create({
      ...(snapshot.auth
        ? { authPath: source.authPath }
        : { credentials: ABSENT_CREDENTIALS }),
      modelsPath: source.modelsPath,
      ...(allowNetwork
        ? { modelsStorePath: source.modelsStorePath }
        : { modelsStore: createReadOnlyModelsStore(snapshot.modelsStoreData) }),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    if (typeof runtime.refresh === "function") {
      try {
        await runtime.refresh({
          allowNetwork,
          ...(allowNetwork ? { signal: AbortSignal.timeout(10_000) } : {}),
        });
      } catch {
        // Offline/network refresh errors keep cached/static models usable.
      }
      if (
        allowNetwork &&
        typeof runtime.settleCredentialWrites === "function"
      ) {
        await runtime.settleCredentialWrites().catch(() => {});
      }
    }
    const refused = runtime.getError();
    if (refused) throw sdkRefusal(refused);
    return runtime;
  }
  /** Explicit owner-wide replacement only, never called by catalog/read paths. */
  replaceSelection(
    input: ModelSelector,
    beforeInstall: () => void,
  ): ModelSelection {
    this.#options.owner.assertQuiescent();
    if (this.#pending || this.#loading) throw new ContractError("conflict");
    const selector = decodeModelSelector(input);
    for (const old of this.#selected.values()) {
      // A different selector cannot launder changed selected sources into a new
      // choice under the old displayed version. Refuse without retiring IDs.
      this.assertCurrent(old.selection);
      const { sourceSelectionId: _id, ...previous } = old.selection;
      if (JSON.stringify(previous) === JSON.stringify(selector)) {
        beforeInstall();
        for (const id of this.#selected.keys())
          if (id !== old.selection.sourceSelectionId && !this.#retained.has(id))
            this.#selected.delete(id);
        return { ...old.selection };
      }
    }
    // Validation completes before any old selection is retired.
    const current = this.catalogSource();
    const validated = this.validateModel(selector, current);
    this.#options.owner.assertQuiescent();
    const selection = { sourceSelectionId: randomUUID(), ...selector };
    const selected = this.pin(selection, validated, current);
    const after = this.catalogSource();
    if (!sameAuth(current, after)) throw new ContractError("stale");
    beforeInstall();
    for (const id of this.#selected.keys())
      if (!this.#retained.has(id)) this.#selected.delete(id);
    this.#selected.set(selection.sourceSelectionId, selected);
    return { ...selection };
  }
  get pending(): number {
    return this.#pending;
  }
  private alive(): void {
    if (this.#options.owner.state !== "idle")
      throw new ContractError("quarantine");
    this.#options.owner.lease.assert();
  }
  /** Explicit load/reload only. No API auth call; malformed existing input is
   * refused before SDK construction, and getError is never a warning/fallback. */
  async load(): Promise<void> {
    this.alive();
    if (this.#loading || this.#pending || this.#reload)
      throw new ContractError("capacity");
    const existing = runtimeOwners.get(this.#options.owner);
    if (existing && existing !== this) throw new ContractError("conflict");
    runtimeOwners.set(this.#options.owner, this);
    this.#loading = true;
    this.#catalogCache = undefined;
    this.#selected.clear();
    this.#oauthPins.clear();
    this.#retained.clear();
    this.#runtime = undefined;
    this.#readSettings = undefined;
    ++this.#generation;
    try {
      const source = piSource(
        this.#options.agentDir,
        this.#options.home,
        this.#options.cwd,
        this.#launch,
      );
      const before = readPiSnapshot(source);
      const sdk = await loadPiSdk(source.directory, this.#launch);
      const pi = sdk.codingAgent;
      const { getSupportedThinkingLevels } = sdk.piAi;
      // SDK imports can replace startup dispatchers; install owned public routing
      // after those imports, before ModelRuntime construction/getAuth.
      if (this.#options.network) await this.#options.network.initialize();
      this.alive();
      const ready = readPiSnapshot(source);
      if (!sameAuth(before, ready) || !sameModels(before, ready))
        throw new ContractError("stale");
      const runtime = await this.createRuntime(source, ready, sdk);
      this.alive();
      const after = readPiSnapshot(source);
      if (!sameAuth(ready, after) || !sameModels(ready, after))
        throw new ContractError("stale");
      this.#source = source;
      this.#snapshot = after;
      this.#sdk = sdk;
      this.#runtime = runtime;
      this.#thinking = getSupportedThinkingLevels;
      this.#readSettings = (cwd, model) =>
        readWorkerRuntime(cwd, source.directory, model, pi);
    } catch (error) {
      runtimeOwners.delete(this.#options.owner);
      // Never inspect provider/OS exception properties or expose config bytes;
      // a Pi source refusal carries only Cadence's own field path and words.
      if (error instanceof PiSourceRefusal) throw error;
      throw new ContractError(
        error instanceof ContractError ? error.code : "corrupt-selected",
      );
    } finally {
      this.#loading = false;
    }
  }
  /** Shared finite source cache; reads never install a conversation preference. */
  retainedSelection(
    input: ModelSelector,
    onlyRetained = true,
  ): ModelSelection | null {
    const key = canonicalJson(decodeModelSelector(input));
    for (const entry of this.#selected.values()) {
      const { sourceSelectionId: _id, ...selector } = entry.selection;
      if (
        canonicalJson(selector) === key &&
        (!onlyRetained || this.#retained.has(entry.selection.sourceSelectionId))
      )
        return { ...entry.selection };
    }
    return null;
  }
  /** Explicit conversation choice, independent of other conversations' work.
   * Source IDs stay alive for accepted runs; distinct selectors share the
   * existing bounded runtime cache rather than growing with conversation count. */
  retainSelection(input: ModelSelector): ModelSelection {
    const old = this.retainedSelection(input, false);
    if (old) {
      this.assertCurrent(old);
      this.#retained.add(old.sourceSelectionId);
      return old;
    }
    const selected = this.select(input);
    this.#retained.add(selected.sourceSelectionId);
    return selected;
  }
  /** Selection is an explicit local operation; sourceSelectionId is random, not
   * a credential/config digest. Callers bind this value into fresh confirmation. */
  select(input: Omit<ModelSelection, "sourceSelectionId">): ModelSelection {
    try {
      return this.selectExisting(input);
    } catch (error) {
      throw new ContractError(
        error instanceof ContractError ? error.code : "corrupt-selected",
      );
    }
  }
  private selectExisting(
    input: Omit<ModelSelection, "sourceSelectionId">,
  ): ModelSelection {
    this.alive();
    if (this.#selected.size >= LIMITS.maxPageEntries)
      throw new ContractError("capacity");
    const selector = decodeModelSelector(input);
    const current = this.catalogSource();
    const validated = this.validateModel(selector, current);
    const selection = { sourceSelectionId: randomUUID(), ...selector };
    this.#selected.set(
      selection.sourceSelectionId,
      this.pin(selection, validated, current),
    );
    return { ...selection };
  }
  private pin<
    S extends ImageModelSelector,
    M extends Model<Api> | ImageModel<ImageApi>,
  >(
    selection: S,
    validated: {
      model: M;
      sourceIdentity: string;
      credentialIdentity: string;
      env: Record<string, string>;
    },
    current: PiSnapshot,
  ) {
    const { provider } = selection;
    const {
      model,
      sourceIdentity,
      credentialIdentity: identity,
      env,
    } = validated;
    let credential = this.#oauthPins.get(provider);
    if (!credential || credential.identity !== identity) {
      credential = { identity };
      if (current.credentials[provider]?.type === "oauth")
        this.#oauthPins.set(provider, credential);
    }
    return {
      selection,
      model: clonePrivate(model),
      sourceIdentity,
      credential,
      env,
    };
  }
  private pinImage(
    selector: ImageModelSelector,
    snapshot: PiSnapshot,
  ): SelectedImage {
    try {
      if (
        !this.#runtime ||
        Boolean(this.#snapshot?.auth) !== Boolean(snapshot.auth)
      )
        throw new ImageUnavailable();
      const validated = validateImageModel(
        this.#runtime,
        selector,
        snapshot,
        this.#launch,
        this.catalogLiterals(snapshot),
      );
      this.authRoute(validated.env);
      return {
        ...this.pin(selector, validated, snapshot),
        providerConfig: stablePrivate(
          snapshot.providers[selector.provider] ?? null,
        ),
      };
    } catch {
      throw new ImageUnavailable();
    }
  }
  private validateModel(
    input: ModelSelector,
    current: PiSnapshot,
    literals = this.catalogLiterals(current),
    checkIdentifier?: PublicIdentifierCheck,
  ) {
    if (!this.#runtime || !this.#thinking)
      throw new ContractError("unavailable");
    return validateCatalogModel(
      this.#runtime,
      this.#thinking,
      input,
      current,
      this.#launch,
      literals,
      checkIdentifier,
    );
  }
  private fresh(
    selected: Selected,
    resolvingOAuth = false,
    installed?: PiSnapshot,
  ): PiSnapshot {
    this.alive();
    if (this.#selected.get(selected.selection.sourceSelectionId) !== selected)
      throw new ContractError("stale");
    if (!this.#source || !this.#snapshot || !this.#runtime)
      throw new ContractError("unavailable");
    const snapshot = installed ?? readPiSnapshot(this.#source);
    this.assertSource(selected, snapshot, resolvingOAuth);
    return snapshot;
  }
  private assertSource(
    selected: Selected | SelectedImage,
    snapshot: PiSnapshot,
    resolvingOAuth: boolean,
  ): void {
    if (!this.#snapshot || !this.#runtime)
      throw new ContractError("unavailable");
    const { provider, model: id } = selected.selection;
    // getModel can invoke a registered provider's synchronous getModels. Guard
    // function transports BEFORE calling it, including unchanged-choice reads.
    if (
      this.#runtime.getError() ||
      this.#runtime.getRegisteredNativeProvider(provider) ||
      this.#runtime.getRegisteredProviderConfig(provider)
    )
      throw new ContractError("stale");
    const model =
      "providerConfig" in selected
        ? this.#runtime.getModelOfType("image", provider, id)
        : this.#runtime.getModel(provider, id);
    if (
      !sameModels(snapshot, this.#snapshot) ||
      (this.#snapshot.auth && !snapshot.auth) ||
      sourceIdentity(snapshot, provider) !== selected.sourceIdentity ||
      (!resolvingOAuth &&
        stablePrivate(snapshot.credentials[provider] ?? null) !==
          selected.credential.identity) ||
      ("providerConfig" in selected &&
        stablePrivate(snapshot.providers[provider] ?? null) !==
          selected.providerConfig) ||
      JSON.stringify(clonePrivate(model)) !== JSON.stringify(selected.model) ||
      this.#runtime.getError() ||
      this.#runtime.getRegisteredNativeProvider(provider) ||
      this.#runtime.getRegisteredProviderConfig(provider)
    )
      throw new ContractError("stale");
    exactEnvironment(this.#launch, selected, snapshot);
    this.authRoute(selected.env);
  }
  private authRoute(scoped: Record<string, string>): void {
    if (this.#options.network) this.#options.network.assert(scoped);
    else directAuthRoute(this.#launch, scoped);
  }
  private async trackedWrite(
    original: Promise<PersistenceResult>,
  ): Promise<PersistenceResult> {
    void original.catch(() => {});
    let trackingFailed = false;
    try {
      if (!this.#options.accounting?.lifetimeTracked)
        this.#options.owner.trackPersistence(original);
    } catch {
      trackingFailed = true;
    }
    // Even refused late registration does not refund an in-flight write slot.
    const result = await original;
    if (trackingFailed) throw new ContractError("quarantine");
    return result;
  }
  prepare(input: ModelPreparationInput): Promise<ModelPreparation> {
    return this.prepareTracked(input).result;
  }
  prepareTracked(input: ModelPreparationInput): TrackedModelPreparation {
    return this.#prepareTracked(input);
  }
  #prepareTracked(input: ModelPreparationInput): TrackedModelPreparation;
  #prepareTracked(
    input: ModelPreparationInput,
    renewImage: SelectedImage,
  ): Tracked<ImageRenewal>;
  #prepareTracked(
    input: ModelPreparationInput,
    renewImage?: SelectedImage,
  ): Tracked<ModelPreparation | ImageRenewal> {
    // Preparations run one at a time and wait their turn without a count
    // limit: every live worker of an owner may have one outstanding. Caller
    // cancellation does NOT refund an outstanding original or its settlement
    // write.
    if (this.#loading)
      return {
        result: Promise.resolve(refusal(new ContractError("capacity"))),
        settled: Promise.resolve(),
      };
    ++this.#pending;
    const writes: Promise<PersistenceResult>[] = [];
    const requireAccounting = (): AuthAccountingPort => {
      const accounting = this.#options.accounting;
      if (!accounting) throw new ContractError("unavailable");
      return accounting;
    };
    const retainWrite = (report: Promise<PersistenceResult>) => {
      const original = this.#options.accounting?.original?.(report) ?? report;
      void original.catch(() => {});
      writes.push(original);
      return report;
    };
    const recordPreparation = async (
      intent: AuthPreparationIntent,
    ): Promise<void> => {
      if (input.journal) input.journal.preparation(intent);
      else
        committed(
          await this.trackedWrite(
            retainWrite(requireAccounting().preparation(intent)),
          ),
        );
    };
    const recordSettlement = async (
      result: AuthPreparationSettlement,
    ): Promise<PersistenceResult | null> => {
      if (input.journal) {
        input.journal.settlement(result);
        return null;
      }
      // Register the ORIGINAL combined settlement below, before getAuth can
      // settle or Stop can close admission. Never late-track a continuation.
      return retainWrite(requireAccounting().settlement(result));
    };
    const taskResult = (
      result: PersistenceResult | null,
    ): PersistenceResult => {
      if (result === null) throw new ContractError("recording-exhausted");
      return result;
    };
    let closed = input.signal.aborted;
    let effectStarted = false;
    const current = () => {
      try {
        return input.current() === true;
      } catch {
        return false;
      }
    };
    const close = () => {
      closed = true;
    };
    let reportClosed!: () => void;
    const closedWait = new Promise<ModelPreparation>((resolve) => {
      reportClosed = () => {
        close();
        resolve(
          refusal(
            new ContractError("auth-unavailable"),
            effectStarted ? "uncertain" : "none",
          ),
        );
      };
    });
    input.signal.addEventListener("abort", reportClosed, { once: true });
    if (closed) reportClosed();
    const previous = this.#tail;
    const operation = (async (): Promise<ModelPreparation | ImageRenewal> => {
      try {
        const request = decodeWorkerPublicRequest(input.request);
        let selector: ImageModelSelector | undefined;
        if (input.imageModel !== undefined) {
          if (request.purpose !== "edit") throw new ContractError("forbidden");
          selector = decodeImageModelSelector(input.imageModel);
        }
        const operationId = decodeId(input.operationId);
        const epoch = decodeId(input.epoch);
        if (epoch !== this.#options.owner.lease.registration.epoch)
          throw new ContractError("stale");
        const validityMs = LIMITS.authValidityMarginMs;
        await previous;
        const generation = this.#generation;
        const selected = this.#selected.get(request.model.sourceSelectionId);
        if (
          !selected ||
          JSON.stringify(selected.selection) !== JSON.stringify(request.model)
        )
          throw new ContractError("stale");
        const target = renewImage ?? selected;
        const provider = target.selection.provider;
        let image = renewImage;
        const check = () => {
          if (closed || input.signal.aborted) throw new ContractError("stale");
          const stillCurrent = current();
          // A trusted current-context callback can synchronously cause cancel or
          // reload. Its return value cannot override those newer facts.
          if (
            closed ||
            input.signal.aborted ||
            !stillCurrent ||
            generation !== this.#generation
          )
            throw new ContractError("stale");
          const snapshot = this.fresh(selected);
          if (image) {
            try {
              this.assertSource(image, snapshot, false);
            } catch {
              throw new ImageUnavailable();
            }
          }
          return snapshot;
        };
        const snapshot = check();
        if (selector) image = this.pinImage(selector, snapshot);
        const workerRuntime = input.runtime
          ? decodeWorkerRuntime(input.runtime)
          : this.workerSettings(
              input.cwd ?? this.#options.cwd,
              selected.selection,
            );
        if (!input.runtime) check();
        effectStarted = true;
        await recordPreparation({
          operationId,
          epoch,
          runId: request.runId,
          childRunId: request.childRunId,
          sourceSelectionId: request.model.sourceSelectionId,
          validityMs,
        });
        let initial: PiSnapshot;
        try {
          initial = check();
        } catch (error) {
          const result: AuthPreparationSettlement = {
            operationId,
            outcome: "refused",
            admissionClosed: true,
          };
          if (input.journal) input.journal.settlement(result);
          else
            committed(
              await this.trackedWrite(
                retainWrite(requireAccounting().settlement(result)),
              ),
            );
          throw error;
        }
        const runtime = this.#runtime;
        if (!runtime) throw new ContractError("unavailable");
        // NEVER forward the caller's signal. Installed SDK's original promise
        // encompasses refresh/writeback only when this operation signal stays live.
        const operationSignal = new AbortController().signal;
        let original: Promise<AuthResult | undefined>;
        try {
          original = runtime.getAuth(target.model, {
            signal: operationSignal,
            env: { ...target.env },
            minOAuthValidityMs: validityMs,
          });
        } catch {
          original = Promise.reject(new ContractError("auth-unavailable"));
        }
        let material: ServerModelEnvelope | undefined;
        let renewed: ServerModelEnvelope["auth"] | undefined;
        let failure: unknown;
        const recorded = original.then(
          (auth) => {
            let outcome: "resolved" | "refused" = "resolved";
            try {
              const latest = this.fresh(
                selected,
                provider === selected.selection.provider,
              );
              if (renewImage) this.assertSource(renewImage, latest, true);
              const credential = latest.credentials[provider];
              if (
                credential?.type === "oauth" &&
                credential.expires < Date.now() + validityMs
              )
                throw new ContractError("auth-unavailable");
              // Non-OAuth source changes never count as routine renewal.
              if (
                sourceIdentity(initial, provider) !==
                sourceIdentity(latest, provider)
              )
                throw new ContractError("stale");
              const projected = authProjection(auth, target.model.api);
              this.authRoute(projected.env ?? {});
              if (renewImage) {
                assertWorkerEnvelopeSize(JSON.stringify(projected));
                renewed = projected;
              } else {
                material = {
                  runtime: workerRuntime,
                  request,
                  cwd: input.cwd ?? this.#options.cwd,
                  model: {
                    ...selected.model,
                    baseUrl: projected.baseUrl ?? selected.model.baseUrl,
                  },
                  ...(image
                    ? { imageModel: imageProjection(image.model) }
                    : {}),
                  auth: projected,
                };
                delete material.model.headers; // Parent resolution includes literal model headers.
                assertWorkerEnvelopeSize(JSON.stringify(material));
              }
              // Advance only an observed original resolution, not arbitrary file
              // changes between admissions. Opaque OAuth credentials provide no
              // public proof of account identity; external unobserved replacements
              // conservatively require a new selection, never secret-derived IDs.
              if (credential?.type === "oauth")
                target.credential.identity = stablePrivate(credential);
            } catch (error) {
              failure = error;
              outcome = "refused";
            }
            return recordSettlement({
              operationId,
              outcome,
              admissionClosed:
                closed ||
                input.signal.aborted ||
                !current() ||
                this.#options.owner.state !== "idle",
            });
          },
          () => {
            failure = new ContractError("auth-unavailable");
            return recordSettlement({
              operationId,
              outcome: "failed",
              admissionClosed:
                closed ||
                input.signal.aborted ||
                !current() ||
                this.#options.owner.state !== "idle",
            });
          },
        );
        // Both originals are immediately handled/tracked, including refused late
        // registration. ServiceOwner deliberately quarantines rejected originals.
        void recorded.catch(() => {});
        let trackingFailed = false;
        try {
          this.#options.owner.trackAuth(
            original,
            input.journal || this.#options.accounting?.lifetimeTracked
              ? undefined
              : recorded.then(taskResult),
          );
        } catch {
          trackingFailed = true;
        }
        const record = await recorded;
        if (!input.journal) committed(taskResult(record));
        if (trackingFailed) throw new ContractError("quarantine");
        check();
        if (failure) throw failure;
        const preparedIdentity = target.credential.identity;
        const assertValid = () => {
          const snapshot = check();
          if (preparedIdentity !== target.credential.identity)
            throw new ContractError("stale");
          const credential = snapshot.credentials[provider];
          if (
            credential?.type === "oauth" &&
            credential.expires < Date.now() + validityMs
          )
            throw new ContractError("auth-unavailable");
          return credential;
        };
        if (renewImage) {
          if (!renewed) throw new ImageUnavailable();
          const auth = renewed;
          return {
            status: "renewed",
            take() {
              assertValid();
              return auth;
            },
          };
        }
        if (!material) throw new ContractError("auth-unavailable");
        const preparedMaterial = material;
        const refreshInput = () => ({
          ...input,
          request,
          runtime: workerRuntime,
          operationId: randomUUID(),
          imageModel: undefined,
        });
        const pinnedImage = image;
        let used = false;
        return {
          status: "prepared",
          prepared: Object.freeze({
            refreshAuth: async () => {
              const next = this.prepareTracked(refreshInput());
              // A reporting refusal/abort does not settle original OAuth or its
              // writeback. Keep the request and all owner fences until it does.
              const result = await next.result;
              await next.settled;
              if (result.status !== "prepared")
                throw new ContractError(result.error.code);
              let auth: ServerModelEnvelope["auth"] | undefined;
              return result.prepared.consume(
                (material) => {
                  auth = material.auth;
                  return JSON.stringify(material);
                },
                () => {
                  if (!auth) throw new ContractError("auth-unavailable");
                  return auth;
                },
              );
            },
            ...(pinnedImage
              ? {
                  refreshImageAuth: async () => {
                    try {
                      const next = this.#prepareTracked(
                        refreshInput(),
                        pinnedImage,
                      );
                      const result = await next.result;
                      await next.settled;
                      if (result.status === "renewed") return result.take();
                    } catch {
                      // Never forward SDK, account or source diagnostics.
                    }
                    throw new ImageUnavailable();
                  },
                }
              : {}),
            consume: <T>(
              encode: (value: ServerModelEnvelope) => string,
              use: (serialized: string) => T,
            ): T => {
              if (used) throw new ContractError("consumed-grant");
              used = true;
              try {
                const credential = assertValid();
                const serialized = encode(clonePrivate(preparedMaterial));
                if (typeof serialized !== "string")
                  throw new ContractError("invalid");
                assertWorkerEnvelopeSize(serialized);
                check();
                // Encoding is synchronous but may take time or reenter. Recheck
                // remaining validity after it, beside the final context/abort
                // check, with no await or alternate factory before native use.
                if (
                  credential?.type === "oauth" &&
                  credential.expires < Date.now() + validityMs
                )
                  throw new ContractError("auth-unavailable");
                return use(serialized);
              } catch (error) {
                if (error instanceof ImageUnavailable) throw error;
                throw new ContractError(
                  error instanceof ContractError
                    ? error.code
                    : "auth-unavailable",
                );
              }
            },
          }),
        };
      } catch (error) {
        return refusal(error, effectStarted ? "uncertain" : "none");
      }
    })();
    const settled = operation.then(async () => {
      await Promise.allSettled(writes);
      --this.#pending;
    });
    this.#tail = settled;
    return {
      settled,
      result: Promise.race([operation, closedWait]).finally(() => {
        input.signal.removeEventListener("abort", reportClosed);
        // Keep checking input.signal after return; reporting cannot refund originals.
      }),
    };
  }
}
