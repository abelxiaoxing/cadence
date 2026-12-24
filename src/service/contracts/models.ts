import {
  bool,
  canonicalJson,
  closed,
  decodeId,
  integer,
  invalid,
  LIMITS,
  list,
  nullable,
  oneOf,
  text,
} from "./core.ts";
import {
  decodeModelApi,
  decodeModelSelection,
  decodeModelSelector,
  type ModelSelection,
  type ModelSelector,
  thinkingLevels,
} from "./domain.ts";

export const workflowRoles = [
  "coordinator",
  "planning",
  "implementation",
  "research",
] as const;
export const recordedRoles = [
  ...workflowRoles,
  "knowledge",
  "diagnosis",
  "review",
] as const;
export type WorkflowRole = (typeof workflowRoles)[number];
export type RoleMap<T> = Partial<Record<(typeof recordedRoles)[number], T>>;
export function decodeRoleMap<T>(
  value: unknown,
  decode: (v: unknown) => T,
): RoleMap<T> {
  const keys = recordedRoles.filter((role) => Object.hasOwn(value ?? {}, role));
  const o = closed(value, keys);
  return Object.fromEntries(keys.map((role) => [role, decode(o[role])]));
}
/** An explicitly configured selector and the exact Pi source approved for it.
 * Null means unavailable, not inheritance. Only an absent role inherits. */
export interface RoleBinding {
  requested: ModelSelector;
  selected: ModelSelection | null;
}
export function decodeRoleBinding(v: unknown): RoleBinding {
  const o = closed(v, ["requested", "selected"]);
  return {
    requested: decodeModelSelector(o.requested),
    selected: nullable(o.selected, decodeModelSelection),
  };
}
export function modelLabel(m: ModelSelector): string {
  return `${m.provider}/${m.model} · ${m.api} · ${m.thinking}`;
}
export function readableRoleModels(
  roles: RoleMap<RoleBinding> | undefined,
  inherited: string,
  archived = false,
): string {
  return (
    archived
      ? recordedRoles.filter(
          (role) =>
            workflowRoles.some((active) => active === role) || roles?.[role],
        )
      : workflowRoles
  )
    .map((role) => `${role}: ${roleLabel(roles?.[role], inherited)}`)
    .join("\n");
}
export function roleLabel(
  binding: RoleBinding | undefined,
  inherited: string,
): string {
  if (!binding) return `Conversation model: ${inherited}`;
  if (!binding.selected) return `Unavailable: ${modelLabel(binding.requested)}`;
  return (
    modelLabel(binding.selected) +
    (binding.selected.thinking !== binding.requested.thinking
      ? ` (requested ${binding.requested.thinking})`
      : "")
  );
}

/** A conversation's identity: the Pi session id shared with the terminal. */
export function decodeSessionId(v: unknown): string {
  const s = text(v, 128, true);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(s)) invalid();
  return s;
}

/** A conversation location is not an execution grant or a filesystem sandbox. */
export interface ConversationLocation {
  id: string;
  cwd: string;
}
export interface ConversationContext extends ConversationLocation {
  revision: number;
  model: ModelSelector | null;
}
export interface ExecutionContext {
  cwd: string;
  checkoutRoot: string;
  version: ChoiceVersion;
  model: ModelSelection | null;
}
export function decodeConversationLocation(v: unknown): ConversationLocation {
  const o = closed(v, ["id", "cwd"]);
  return { id: decodeSessionId(o.id), cwd: text(o.cwd, 4096, true) };
}
export function decodeConversationContext(v: unknown): ConversationContext {
  const o = closed(v, ["id", "cwd", "revision", "model"]);
  return {
    id: decodeSessionId(o.id),
    cwd: text(o.cwd, 4096, true),
    revision: integer(o.revision, 0, Number.MAX_SAFE_INTEGER - 1),
    model: nullable(o.model, decodeModelSelector),
  };
}
export function decodeExecutionContext(v: unknown): ExecutionContext {
  const o = closed(v, ["cwd", "checkoutRoot", "version", "model"]);
  return {
    cwd: text(o.cwd, 4096, true),
    checkoutRoot: text(o.checkoutRoot, 4096, true),
    version: decodeChoiceVersion(o.version),
    model: nullable(o.model, decodeModelSelection),
  };
}
export interface ChoiceVersion {
  /** Omitted only by explicit low-level native default-slot requests and retained records. */
  conversation?: ConversationLocation;
  epoch: string;
  accessGeneration: number;
  configRev: number;
  catalogId: string;
}
export interface ModelChoiceState {
  version: ChoiceVersion;
  selected: ModelSelection | null;
}
export type ModelAuthSource = "oauth" | "api_key" | "config" | "environment";

export interface ModelCandidate {
  images?: boolean;
  /** The model's context window in tokens, when its source states one. */
  contextWindow?: number;
  /** Optional display name (e.g. "Gemini Neon") when distinct or provided by Pi. */
  name?: string;
  /** Optional Pi catalog label. */
  label?: string;
  /** Optional Pi catalog search rank (lower ranks higher in tie-breaks). */
  rank?: number;
  /** How this provider is authenticated (OAuth sign-in, stored key, models.json or env/ambient). */
  authSource?: ModelAuthSource;
  /** True when matched by Pi's `enabledModels` (scoped-models) setting. */
  scoped?: boolean;
  provider: string;
  model: string;
  api: ModelSelection["api"] | null;
  thinking: {
    level: ModelSelection["thinking"];
    selectable: boolean;
  }[];
  eligibility: "candidate" | "unsupported" | "auth-unavailable";
}
export interface ModelSdkInfo {
  version: string;
  source: "managed" | "bundled";
}
/** Credential-free discovery only: no owner version or installed selection. */
export interface ModelPreview {
  status: "complete" | "capacity";
  entries: ModelCandidate[];
  /** Models left out because a provider/model ID contains a known credential
   * literal or control characters; never their identifiers. */
  withheld: number;
  /** The saved preference that the next Send would install, read only and
   * offered only when it names a selectable entry of this catalog. */
  remembered: ModelSelector | null;
  /** Active Pi SDK version/source observed during discovery, when known. */
  sdk?: ModelSdkInfo;
}
export interface ModelCatalog extends ModelChoiceState, ModelPreview {}
export interface ChooseModelRequest {
  expected: ChoiceVersion;
  choice: ModelSelector;
}
export function decodeChoiceVersion(value: unknown): ChoiceVersion {
  const o = closed(value, [
    "epoch",
    "accessGeneration",
    "configRev",
    "catalogId",
    ...(Object.hasOwn(value ?? {}, "conversation") ? ["conversation"] : []),
  ]);
  return {
    ...(o.conversation === undefined
      ? {}
      : { conversation: decodeConversationLocation(o.conversation) }),
    epoch: decodeId(o.epoch),
    accessGeneration: integer(o.accessGeneration, 1),
    configRev: integer(o.configRev, 1),
    catalogId: decodeId(o.catalogId),
  };
}
export function decodeModelChoiceState(value: unknown): ModelChoiceState {
  canonicalJson({ kind: "ok", value }, LIMITS.pageBytes);
  const o = closed(value, ["version", "selected"]);
  return {
    version: decodeChoiceVersion(o.version),
    selected: nullable(o.selected, decodeModelSelection),
  };
}
export function decodeChooseModelRequest(value: unknown): ChooseModelRequest {
  canonicalJson(value);
  const o = closed(value, ["expected", "choice"]);
  return {
    expected: decodeChoiceVersion(o.expected),
    choice: decodeModelSelector(o.choice),
  };
}
const AUTH_SOURCES = ["oauth", "api_key", "config", "environment"] as const;

export function decodeModelCandidate(value: unknown): ModelCandidate {
  const o = closed(value, [
    "provider",
    "model",
    "api",
    "thinking",
    "eligibility",
    ...(Object.hasOwn(value ?? {}, "images") ? ["images"] : []),
    ...(Object.hasOwn(value ?? {}, "contextWindow") ? ["contextWindow"] : []),
    ...(Object.hasOwn(value ?? {}, "name") ? ["name"] : []),
    ...(Object.hasOwn(value ?? {}, "label") ? ["label"] : []),
    ...(Object.hasOwn(value ?? {}, "rank") ? ["rank"] : []),
    ...(Object.hasOwn(value ?? {}, "authSource") ? ["authSource"] : []),
    ...(Object.hasOwn(value ?? {}, "scoped") ? ["scoped"] : []),
  ]);
  const candidate: ModelCandidate = {
    ...(o.images === undefined ? {} : { images: bool(o.images) }),
    ...(o.contextWindow === undefined
      ? {}
      : { contextWindow: integer(o.contextWindow, 1) }),
    ...(o.name === undefined ? {} : { name: text(o.name, 256, true) }),
    ...(o.label === undefined ? {} : { label: text(o.label, 128, true) }),
    ...(o.rank === undefined ? {} : { rank: integer(o.rank, 0, 10000) }),
    ...(o.authSource === undefined
      ? {}
      : { authSource: oneOf(o.authSource, AUTH_SOURCES) }),
    ...(o.scoped === undefined ? {} : { scoped: bool(o.scoped) }),
    provider: text(o.provider, 128, true),
    model: text(o.model, 256, true),
    api: nullable(o.api, decodeModelApi),
    thinking: list(o.thinking, 7, (v) => {
      const t = closed(v, ["level", "selectable"]);
      return {
        level: oneOf(t.level, thinkingLevels),
        selectable: bool(t.selectable),
      };
    }),
    eligibility: oneOf(o.eligibility, [
      "candidate",
      "unsupported",
      "auth-unavailable",
    ]),
  };
  if (
    new Set(candidate.thinking.map((t) => t.level)).size !==
      candidate.thinking.length ||
    candidate.thinking.some(
      (t) =>
        t.selectable &&
        (candidate.api === null || candidate.eligibility !== "candidate"),
    ) ||
    (candidate.eligibility === "candidate" &&
      !candidate.thinking.some((t) => t.selectable))
  )
    invalid();
  return candidate;
}
/** The selectable level nearest `wanted` in the fixed vocabulary order
 * (off < minimal < low < medium < high < xhigh < max); ties resolve to the
 * lower level. Null when no level is selectable. */
export function nearestSelectableThinkingLevel(
  thinking: readonly {
    level: ModelSelection["thinking"];
    selectable: boolean;
  }[],
  wanted: string,
): ModelSelector["thinking"] | null {
  const at = (level: ModelSelection["thinking"]) =>
    thinkingLevels.indexOf(level);
  const wantedAt = at(wanted as ModelSelection["thinking"]);
  const nearest = thinking
    .filter((t) => t.selectable)
    .sort((a, b) => at(a.level) - at(b.level))
    .reduce<(typeof thinking)[number] | null>(
      (best, t) =>
        best === null ||
        Math.abs(at(t.level) - wantedAt) < Math.abs(at(best.level) - wantedAt)
          ? t
          : best,
      null,
    );
  return nearest === null ? null : nearest.level;
}
/** Whether a catalog offers this exact selector as a selectable choice. */
export function catalogOffers(
  entries: readonly ModelCandidate[],
  selector: ModelSelector,
): boolean {
  return entries.some(
    (e) =>
      e.provider === selector.provider &&
      e.model === selector.model &&
      e.api === selector.api &&
      e.thinking.some((t) => t.selectable && t.level === selector.thinking),
  );
}
function decodeModelSdkInfo(value: unknown): ModelSdkInfo {
  const o = closed(value, ["version", "source"]);
  return {
    version: text(o.version, 64, true),
    source: oneOf(o.source, ["managed", "bundled"]),
  };
}
export function decodeModelPreview(value: unknown): ModelPreview {
  canonicalJson({ kind: "ok", value }, LIMITS.catalogBytes);
  const o = closed(value, [
    "status",
    "entries",
    "withheld",
    "remembered",
    ...(Object.hasOwn(value ?? {}, "sdk") ? ["sdk"] : []),
  ]);
  const entries = list(
    o.entries,
    LIMITS.maxCatalogEntries,
    decodeModelCandidate,
  );
  const remembered = nullable(o.remembered, decodeModelSelector);
  const status = oneOf(o.status, ["complete", "capacity"]);
  const withheld = integer(o.withheld, 0, LIMITS.maxCatalogEntries);
  if (
    (status === "capacity" && (entries.length || withheld)) ||
    entries.length + withheld > LIMITS.maxCatalogEntries ||
    new Set(entries.map((e) => canonicalJson([e.provider, e.model]))).size !==
      entries.length ||
    (remembered && !catalogOffers(entries, remembered))
  )
    invalid();
  return {
    status,
    entries,
    withheld,
    remembered,
    ...(o.sdk === undefined ? {} : { sdk: decodeModelSdkInfo(o.sdk) }),
  };
}

export function decodeModelCatalog(value: unknown): ModelCatalog {
  const o = closed(value, [
    "version",
    "selected",
    "status",
    "entries",
    "withheld",
    "remembered",
    ...(Object.hasOwn(value ?? {}, "sdk") ? ["sdk"] : []),
  ]);
  const { version, selected, ...preview } = o;
  canonicalJson({ kind: "ok", value }, LIMITS.catalogBytes);
  return {
    ...decodeModelPreview(preview),
    version: decodeChoiceVersion(version),
    selected: nullable(selected, decodeModelSelection),
  };
}
