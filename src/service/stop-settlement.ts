/** Bounded, per-project Workbench stop settlement records and history.
 *
 * Models two orthogonal dimensions per associated project target:
 *  1. `request`: original Stop POST delivery fact (`not-sent`, `dispatched`,
 *     `refused`, `accepted`, `unknown`) — monotonic once set, never forged.
 *  2. `settlement`: current settlement state (`pending`, `awaiting-close`,
 *     `blocked`, `settled`) paired with strictly validated `settlementVia` and
 *     `block` invariants.
 *
 * Immutable target identity (`id`, `path`, `epoch`, `ownerMark`) is hash-bound
 * into `gateway.json.stopSettlement.targetsSha256` (up to 128 deduplicated
 * targets, 1 MiB ceiling, keeping `gateway.json` strictly under 16 KiB).
 * Cross-process updates serialize via `GatewayStore`'s short `control.lock`. */
import { opendirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AssociatedStopFailure } from "./autostart.ts";
import {
  ContractError,
  closed,
  decodeHash,
  decodeId,
  integer,
  list,
  literal,
  oneOf,
  text,
} from "./contracts/core.ts";
import type { ProjectEntry as GatewayProject } from "./contracts/gateway.ts";
import type { ProcessMark } from "./liveness.ts";
import {
  encoded,
  type FileSnapshot,
  hash,
  json,
  type PrivateFiles,
  REGISTRY_BYTES,
  REGISTRY_ENTRIES,
} from "./private-files.ts";

export const STOP_SETTLEMENT_BYTES = REGISTRY_BYTES; // 1 MiB for up to 128 max-path targets
const STOP_SETTLEMENT_TARGETS = REGISTRY_ENTRIES; // 128
const STOP_HISTORY_FILES = 20;

export const STOP_BLOCK_REASONS = [
  "foreign-host",
  "owner-unresponsive",
  "holder-unknown",
  "holder-changed",
  "workers-running",
  "state-conflict",
  "registry-locked",
  "stop-unconfirmed",
  "associations-unreadable",
  "workspace-ambiguous",
] as const;

export type StopRequestFact =
  | "not-sent"
  | "dispatched"
  | "refused"
  | "accepted"
  | "unknown";

type StopSettlementState = "pending" | "awaiting-close" | "blocked" | "settled";

export type StopSettlementVia =
  | "confirmed-stop"
  | "already-stopped"
  | "healed-dead"
  | "successor-moved"
  | "independently-verified";

export interface StopTargetBlock {
  target: "project" | "registry";
  reason: AssociatedStopFailure["reason"];
  pid: number | null;
  host?: string;
}

export interface StopTargetIdentity {
  id: string;
  path: string;
  epoch: string;
  /** Observed process identity of the project owner before Stop (optional). */
  ownerMark: ProcessMark | null;
}

export interface StopTargetRecord extends StopTargetIdentity {
  request: StopRequestFact;
  settlement: StopSettlementState;
  settlementVia: StopSettlementVia | null;
  block: StopTargetBlock | null;
}

export interface StopSettlementRecord {
  schema: "cadence-workbench-stop/1";
  gatewayEpoch: string;
  revision: number;
  targetsSha256: string;
  targets: StopTargetRecord[];
}

export interface StopSettlementRef {
  file: string;
  targetsSha256: string;
}

export function stopSettlementRelativePath(gatewayEpoch: string): string {
  return `stop-settlement-v1/${decodeId(gatewayEpoch)}.json`;
}

export function isValidStopSettlementPath(path: string): boolean {
  return /^stop-settlement-v1\/[0-9a-f-]{36}\.json$/.test(path);
}

function compareTargetIdentity(
  a: { id: string; path: string; epoch: string },
  b: { id: string; path: string; epoch: string },
): number {
  return a.path === b.path
    ? a.epoch === b.epoch
      ? a.id.localeCompare(b.id)
      : a.epoch.localeCompare(b.epoch)
    : a.path.localeCompare(b.path);
}

/** Deterministic consistency digest covering ALL immutable target evidence
 * (`id`, `path`, `epoch` AND `ownerMark`). */
function computeTargetsSha256(targets: readonly StopTargetIdentity[]): string {
  const canonical = targets
    .map((t) => ({
      id: decodeHash(t.id),
      path: text(t.path, 4096, true),
      epoch: decodeId(t.epoch),
      ownerMark: decodeOptionalMark(t.ownerMark),
    }))
    .sort(compareTargetIdentity);
  return hash(encoded(canonical));
}

/** Deduplicate associated project entries by canonical `(path, epoch)` so
 * multiple directory references sharing one checkout Owner never dispatch
 * duplicate Stop POSTs. */
export function deduplicateAssociatedProjects(
  projects: readonly GatewayProject[],
): { id: string; path: string; epoch: string }[] {
  const seen = new Set<string>();
  const out: { id: string; path: string; epoch: string }[] = [];
  for (const project of projects) {
    if (project.epoch === null) continue;
    const key = `${project.path}\0${project.epoch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: project.id, path: project.path, epoch: project.epoch });
  }
  out.sort(compareTargetIdentity);
  return out;
}

function decodeOptionalMark(value: unknown): ProcessMark | null {
  if (value === null) return null;
  const obj =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : null;
  const hasDefined = (key: string) =>
    !!obj && Object.hasOwn(obj, key) && obj[key] !== undefined;
  const presentKeys = [
    "pid",
    "host",
    ...(obj && Object.hasOwn(obj, "machine") ? ["machine"] : []),
    ...(obj && Object.hasOwn(obj, "boot") ? ["boot"] : []),
    ...(obj && Object.hasOwn(obj, "started") ? ["started"] : []),
  ];
  const o = closed(value, presentKeys);
  return {
    pid: integer(o.pid, 1, 2147483647),
    host: text(o.host, 255, true),
    ...(hasDefined("machine")
      ? { machine: o.machine === null ? null : text(o.machine, 128, true) }
      : {}),
    ...(hasDefined("boot")
      ? { boot: o.boot === null ? null : text(o.boot, 128, true) }
      : {}),
    ...(hasDefined("started")
      ? { started: o.started === null ? null : text(o.started, 128, true) }
      : {}),
  };
}

function decodeBlock(value: unknown): StopTargetBlock | null {
  if (value === null) return null;
  const hasHost =
    !!value && typeof value === "object" && Object.hasOwn(value, "host");
  const o = closed(value, [
    "target",
    "reason",
    "pid",
    ...(hasHost ? ["host"] : []),
  ]);
  return {
    target: oneOf(o.target, ["project", "registry"]),
    reason: oneOf(o.reason, STOP_BLOCK_REASONS),
    pid: o.pid === null ? null : integer(o.pid, 1, 2147483647),
    ...(hasHost ? { host: text(o.host, 255, true) } : {}),
  };
}

function assertValidTargetState(target: StopTargetRecord): void {
  switch (target.settlement) {
    case "pending":
      if (
        target.request !== "not-sent" ||
        target.settlementVia !== null ||
        target.block !== null
      )
        throw new ContractError("corrupt-selected");
      break;
    case "awaiting-close":
      if (target.request !== "accepted" || target.settlementVia !== null)
        throw new ContractError("corrupt-selected");
      break;
    case "blocked":
      if (target.settlementVia !== null || target.block === null)
        throw new ContractError("corrupt-selected");
      break;
    case "settled":
      if (target.block !== null || target.settlementVia === null)
        throw new ContractError("corrupt-selected");
      if (
        target.settlementVia === "already-stopped" &&
        target.request !== "not-sent" &&
        target.request !== "refused"
      )
        throw new ContractError("corrupt-selected");
      if (
        target.settlementVia === "confirmed-stop" &&
        target.request !== "accepted"
      )
        throw new ContractError("corrupt-selected");
      if (
        target.settlementVia === "independently-verified" &&
        !["dispatched", "unknown", "accepted"].includes(target.request)
      )
        throw new ContractError("corrupt-selected");
      if (
        target.settlementVia === "healed-dead" &&
        target.request === "accepted"
      )
        throw new ContractError("corrupt-selected");
      break;
  }
}

export function decodeStopSettlement(value: unknown): StopSettlementRecord {
  const o = closed(value, [
    "schema",
    "gatewayEpoch",
    "revision",
    "targetsSha256",
    "targets",
  ]);
  const gatewayEpoch = decodeId(o.gatewayEpoch);
  const revision = integer(o.revision, 0, 1_000_000);
  const targetsSha256 = decodeHash(o.targetsSha256);
  const targets = list(o.targets, STOP_SETTLEMENT_TARGETS, (entry) => {
    const row = closed(entry, [
      "id",
      "path",
      "epoch",
      "ownerMark",
      "request",
      "settlement",
      "settlementVia",
      "block",
    ]);
    const path = text(row.path, 4096, true);
    if (resolve(path) !== path) throw new ContractError("corrupt-selected");
    const parsed: StopTargetRecord = {
      id: decodeHash(row.id),
      path,
      epoch: decodeId(row.epoch),
      ownerMark: decodeOptionalMark(row.ownerMark),
      request: oneOf(row.request, [
        "not-sent",
        "dispatched",
        "refused",
        "accepted",
        "unknown",
      ]),
      settlement: oneOf(row.settlement, [
        "pending",
        "awaiting-close",
        "blocked",
        "settled",
      ]),
      settlementVia:
        row.settlementVia === null
          ? null
          : oneOf(row.settlementVia, [
              "confirmed-stop",
              "already-stopped",
              "healed-dead",
              "successor-moved",
              "independently-verified",
            ]),
      block: decodeBlock(row.block),
    };
    assertValidTargetState(parsed);
    return parsed;
  });
  // Enforce deduplicated canonical (path, epoch) uniqueness.
  const keys = new Set<string>();
  for (const t of targets) {
    const key = `${t.path}\0${t.epoch}`;
    if (keys.has(key)) throw new ContractError("corrupt-selected");
    keys.add(key);
  }
  if (computeTargetsSha256(targets) !== targetsSha256)
    throw new ContractError("corrupt-selected");
  return {
    schema: literal(o.schema, "cadence-workbench-stop/1"),
    gatewayEpoch,
    revision,
    targetsSha256,
    targets,
  };
}

/** Validate an allowed monotonic transition from `prev` to `next`.
 * Prevents forging `request: "unknown"` into `"accepted"`, erasing `"accepted"`
 * into `"unknown"`, or mutating immutable `(id, path, epoch, ownerMark)`.
 * `settled` is terminal: once settled, a target may only be rewritten
 * identically, never regressed to another settlement state or re-evidenced
 * with a different `request` / `settlementVia` / `block`. */
export function assertValidTargetTransition(
  prev: StopTargetRecord,
  next: StopTargetRecord,
): void {
  if (
    prev.id !== next.id ||
    prev.path !== next.path ||
    prev.epoch !== next.epoch ||
    encoded(prev.ownerMark) !== encoded(next.ownerMark)
  )
    throw new ContractError("conflict");
  if (
    prev.settlement === "settled" &&
    (next.settlement !== "settled" ||
      next.request !== prev.request ||
      next.settlementVia !== prev.settlementVia ||
      encoded(next.block) !== encoded(prev.block))
  )
    throw new ContractError("conflict");
  // Request fact monotonicity:
  // - accepted -> accepted only (never erased to unknown/refused)
  // - unknown -> unknown only (never forged to accepted/refused)
  // - dispatched -> dispatched | refused | accepted | unknown (never back to not-sent)
  // - refused -> refused | dispatched (subsequent explicit Stop may dispatch anew)
  // - not-sent -> not-sent | dispatched | refused
  const allowed: Record<StopRequestFact, readonly StopRequestFact[]> = {
    "not-sent": ["not-sent", "dispatched", "refused"],
    dispatched: ["dispatched", "refused", "accepted", "unknown"],
    refused: ["refused", "dispatched"],
    accepted: ["accepted"],
    unknown: ["unknown"],
  };
  if (!allowed[prev.request].includes(next.request))
    throw new ContractError("conflict");
  assertValidTargetState(next);
}

/** Build the compact `AssociatedStopFailure` summary projected into `gateway.json`
 * and CLI replies directly from the authoritative settlement record. */
export function summarizeStopSettlement(
  record: StopSettlementRecord,
): AssociatedStopFailure | undefined {
  const unsettled = record.targets.filter((t) => t.settlement !== "settled");
  if (unsettled.length === 0) return undefined;
  const first = unsettled[0];
  const base: AssociatedStopFailure = first.block
    ? {
        target: first.block.target,
        project: first.path,
        status: "blocked",
        reason: first.block.reason,
        pid: first.block.pid,
        ...(first.block.host ? { host: first.block.host } : {}),
      }
    : {
        target: "project",
        project: first.path,
        status: "blocked",
        reason: "stop-unconfirmed",
        pid: null,
      };
  return unsettled.length > 1
    ? { ...base, failedProjects: unsettled.length }
    : base;
}

export function createInitialStopSettlement(
  gatewayEpoch: string,
  identities: readonly StopTargetIdentity[],
): StopSettlementRecord {
  const deduped = new Map<string, StopTargetIdentity>();
  for (const item of identities) {
    const key = `${item.path}\0${item.epoch}`;
    if (!deduped.has(key)) deduped.set(key, item);
  }
  const sorted = [...deduped.values()].sort(compareTargetIdentity);
  const targets: StopTargetRecord[] = sorted.map((t) => ({
    id: t.id,
    path: t.path,
    epoch: t.epoch,
    ownerMark: decodeOptionalMark(t.ownerMark),
    request: "not-sent",
    settlement: "pending",
    settlementVia: null,
    block: null,
  }));
  const record: StopSettlementRecord = {
    schema: "cadence-workbench-stop/1",
    gatewayEpoch: decodeId(gatewayEpoch),
    revision: 0,
    targetsSha256: computeTargetsSha256(targets),
    targets,
  };
  return decodeStopSettlement(record);
}

type SettlementReadResult =
  | { kind: "absent" }
  | { kind: "ok"; record: StopSettlementRecord; snapshot: FileSnapshot }
  | { kind: "corrupt"; path: string };

/** Pure readonly read & strict validation of a workbench stop-settlement file. */
export function readStopSettlementFile(
  files: PrivateFiles,
  workbenchDir: string,
  gatewayEpoch: string,
  expectedRef?: StopSettlementRef,
): SettlementReadResult {
  const rel = expectedRef?.file ?? stopSettlementRelativePath(gatewayEpoch);
  if (
    !isValidStopSettlementPath(rel) ||
    rel !== stopSettlementRelativePath(gatewayEpoch)
  )
    return { kind: "corrupt", path: join(workbenchDir, rel) };
  const fullPath = join(workbenchDir, rel);
  let snapshot: FileSnapshot | undefined;
  try {
    snapshot = files.read(fullPath, STOP_SETTLEMENT_BYTES);
  } catch {
    return { kind: "corrupt", path: fullPath };
  }
  if (!snapshot) return { kind: "absent" };
  try {
    const record = decodeStopSettlement(json(snapshot, STOP_SETTLEMENT_BYTES));
    if (record.gatewayEpoch !== gatewayEpoch)
      return { kind: "corrupt", path: fullPath };
    if (expectedRef && record.targetsSha256 !== expectedRef.targetsSha256)
      return { kind: "corrupt", path: fullPath };
    return { kind: "ok", record, snapshot };
  } catch {
    return { kind: "corrupt", path: fullPath };
  }
}

/** Check whether ANY file in `stop-settlement-v1/` for this workbench is
 * corrupt or unsettled for `gatewayEpoch`. Used by `inspect()` and `acquire()`
 * to guard Crash Points 2 and 9 (pointer missing while settlement exists). */
export function inspectOrphanSettlementFiles(
  files: PrivateFiles,
  workbenchDir: string,
  currentEpoch: string | null,
):
  | { status: "clean"; removableSettledFiles: string[] }
  | {
      status: "unsettled";
      record: StopSettlementRecord;
      snapshot: FileSnapshot;
    }
  | { status: "corrupt" } {
  const dirPath = join(workbenchDir, "stop-settlement-v1");
  if (!files.directory(dirPath))
    return { status: "clean", removableSettledFiles: [] };
  const removableSettledFiles: string[] = [];
  let dir: ReturnType<typeof opendirSync>;
  try {
    dir = opendirSync(dirPath);
  } catch {
    return { status: "corrupt" };
  }
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      if (/^pending-[0-9a-f-]{36}\.json$/.test(e.name)) continue;
      const m = /^([0-9a-f-]{36})\.json$/.exec(e.name);
      if (!m) return { status: "corrupt" };
      const fileEpoch = m[1];
      const fullPath = join(dirPath, e.name);
      const read = readStopSettlementFile(files, workbenchDir, fileEpoch);
      if (read.kind !== "ok") {
        if (currentEpoch === null || fileEpoch === currentEpoch)
          return { status: "corrupt" };
        continue;
      }
      const allSettled = read.record.targets.every(
        (t) => t.settlement === "settled",
      );
      if (fileEpoch === currentEpoch) {
        if (!allSettled)
          return {
            status: "unsettled",
            record: read.record,
            snapshot: read.snapshot,
          };
        removableSettledFiles.push(fullPath);
      } else if (allSettled) {
        removableSettledFiles.push(fullPath);
      } else {
        // An unsettled stop-settlement file for another epoch left behind
        // without a pointer must not be silently dropped.
        return { status: "corrupt" };
      }
    }
  } finally {
    dir.closeSync();
  }
  return { status: "clean", removableSettledFiles };
}

/** Bounded historical retention for settlements that finished with non-trivial
 * outcomes (e.g., `request: "unknown"` resolved via `independently-verified`,
 * or `healed-dead`) so historical request truth is never silently lost when
 * the active settlement file is cleared. */
export function archiveSettlementHistory(
  files: PrivateFiles,
  workbenchDir: string,
  record: StopSettlementRecord,
): void {
  const noteworthy = record.targets.some(
    (t) => t.request !== "accepted" || t.settlementVia !== "confirmed-stop",
  );
  if (!noteworthy) return;
  const histDir = join(workbenchDir, "stop-history-v1");
  try {
    const payload = encoded({
      schema: "cadence-workbench-stop-history/1",
      settledAt: Date.now(),
      gatewayEpoch: record.gatewayEpoch,
      targets: record.targets.map((t) => ({
        path: t.path,
        epoch: t.epoch,
        request: t.request,
        settlementVia: t.settlementVia,
      })),
    });
    const name = `${Date.now()}-${record.gatewayEpoch}.json`;
    files.create(join(histDir, name), payload, STOP_SETTLEMENT_BYTES);
    const names: string[] = [];
    const dir = opendirSync(histDir);
    try {
      for (let e = dir.readSync(); e; e = dir.readSync())
        if (/^[0-9]{13}-[0-9a-f-]{36}\.json$/.test(e.name)) names.push(e.name);
    } finally {
      dir.closeSync();
    }
    names.sort();
    for (const stale of names.slice(
      0,
      Math.max(0, names.length - STOP_HISTORY_FILES),
    ))
      rmSync(join(histDir, stale), { force: true });
  } catch {
    /* bounded audit history must not undo an already-cleared settlement */
  }
}

type PendingProjectStopLookup =
  | { kind: "none" }
  | {
      kind: "pending";
      request: "dispatched" | "unknown" | "accepted";
      gatewayEpoch: string;
    }
  | { kind: "unreadable"; reason: "associations-unreadable" };

const LEGACY_PRE_DISPATCH_REASONS = new Set([
  "foreign-host",
  "holder-unknown",
  "owner-unresponsive",
  "workers-running",
  "state-conflict",
  "registry-locked",
  "workspace-ambiguous",
]);

/** Verify a workbench recovery receipt and decode its `retiredProjects` list.
 * Shared by `GatewayStore.associatedProjects` and `inspectWorkbenchProjectLinkage`. */
export function readRetiredProjects(
  files: PrivateFiles,
  wbDir: string,
  recovery: unknown,
): Array<{ id: string; stamp: string }> {
  const r = closed(recovery, ["receipt", "sha256", "stamp"]);
  const recFile = text(r.receipt, 128, true);
  if (!/^recovery-v1\/[a-f0-9]{64}\/(?:0|[1-9][0-9]{0,2})\.json$/.test(recFile))
    throw new ContractError("corrupt-selected");
  const recSha = decodeHash(r.sha256);
  const recStamp = text(r.stamp, 512, true);
  const snap = files.read(join(wbDir, recFile), 65536);
  if (!snap || snap.identity !== recSha || snap.stamp !== recStamp)
    throw new ContractError("corrupt-selected");
  const parsedRec = json(snap, 65536) as Record<string, unknown>;
  literal(parsedRec.schema, "cadence-workbench-recovery/1");
  return list(parsedRec.retiredProjects, STOP_SETTLEMENT_TARGETS, (e) => {
    const row = closed(e, ["id", "stamp"]);
    return { id: decodeHash(row.id), stamp: text(row.stamp, 512, true) };
  });
}

type ProjectLinkage =
  | "matched-epoch"
  | "different-epoch"
  | "missing-root"
  | "unreadable";

/** Inspect `wbDir/projects/` by scanning every `.json` file (NEVER guessing a
 * filename from `hash(root)`, because real workbench project IDs are
 * `hash("directory\0" + directory)`). */
function inspectWorkbenchProjectLinkage(
  files: PrivateFiles,
  wbDir: string,
  root: string,
  epoch: string,
  recovery?: unknown,
): ProjectLinkage {
  let retired: Array<{ id: string; stamp: string }> = [];
  if (recovery !== undefined) {
    try {
      retired = readRetiredProjects(files, wbDir, recovery);
    } catch {
      return "unreadable";
    }
  }
  const projectsDir = join(wbDir, "projects");
  if (!files.directory(projectsDir)) return "unreadable";
  let pdir: ReturnType<typeof opendirSync>;
  try {
    pdir = opendirSync(projectsDir);
  } catch {
    return "unreadable";
  }
  let matchedEpoch = false;
  let sawDifferentEpochForRoot = false;
  let unreadable = false;
  let count = 0;
  try {
    for (let pe = pdir.readSync(); pe; pe = pdir.readSync()) {
      if (/^pending-[0-9a-f-]{36}\.json$/.test(pe.name)) continue;
      if (
        !pe.isFile() ||
        !/^[a-f0-9]{64}\.json$/.test(pe.name) ||
        count >= STOP_SETTLEMENT_TARGETS
      ) {
        unreadable = true;
        continue;
      }
      count++;
      try {
        const snap = files.read(join(projectsDir, pe.name));
        if (!snap) continue;
        const row = closed(json(snap), ["id", "path", "cwd", "epoch"]);
        const rowId = decodeHash(row.id);
        const rowPath = text(row.path, 4096, true);
        const rowCwd = text(row.cwd, 4096, true);
        const rowEpoch = row.epoch === null ? null : decodeId(row.epoch);
        if (
          `${rowId}.json` !== pe.name ||
          resolve(rowPath) !== rowPath ||
          resolve(rowCwd) !== rowCwd ||
          (hash(rowPath) !== rowId && hash(`directory\0${rowCwd}`) !== rowId)
        ) {
          unreadable = true;
          continue;
        }
        if (retired.some((r) => r.id === rowId && r.stamp === snap.stamp))
          continue;
        if (rowPath === root && rowEpoch !== null) {
          if (rowEpoch === epoch) matchedEpoch = true;
          else sawDifferentEpochForRoot = true;
        }
      } catch {
        unreadable = true;
      }
    }
  } finally {
    pdir.closeSync();
  }
  if (matchedEpoch) return "matched-epoch";
  if (unreadable) return "unreadable";
  return sawDifferentEpochForRoot ? "different-epoch" : "missing-root";
}

function findPendingTargetHit(
  record: StopSettlementRecord,
  root: string,
  epoch: string,
): PendingProjectStopLookup | null {
  const hit = record.targets.find(
    (t) =>
      t.path === root &&
      t.epoch === epoch &&
      t.settlement !== "settled" &&
      (t.request === "dispatched" ||
        t.request === "unknown" ||
        t.request === "accepted"),
  );
  return hit
    ? {
        kind: "pending",
        request: hit.request as "dispatched" | "unknown" | "accepted",
        gatewayEpoch: record.gatewayEpoch,
      }
    : null;
}

/** Check across workbenches in this account stateHome whether `(root, epoch)`
 * currently has an unresolved `dispatched` / `unknown` / `accepted` Stop OR
 * whether a workbench linked to `(root, epoch)` has missing/corrupt
 * stop-settlement evidence (P0-C fail-closed). */
export function findPendingProjectStop(
  files: PrivateFiles,
  root: string,
  epoch: string,
  options: {
    excludeGatewayDir?: string;
    excludeGatewayEpoch?: string;
  } = {},
): PendingProjectStopLookup {
  const workbenchesRoot = join(files.namespace, "workbenches-v1");
  if (!files.directory(workbenchesRoot)) return { kind: "none" };
  let dir: ReturnType<typeof opendirSync>;
  try {
    dir = opendirSync(workbenchesRoot);
  } catch {
    return { kind: "unreadable", reason: "associations-unreadable" };
  }
  let unreadable = false;
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      if (!/^[a-f0-9]{64}$/.test(e.name)) continue;
      const wbDir = join(workbenchesRoot, e.name);
      if (options.excludeGatewayDir && wbDir === options.excludeGatewayDir)
        continue;
      if (!files.directory(wbDir)) continue;

      // Single pass over stop-settlement-v1/ entries (ignoring transient atomic temp files).
      const settleDir = join(wbDir, "stop-settlement-v1");
      const settleNames: string[] = [];
      let settleDirUnreadable = false;
      if (files.directory(settleDir)) {
        try {
          const sd = opendirSync(settleDir);
          try {
            for (let se = sd.readSync(); se; se = sd.readSync()) {
              if (/^pending-[0-9a-f-]{36}\.json$/.test(se.name)) continue;
              settleNames.push(se.name);
            }
          } finally {
            sd.closeSync();
          }
        } catch {
          settleDirUnreadable = true;
        }
      }
      const hasSettleFiles = settleDirUnreadable || settleNames.length > 0;

      let gwEpoch: string | null = null;
      let gwRef: StopSettlementRef | undefined;
      let gwStopFailure: Record<string, unknown> | undefined;
      let gwRecovery: unknown;
      let checkedGwEpoch: string | null = null;

      // Memoize per-workbench `projects/` scan so corrupt/missing files never
      // re-scan up to 128 project entries more than once per workbench.
      let cachedLink: ProjectLinkage | undefined;
      const getLinkage = (): ProjectLinkage => {
        if (cachedLink === undefined)
          cachedLink = inspectWorkbenchProjectLinkage(
            files,
            wbDir,
            root,
            epoch,
            gwRecovery,
          );
        return cachedLink;
      };
      const markUnreadableIfLinked = () => {
        const link = getLinkage();
        if (link === "matched-epoch" || link === "unreadable") {
          unreadable = true;
          return;
        }
        if (gwStopFailure) {
          const failedCount =
            typeof gwStopFailure.failedProjects === "number"
              ? gwStopFailure.failedProjects
              : 1;
          if (
            failedCount > 1 ||
            (gwStopFailure.project === root && link === "missing-root")
          )
            unreadable = true;
        }
      };

      // 1. Inspect gateway.json for referenced stopSettlement or legacy stopFailure.
      let gwSnap: FileSnapshot | undefined;
      let gwCorrupt = false;
      try {
        gwSnap = files.read(join(wbDir, "gateway.json"));
      } catch {
        gwCorrupt = true;
      }
      if (gwCorrupt) {
        if (hasSettleFiles) markUnreadableIfLinked();
      } else if (gwSnap) {
        try {
          const parsed = json(gwSnap) as Record<string, unknown>;
          gwEpoch =
            typeof parsed.epoch === "string" ? decodeId(parsed.epoch) : null;
          gwRecovery = parsed.recovery;
          if (parsed.stopFailure && typeof parsed.stopFailure === "object")
            gwStopFailure = parsed.stopFailure as Record<string, unknown>;
          if (
            parsed.stopSettlement &&
            typeof parsed.stopSettlement === "object"
          ) {
            const refObj = parsed.stopSettlement as Record<string, unknown>;
            if (
              typeof refObj.file === "string" &&
              typeof refObj.targetsSha256 === "string"
            ) {
              gwRef = {
                file: refObj.file,
                targetsSha256: refObj.targetsSha256,
              };
            } else {
              markUnreadableIfLinked();
            }
          }
          if (gwRef && !gwEpoch) {
            markUnreadableIfLinked();
          } else if (
            gwEpoch &&
            gwEpoch !== options.excludeGatewayEpoch &&
            gwRef
          ) {
            checkedGwEpoch = gwEpoch;
            const read = readStopSettlementFile(files, wbDir, gwEpoch, gwRef);
            if (read.kind !== "ok") {
              markUnreadableIfLinked();
            } else {
              const hit = findPendingTargetHit(read.record, root, epoch);
              if (hit) return hit;
            }
          } else if (
            !gwRef &&
            gwStopFailure &&
            gwEpoch !== options.excludeGatewayEpoch
          ) {
            // Legacy stopFailure WITHOUT stopSettlement:
            // - Multi-project summary (`failedProjects > 1`) -> strict fail-closed.
            // - Single-project pre-dispatch block -> never sent Stop POST -> none.
            // - Single-project `stop-unconfirmed` -> `pending: "unknown"` when
            //   `projects/` matches `(root, epoch)`, `unreadable` if missing/damaged,
            //   none if `projects/` proves an older epoch (`different-epoch`).
            const failedCount =
              typeof gwStopFailure.failedProjects === "number"
                ? gwStopFailure.failedProjects
                : 1;
            const reason =
              typeof gwStopFailure.reason === "string"
                ? gwStopFailure.reason
                : "";
            if (failedCount > 1) {
              unreadable = true;
            } else if (reason === "stop-unconfirmed") {
              if (gwStopFailure.project === root) {
                const link = getLinkage();
                if (link === "matched-epoch") {
                  if (gwEpoch)
                    return {
                      kind: "pending",
                      request: "unknown",
                      gatewayEpoch: gwEpoch,
                    };
                  unreadable = true;
                } else if (link === "unreadable" || link === "missing-root") {
                  unreadable = true;
                }
              }
            } else if (reason === "associations-unreadable") {
              markUnreadableIfLinked();
            } else if (
              !LEGACY_PRE_DISPATCH_REASONS.has(reason) &&
              gwStopFailure.project === root
            ) {
              unreadable = true;
            }
          }
        } catch {
          if (hasSettleFiles) markUnreadableIfLinked();
        }
      }

      // 2. Inspect any remaining orphan or corrupt files in stop-settlement-v1/.
      if (settleDirUnreadable) {
        markUnreadableIfLinked();
        continue;
      }
      for (const name of settleNames) {
        const m = /^([0-9a-f-]{36})\.json$/.exec(name);
        if (!m) {
          markUnreadableIfLinked();
          continue;
        }
        const fileEpoch = m[1];
        if (
          fileEpoch === checkedGwEpoch ||
          (options.excludeGatewayEpoch &&
            fileEpoch === options.excludeGatewayEpoch)
        )
          continue;
        const read = readStopSettlementFile(files, wbDir, fileEpoch);
        if (read.kind !== "ok") {
          markUnreadableIfLinked();
          continue;
        }
        const hit = findPendingTargetHit(read.record, root, epoch);
        if (hit) return hit;
      }
    }
  } finally {
    dir.closeSync();
  }
  return unreadable
    ? { kind: "unreadable", reason: "associations-unreadable" }
    : { kind: "none" };
}
