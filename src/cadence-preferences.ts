/** User-owned Cadence settings (`~/.pi/agent/cadence/settings.json`), never
 * auth, approval or a reusable source-selection ID. Keeps default conversation
 * model, Cadence-local favorite models and workflow role model bindings
 * cleanly separated from Pi's settings.json and from service .env secrets. */
import { randomUUID } from "node:crypto";
import {
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { closed, list, nullable, text } from "./service/contracts/core.ts";
import {
  decodeRoleMap,
  type RoleMap,
  type WorkflowRole,
  workflowRoles,
} from "./service/contracts/models.ts";
import {
  type FileSnapshot,
  hash,
  METADATA_BYTES,
  PrivateFiles,
  refused,
} from "./service/private-files.ts";
import {
  ContractError,
  canonicalJson,
  decodeModelSelector,
  type ModelSelector,
  parseWireJson,
} from "./service-contract.ts";

export const MAX_FAVORITE_MODELS = 128;

export interface CadenceSettingsData {
  model: ModelSelector | null;
  favoriteModels: string[];
  roles: RoleMap<ModelSelector>;
  /** Whether this file already carries the unified v2 schema (authoritative over legacy .env roles). */
  hasUnifiedRoles: boolean;
}

export function decodeFavoriteModelKey(v: unknown): string {
  const s = text(v, 384, true);
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s) || !s.includes("/"))
    throw new ContractError("invalid");
  return s;
}

export function decodeFavoriteModels(v: unknown): string[] {
  const raw = list(v, MAX_FAVORITE_MODELS, decodeFavoriteModelKey);
  return [...new Set(raw)];
}

/** Pi follows links in its agent directory (dotfile setups link `~/.pi` or
 * `~/.pi/agent`). Resolve the existing part of that directory as Pi does,
 * then keep the no-follow private walk below it: a linked `cadence` directory
 * or `settings.json`, another owner's directory or a hard link stay refused. */
function resolveNamespace(targetDir: string): string {
  let at = resolve(targetDir);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(at), ...missing.reverse());
    } catch {
      const parent = dirname(at);
      if (parent === at) return resolve(targetDir);
      missing.push(basename(at));
      at = parent;
    }
  }
}

/** Derive the Cadence settings file path corresponding to a service `.env` path:
 * `<agentDir>/cadence/.env` -> `<agentDir>/cadence/settings.json`
 * `<agentDir>/cadence/servers/<name>.env` -> `<agentDir>/cadence/servers/<name>.settings.json`. */
export function settingsPathForConfig(configPath: string): {
  namespace: string;
  path: string;
} {
  const dir = dirname(resolve(configPath));
  const name = basename(configPath);
  const fileName =
    name === ".env"
      ? "settings.json"
      : name.endsWith(".env")
        ? `${name.slice(0, -".env".length)}.settings.json`
        : `${name}.settings.json`;
  const namespace = resolveNamespace(dir);
  return { namespace, path: join(namespace, fileName) };
}

/** Resolve the authoritative CadencePreferences store for an owner, gateway or
 * preview: explicit/named service `.env` configs map to `<name>.settings.json`,
 * while default/unconfigured owners map to `<agentDir>/cadence/settings.json`. */
export function preferencesStore(
  agentDir?: string,
  roleConfig?: string,
): CadencePreferences | null {
  if (roleConfig) return CadencePreferences.forConfig(roleConfig);
  if (agentDir) return new CadencePreferences(agentDir);
  return null;
}

// The chain itself is the generation. A synchronous choice retires every
// older remember, even one still queued or one whose disk bytes match again.
interface WriteChain {
  tail?: Promise<void>;
}
const pathWriteChains = new Map<string, WriteChain>();

async function serializePathWrite(
  path: string,
  write: (assertCurrent: () => void) => Promise<void>,
): Promise<void> {
  const chain: WriteChain = pathWriteChains.get(path) ?? {};
  pathWriteChains.set(path, chain);
  const assertCurrent = () => {
    if (pathWriteChains.get(path) !== chain)
      throw new ContractError("conflict");
  };
  const run = async () => {
    if (chain.tail) await chain.tail.catch(() => {});
    assertCurrent();
    await write(assertCurrent);
  };
  const pending = run();
  chain.tail = pending;
  try {
    await pending;
  } finally {
    if (chain.tail === pending && pathWriteChains.get(path) === chain)
      pathWriteChains.delete(path);
  }
}

export class CadencePreferences {
  readonly path: string;
  private readonly files: PrivateFiles;
  constructor(
    agentDir: string,
    explicit?: { namespace: string; path: string },
  ) {
    if (explicit) {
      this.path = explicit.path;
      this.files = new PrivateFiles(explicit.namespace, false);
    } else {
      const namespace = resolveNamespace(agentDir);
      this.path = join(namespace, "cadence", "settings.json");
      this.files = new PrivateFiles(namespace, false);
    }
  }
  static forConfig(configPath: string): CadencePreferences {
    const resolved = settingsPathForConfig(configPath);
    return new CadencePreferences(resolved.namespace, resolved);
  }
  snapshot(): FileSnapshot | undefined {
    return this.files.read(this.path);
  }
  private decode(saved: FileSnapshot): CadenceSettingsData {
    const raw = parseWireJson(saved.bytes.toString("utf8"));
    const schema = Object.getOwnPropertyDescriptor(raw ?? {}, "schema")?.value;
    if (schema === "cadence-preferences/1") {
      const o = closed(raw, ["schema", "model"]);
      return {
        model: decodeModelSelector(o.model),
        favoriteModels: [],
        roles: {},
        hasUnifiedRoles: false,
      };
    }
    if (schema === "cadence-settings/2") {
      const o = closed(raw, [
        "schema",
        "model",
        ...(Object.hasOwn(raw ?? {}, "favoriteModels")
          ? ["favoriteModels"]
          : []),
        ...(Object.hasOwn(raw ?? {}, "roles") ? ["roles"] : []),
      ]);
      const roles =
        o.roles === undefined
          ? {}
          : decodeRoleMap(o.roles, decodeModelSelector);
      // Only active workflow roles are writable/authoritative in v2 settings.
      const activeRoles: RoleMap<ModelSelector> = {};
      for (const role of workflowRoles)
        if (roles[role]) activeRoles[role] = roles[role];
      return {
        model: nullable(o.model, decodeModelSelector),
        favoriteModels:
          o.favoriteModels === undefined
            ? []
            : decodeFavoriteModels(o.favoriteModels),
        roles: activeRoles,
        hasUnifiedRoles: true,
      };
    }
    throw new ContractError("corrupt-selected");
  }
  readSettings(): CadenceSettingsData {
    const saved = this.files.read(this.path);
    if (!saved) {
      return {
        model: null,
        favoriteModels: [],
        roles: {},
        hasUnifiedRoles: false,
      };
    }
    return this.decode(saved);
  }
  read(): ModelSelector | null {
    return this.readSettings().model;
  }
  private encode(data: {
    model: ModelSelector | null;
    favoriteModels: readonly string[];
    roles: RoleMap<ModelSelector>;
    forceV2?: boolean;
  }): string {
    const model = data.model ? decodeModelSelector(data.model) : null;
    const favoriteModels = decodeFavoriteModels(data.favoriteModels);
    const roles: RoleMap<ModelSelector> = {};
    for (const role of workflowRoles) {
      const entry = data.roles[role];
      if (entry) roles[role] = decodeModelSelector(entry);
    }
    if (
      !data.forceV2 &&
      model !== null &&
      favoriteModels.length === 0 &&
      Object.keys(roles).length === 0
    ) {
      return canonicalJson({
        schema: "cadence-preferences/1",
        model,
      });
    }
    return canonicalJson({
      schema: "cadence-settings/2",
      model,
      ...(favoriteModels.length ? { favoriteModels } : {}),
      ...(Object.keys(roles).length ? { roles } : {}),
    });
  }
  private commit(
    previous: FileSnapshot | undefined,
    bytes: string | undefined,
  ): void {
    if (bytes !== undefined && previous?.bytes.toString("utf8") !== bytes) {
      if (previous) this.files.replace(this.path, previous, bytes);
      else this.files.create(this.path, bytes);
    }
    pathWriteChains.delete(this.path);
  }
  /** Implicit remembering: validate an existing user file, including its
   * schema, before replacing it; never silently replace an unreadable one. */
  private remember(model: ModelSelector) {
    const selected = decodeModelSelector(model);
    const previous = this.files.read(this.path);
    const current = previous ? this.decode(previous) : null;
    if (
      current?.model &&
      canonicalJson(current.model) === canonicalJson(selected)
    )
      return { previous, bytes: undefined };
    const bytes = this.encode({
      model: selected,
      favoriteModels: current?.favoriteModels ?? [],
      roles: current?.roles ?? {},
      forceV2: current?.hasUnifiedRoles,
    });
    return { previous, bytes };
  }
  save(model: ModelSelector): void {
    const { previous, bytes } = this.remember(model);
    this.commit(previous, bytes);
  }
  /** Non-blocking best-effort remembering for live service model switches:
   * keeps the exact same safety/schema guards while offloading fsync off the
   * event loop so chooseModel replies return immediately. Serialized per path. */
  async saveAsync(model: ModelSelector): Promise<void> {
    if (process.platform === "win32") return this.save(model);
    return serializePathWrite(this.path, async (assertCurrent) => {
      const { previous, bytes } = this.remember(model);
      if (bytes === undefined) return;
      if (Buffer.byteLength(bytes) > METADATA_BYTES)
        throw new ContractError("oversize");
      const dir = dirname(this.path);
      this.files.directory(dir, true);
      const target = join(dir, `pending-${randomUUID()}.json`);
      const fh = await open(target, "wx", 0o600);
      const ownsTarget = () => {
        const opened = fstatSync(fh.fd, { bigint: true });
        const named = lstatSync(target, {
          bigint: true,
          throwIfNoEntry: false,
        });
        return (
          named?.dev === opened.dev &&
          named.ino === opened.ino &&
          opened.nlink === 1n
        );
      };
      let published = false;
      try {
        await fh.writeFile(bytes);
        await fh.sync();
        // No yield between the final snapshot/generation checks and publication.
        // A first save must not expose partial JSON or clobber a concurrent create.
        this.files.assert(this.path, previous);
        assertCurrent();
        if (!ownsTarget()) refused();
        if (previous) renameSync(target, this.path);
        else {
          linkSync(target, this.path);
          unlinkSync(target);
        }
        published = true;
        const result = this.files.read(this.path);
        if (!result || result.identity !== hash(bytes)) refused();
      } finally {
        try {
          if (!published && ownsTarget()) unlinkSync(target);
        } finally {
          await fh.close();
        }
      }
      const dirHandle = await open(
        dir,
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    });
  }
  /** An explicit user model selection. It atomically replaces a regular file
   * whose contents are corrupt or unsupported, since the user just chose the
   * replacement; unsafe targets such as links are still refused. */
  choose(model: ModelSelector): void {
    const previous = this.files.read(this.path);
    let existing: CadenceSettingsData | null = null;
    if (previous) {
      try {
        existing = this.decode(previous);
      } catch {
        existing = null;
      }
    }
    const bytes = this.encode({
      model,
      favoriteModels: existing?.favoriteModels ?? [],
      roles: existing?.roles ?? {},
      forceV2: existing?.hasUnifiedRoles,
    });
    this.commit(previous, bytes);
  }
  /** Optimistically update one workflow role model in settings.json, optionally
   * seeding legacy `.env` roles on the first migration into v2. */
  saveRole(
    role: WorkflowRole,
    expected: ModelSelector | null,
    choice: ModelSelector | null,
    seedLegacyRoles?: RoleMap<ModelSelector>,
  ): CadenceSettingsData {
    const previous = this.files.read(this.path);
    const current = previous
      ? this.decode(previous)
      : {
          model: null,
          favoriteModels: [],
          roles: {},
          hasUnifiedRoles: false,
        };
    const baseRoles: RoleMap<ModelSelector> = current.hasUnifiedRoles
      ? { ...current.roles }
      : { ...(seedLegacyRoles ?? {}), ...current.roles };
    if (canonicalJson(baseRoles[role] ?? null) !== canonicalJson(expected))
      throw new ContractError("stale");
    if (choice) baseRoles[role] = decodeModelSelector(choice);
    else delete baseRoles[role];
    const next: CadenceSettingsData = {
      model: current.model,
      favoriteModels: current.favoriteModels,
      roles: baseRoles,
      hasUnifiedRoles: true,
    };
    this.commit(previous, this.encode({ ...next, forceV2: true }));
    return next;
  }
  /** Atomically update defaultModel and/or favoriteModels while keeping roles intact.
   * Writes unified `cadence-settings/2` schema so returned and persisted states match.
   * When `replaceCorrupt` is true (explicit user replacement), an unreadable regular
   * file is atomically replaced instead of refusing; unsafe links stay refused. */
  savePreferences(
    patch: {
      defaultModel?: ModelSelector | null;
      favoriteModels?: readonly string[];
    },
    seedLegacyRoles?: RoleMap<ModelSelector>,
    options?: { replaceCorrupt?: boolean },
  ): CadenceSettingsData {
    const previous = this.files.read(this.path);
    let current: CadenceSettingsData;
    if (previous) {
      try {
        current = this.decode(previous);
      } catch (error) {
        if (!options?.replaceCorrupt) throw error;
        current = {
          model: null,
          favoriteModels: [],
          roles: {},
          hasUnifiedRoles: false,
        };
      }
    } else {
      current = {
        model: null,
        favoriteModels: [],
        roles: {},
        hasUnifiedRoles: false,
      };
    }
    const baseRoles: RoleMap<ModelSelector> = current.hasUnifiedRoles
      ? { ...current.roles }
      : { ...(seedLegacyRoles ?? {}), ...current.roles };
    const next: CadenceSettingsData = {
      model:
        patch.defaultModel === undefined
          ? current.model
          : patch.defaultModel
            ? decodeModelSelector(patch.defaultModel)
            : null,
      favoriteModels:
        patch.favoriteModels === undefined
          ? current.favoriteModels
          : decodeFavoriteModels(patch.favoriteModels),
      roles: baseRoles,
      hasUnifiedRoles: true,
    };
    this.commit(previous, this.encode({ ...next, forceV2: true }));
    return next;
  }
}
