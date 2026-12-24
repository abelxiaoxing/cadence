/** Readonly Pi model discovery. Loads only a model registry on demand: no
 * execution owner, AgentSession, tools, authentication resolution or disk writes.
 * The registry and its credential snapshot are discarded after projection. */
import type { CredentialStore } from "@earendil-works/pi-ai";
import { preferencesStore } from "../cadence-preferences.ts";
import { ContractError } from "../service-contract.ts";
import {
  catalogOffers,
  decodeModelPreview,
  type ModelPreview,
} from "./contracts/models.ts";
import { projectModelCatalog, validateCatalogModel } from "./model-catalog.ts";
import {
  clonePrivate,
  createReadOnlyModelsStore,
  type LaunchEnvironment,
  piSource,
  readPiSnapshot,
  sameAuth,
  sameModels,
  sdkRefusal,
  snapshotLiterals,
} from "./model-config.ts";
import { loadPiSdk } from "./pi-sdk.ts";

export async function readModelPreview(input: {
  agentDir?: string;
  home: string;
  cwd: string;
  roleConfig?: string;
  environment: LaunchEnvironment;
  secrets?: readonly string[];
}): Promise<ModelPreview> {
  const source = piSource(
    input.agentDir,
    input.home,
    input.cwd,
    input.environment,
  );
  const before = readPiSnapshot(source);
  // A readonly snapshot store cannot refresh credentials or publish a login,
  // even if a future SDK accidentally tries to do so during construction.
  const credentials: CredentialStore = {
    async read(provider) {
      const value = before.credentials[provider];
      return value ? clonePrivate(value) : undefined;
    },
    async list() {
      return Object.entries(before.credentials).map(
        ([providerId, credential]) => ({ providerId, type: credential.type }),
      );
    },
    async modify() {
      throw new ContractError("forbidden");
    },
    async delete() {
      throw new ContractError("forbidden");
    },
  };
  const sdk = await loadPiSdk(source.directory, input.environment);
  const { ModelRuntime } = sdk.codingAgent;
  const { getSupportedThinkingLevels } = sdk.piAi;
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: source.modelsPath,
    modelsStore: createReadOnlyModelsStore(before.modelsStoreData),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  // Offline restore: load persisted models-store.json overlays and evaluate
  // provider auth checks (OAuth, API key, env vars, cloud chains) with zero
  // network requests and zero OAuth token refreshes.
  if (typeof runtime.refresh === "function") {
    await runtime.refresh({ allowNetwork: false });
  }
  const error = runtime.getError();
  if (error) throw sdkRefusal(error);
  const literals = snapshotLiterals(
    before,
    input.environment,
    input.secrets ?? [],
  );
  const catalog = projectModelCatalog(
    runtime,
    getSupportedThinkingLevels,
    before,
    literals,
    (selector, snapshot) =>
      validateCatalogModel(
        runtime,
        getSupportedThinkingLevels,
        selector,
        snapshot,
        input.environment,
        literals,
        () => true,
      ),
  );
  let remembered = null;
  try {
    const saved =
      preferencesStore(source.directory, input.roleConfig)?.read() ?? null;
    if (saved && catalogOffers(catalog.entries, saved)) remembered = saved;
  } catch {
    /* A default is optional, never installed by discovery. */
  }
  const after = readPiSnapshot(source);
  if (!sameModels(before, after) || !sameAuth(before, after))
    throw new ContractError("stale");
  return decodeModelPreview({
    ...catalog,
    remembered,
    ...(sdk.version
      ? { sdk: { version: sdk.version, source: sdk.source } }
      : {}),
  });
}
