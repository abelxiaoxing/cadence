import {
  decodeModelSelector,
  type ModelSelector,
} from "../../../src/service/contracts/domain.ts";
import {
  decodeModelPreview,
  decodeRoleMap,
  type ModelPreview,
  type RoleMap,
  type WorkflowRole,
} from "../../../src/service/contracts/models.ts";
import { LIMITS } from "../../../src/service-contract.ts";
import { errorCode, readJson } from "./service";

export type PreviewModels = (
  signal?: AbortSignal,
  options?: { refresh?: boolean },
) => Promise<ModelPreview>;

export interface WorkbenchSettingsSnapshot {
  epoch: string;
  roles: RoleMap<ModelSelector>;
  defaultModel: ModelSelector | null;
  favoriteModels: string[];
}

function decodeWorkbenchSettings(value: unknown): WorkbenchSettingsSnapshot {
  if (!value || typeof value !== "object") throw new Error("invalid");
  const o = value as Record<string, unknown>;
  if (o.kind !== "workbench-settings" || typeof o.epoch !== "string")
    throw new Error("invalid");
  return {
    epoch: o.epoch,
    roles: decodeRoleMap(o.roles ?? {}, decodeModelSelector),
    defaultModel:
      o.defaultModel === null || o.defaultModel === undefined
        ? null
        : decodeModelSelector(o.defaultModel),
    favoriteModels: Array.isArray(o.favoriteModels)
      ? o.favoriteModels.filter((v): v is string => typeof v === "string")
      : [],
  };
}

/** Authenticated discovery only; no attachment, CSRF, preparation or model write. */
export async function readModelPreview(
  project?: string,
  signal?: AbortSignal,
  options?: { refresh?: boolean },
): Promise<ModelPreview> {
  const params = new URLSearchParams();
  if (project) params.set("project", project);
  if (options?.refresh) params.set("refresh", "1");
  const query = params.toString();
  const response = await fetch(
    `/workbench/v1/models${query ? `?${query}` : ""}`,
    {
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal,
    },
  );
  const value = await readJson(response, LIMITS.catalogBytes);
  if (!response.ok) throw new Error(errorCode(value));
  return decodeModelPreview(value);
}

/** Authenticated read of Cadence's own settings.json without starting a project owner. */
export async function readWorkbenchSettings(
  signal?: AbortSignal,
): Promise<WorkbenchSettingsSnapshot> {
  const response = await fetch("/workbench/v1/settings", {
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  const value = await readJson(response);
  if (!response.ok) throw new Error(errorCode(value));
  return decodeWorkbenchSettings(value);
}

export async function saveWorkbenchRole(
  input: {
    epoch: string;
    role: WorkflowRole;
    expected: ModelSelector | null;
    choice: ModelSelector | null;
  },
  csrf: string,
): Promise<WorkbenchSettingsSnapshot> {
  const response = await fetch("/workbench/v1/settings", {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Cadence-CSRF": csrf,
    },
    body: JSON.stringify({ action: "role", ...input }),
  });
  const value = await readJson(response);
  if (!response.ok) throw new Error(errorCode(value));
  return decodeWorkbenchSettings(value);
}

export async function saveWorkbenchPreferences(
  input: {
    epoch: string;
    defaultModel?: ModelSelector | null;
    favoriteModels?: string[];
  },
  csrf: string,
): Promise<WorkbenchSettingsSnapshot> {
  const response = await fetch("/workbench/v1/settings", {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Cadence-CSRF": csrf,
    },
    body: JSON.stringify({ action: "preferences", ...input }),
  });
  const value = await readJson(response);
  if (!response.ok) throw new Error(errorCode(value));
  return decodeWorkbenchSettings(value);
}
