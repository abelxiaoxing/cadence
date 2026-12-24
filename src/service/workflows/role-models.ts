/** The owner binds purposes, not agent profiles. Nothing here changes a conversation choice. */
import {
  type CadencePreferences,
  preferencesStore as resolvePreferencesStore,
} from "../../cadence-preferences.ts";
import { sanitizeData } from "../../worker-redaction.ts";
import { ContractError, canonicalJson } from "../contracts/core.ts";
import type { ModelSelection, ModelSelector } from "../contracts/domain.ts";
import {
  catalogOffers,
  modelLabel,
  nearestSelectableThinkingLevel,
  type RoleBinding,
  type RoleMap,
  type WorkflowRole,
  workflowRoles,
} from "../contracts/models.ts";
import type { WorkbenchCommand } from "../contracts/workbench.ts";
import { MAX_ROLE_CHANGES } from "../contracts/workflow.ts";
import { publicIdentifierChecker } from "../model-catalog.ts";
import type { Caller } from "../ports.ts";
import { readRoleSettings } from "../server-config.ts";
import { WorkflowRefusal } from "../workflow-git.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";

const DELIVERY_WORKER_ROLES: readonly WorkflowRole[] = [
  "planning",
  "implementation",
  "research",
];

export function selector({
  provider,
  model,
  api,
  thinking,
}: ModelSelector): ModelSelector {
  return { provider, model, api, thinking };
}

function preferencesStore(store: WorkflowStore): CadencePreferences | null {
  return resolvePreferencesStore(store.o.agentDir, store.o.roleConfig);
}

function legacyEnvRoles(store: WorkflowStore): RoleMap<ModelSelector> {
  if (!store.o.roleConfig) return {};
  return readRoleSettings(store.o.roleConfig);
}

/** Unified Cadence settings read from settings.json, falling back read-only to
 * legacy `.env` `CADENCE_MODEL_*` lines until settings.json stores unified roles. */
export function cadenceSettings(store: WorkflowStore): {
  roles: RoleMap<ModelSelector>;
  defaultModel: ModelSelector | null;
  favoriteModels: string[];
} {
  const prefs = preferencesStore(store);
  const current = prefs
    ? prefs.readSettings()
    : {
        model: null,
        favoriteModels: [],
        roles: {},
        hasUnifiedRoles: false,
      };
  const roles: RoleMap<ModelSelector> = current.hasUnifiedRoles
    ? { ...current.roles }
    : { ...legacyEnvRoles(store), ...current.roles };
  const safe = publicIdentifierChecker(store.secrets());
  for (const choice of Object.values(roles)) {
    if (choice && (!safe(choice.provider) || !safe(choice.model)))
      throw new ContractError("forbidden");
  }
  if (
    current.model &&
    (!safe(current.model.provider) || !safe(current.model.model))
  )
    throw new ContractError("forbidden");
  const favoriteModels = current.favoriteModels.filter((key) => safe(key));
  return {
    roles,
    defaultModel: current.model,
    favoriteModels,
  };
}

export function roleSettings(store: WorkflowStore): RoleMap<ModelSelector> {
  return cadenceSettings(store).roles;
}

/** Resolve an explicit `coordinator` role binding for Cadence conversation
 * turns; returns `null` when unset (so the conversation model is inherited). */
export function coordinatorModel(store: WorkflowStore): ModelSelection | null {
  const requested = roleSettings(store).coordinator;
  if (!requested) return null;
  const { entries } = store.o.models.catalog();
  const entry = entries.find(
    (e) =>
      e.provider === requested.provider &&
      e.model === requested.model &&
      e.api === requested.api &&
      e.eligibility === "candidate",
  );
  const thinking =
    entry && nearestSelectableThinkingLevel(entry.thinking, requested.thinking);
  if (!thinking) throw new ContractError("auth-unavailable");
  return store.o.models.retainSelection({ ...requested, thinking });
}

export function bindRoles(
  store: WorkflowStore,
): RoleMap<RoleBinding> | undefined {
  const values = roleSettings(store);
  if (!DELIVERY_WORKER_ROLES.some((role) => values[role])) return undefined;
  const roles: RoleMap<RoleBinding> = {};
  const { entries } = store.o.models.catalog();
  for (const role of DELIVERY_WORKER_ROLES) {
    const requested = values[role];
    if (!requested) continue;
    const entry = entries.find(
      (e) =>
        e.provider === requested.provider &&
        e.model === requested.model &&
        e.api === requested.api &&
        e.eligibility === "candidate",
    );
    const thinking =
      entry &&
      nearestSelectableThinkingLevel(entry.thinking, requested.thinking);
    let selected: ModelSelection | null = null;
    if (thinking) {
      try {
        selected = store.o.models.retainSelection({ ...requested, thinking });
      } catch (error) {
        // Catalog discovery and retaining its exact disk source are distinct
        // observations. Never turn an unusable explicit source into inheritance.
        if (
          !(error instanceof ContractError) ||
          ![
            "auth-unavailable",
            "unavailable",
            "stale",
            "unsupported-context",
          ].includes(error.code)
        )
          throw error;
      }
    }
    roles[role] = { requested, selected };
  }
  return roles;
}
export function workerModel(
  store: WorkflowStore,
  live: Live,
  role: WorkflowRole,
): ModelSelection {
  const binding = live.run.roleModels?.[role];
  const m = binding ? binding.selected : live.execution.model;
  try {
    if (!m) throw new ContractError("unavailable");
    store.o.models.assertCurrent(m);
    return m;
  } catch (e) {
    if (!binding) throw e;
    throw new WorkflowRefusal(
      "unavailable",
      `${role}: ${modelLabel(binding.requested)} is unavailable (${e instanceof ContractError ? e.code : "unavailable"}).`,
    );
  }
}
export function savePreferences(
  store: WorkflowStore,
  request: Extract<WorkbenchCommand, { kind: "cadence-preferences-save" }>,
  caller?: Caller,
) {
  // Browser callers may edit defaultModel and favoriteModels; native local
  // callers may only update defaultModel (never favorites or role bindings).
  const isBrowser = caller?.authority === "browser";
  const isLocalDefaultOnly =
    caller?.authority === "local" &&
    request.defaultModel !== undefined &&
    request.favoriteModels === undefined;
  if (!isBrowser && !isLocalDefaultOnly) throw new ContractError("forbidden");
  const { epoch, accessGeneration } = store.o.choice.snapshot().version;
  if (epoch !== request.epoch || caller.accessGeneration !== accessGeneration)
    throw new ContractError("stale");
  store.o.owner.lease.assert();
  if (store.o.owner.state !== "idle") throw new ContractError("unavailable");
  const prefs = preferencesStore(store);
  if (!prefs) throw new ContractError("unavailable");
  if (request.defaultModel) {
    if (!catalogOffers(store.o.models.catalog().entries, request.defaultModel))
      throw new ContractError("unavailable");
    if (
      sanitizeData(request.defaultModel, store.secrets()) !==
      canonicalJson(request.defaultModel)
    )
      throw new ContractError("forbidden");
    store.o.models.retainSelection(request.defaultModel);
  }
  if (request.favoriteModels) {
    const safe = publicIdentifierChecker(store.secrets());
    if (request.favoriteModels.some((key) => !safe(key)))
      throw new ContractError("forbidden");
  }
  let seed: RoleMap<ModelSelector> | undefined;
  try {
    seed = prefs.readSettings().hasUnifiedRoles
      ? undefined
      : legacyEnvRoles(store);
  } catch (error) {
    if (!request.replaceCorrupt) throw error;
    seed = legacyEnvRoles(store);
  }
  prefs.savePreferences(
    {
      ...(request.defaultModel !== undefined
        ? { defaultModel: request.defaultModel }
        : {}),
      ...(request.favoriteModels !== undefined
        ? { favoriteModels: request.favoriteModels }
        : {}),
    },
    seed,
    { replaceCorrupt: request.replaceCorrupt },
  );
}
export function changeRole(
  store: WorkflowStore,
  request: Extract<
    WorkbenchCommand,
    { kind: "workflow-role-save" | "workflow-role-change" }
  >,
  caller?: Caller,
) {
  if (caller?.authority !== "browser") throw new ContractError("forbidden");
  const { epoch, accessGeneration } = store.o.choice.snapshot().version;
  if (epoch !== request.epoch || caller.accessGeneration !== accessGeneration)
    throw new ContractError("stale");
  const { role, choice } = request;
  if (!workflowRoles.includes(role)) throw new ContractError("forbidden");
  if (choice && !catalogOffers(store.o.models.catalog().entries, choice))
    throw new ContractError("unavailable");
  if (choice && sanitizeData(choice, store.secrets()) !== canonicalJson(choice))
    throw new ContractError("forbidden");
  if (request.kind === "workflow-role-save") {
    store.o.owner.lease.assert();
    const prefs = preferencesStore(store);
    if (store.o.owner.state !== "idle" || !prefs)
      throw new ContractError("unavailable");
    if (choice) store.o.models.retainSelection(choice); // same exact-source check as an explicit Pi choice
    const seed = prefs.readSettings().hasUnifiedRoles
      ? undefined
      : legacyEnvRoles(store);
    prefs.saveRole(role, request.expected, choice, seed);
    return;
  }
  if (!DELIVERY_WORKER_ROLES.includes(role))
    throw new ContractError("forbidden");
  const live = store.active.get(request.runId);
  if (
    !live ||
    live.run.epoch !== epoch ||
    live.finishing ||
    !["queued", "running"].includes(live.run.status) ||
    (live.run.modelChanges?.length ?? 0) !== request.revision
  )
    throw new ContractError("stale");
  store.assertRunning(live);
  if (live.seed && role === "planning" && choice)
    throw new WorkflowRefusal(
      "conflict",
      "A continuation uses one Engineer without route planning.",
    );
  if (live.landing.modelLocked)
    throw new WorkflowRefusal(
      "conflict",
      "A joint landing is using the agreed models.",
    );
  if (live.run.modelChanges?.some((c) => c.commandId === request.commandId))
    throw new ContractError("conflict");
  if (request.revision >= MAX_ROLE_CHANGES) throw new ContractError("capacity");
  const previous = live.run.roleModels?.[role];
  const from = previous
    ? (previous.selected ?? previous.requested)
    : live.execution.model;
  const to = choice
    ? store.o.models.retainSelection(choice)
    : live.execution.model;
  if (!from || !to) throw new ContractError("unavailable");
  store.o.models.assertCurrent(to);
  const roles = { ...live.run.roleModels };
  if (choice) roles[role] = { requested: choice, selected: to };
  else delete roles[role];
  const changes = [
    ...(live.run.modelChanges ?? []),
    {
      role,
      at: Date.now(),
      attachmentId: caller.attachmentId,
      commandId: request.commandId,
      accessGeneration,
      from: selector(from),
      to: selector(to),
      inherited: !choice,
    },
  ];
  // Commit the new binding and its audit row as one expected-byte write before
  // any new worker can observe it. No job submission, cancellation or replay.
  const next = { ...live.run, roleModels: roles, modelChanges: changes };
  if (!live.file) throw new ContractError("stale");
  live.file = store.write(
    store.path(live.run.id, "state.json"),
    next,
    live.file,
  );
  Object.assign(live.run, { roleModels: roles, modelChanges: changes });
}
