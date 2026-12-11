/** The owner binds purposes, not agent profiles. Nothing here changes a conversation choice. */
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
import { readRoleSettings, writeRoleSetting } from "../server-config.ts";
import { WorkflowRefusal } from "../workflow-git.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";

export function selector({
  provider,
  model,
  api,
  thinking,
}: ModelSelector): ModelSelector {
  return { provider, model, api, thinking };
}
export function roleSettings(store: WorkflowStore, current = false) {
  const values = store.o.roleConfig ? readRoleSettings(store.o.roleConfig) : {};
  if (current) delete values.review;
  if (!Object.keys(values).length) return values;
  const safe = publicIdentifierChecker(store.secrets());
  if (
    Object.values(values).some(
      (choice) => !safe(choice.provider) || !safe(choice.model),
    )
  )
    throw new ContractError("forbidden");
  return values;
}
export function bindRoles(
  store: WorkflowStore,
  current = false,
): RoleMap<RoleBinding> | undefined {
  const values = roleSettings(store, current);
  if (!Object.keys(values).length) return undefined;
  const { entries } = store.o.models.catalog();
  const roles: RoleMap<RoleBinding> = {};
  for (const role of workflowRoles) {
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
  if (choice && !catalogOffers(store.o.models.catalog().entries, choice))
    throw new ContractError("unavailable");
  if (choice && sanitizeData(choice, store.secrets()) !== canonicalJson(choice))
    throw new ContractError("forbidden");
  if (request.kind === "workflow-role-save") {
    if (role === "review") throw new ContractError("forbidden");
    store.o.owner.lease.assert();
    if (store.o.owner.state !== "idle" || !store.o.roleConfig)
      throw new ContractError("unavailable");
    if (choice) store.o.models.retainSelection(choice); // same exact-source check as an explicit Pi choice
    writeRoleSetting(store.o.roleConfig, role, request.expected, choice);
    return;
  }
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
  if (live.run.agreementVersion === 6 && role === "review")
    throw new ContractError("forbidden");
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
