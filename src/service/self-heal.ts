/** Startup self-healing and unified identity/evidence analysis.
 * A Cadence process that ended without its orderly Stop (power loss, shutdown,
 * crash, kill) leaves its locks and registration behind. Whatever this module
 * can prove dead (without identity conflicts) is reclaimed automatically,
 * leftover worker processes of a dead owner are stopped by exact identity, and
 * damaged private files are archived before a clean start.
 *
 * Readonly inspection (`inspect*`) and actual mutation (`heal*`) are separated
 * at the type level so a readonly `reclaimable` prediction can never be treated
 * as completed settlement. Interactive recovery uses target-scoped, snapshot-
 * bound `ScopedGrant` values rather than broad boolean flags. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, opendirSync, rmdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  canonicalAmbientRoot,
  projectWorktreeRoot,
  removeDirectoryTreeSafe,
  toWindowsLongPath,
  withinWorkspace,
} from "../workspace.ts";
import {
  ContractError,
  closed,
  decodeId,
  integer,
  parseWireJson,
  text,
} from "./contracts/core.ts";
import {
  decodeEpicLedger,
  decodeWaveDetailV2,
  type EpicLedger,
  epicCheckpointRef,
  hashMilestoneKey,
  isEpicLedgerV2,
} from "./contracts/epic.ts";
import { decodeWorkflowRun, type WorkflowRun } from "./contracts/workflow.ts";
import {
  decodeOwnerConfig,
  decodeRegistration,
  decodeRegistryLock,
  decodeReservation,
  markedKeys,
  type Registration,
  type Reservation,
  rootsOverlap,
  type ServiceCoordination,
  waitForRegistry,
} from "./coordination.ts";
import type { GatewayStore } from "./gateway-store.ts";
import {
  bootId,
  decodeMarkFields,
  type Holder,
  holderState,
  machineId,
  machineRelation,
  type ProcessMark,
  sameRecordedIdentity,
  selfMark,
  stampTime,
  stopProcessGroup,
} from "./liveness.ts";
import {
  encoded,
  type FileSnapshot,
  hash,
  json,
  REGISTRY_ENTRIES,
} from "./private-files.ts";
import { ProcessLedger } from "./process-ledger.ts";
import {
  type RecoveryEvent,
  RecoveryLog,
  strayTemporaries,
} from "./recovery-log.ts";
import {
  type AuthorizedDeliveryResource,
  deliveryResourceRoots,
  type ProjectDeliveryEpoch,
  projectDeliveryResourceEpochs,
  recoverDeliveryResources,
  worktreeIdentity,
} from "./repository-coordination.ts";
import { gitAnswer, gitRead } from "./workflow-git.ts";
import { parseWorktrees } from "./workflow-landing.ts";

export type HealBlock =
  /** The user's decision applies to the observed holder, not its replacement. */
  | "holder-changed"
  /** The recorded holder runs on another host (shared or copied state). */
  | "foreign-host"
  /** The owner process is running but does not answer. */
  | "owner-unresponsive"
  /** A PID or state record exists that can neither be identified nor shown absent. */
  | "holder-unknown"
  /** Leftover worker processes did not stop or their ledger is unverifiable. */
  | "workers-running"
  /** Multiple valid active records contradict each other (split-brain/mixed state). */
  | "state-conflict";

export type HolderKey =
  | "registry-lock"
  | "workbench-control-lock"
  | `workbench:${string}`
  | `project-owner:${string}`
  | `delivery-epoch:${string}`;

export interface BlockedHolder {
  key: HolderKey;
  scope: "registry" | "workbench" | "project";
  root: string | null;
  reason: HealBlock;
  /** Confirmable action for this exact holder, or null when never confirmable. */
  action: "stop-unresponsive" | "take-over" | null;
  epoch: string | null;
  pid: number | null;
  host?: string;
  machine?: string | null;
  /** Number of resources (e.g., shared delivery locks) tied to this holder. */
  resourceCount?: number;
  /** Number of exact-identity local same-boot worker processes that will be
   * stopped if this confirmation is accepted (prompt must disclose signaling). */
  localWorkersToStop?: number;
  /** Number of foreign-host worker records archived without signaling. */
  foreignWorkerRecords?: number;
  /** Digest of the exact files observed for this holder. */
  snapshotDigest: string;
  /** Exact per-resource snapshots for delivery locks requiring explicit grant. */
  deliveryResources?: ReadonlyMap<string, AuthorizedDeliveryResource>;
  /** Human-oriented explanation for non-confirmable failures (e.g. conflicts). */
  detail?: string;
}

/** Memory-only, single-operation authorization bound to one exact observed
 * holder and its disk snapshots. Never persisted, never shared across targets. */
export interface ScopedGrant {
  readonly action: "stop-unresponsive" | "take-over";
  readonly key: HolderKey;
  readonly scope: "registry" | "workbench" | "project";
  readonly root: string | null;
  readonly epoch: string | null;
  readonly pid: number | null;
  readonly snapshotDigest: string;
  readonly deliveryResources?: ReadonlyMap<string, AuthorizedDeliveryResource>;
}

/** Synchronous pre-mutation authority check supplied by outer coordinators
 * (e.g. workbench stop settlement verifying gateway epoch & associations). */
export interface AuthorityGuard {
  assertCurrent(): boolean;
}

/** Readonly classification returned ONLY by `inspect*`. May contain
 * `reclaimable` to preview what automatic recovery would do, and NEVER proves
 * that any recovery or worker shutdown actually occurred. */
export type InspectOutcome =
  | { kind: "inspect"; status: "clean" }
  | { kind: "inspect"; status: "live"; epoch: string | null }
  | {
      kind: "inspect";
      status: "reclaimable";
      cause: RecoveryEvent["cause"];
      workers: number;
      epoch: string | null;
    }
  | {
      kind: "inspect";
      status: "blocked";
      reason: HealBlock;
      pid: number | null;
      host?: string;
      primary: BlockedHolder;
      holders: readonly BlockedHolder[];
      snapshotDigest: string;
    };

/** Result of an actual recovery pass (`heal*`). Intentionally omits
 * `reclaimable`: a caller cannot confuse a readonly prediction with real heal. */
export type HealExecutionOutcome =
  | { kind: "heal"; status: "clean" }
  | { kind: "heal"; status: "live"; epoch: string | null }
  | { kind: "heal"; status: "healed"; event: RecoveryEvent }
  | {
      kind: "heal";
      status: "blocked";
      reason: HealBlock;
      pid: number | null;
      host?: string;
      detail?: string;
    };

export type HealOutcome = InspectOutcome | HealExecutionOutcome;

export function grantFromBlocked(holder: BlockedHolder): ScopedGrant | null {
  if (!holder.action) return null;
  return {
    action: holder.action,
    key: holder.key,
    scope: holder.scope,
    root: holder.root,
    epoch: holder.epoch,
    pid: holder.pid,
    snapshotDigest: holder.snapshotDigest,
    ...(holder.deliveryResources
      ? { deliveryResources: holder.deliveryResources }
      : {}),
  };
}

export function grantMap(
  grants: Iterable<ScopedGrant>,
): ReadonlyMap<HolderKey, ScopedGrant> {
  const map = new Map<HolderKey, ScopedGrant>();
  for (const grant of grants) map.set(grant.key, grant);
  return map;
}

export interface InspectOptions {
  /** Scope project inspection strictly to one exact associated epoch. */
  expectedEpoch?: string;
  /** Answers true when the recorded owner replies on its authenticated route. */
  responsive?: () => Promise<boolean>;
  /** Short wait for a live short lock (registry/control) to clear (default 250ms). */
  liveWaitMs?: number;
}

export interface HealOptions {
  /** Scope recovery strictly to one exact associated epoch. */
  expectedEpoch?: string;
  /** Answers true when the recorded owner replies on its authenticated route. */
  responsive?: () => Promise<boolean>;
  /** Explicit per-holder authorizations obtained after inspecting this exact snapshot. */
  grants?: ReadonlyMap<HolderKey, ScopedGrant>;
  /** Full snapshot digest captured at inspection when grants were collected. */
  expectedSnapshotDigest?: string;
  /** Outer authority guard re-checked synchronously before every irreversible mutation. */
  authority?: AuthorityGuard;
  /** Short wait for a live short lock to clear (default 250ms). */
  liveWaitMs?: number;
}

const healChangedHolder: HealExecutionOutcome = {
  kind: "heal",
  status: "blocked",
  reason: "holder-changed",
  pid: null,
};

interface Read<T> {
  path: string;
  snapshot: FileSnapshot;
  /** Null when the bytes cannot be decoded. */
  value: T | null;
}

/** Snapshot identity includes every byte (including tokens), inode and
 * timestamps. For an unsafe entry compare lstat metadata without following it. */
export function fileIdentity(
  path: string,
  file: Read<unknown> | FileSnapshot | "unreadable" | undefined,
): string | null {
  if (!file) return null;
  if (file === "unreadable") {
    try {
      const st = lstatSync(path, { bigint: true });
      return `unreadable:${st.dev}:${st.ino}:${st.size}:${st.mode}:${st.ctimeNs}:${st.mtimeNs}`;
    } catch {
      return "unreadable:missing";
    }
  }
  const snap = "snapshot" in file ? file.snapshot : file;
  return `${snap.identity}:${snap.stamp}`;
}

/** A confirmation must not outlive a change to the selected launch files,
 * even when the owner registration itself was left in place. */
function selectionIdentity(files: ServiceCoordination["files"], path: string) {
  try {
    return fileIdentity(path, files.read(path));
  } catch {
    return fileIdentity(path, "unreadable");
  }
}

function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function readFile<T>(
  files: ServiceCoordination["files"],
  path: string,
  decode: (value: unknown) => T,
  maximum?: number,
): Read<T> | undefined | "unreadable" {
  let snapshot: FileSnapshot | undefined;
  try {
    snapshot = files.read(path, maximum);
  } catch {
    return "unreadable";
  }
  if (!snapshot) return undefined;
  const bytes = snapshot;
  return {
    path,
    snapshot: bytes,
    value: attempt(() => decode(json(bytes, maximum))),
  };
}

interface OwnerLockValue extends ProcessMark {
  epoch: string;
  token: string;
}

interface CheckoutLockValue extends ProcessMark {
  epoch: null;
  token?: string;
  root?: string;
}

function decodeOwnerLock(value: unknown): OwnerLockValue {
  const o = closed(
    value,
    markedKeys(value, ["schema", "epoch", "token", "pid", "host"]),
  );
  if (o.schema !== "cadence-service-owner-lock/1")
    throw new ContractError("corrupt-selected");
  return {
    epoch: decodeId(o.epoch),
    token: decodeId(o.token),
    pid: integer(o.pid, 1, 2147483647),
    host: text(o.host, 255, true),
    ...decodeMarkFields(o),
  };
}

function decodeCheckoutLock(value: unknown): CheckoutLockValue {
  if (!value || typeof value !== "object")
    throw new ContractError("corrupt-selected");
  const o = value as Record<string, unknown>;
  if (o.schema !== "cadence-assistant-lock/1")
    throw new ContractError("corrupt-selected");
  const token =
    typeof o.token === "string"
      ? (attempt(() => decodeId(o.token)) ?? undefined)
      : undefined;
  const root =
    typeof o.root === "string" && isAbsolute(o.root) ? o.root : undefined;
  return {
    epoch: null,
    ...(token ? { token } : {}),
    ...(root ? { root } : {}),
    pid: integer(o.pid, 1, 2147483647),
    host: text(o.host, 255, true),
    ...decodeMarkFields(o),
  };
}

function decodeRegistrationLenient(value: unknown): Registration {
  const o = value as Registration;
  if (
    o?.schema !== "cadence-service-registration/1" ||
    !["idle", "stopping", "quarantined", "stopped"].includes(o.phase)
  )
    throw new ContractError("corrupt-selected");
  integer(o.pid, 1, 2147483647);
  text(o.host, 255, true);
  if (o.machine !== undefined && o.machine !== null) text(o.machine, 128, true);
  decodeId(o.epoch);
  return o;
}

/** Combine every recorded holder: all must be dead to reclaim. */
function combine(holders: Holder[]): Holder & { worst: Holder["state"] } {
  const order: Holder["state"][] = ["foreign", "unknown", "live", "dead"];
  const worst =
    order.find((state) => holders.some((h) => h.state === state)) ?? "dead";
  return {
    state: worst,
    worst,
    reboot: holders.length > 0 && holders.every((h) => h.reboot),
  };
}

const CORRUPT_LEDGER_DETAIL =
  "worker tracking record is unreadable; wait for any running workers to finish or restart the machine";

function blockedInspect(
  holders: readonly BlockedHolder[],
  snapshotDigest: string,
): InspectOutcome {
  const primary = holders.find((h) => h.action === null) ?? holders[0];
  return {
    kind: "inspect",
    status: "blocked",
    reason: primary.reason,
    pid: primary.pid,
    ...(primary.host ? { host: primary.host } : {}),
    primary,
    holders,
    snapshotDigest,
  };
}

function blockedOrChanged(
  hasGrants: boolean,
  reason: HealBlock,
  pid: number | null,
  host?: string,
  detail?: string,
): HealExecutionOutcome {
  if (hasGrants) return healChangedHolder;
  return {
    kind: "heal",
    status: "blocked",
    reason,
    pid,
    ...(host ? { host } : {}),
    ...(detail ? { detail } : {}),
  };
}

interface WorkerEvaluation {
  stopped: number;
  running: number;
  corruptLedger: boolean;
  archiveLedger: boolean;
  restartRequested: boolean;
  authorityFailed: boolean;
  /** True when an unreadable or valid ledger file existed on disk for this epoch. */
  hasLedgerFile: boolean;
  /** Number of recorded workers on a foreign machine (never signaled locally). */
  foreignWorkerRecords: number;
}

/** Inspect or actually stop workers listed in `process-ledger-v1/<epoch>.json`.
 * Never treats a corrupt/wrong-epoch ledger as "zero workers", never trusts
 * `boot` across foreign machines, never signals foreign or unverified PIDs,
 * and NEVER lets a `take-over` grant skip local same-boot workers or archive
 * a corrupt ledger on the same boot. */
async function evaluateWorkers(
  ledger: ProcessLedger,
  epoch: string | null,
  context: {
    reboot: boolean;
    host?: string;
    machine?: string | null;
    /** Only true for an explicit owner-level foreign/unknown takeover (NEVER
     * for a dead local owner with a delivery-lock grant). Applies ONLY when
     * the ledger itself is proven to belong to another machine. */
    allowForeignTakeOver: boolean;
    authority?: AuthorityGuard;
  },
  execute: boolean,
): Promise<WorkerEvaluation> {
  const empty: WorkerEvaluation = {
    stopped: 0,
    running: 0,
    corruptLedger: false,
    archiveLedger: false,
    restartRequested: false,
    authorityFailed: false,
    hasLedgerFile: false,
    foreignWorkerRecords: 0,
  };
  if (!epoch) return empty;
  const inspected = ledger.inspect(epoch);
  if (inspected.kind === "absent") return empty;
  if (inspected.kind === "corrupt") {
    // ONLY a proven reboot on this machine may archive a corrupt ledger;
    // take-over NEVER bypasses an unreadable ledger (could hide live local workers).
    if (context.reboot)
      return { ...empty, archiveLedger: true, hasLedgerFile: true };
    return { ...empty, running: 1, corruptLedger: true, hasLedgerFile: true };
  }
  const effectiveHost = inspected.host ?? context.host ?? hostname();
  const effectiveMachine =
    inspected.machine !== undefined
      ? inspected.machine
      : context.machine !== undefined
        ? context.machine
        : inspected.host === undefined && context.host === undefined
          ? machineId()
          : undefined;
  const relation = machineRelation({
    host: effectiveHost,
    ...(effectiveMachine !== undefined ? { machine: effectiveMachine } : {}),
  });
  if (relation !== "same") {
    if (inspected.workers.length === 0)
      return {
        ...empty,
        restartRequested: inspected.restart,
        hasLedgerFile: true,
      };
    if (context.allowForeignTakeOver)
      return {
        ...empty,
        archiveLedger: true,
        restartRequested: inspected.restart,
        hasLedgerFile: true,
        foreignWorkerRecords: inspected.workers.length,
      };
    return {
      ...empty,
      running: inspected.workers.length,
      restartRequested: inspected.restart,
      hasLedgerFile: true,
      foreignWorkerRecords: inspected.workers.length,
    };
  }
  const currentBoot = bootId();
  const sameMachineReboot =
    context.reboot ||
    (!!inspected.boot && !!currentBoot && inspected.boot !== currentBoot);
  if (sameMachineReboot)
    return {
      ...empty,
      restartRequested: inspected.restart,
      hasLedgerFile: true,
    };
  // Same machine & same boot: NEVER skip workers under any take-over grant!
  let stopped = 0,
    running = 0;
  for (const worker of inspected.workers) {
    const mark: ProcessMark = {
      pid: worker.pid,
      host: effectiveHost,
      ...(effectiveMachine !== undefined ? { machine: effectiveMachine } : {}),
      boot: inspected.boot,
      started: worker.started,
    };
    const holder = holderState(mark);
    if (holder.state === "dead") continue;
    // Unknown identity is not evidence of absence. Only a live PID whose start
    // identity matches the ledger is ours to stop; everything else stays fenced.
    if (holder.state !== "live" || !worker.started) {
      running++;
      continue;
    }
    if (!execute) {
      stopped++;
      continue;
    }
    if (context.authority && !context.authority.assertCurrent())
      return {
        ...empty,
        stopped,
        running,
        restartRequested: inspected.restart,
        authorityFailed: true,
        hasLedgerFile: true,
      };
    if (await stopProcessGroup(worker.pid, 5000, mark)) stopped++;
    else running++;
  }
  return {
    ...empty,
    stopped,
    running,
    restartRequested: inspected.restart,
    hasLedgerFile: true,
  };
}

/** Readonly worker preflight for any foreign/unknown/unowned-live holder
 * considered for `take-over`: blocks as non-confirmable `workers-running` if a
 * corrupt ledger or unverifiable local worker is present, otherwise returns the
 * confirmable `BlockedHolder` disclosing local workers to stop & foreign records. */
async function classifyTakeOverHolder(
  ledger: ProcessLedger,
  opts: {
    key: HolderKey;
    scope: "workbench" | "project";
    root: string | null;
    reason: "foreign-host" | "holder-unknown";
    epoch: string | null;
    pid: number | null;
    /** Host for worker ledger lookup (fallback when ledger omits `host`). */
    lookupHost?: string;
    /** Host exposed on the BlockedHolder (only set for `foreign-host`). */
    displayHost?: string;
    machine?: string | null;
    resourceCount?: number;
    snapshotDigest: string;
    deliveryResources?: ReadonlyMap<string, AuthorizedDeliveryResource>;
  },
): Promise<BlockedHolder> {
  const w = await evaluateWorkers(
    ledger,
    opts.epoch,
    {
      reboot: false,
      host: opts.lookupHost,
      machine: opts.machine,
      allowForeignTakeOver: false,
    },
    false,
  );
  if (w.corruptLedger || (w.running > 0 && w.foreignWorkerRecords === 0)) {
    return {
      key: opts.key,
      scope: opts.scope,
      root: opts.root,
      reason: "workers-running",
      action: null,
      epoch: opts.epoch,
      pid: opts.pid,
      ...(opts.displayHost ? { host: opts.displayHost } : {}),
      ...(opts.resourceCount !== undefined
        ? { resourceCount: opts.resourceCount }
        : {}),
      snapshotDigest: opts.snapshotDigest,
      ...(w.corruptLedger ? { detail: CORRUPT_LEDGER_DETAIL } : {}),
    };
  }
  return {
    key: opts.key,
    scope: opts.scope,
    root: opts.root,
    reason: opts.reason,
    action: "take-over",
    epoch: opts.epoch,
    pid: opts.pid,
    ...(opts.displayHost ? { host: opts.displayHost } : {}),
    ...(opts.machine !== undefined ? { machine: opts.machine } : {}),
    ...(opts.resourceCount !== undefined
      ? { resourceCount: opts.resourceCount }
      : {}),
    ...(w.stopped > 0 ? { localWorkersToStop: w.stopped } : {}),
    ...(w.foreignWorkerRecords > 0
      ? { foreignWorkerRecords: w.foreignWorkerRecords }
      : {}),
    snapshotDigest: opts.snapshotDigest,
    ...(opts.deliveryResources
      ? { deliveryResources: opts.deliveryResources }
      : {}),
  };
}

async function stopOwnerProcess(
  mark: ProcessMark,
  authority?: AuthorityGuard,
): Promise<{ stopped: boolean; authorityFailed?: boolean }> {
  const { pid } = mark;
  if (
    pid === process.pid ||
    !mark.started ||
    holderState(mark).state !== "live"
  )
    return { stopped: false };
  if (authority && !authority.assertCurrent())
    return { stopped: false, authorityFailed: true };
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (
        error instanceof Error && "code" in error && error.code === "ESRCH"
      );
    }
  };
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { stopped: gone() };
  }
  for (let n = 0; n < 50; n++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (gone()) return { stopped: true };
  }
  // The original PID may have been reused while we waited for TERM.
  const current = holderState(mark);
  if (current.state !== "live") return { stopped: current.state === "dead" };
  if (authority && !authority.assertCurrent())
    return { stopped: false, authorityFailed: true };
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* gone */
  }
  for (let n = 0; n < 20; n++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (gone()) return { stopped: true };
  }
  return { stopped: false };
}

function matchesGrant(
  grant: ScopedGrant | undefined,
  expected: {
    action: "stop-unresponsive" | "take-over";
    key: HolderKey;
    scope: "registry" | "workbench" | "project";
    root: string | null;
    epoch: string | null;
    pid: number | null;
    snapshotDigest: string;
  },
): grant is ScopedGrant {
  return (
    !!grant &&
    grant.action === expected.action &&
    grant.key === expected.key &&
    grant.scope === expected.scope &&
    grant.root === expected.root &&
    grant.epoch === expected.epoch &&
    grant.pid === expected.pid &&
    grant.snapshotDigest === expected.snapshotDigest
  );
}

type ShortLockInspection =
  | { status: "absent" }
  | { status: "released-while-waiting" }
  | { status: "live"; changedWhileWaiting: boolean }
  | {
      status: "reclaimable";
      unreadable: boolean;
      snapshot?: FileSnapshot;
      cause: RecoveryEvent["cause"];
    }
  | {
      status: "blocked";
      unreadable: boolean;
      snapshot?: FileSnapshot;
      reason: "foreign-host" | "holder-unknown";
      pid: number | null;
      host?: string;
      machine?: string | null;
      cause: RecoveryEvent["cause"];
    };

/** Shared short-lock protocol for both `registry.lock` and workbench
 * `control.lock`: checks readability/age, `holderState`, waits briefly on a
 * live holder to see if it finishes, and classifies dead vs live vs blocked. */
async function inspectShortLock<T extends ProcessMark>(
  files: ServiceCoordination["files"],
  lockPath: string,
  initial: Read<T> | "unreadable" | undefined,
  decode: (value: unknown) => T,
  liveWaitMs = 250,
): Promise<ShortLockInspection> {
  if (!initial) return { status: "absent" };
  if (initial === "unreadable") {
    let mtimeMs: number | undefined;
    try {
      mtimeMs = lstatSync(lockPath).mtimeMs;
    } catch {
      return { status: "absent" };
    }
    if (Date.now() - mtimeMs > 60_000)
      return { status: "reclaimable", unreadable: true, cause: "storage" };
    return {
      status: "blocked",
      unreadable: true,
      reason: "holder-unknown",
      pid: null,
      cause: "storage",
    };
  }
  const mark = initial.value;
  const writtenAt = stampTime(initial.snapshot.stamp) ?? Date.now();
  const holder: Holder = mark
    ? holderState(mark, writtenAt)
    : {
        state: Date.now() - writtenAt > 60_000 ? "dead" : "unknown",
        reboot: false,
      };
  const cause: RecoveryEvent["cause"] = holder.reboot ? "reboot" : "crash";
  if (holder.state === "foreign" || holder.state === "unknown") {
    return {
      status: "blocked",
      unreadable: false,
      snapshot: initial.snapshot,
      reason: holder.state === "foreign" ? "foreign-host" : "holder-unknown",
      pid: mark?.pid ?? null,
      ...(mark?.host ? { host: mark.host } : {}),
      ...(mark?.machine !== undefined ? { machine: mark.machine } : {}),
      cause,
    };
  }
  if (holder.state === "live") {
    await new Promise((resolve) => setTimeout(resolve, liveWaitMs));
    const current = readFile(files, lockPath, decode);
    if (!current) return { status: "released-while-waiting" };
    const same =
      fileIdentity(lockPath, current) === fileIdentity(lockPath, initial);
    const exactLive =
      !!mark?.started && holderState(mark, writtenAt).state === "live";
    if (!same) return { status: "live", changedWhileWaiting: true };
    if (exactLive) return { status: "live", changedWhileWaiting: false };
    return {
      status: "blocked",
      unreadable: false,
      snapshot: initial.snapshot,
      reason: "holder-unknown",
      pid: mark?.pid ?? null,
      ...(mark?.host ? { host: mark.host } : {}),
      cause,
    };
  }
  return {
    status: "reclaimable",
    unreadable: false,
    snapshot: initial.snapshot,
    cause,
  };
}

/** The account registry: its short lock and its reservations. */
export class RegistryHealer {
  readonly log: RecoveryLog;
  constructor(readonly c: ServiceCoordination) {
    this.log = new RecoveryLog(c.files);
  }
  private path(name: string): string {
    return join(this.c.registryDirectory, name);
  }
  private async analyze(options: { liveWaitMs?: number }) {
    const lockPath = this.path("registry.lock");
    const decodeLock = (raw: unknown) =>
      decodeRegistryLock({ bytes: Buffer.from(encoded(raw)) } as FileSnapshot);
    let initial:
      | Read<ReturnType<typeof decodeRegistryLock>>
      | "unreadable"
      | undefined;
    try {
      const snap = this.c.files.read(lockPath);
      if (snap)
        initial = {
          path: lockPath,
          snapshot: snap,
          value: attempt(() => decodeRegistryLock(snap)),
        };
    } catch {
      initial = "unreadable";
    }
    const digest = initial
      ? hash(encoded(["registry", fileIdentity(lockPath, initial)]))
      : "";
    const lockResult = await inspectShortLock(
      this.c.files,
      lockPath,
      initial,
      decodeLock,
      options.liveWaitMs,
    );
    return { lockPath, initial, digest, lockResult };
  }
  async inspect(options: InspectOptions = {}): Promise<InspectOutcome> {
    const { digest, lockResult } = await this.analyze(options);
    if (lockResult.status === "live")
      return { kind: "inspect", status: "live", epoch: null };
    if (lockResult.status === "blocked") {
      const holder: BlockedHolder = {
        key: "registry-lock",
        scope: "registry",
        root: null,
        reason: lockResult.reason,
        action: "take-over",
        epoch: null,
        pid: lockResult.pid,
        ...(lockResult.reason === "foreign-host" && lockResult.host
          ? { host: lockResult.host }
          : {}),
        ...(lockResult.reason === "foreign-host" &&
        lockResult.machine !== undefined
          ? { machine: lockResult.machine }
          : {}),
        snapshotDigest: digest,
      };
      return blockedInspect([holder], digest);
    }
    if (lockResult.status === "reclaimable")
      return {
        kind: "inspect",
        status: "reclaimable",
        cause: lockResult.cause,
        workers: 0,
        epoch: null,
      };
    if (strayTemporaries(this.c.registryDirectory).length || !this.valid())
      return {
        kind: "inspect",
        status: "reclaimable",
        cause: "storage",
        workers: 0,
        epoch: null,
      };
    return { kind: "inspect", status: "clean" };
  }
  /** A registry lock whose holder is dead is released; a damaged registry is
   * archived and rebuilt from the live owners' own registrations. */
  async heal(options: HealOptions = {}): Promise<HealExecutionOutcome> {
    if (options.authority && !options.authority.assertCurrent())
      return healChangedHolder;
    const grant = options.grants?.get("registry-lock");
    const hasGrants = (options.grants?.size ?? 0) > 0;
    const { lockPath, digest, lockResult } = await this.analyze(options);
    const actions = new Set<RecoveryEvent["actions"][number]>();
    let cause: RecoveryEvent["cause"] = "storage";
    let archive: ReturnType<RecoveryLog["archive"]> | undefined;

    if (
      lockResult.status === "absent" ||
      lockResult.status === "released-while-waiting"
    ) {
      if (hasGrants) return healChangedHolder;
    } else if (lockResult.status === "live") {
      if (lockResult.changedWhileWaiting && hasGrants) return healChangedHolder;
      return { kind: "heal", status: "live", epoch: null };
    } else {
      const granted = matchesGrant(grant, {
        action: "take-over",
        key: "registry-lock",
        scope: "registry",
        root: null,
        epoch: null,
        pid: lockResult.status === "blocked" ? lockResult.pid : null,
        snapshotDigest: digest,
      });
      if (hasGrants && !granted) return healChangedHolder;
      if (lockResult.status === "blocked" && !granted)
        return blockedOrChanged(
          false,
          lockResult.reason,
          lockResult.pid,
          lockResult.reason === "foreign-host" ? lockResult.host : undefined,
        );
      if (options.authority && !options.authority.assertCurrent())
        return healChangedHolder;
      cause = lockResult.cause;
      if (lockResult.unreadable || !lockResult.snapshot) {
        archive ??= this.log.archive();
        archive.keep(lockPath);
      } else {
        this.c.files.remove(lockPath, lockResult.snapshot);
      }
      actions.add("released-locks");
    }

    const temporaries = strayTemporaries(this.c.registryDirectory);
    if (temporaries.length) {
      if (options.authority && !options.authority.assertCurrent())
        return healChangedHolder;
      archive ??= this.log.archive();
      for (const path of temporaries) archive.keep(path);
      actions.add("removed-temporaries");
    }
    if (!this.valid()) {
      if (options.authority && !options.authority.assertCurrent())
        return healChangedHolder;
      archive ??= this.log.archive();
      this.rebuild(archive);
      actions.add("rebuilt-registry");
    }
    if (!actions.size) return { kind: "heal", status: "clean" };
    return {
      kind: "heal",
      status: "healed",
      event: this.log.record({
        scope: "registry",
        path: null,
        cause,
        actions: [...actions],
        workers: 0,
        archive: archive?.used() ? archive.name : null,
      }),
    };
  }
  private valid(): boolean {
    try {
      if (
        !this.c.files.read(this.path("format.json")) &&
        !this.c.files.read(this.path("roots.json"), 1024 * 1024)
      )
        return true;
      this.c.registryView();
      return true;
    } catch {
      return false;
    }
  }
  /** Rebuild roots.json from the namespace's own registrations of live owners. */
  private rebuild(archive: ReturnType<RecoveryLog["archive"]>): void {
    const lockPath = this.path("registry.lock");
    const mark = selfMark();
    let lock: FileSnapshot;
    try {
      lock = this.c.files.create(
        lockPath,
        encoded({
          schema: "cadence-service-registry-lock/1",
          token: randomUUID(),
          pid: process.pid,
          host: mark.host,
          machine: mark.machine,
          boot: mark.boot,
          started: mark.started,
        }),
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        throw new ContractError("registry-locked");
      throw error;
    }
    try {
      for (const name of ["format.json", "roots.json"]) {
        try {
          if (this.c.files.read(this.path(name), 1024 * 1024))
            archive.keep(this.path(name));
        } catch {
          archive.keep(this.path(name));
        }
      }
      const entries: unknown[] = [];
      for (const row of liveReservations(this.c)) entries.push(row);
      this.c.files.create(
        this.path("format.json"),
        encoded({
          schema: "cadence-service-registry-format/1",
          stateHome: this.c.stateHome,
        }),
      );
      this.c.files.create(
        this.path("roots.json"),
        encoded({ schema: "cadence-service-registry/1", entries }),
        1024 * 1024,
      );
    } finally {
      this.c.files.remove(lockPath, lock);
    }
  }
  /** Every registry reservation (and any project with leftover delivery
   * resources or a stopped-epoch process ledger) whose owner is provably dead
   * and conflict-free is released. */
  async sweep(options: HealOptions = {}): Promise<HealExecutionOutcome[]> {
    const roots = new Set<string>();
    try {
      for (const row of this.c.registryView()?.value.entries ?? [])
        roots.add(row.root);
    } catch {
      /* continue to delivery resources and ledgers below */
    }
    for (const root of deliveryResourceRoots(this.c.files)) roots.add(root);
    for (const root of stoppedLedgerProjectRoots(this.c)) roots.add(root);
    const out: HealExecutionOutcome[] = [];
    for (const root of roots)
      out.push(
        await healProjectAt(this.c, root, {
          authority: options.authority,
          liveWaitMs: options.liveWaitMs,
        }),
      );
    return out;
  }
}

/** Discover project roots whose `phase: "stopped"` registration still has an
 * existing `process-ledger-v1/<epoch>.json` file (fast no-op when the ledger
 * directory is empty). Used by `RegistryHealer.sweep()` and `status --verbose`. */
export function stoppedLedgerProjectRoots(c: ServiceCoordination): string[] {
  const ledgerDir = new ProcessLedger(c.files).directory;
  if (!c.files.directory(ledgerDir)) return [];
  const ledgerEpochs = new Set<string>();
  try {
    const ld = opendirSync(ledgerDir);
    try {
      for (let e = ld.readSync(); e; e = ld.readSync()) {
        const m = /^([0-9a-f-]{36})\.json$/.exec(e.name);
        if (m) ledgerEpochs.add(m[1]);
      }
    } finally {
      ld.closeSync();
    }
  } catch {
    return [];
  }
  if (ledgerEpochs.size === 0) return [];
  const out: string[] = [];
  if (!c.files.directory(c.files.namespace)) return out;
  let dir: ReturnType<typeof opendirSync>;
  try {
    dir = opendirSync(c.files.namespace);
  } catch {
    return out;
  }
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      if (!/^[a-f0-9]{64}$/.test(e.name)) continue;
      const service = join(c.files.namespace, e.name, "service-v1");
      const reg = readFile(
        c.files,
        join(service, "registration.json"),
        decodeRegistrationLenient,
      );
      if (!reg || reg === "unreadable" || !reg.value) continue;
      const r = reg.value;
      if (
        r.phase === "stopped" &&
        r.stateHome === c.stateHome &&
        typeof r.root === "string" &&
        isAbsolute(r.root) &&
        ledgerEpochs.has(r.epoch)
      )
        out.push(r.root);
    }
  } finally {
    dir.closeSync();
  }
  return out;
}

export function inspectRegistry(
  c: ServiceCoordination,
  options: InspectOptions = {},
): Promise<InspectOutcome> {
  return new RegistryHealer(c).inspect(options);
}

function liveReservations(c: ServiceCoordination): Reservation[] {
  const out: Reservation[] = [];
  const dir = opendirSync(c.files.namespace);
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      if (!/^[a-f0-9]{64}$/.test(e.name)) continue;
      const service = join(c.files.namespace, e.name, "service-v1");
      const registration = readFile(
        c.files,
        join(service, "registration.json"),
        decodeRegistrationLenient,
      );
      if (!registration || registration === "unreadable") continue;
      const r = registration.value;
      if (!r || r.phase === "stopped") continue;
      const owner = readFile(
        c.files,
        join(service, "owner.lock"),
        decodeOwnerLock,
      );
      const mark =
        owner && owner !== "unreadable" && owner.value ? owner.value : r;
      if (
        holderState(mark, stampTime(registration.snapshot.stamp)).state !==
        "live"
      )
        continue;
      let row: Reservation;
      try {
        row = decodeReservation({
          root: r.root,
          stateHome: r.stateHome,
          configIdentity: r.configIdentity,
          endpoint: r.endpoint,
          epoch: r.epoch,
          pid: r.pid,
          host: r.host,
          ...(r.machine !== undefined ? { machine: r.machine } : {}),
          ownerToken: r.ownerToken,
        });
      } catch {
        continue;
      }
      if (
        row.stateHome !== c.stateHome ||
        canonicalAmbientRoot(row.root) !== row.root ||
        out.length >= REGISTRY_ENTRIES ||
        out.some(
          (other) =>
            rootsOverlap(row.root, other.root) ||
            row.endpoint === other.endpoint,
        )
      )
        continue;
      out.push(row);
    }
  } finally {
    dir.closeSync();
  }
  return out;
}

interface ProjectFiles {
  root: string;
  privateRoot: string;
  service: string;
  checkoutPath: string;
}

function projectFiles(c: ServiceCoordination, root: string): ProjectFiles {
  const privateRoot = join(
    c.files.namespace,
    createHash("sha256").update(root).digest("hex"),
  );
  return {
    root,
    privateRoot,
    service: join(privateRoot, "service-v1"),
    checkoutPath: join(privateRoot, "checkout.lock"),
  };
}

interface RegistryRow extends ProcessMark {
  root: string;
  stateHome: string;
  configIdentity: string;
  endpoint: string;
  epoch: string;
  ownerToken: string;
}

interface ProjectSnapshot {
  registration?: Read<Registration> | "unreadable";
  owner?: Read<OwnerLockValue> | "unreadable";
  capability?: FileSnapshot | "unreadable";
  checkout?: Read<CheckoutLockValue> | "unreadable";
  row?: RegistryRow;
  rowWrittenAt?: number;
  selectionIdentities: (string | null)[];
  temporaries: string[];
  deliveryEpochs: ProjectDeliveryEpoch[];
}

function projectTemporaries(p: ProjectFiles): string[] {
  return [
    ...strayTemporaries(p.service),
    ...strayTemporaries(join(p.service, "history-v2")),
    ...strayTemporaries(
      join(p.service, "conversation-commands-v1", "sessions"),
    ),
    ...strayTemporaries(join(p.service, "conversations-v1", "archive")),
    ...strayTemporaries(join(p.service, "conversations-v1", "contexts")),
    ...strayTemporaries(join(p.service, "conversations-v1", "control-links")),
  ];
}

function snapshotProject(
  c: ServiceCoordination,
  p: ProjectFiles,
): ProjectSnapshot {
  const s: ProjectSnapshot = {
    selectionIdentities: ["format.json", "config.json", "host-config.json"].map(
      (name) => selectionIdentity(c.files, join(p.service, name)),
    ),
    temporaries: projectTemporaries(p),
    deliveryEpochs: projectDeliveryResourceEpochs(c.files, p.root),
  };
  s.registration = readFile(
    c.files,
    join(p.service, "registration.json"),
    decodeRegistrationLenient,
  );
  s.owner = readFile(c.files, join(p.service, "owner.lock"), decodeOwnerLock);
  try {
    s.capability = c.files.read(join(p.service, "local-capability.json"));
  } catch {
    s.capability = "unreadable";
  }
  s.checkout = readFile(c.files, p.checkoutPath, decodeCheckoutLock, 8192);
  try {
    const view = c.registryView();
    const row = view?.value.entries.find((r) => r.root === p.root);
    if (row) {
      s.row = row as unknown as RegistryRow;
      s.rowWrittenAt = stampTime(view?.snapshot.stamp ?? "");
    }
  } catch {
    /* the registry heal runs first; a damaged one has no rows to trust */
  }
  return s;
}

function ledgerFileIdentity(
  ledger: ProcessLedger,
  epoch: string | null,
): string | null {
  if (!epoch) return null;
  const inspected = ledger.inspect(epoch);
  if (inspected.kind === "absent") return null;
  if (inspected.kind === "corrupt")
    return fileIdentity(inspected.path, "unreadable");
  return `${inspected.snapshot.identity}:${inspected.snapshot.stamp}`;
}

function deliveryEpochIdentity(d: ProjectDeliveryEpoch) {
  return [
    d.epoch,
    d.corrupt,
    d.conflictingHolders,
    d.count,
    d.resources.map((r) => [
      r.indexPath,
      r.indexIdentity,
      r.sharedPath,
      r.sharedIdentity,
    ]),
  ];
}

function deliveryResourceGrantMap(
  d: ProjectDeliveryEpoch | undefined,
): ReadonlyMap<string, AuthorizedDeliveryResource> | undefined {
  if (!d || d.resources.length === 0) return undefined;
  const map = new Map<string, AuthorizedDeliveryResource>();
  for (const r of d.resources) {
    if (r.indexIdentity === null) continue;
    map.set(r.indexPath, {
      indexIdentity: r.indexIdentity,
      sharedPath: r.sharedPath,
      sharedIdentity: r.sharedIdentity,
    });
  }
  return map.size > 0 ? map : undefined;
}

function primaryOwnerDigest(
  p: ProjectFiles,
  s: ProjectSnapshot,
  ledger: ProcessLedger,
  epoch: string | null,
  ownDelivery: ProjectDeliveryEpoch | undefined,
): string {
  return hash(
    encoded([
      "project-owner",
      p.root,
      ...s.selectionIdentities,
      fileIdentity(join(p.service, "registration.json"), s.registration),
      fileIdentity(join(p.service, "owner.lock"), s.owner),
      fileIdentity(join(p.service, "local-capability.json"), s.capability),
      fileIdentity(p.checkoutPath, s.checkout),
      s.row ?? null,
      ledgerFileIdentity(ledger, epoch),
      ownDelivery ? deliveryEpochIdentity(ownDelivery) : null,
    ]),
  );
}

function extraDeliveryDigest(
  p: ProjectFiles,
  d: ProjectDeliveryEpoch,
  ledger: ProcessLedger,
): string {
  return hash(
    encoded([
      "delivery-epoch",
      p.root,
      deliveryEpochIdentity(d),
      ledgerFileIdentity(ledger, d.epoch),
    ]),
  );
}

function fullProjectDigest(
  p: ProjectFiles,
  s: ProjectSnapshot,
  ledger: ProcessLedger,
  scopedEpoch?: string,
): string {
  const relevantDelivery = scopedEpoch
    ? s.deliveryEpochs.filter((d) => d.epoch === scopedEpoch)
    : s.deliveryEpochs;
  const regEpoch =
    s.registration && s.registration !== "unreadable" && s.registration.value
      ? s.registration.value.epoch
      : null;
  const ownerEpoch =
    s.owner && s.owner !== "unreadable" && s.owner.value
      ? s.owner.value.epoch
      : null;
  const extraLedgerEpochs = new Set<string>();
  if (scopedEpoch) extraLedgerEpochs.add(scopedEpoch);
  if (!scopedEpoch && regEpoch) extraLedgerEpochs.add(regEpoch);
  if (!scopedEpoch && ownerEpoch) extraLedgerEpochs.add(ownerEpoch);
  for (const d of relevantDelivery) extraLedgerEpochs.add(d.epoch);
  const ledgerIds = [...extraLedgerEpochs]
    .sort()
    .map((ep) => [ep, ledgerFileIdentity(ledger, ep)]);
  return hash(
    encoded([
      "project-full",
      p.root,
      scopedEpoch ?? null,
      ...s.selectionIdentities,
      fileIdentity(join(p.service, "registration.json"), s.registration),
      fileIdentity(join(p.service, "owner.lock"), s.owner),
      fileIdentity(join(p.service, "local-capability.json"), s.capability),
      fileIdentity(p.checkoutPath, s.checkout),
      s.row ?? null,
      relevantDelivery.map(deliveryEpochIdentity),
      ledgerIds,
    ]),
  );
}

function active(s: ProjectSnapshot): boolean {
  const registration =
    s.registration && s.registration !== "unreadable"
      ? s.registration.value
      : null;
  return !!(
    s.row ||
    s.owner ||
    s.checkout ||
    s.capability ||
    s.registration === "unreadable" ||
    (s.registration && registration?.phase !== "stopped")
  );
}

function holders(s: ProjectSnapshot): {
  holder: Holder;
  epoch: string | null;
  pid: number | null;
  host?: string;
  machine?: string | null;
} {
  const found: Holder[] = [];
  let epoch: string | null = null,
    pid: number | null = null,
    host: string | undefined,
    machine: string | null | undefined;
  const consider = (mark: ProcessMark | null | undefined, at?: number) => {
    if (!mark) return;
    pid ??= mark.pid;
    host ??= mark.host;
    if (machine === undefined && mark.machine !== undefined)
      machine = mark.machine;
    const state = holderState(mark, at);
    if (state.state === "foreign") {
      host = mark.host;
      if (mark.machine !== undefined) machine = mark.machine;
    }
    found.push(state);
  };
  const ownerEntry = s.owner && s.owner !== "unreadable" ? s.owner : null;
  const ownerMark = ownerEntry?.value ?? null;
  if (ownerMark && ownerEntry) {
    epoch = ownerMark.epoch;
    consider(ownerMark, stampTime(ownerEntry.snapshot.stamp));
  }
  const sameOwnerIdentity = (
    otherEpoch: string | null | undefined,
    otherPid: number,
    otherHost: string,
    otherMachine?: string | null,
  ): boolean =>
    !!ownerMark &&
    !!(ownerMark.machine || ownerMark.boot || ownerMark.started) &&
    ownerMark.epoch === otherEpoch &&
    ownerMark.pid === otherPid &&
    ownerMark.host === otherHost &&
    (otherMachine === undefined ||
      otherMachine === null ||
      otherMachine === ownerMark.machine);
  let registrationAt: number | undefined;
  let registrationEpoch: string | null = null;
  if (
    s.registration &&
    s.registration !== "unreadable" &&
    s.registration.value
  ) {
    const r = s.registration.value;
    if (r.phase !== "stopped") {
      epoch ??= r.epoch;
      registrationEpoch = r.epoch;
      registrationAt = stampTime(s.registration.snapshot.stamp);
      if (!sameOwnerIdentity(r.epoch, r.pid, r.host, r.machine))
        consider(r, registrationAt);
    }
  }
  if (s.row) {
    epoch ??= s.row.epoch;
    if (!sameOwnerIdentity(s.row.epoch, s.row.pid, s.row.host, s.row.machine)) {
      const rowAt =
        registrationEpoch === s.row.epoch && registrationAt !== undefined
          ? registrationAt
          : s.rowWrittenAt;
      consider(s.row, rowAt);
    }
  }
  if (s.checkout && s.checkout !== "unreadable" && s.checkout.value)
    consider(s.checkout.value, stampTime(s.checkout.snapshot.stamp));
  return { holder: combine(found), epoch, pid, host, machine };
}

export type ProjectEpochEvidence =
  | { kind: "proven"; epoch: string }
  | { kind: "conflict"; detail: string }
  | { kind: "none" };

function decodeCapabilityEpoch(snapshot: FileSnapshot): string | null {
  return attempt(() => {
    const o = closed(json(snapshot), ["schema", "epoch", "capability"]);
    if (o.schema !== "cadence-service-local-capability/1")
      throw new ContractError("corrupt-selected");
    return decodeId(o.epoch);
  });
}

/** Unified lenient identity and conflict analysis over all active project files.
 * Runs unconditionally regardless of whether `expectedEpoch` is provided.
 * Preserves legitimate acquire/release crash windows (stopped registration.json
 * alongside active locks) and legacy records missing optional machine/boot/started
 * fields, while rejecting real contradictions between valid active records. */
function analyzeProjectEpoch(
  c: ServiceCoordination,
  p: ProjectFiles,
  s: ProjectSnapshot,
  scopedEpoch?: string,
): ProjectEpochEvidence {
  const epochs = new Set<string>();
  const holderEpochs = new Set<string>();
  const ownerTokens = new Set<string>();
  const checkoutTokens = new Set<string>();
  const configIdentities = new Set<string>();
  const endpoints = new Set<string>();
  const identities: Pick<
    ProcessMark,
    "pid" | "host" | "machine" | "boot" | "started"
  >[] = [];

  if (s.owner && s.owner !== "unreadable" && s.owner.value) {
    epochs.add(s.owner.value.epoch);
    holderEpochs.add(s.owner.value.epoch);
    ownerTokens.add(s.owner.value.token);
    identities.push(s.owner.value);
  }
  if (
    s.registration &&
    s.registration !== "unreadable" &&
    s.registration.value &&
    s.registration.value.phase !== "stopped"
  ) {
    const r = s.registration.value;
    if (typeof r.root === "string" && r.root !== p.root)
      return {
        kind: "conflict",
        detail: "active registration names a different project directory",
      };
    if (typeof r.stateHome === "string" && r.stateHome !== c.stateHome)
      return {
        kind: "conflict",
        detail: "active registration belongs to a different state home",
      };
    epochs.add(r.epoch);
    holderEpochs.add(r.epoch);
    if (typeof r.ownerToken === "string") ownerTokens.add(r.ownerToken);
    if (typeof r.checkoutToken === "string")
      checkoutTokens.add(r.checkoutToken);
    if (typeof r.configIdentity === "string")
      configIdentities.add(r.configIdentity);
    if (typeof r.endpoint === "string") endpoints.add(r.endpoint);
    identities.push(r);
  }
  if (s.row) {
    if (s.row.root !== p.root)
      return {
        kind: "conflict",
        detail: "registry entry names a different project directory",
      };
    if (s.row.stateHome !== c.stateHome)
      return {
        kind: "conflict",
        detail: "registry entry belongs to a different state home",
      };
    epochs.add(s.row.epoch);
    holderEpochs.add(s.row.epoch);
    if (typeof s.row.ownerToken === "string") ownerTokens.add(s.row.ownerToken);
    if (typeof s.row.configIdentity === "string")
      configIdentities.add(s.row.configIdentity);
    if (typeof s.row.endpoint === "string") endpoints.add(s.row.endpoint);
    identities.push(s.row);
  }
  if (s.capability && s.capability !== "unreadable") {
    const capEpoch = decodeCapabilityEpoch(s.capability);
    if (capEpoch) epochs.add(capEpoch);
  }
  if (s.checkout && s.checkout !== "unreadable" && s.checkout.value) {
    if (s.checkout.value.root && s.checkout.value.root !== p.root)
      return {
        kind: "conflict",
        detail: "checkout lock names a different project directory",
      };
    if (s.checkout.value.token) checkoutTokens.add(s.checkout.value.token);
    identities.push(s.checkout.value);
  }

  if (epochs.size > 1)
    return {
      kind: "conflict",
      detail:
        "active lock and registration files belong to different owner instances",
    };
  if (ownerTokens.size > 1)
    return {
      kind: "conflict",
      detail:
        "active owner lock and registration carry conflicting owner tokens",
    };
  if (checkoutTokens.size > 1)
    return {
      kind: "conflict",
      detail:
        "active checkout lock and registration carry conflicting checkout tokens",
    };
  if (configIdentities.size > 1)
    return {
      kind: "conflict",
      detail:
        "active registration and registry disagree on project configuration",
    };
  if (endpoints.size > 1)
    return {
      kind: "conflict",
      detail: "active registration and registry disagree on local endpoint",
    };
  for (let i = 1; i < identities.length; i++) {
    if (!sameRecordedIdentity(identities[0], identities[i]))
      return {
        kind: "conflict",
        detail:
          "active lock and registration files name different host or process identities",
      };
  }

  // Check delivery resource epochs within scope for internal holder conflicts
  // or contradictions against the matching primary owner epoch.
  const primaryEpoch = epochs.size === 1 ? [...epochs][0] : null;
  const relevantDelivery = scopedEpoch
    ? s.deliveryEpochs.filter((d) => d.epoch === scopedEpoch)
    : s.deliveryEpochs;
  for (const d of relevantDelivery) {
    if (d.conflictingHolders)
      return {
        kind: "conflict",
        detail:
          "shared delivery lock records for the same instance name conflicting holders",
      };
    if (primaryEpoch && d.epoch === primaryEpoch && identities.length > 0) {
      for (const mark of d.marks) {
        if (!sameRecordedIdentity(identities[0], mark))
          return {
            kind: "conflict",
            detail:
              "delivery lock holder contradicts the active project owner identity",
          };
      }
    }
  }

  if (primaryEpoch) {
    if (holderEpochs.size === 0) return { kind: "none" };
    return { kind: "proven", epoch: primaryEpoch };
  }
  if (!active(s) && relevantDelivery.length > 0) {
    const deliveryIds = new Set<string>();
    for (const d of relevantDelivery) {
      if (d.corrupt) return { kind: "none" };
      deliveryIds.add(d.epoch);
    }
    if (deliveryIds.size > 1) return { kind: "none" };
    if (deliveryIds.size === 1)
      return { kind: "proven", epoch: [...deliveryIds][0] };
  }
  return { kind: "none" };
}

/** Readonly lenient epoch evidence for exact-epoch recovery decisions. */
export function inspectProjectEpoch(
  c: ServiceCoordination,
  root: string,
  scopedEpoch?: string,
): ProjectEpochEvidence {
  const p = projectFiles(c, root);
  return analyzeProjectEpoch(c, p, snapshotProject(c, p), scopedEpoch);
}

/** Capture the active project owner's process mark (when cleanly readable) for
 * independent closure proofs if private state later disappears. */
export function readProjectOwnerMark(
  c: ServiceCoordination,
  root: string,
  expectedEpoch?: string,
): ProcessMark | null {
  const p = projectFiles(c, root);
  const s = snapshotProject(c, p);
  const ownerVal = s.owner && s.owner !== "unreadable" ? s.owner.value : null;
  if (ownerVal && (!expectedEpoch || ownerVal.epoch === expectedEpoch))
    return {
      pid: ownerVal.pid,
      host: ownerVal.host,
      ...(ownerVal.machine !== undefined ? { machine: ownerVal.machine } : {}),
      ...(ownerVal.boot !== undefined ? { boot: ownerVal.boot } : {}),
      ...(ownerVal.started !== undefined ? { started: ownerVal.started } : {}),
    };
  const regVal =
    s.registration && s.registration !== "unreadable"
      ? s.registration.value
      : null;
  if (
    regVal &&
    regVal.phase !== "stopped" &&
    (!expectedEpoch || regVal.epoch === expectedEpoch)
  )
    return {
      pid: regVal.pid,
      host: regVal.host,
      ...(regVal.machine !== undefined ? { machine: regVal.machine } : {}),
    };
  if (s.row && (!expectedEpoch || s.row.epoch === expectedEpoch))
    return {
      pid: s.row.pid,
      host: s.row.host,
      ...(s.row.machine !== undefined ? { machine: s.row.machine } : {}),
    };
  return null;
}

interface ExtraEpochEvaluation {
  extra: ProjectDeliveryEpoch;
  key: HolderKey;
  holder: Holder;
  pid: number | null;
  host?: string;
  machine?: string | null;
  uniformMark?: ProcessMark;
  digest: string;
  resources?: ReadonlyMap<string, AuthorizedDeliveryResource>;
}

function classifyExtraEpoch(
  p: ProjectFiles,
  ledger: ProcessLedger,
  extra: ProjectDeliveryEpoch,
): ExtraEpochEvaluation {
  const extraHolder: Holder = extra.corrupt
    ? { state: "unknown", reboot: false }
    : combine(extra.holders);
  const extraPid = extra.pids[0] ?? null;
  const uniformMark =
    !extra.corrupt &&
    extra.marks.length > 0 &&
    extra.marks.every((m) => encoded(m) === encoded(extra.marks[0]))
      ? extra.marks[0]
      : undefined;
  const foreignIndex = extra.holders.findIndex((h) => h.state === "foreign");
  const host =
    foreignIndex >= 0 ? extra.marks[foreignIndex]?.host : extra.marks[0]?.host;
  const machine =
    foreignIndex >= 0
      ? extra.marks[foreignIndex]?.machine
      : extra.marks[0]?.machine;
  return {
    extra,
    key: `delivery-epoch:${extra.epoch}`,
    holder: extraHolder,
    pid: extraPid,
    ...(host ? { host } : {}),
    ...(machine !== undefined ? { machine } : {}),
    uniformMark,
    digest: extraDeliveryDigest(p, extra, ledger),
    resources: deliveryResourceGrantMap(extra),
  };
}

function selectedOwnerMark(
  s: ProjectSnapshot,
  epoch: string | null,
): Partial<ReturnType<typeof selfMark>> | undefined {
  if (!epoch) return undefined;
  const selected = [
    s.owner && s.owner !== "unreadable" ? s.owner.value : null,
    s.registration && s.registration !== "unreadable"
      ? s.registration.value
      : null,
    s.row,
  ].find((value) => value?.epoch === epoch);
  if (!selected) return undefined;
  return {
    pid: selected.pid,
    host: selected.host,
    ...("machine" in selected ? { machine: selected.machine ?? null } : {}),
    ...("boot" in selected ? { boot: selected.boot ?? null } : {}),
    ...("started" in selected ? { started: selected.started ?? null } : {}),
  };
}

function deliveryRequiresGrant(
  c: ServiceCoordination,
  root: string,
  epoch: string,
  expectedOwner: Partial<ReturnType<typeof selfMark>> | undefined,
): boolean {
  try {
    recoverDeliveryResources(c.files, root, epoch, {
      inspect: true,
      expectedOwner,
    });
    return false;
  } catch {
    return true;
  }
}

interface ProjectPrimaryPlan {
  holder: Holder;
  epoch: string | null;
  pid: number | null;
  host?: string;
  machine?: string | null;
  ownDelivery?: ProjectDeliveryEpoch;
  key: HolderKey;
  digest: string;
  deliveryResources?: ReadonlyMap<string, AuthorizedDeliveryResource>;
}

type ProjectAnalysis =
  | { kind: "clean"; fullDigest: string }
  | {
      kind: "conflict";
      detail: string;
      pid: number | null;
      host?: string;
      fullDigest: string;
    }
  | {
      kind: "unproven-scoped";
      reason: "foreign-host" | "holder-unknown";
      pid: number | null;
      host?: string;
      fullDigest: string;
    }
  | {
      kind: "plan";
      p: ProjectFiles;
      s: ProjectSnapshot;
      ledger: ProcessLedger;
      fullDigest: string;
      primary: ProjectPrimaryPlan | null;
      extras: ExtraEpochEvaluation[];
      ledgerOnlyEpoch: string | null;
      hasStoppedLedger: boolean;
      checkResponsive: () => Promise<boolean>;
    };

/** Shared readonly project analysis for `inspectProjectAt` and `healProjectAt`.
 * Runs unconditional `analyzeProjectEpoch`, resolves scoping, delivery epochs,
 * and stopped-epoch ledgers WITHOUT running `evaluateWorkers` (so Windows never
 * double-invokes PowerShell across inspect and heal). */
function analyzeProject(
  c: ServiceCoordination,
  root: string,
  options: { expectedEpoch?: string; responsive?: () => Promise<boolean> },
): ProjectAnalysis {
  const p = projectFiles(c, root);
  const ledger = new ProcessLedger(c.files);
  const s = snapshotProject(c, p);
  const scoped = options.expectedEpoch;
  const fullDigest = fullProjectDigest(p, s, ledger, scoped);

  // 1. Unconditional identity conflict check across all active records.
  const evidence = analyzeProjectEpoch(c, p, s, scoped);
  if (evidence.kind === "conflict") {
    const { pid, host } = holders(s);
    return {
      kind: "conflict",
      detail: evidence.detail,
      pid,
      ...(host ? { host } : {}),
      fullDigest,
    };
  }

  // 2. Scope primary active ownership.
  const primaryActive = active(s);
  const {
    holder: primaryHolder,
    epoch: rawEpoch,
    pid,
    host,
    machine,
  } = holders(s);
  let includePrimary = primaryActive;
  let primaryEpoch = rawEpoch;

  if (scoped) {
    if (primaryActive) {
      if (evidence.kind === "proven" && evidence.epoch !== scoped) {
        includePrimary = false;
        primaryEpoch = null;
      } else if (evidence.kind !== "proven") {
        const reason: "foreign-host" | "holder-unknown" =
          primaryHolder.state === "foreign" ? "foreign-host" : "holder-unknown";
        return {
          kind: "unproven-scoped",
          reason,
          pid,
          ...(reason === "foreign-host" && host ? { host } : {}),
          fullDigest,
        };
      } else {
        primaryEpoch = evidence.epoch;
      }
    } else {
      primaryEpoch = null;
    }
  }

  const scopedDelivery = scoped
    ? s.deliveryEpochs.filter((d) => d.epoch === scoped)
    : s.deliveryEpochs;
  const ownDelivery =
    includePrimary && primaryEpoch
      ? scopedDelivery.find((d) => d.epoch === primaryEpoch)
      : undefined;
  const extras = scopedDelivery
    .filter(
      (d) =>
        (!includePrimary || d.epoch !== primaryEpoch) &&
        (d.corrupt || d.holders.length > 0),
    )
    .map((d) => classifyExtraEpoch(p, ledger, d));

  // Always inspect a stopped epoch's leftover ledger even when unscoped (P0-A).
  const stoppedRegEpoch =
    s.registration &&
    s.registration !== "unreadable" &&
    s.registration.value?.phase === "stopped"
      ? s.registration.value.epoch
      : null;
  const candidateStoppedEpoch = !includePrimary
    ? (scoped ?? stoppedRegEpoch)
    : null;
  const ledgerOnlyEpoch =
    candidateStoppedEpoch &&
    !extras.some((d) => d.extra.epoch === candidateStoppedEpoch)
      ? candidateStoppedEpoch
      : null;
  const hasStoppedLedger =
    !!ledgerOnlyEpoch && ledger.inspect(ledgerOnlyEpoch).kind !== "absent";

  if (
    !includePrimary &&
    extras.length === 0 &&
    !hasStoppedLedger &&
    (scoped || s.temporaries.length === 0)
  )
    return { kind: "clean", fullDigest };

  let responsiveAnswer: boolean | undefined;
  const checkResponsive = async (): Promise<boolean> => {
    if (responsiveAnswer !== undefined) return responsiveAnswer;
    responsiveAnswer = options.responsive ? await options.responsive() : true;
    return responsiveAnswer;
  };

  const primary: ProjectPrimaryPlan | null = includePrimary
    ? {
        holder: primaryHolder,
        epoch: primaryEpoch,
        pid,
        ...(host ? { host } : {}),
        ...(machine !== undefined ? { machine } : {}),
        ownDelivery,
        key: `project-owner:${primaryEpoch ?? "unknown"}`,
        digest: primaryOwnerDigest(p, s, ledger, primaryEpoch, ownDelivery),
        deliveryResources: deliveryResourceGrantMap(ownDelivery),
      }
    : null;

  return {
    kind: "plan",
    p,
    s,
    ledger,
    fullDigest,
    primary,
    extras,
    ledgerOnlyEpoch,
    hasStoppedLedger,
    checkResponsive,
  };
}

/** Readonly inspection of one project's ownership, workers and delivery
 * resources. Never mutates disk or signals any process. Returns ALL blocked
 * holders in scope so callers can present explicit, target-scoped decisions. */
export async function inspectProjectAt(
  c: ServiceCoordination,
  root: string,
  options: InspectOptions = {},
): Promise<InspectOutcome> {
  const scoped = options.expectedEpoch;
  const analysis = analyzeProject(c, root, options);
  if (analysis.kind === "clean") return { kind: "inspect", status: "clean" };
  if (analysis.kind === "conflict") {
    return blockedInspect(
      [
        {
          key: `project-owner:${scoped ?? "conflict"}`,
          scope: "project",
          root,
          reason: "state-conflict",
          action: null,
          epoch: null,
          pid: analysis.pid,
          ...(analysis.host ? { host: analysis.host } : {}),
          snapshotDigest: analysis.fullDigest,
          detail: analysis.detail,
        },
      ],
      analysis.fullDigest,
    );
  }
  if (analysis.kind === "unproven-scoped") {
    return blockedInspect(
      [
        {
          key: `project-owner:${scoped}`,
          scope: "project",
          root,
          reason: analysis.reason,
          action: null,
          epoch: null,
          pid: analysis.pid,
          ...(analysis.host ? { host: analysis.host } : {}),
          snapshotDigest: analysis.fullDigest,
        },
      ],
      analysis.fullDigest,
    );
  }

  const {
    s,
    ledger,
    fullDigest,
    primary,
    extras,
    ledgerOnlyEpoch,
    hasStoppedLedger,
    checkResponsive,
  } = analysis;
  const blockedHolders: BlockedHolder[] = [];
  let totalWorkers = 0;
  const decodableHolders: Holder[] = [];
  let anyRestart = false;

  // Classify primary active owner (when in scope).
  if (primary) {
    const {
      holder: primaryHolder,
      epoch: primaryEpoch,
      pid,
      host,
      machine,
      ownDelivery,
      key: ownerKey,
      digest: ownerDigest,
      deliveryResources: ownDeliveryResources,
    } = primary;
    if (
      primaryHolder.state === "unknown" &&
      options.responsive &&
      (await checkResponsive())
    )
      return { kind: "inspect", status: "live", epoch: primaryEpoch };
    if (
      primaryHolder.state === "foreign" ||
      primaryHolder.state === "unknown"
    ) {
      blockedHolders.push(
        await classifyTakeOverHolder(ledger, {
          key: ownerKey,
          scope: "project",
          root,
          reason:
            primaryHolder.state === "foreign"
              ? "foreign-host"
              : "holder-unknown",
          epoch: primaryEpoch,
          pid,
          lookupHost: host,
          displayHost: primaryHolder.state === "foreign" ? host : undefined,
          machine,
          resourceCount: ownDelivery?.count,
          snapshotDigest: ownerDigest,
          deliveryResources: ownDeliveryResources,
        }),
      );
    } else if (primaryHolder.state === "live") {
      if (!options.responsive || (await checkResponsive()))
        return { kind: "inspect", status: "live", epoch: primaryEpoch };
      const mark = s.owner && s.owner !== "unreadable" ? s.owner.value : null;
      const ours =
        !!mark?.started &&
        mark.pid === pid &&
        holderState(mark).state === "live";
      if (!ours) {
        blockedHolders.push(
          await classifyTakeOverHolder(ledger, {
            key: ownerKey,
            scope: "project",
            root,
            reason: "holder-unknown",
            epoch: primaryEpoch,
            pid,
            lookupHost: host,
            machine,
            resourceCount: ownDelivery?.count,
            snapshotDigest: ownerDigest,
            deliveryResources: ownDeliveryResources,
          }),
        );
      } else {
        blockedHolders.push({
          key: ownerKey,
          scope: "project",
          root,
          reason: "owner-unresponsive",
          action: pid !== null ? "stop-unresponsive" : null,
          epoch: primaryEpoch,
          pid,
          ...(machine !== undefined ? { machine } : {}),
          ...(ownDelivery ? { resourceCount: ownDelivery.count } : {}),
          snapshotDigest: ownerDigest,
          ...(ownDeliveryResources
            ? { deliveryResources: ownDeliveryResources }
            : {}),
        });
      }
    } else {
      if (pid !== null) decodableHolders.push(primaryHolder);
      const workers = await evaluateWorkers(
        ledger,
        primaryEpoch,
        {
          reboot: primaryHolder.reboot,
          host,
          machine,
          allowForeignTakeOver: false,
        },
        false,
      );
      if (workers.restartRequested) anyRestart = true;
      if (workers.running > 0 || workers.corruptLedger) {
        blockedHolders.push({
          key: ownerKey,
          scope: "project",
          root,
          reason: "workers-running",
          action: null,
          epoch: primaryEpoch,
          pid,
          ...(host ? { host } : {}),
          snapshotDigest: ownerDigest,
          ...(workers.corruptLedger ? { detail: CORRUPT_LEDGER_DETAIL } : {}),
        });
      } else {
        totalWorkers += workers.stopped;
        if (
          primaryEpoch &&
          ownDelivery &&
          deliveryRequiresGrant(
            c,
            root,
            primaryEpoch,
            selectedOwnerMark(s, primaryEpoch),
          )
        ) {
          blockedHolders.push({
            key: ownerKey,
            scope: "project",
            root,
            reason: "holder-unknown",
            action: "take-over",
            epoch: primaryEpoch,
            pid,
            resourceCount: ownDelivery.count,
            ...(workers.stopped > 0
              ? { localWorkersToStop: workers.stopped }
              : {}),
            snapshotDigest: ownerDigest,
            ...(ownDeliveryResources
              ? { deliveryResources: ownDeliveryResources }
              : {}),
          });
        }
      }
    }
  }

  // Classify every extra delivery epoch independently (never merged with primary!).
  for (const item of extras) {
    const {
      extra,
      key,
      holder: extraHolder,
      pid: extraPid,
      host: extraHost,
      machine: extraMachine,
      uniformMark,
      digest,
      resources,
    } = item;
    if (
      extraHolder.state === "unknown" &&
      options.responsive &&
      !scoped &&
      (await checkResponsive())
    )
      return { kind: "inspect", status: "live", epoch: extra.epoch };
    if (extraHolder.state === "live") {
      if (!options.responsive || (!scoped && (await checkResponsive())))
        return { kind: "inspect", status: "live", epoch: extra.epoch };
      const ours =
        !!uniformMark?.started &&
        uniformMark.pid === extraPid &&
        holderState(uniformMark).state === "live";
      if (!ours) {
        blockedHolders.push(
          await classifyTakeOverHolder(ledger, {
            key,
            scope: "project",
            root,
            reason: "holder-unknown",
            epoch: extra.epoch,
            pid: extraPid,
            lookupHost: extraHost,
            machine: extraMachine,
            resourceCount: extra.count,
            snapshotDigest: digest,
            deliveryResources: resources,
          }),
        );
      } else {
        blockedHolders.push({
          key,
          scope: "project",
          root,
          reason: "owner-unresponsive",
          action: extraPid !== null ? "stop-unresponsive" : null,
          epoch: extra.epoch,
          pid: extraPid,
          ...(extraMachine !== undefined ? { machine: extraMachine } : {}),
          resourceCount: extra.count,
          snapshotDigest: digest,
          ...(resources ? { deliveryResources: resources } : {}),
        });
      }
      continue;
    }
    if (extraHolder.state === "foreign" || extraHolder.state === "unknown") {
      blockedHolders.push(
        await classifyTakeOverHolder(ledger, {
          key,
          scope: "project",
          root,
          reason:
            extraHolder.state === "foreign" ? "foreign-host" : "holder-unknown",
          epoch: extra.epoch,
          pid: extraPid,
          lookupHost: extraHost,
          displayHost: extraHolder.state === "foreign" ? extraHost : undefined,
          machine: extraMachine,
          resourceCount: extra.count,
          snapshotDigest: digest,
          deliveryResources: resources,
        }),
      );
      continue;
    }
    if (!extra.corrupt) decodableHolders.push(...extra.holders);
    const workers = await evaluateWorkers(
      ledger,
      extra.epoch,
      {
        reboot: extraHolder.reboot,
        host: extraHost,
        machine: extraMachine,
        allowForeignTakeOver: false,
      },
      false,
    );
    if (workers.restartRequested) anyRestart = true;
    if (workers.running > 0 || workers.corruptLedger) {
      blockedHolders.push({
        key,
        scope: "project",
        root,
        reason: "workers-running",
        action: null,
        epoch: extra.epoch,
        pid: extraPid,
        ...(extraHost ? { host: extraHost } : {}),
        resourceCount: extra.count,
        snapshotDigest: digest,
        ...(workers.corruptLedger ? { detail: CORRUPT_LEDGER_DETAIL } : {}),
      });
      continue;
    }
    totalWorkers += workers.stopped;
    if (deliveryRequiresGrant(c, root, extra.epoch, uniformMark)) {
      blockedHolders.push({
        key,
        scope: "project",
        root,
        reason: "holder-unknown",
        action: "take-over",
        epoch: extra.epoch,
        pid: extraPid,
        ...(extraHost ? { host: extraHost } : {}),
        resourceCount: extra.count,
        ...(workers.stopped > 0 ? { localWorkersToStop: workers.stopped } : {}),
        snapshotDigest: digest,
        ...(resources ? { deliveryResources: resources } : {}),
      });
    }
  }

  // Inspect orphan/stopped process ledger whenever present (both scoped and unscoped).
  let stoppedLedgerNeedsClean = false;
  if (ledgerOnlyEpoch && hasStoppedLedger) {
    const regVal =
      s.registration && s.registration !== "unreadable"
        ? s.registration.value
        : null;
    const workers = await evaluateWorkers(
      ledger,
      ledgerOnlyEpoch,
      {
        reboot: false,
        ...(regVal && regVal.epoch === ledgerOnlyEpoch
          ? { host: regVal.host, machine: regVal.machine }
          : {}),
        allowForeignTakeOver: false,
      },
      false,
    );
    if (workers.running > 0 || workers.corruptLedger) {
      blockedHolders.push({
        key: `project-owner:${ledgerOnlyEpoch}`,
        scope: "project",
        root,
        reason: "workers-running",
        action: null,
        epoch: ledgerOnlyEpoch,
        pid: null,
        snapshotDigest: fullDigest,
        ...(workers.corruptLedger ? { detail: CORRUPT_LEDGER_DETAIL } : {}),
      });
    } else if (
      workers.stopped > 0 ||
      workers.archiveLedger ||
      workers.hasLedgerFile
    ) {
      totalWorkers += workers.stopped;
      stoppedLedgerNeedsClean = true;
    }
  }

  if (blockedHolders.length > 0)
    return blockedInspect(blockedHolders, fullDigest);

  if (
    !primary &&
    extras.length === 0 &&
    !stoppedLedgerNeedsClean &&
    (scoped || s.temporaries.length === 0)
  )
    return { kind: "inspect", status: "clean" };

  const allReboot =
    decodableHolders.length > 0 && decodableHolders.every((h) => h.reboot);
  const cause: RecoveryEvent["cause"] =
    !primary && !extras.length
      ? totalWorkers > 0
        ? "crash"
        : "storage"
      : allReboot
        ? "reboot"
        : anyRestart
          ? "restart"
          : "crash";
  return {
    kind: "inspect",
    status: "reclaimable",
    cause,
    workers: totalWorkers,
    epoch: primary?.epoch ?? extras[0]?.extra.epoch ?? scoped ?? null,
  };
}

/** Heal one project's ownership, by its canonical root (which may be missing).
 * Always executes real worker shutdown and lock reclamation; never returns
 * `reclaimable`, never accepts a broad `takeOver` boolean, and checks
 * `options.authority` before every irreversible step. */
export async function healProjectAt(
  c: ServiceCoordination,
  root: string,
  options: HealOptions = {},
): Promise<HealExecutionOutcome> {
  const log = new RecoveryLog(c.files);
  const scoped = options.expectedEpoch;
  const grants = options.grants;
  const hasGrants = (grants?.size ?? 0) > 0;
  const authority = options.authority;
  const checkAuthority = () => !authority || authority.assertCurrent();
  if (!checkAuthority()) return healChangedHolder;

  const analysis = analyzeProject(c, root, options);
  if (
    options.expectedSnapshotDigest &&
    options.expectedSnapshotDigest !== analysis.fullDigest
  )
    return healChangedHolder;
  if (analysis.kind === "clean") {
    if (hasGrants) return healChangedHolder;
    if (!scoped) {
      const waveHeal = await healOrphanWaveWorktrees(c, root, {
        authority: options.authority,
      });
      if (waveHeal.outcome.status !== "clean") return waveHeal.outcome;
    }
    return { kind: "heal", status: "clean" };
  }
  if (analysis.kind === "conflict") {
    return {
      kind: "heal",
      status: "blocked",
      reason: "state-conflict",
      pid: analysis.pid,
      ...(analysis.host ? { host: analysis.host } : {}),
      detail: analysis.detail,
    };
  }
  if (analysis.kind === "unproven-scoped")
    return blockedOrChanged(
      hasGrants,
      analysis.reason,
      analysis.pid,
      analysis.host,
    );

  let { s } = analysis;
  const {
    p,
    ledger,
    fullDigest,
    primary,
    extras,
    ledgerOnlyEpoch,
    hasStoppedLedger,
    checkResponsive,
  } = analysis;

  // Validate ALL grants and holder states BEFORE executing any irreversible step.
  let includePrimary = !!primary;
  let holder: Holder = primary?.holder ?? { state: "dead", reboot: false };
  let epoch: string | null = primary?.epoch ?? null;
  let pid: number | null = primary?.pid ?? null;
  let host = primary?.host;
  let machine = primary?.machine;
  const ownDelivery = primary?.ownDelivery;

  let primaryAction: "dead" | "take-over" | "stop-unresponsive" = "dead";
  let primaryGrant: ScopedGrant | undefined;
  let primaryStopMark: OwnerLockValue | null = null;

  const checkProjectGrant = (
    action: "take-over" | "stop-unresponsive",
    key: HolderKey,
    targetEpoch: string | null,
    targetPid: number | null,
    digest: string,
  ): ScopedGrant | undefined => {
    const candidate = grants?.get(key);
    return matchesGrant(candidate, {
      action,
      key,
      scope: "project",
      root,
      epoch: targetEpoch,
      pid: targetPid,
      snapshotDigest: digest,
    })
      ? candidate
      : undefined;
  };

  if (primary) {
    const candidateGrant = grants?.get(primary.key);
    // Preserve last-chance responsive probe for confirmed foreign-host takeover.
    if (
      (holder.state === "unknown" ||
        (holder.state === "foreign" && !!candidateGrant)) &&
      options.responsive &&
      (await checkResponsive())
    )
      return { kind: "heal", status: "live", epoch };

    if (holder.state === "foreign" || holder.state === "unknown") {
      const granted = checkProjectGrant(
        "take-over",
        primary.key,
        epoch,
        pid,
        primary.digest,
      );
      if (!granted)
        return blockedOrChanged(
          hasGrants,
          holder.state === "foreign" ? "foreign-host" : "holder-unknown",
          pid,
          holder.state === "foreign" ? host : undefined,
        );
      primaryAction = "take-over";
      primaryGrant = granted;
    } else if (holder.state === "live") {
      if (!options.responsive || (await checkResponsive()))
        return { kind: "heal", status: "live", epoch };
      const mark = s.owner && s.owner !== "unreadable" ? s.owner.value : null;
      const ours =
        !!mark?.started &&
        mark.pid === pid &&
        holderState(mark).state === "live";
      if (!ours) {
        const granted = checkProjectGrant(
          "take-over",
          primary.key,
          epoch,
          pid,
          primary.digest,
        );
        if (!granted) return blockedOrChanged(hasGrants, "holder-unknown", pid);
        primaryAction = "take-over";
        primaryGrant = granted;
      } else {
        const granted =
          pid !== null
            ? checkProjectGrant(
                "stop-unresponsive",
                primary.key,
                epoch,
                pid,
                primary.digest,
              )
            : undefined;
        if (!granted)
          return blockedOrChanged(hasGrants, "owner-unresponsive", pid);
        primaryAction = "stop-unresponsive";
        primaryGrant = granted;
        primaryStopMark = mark;
      }
    } else if (
      epoch &&
      ownDelivery &&
      deliveryRequiresGrant(c, root, epoch, selectedOwnerMark(s, epoch))
    ) {
      // Dead local owner with mismatched shared delivery lock: keep
      // `primaryAction = "dead"` so local same-boot workers are NEVER skipped!
      const granted = checkProjectGrant(
        "take-over",
        primary.key,
        epoch,
        pid,
        primary.digest,
      );
      if (!granted) return blockedOrChanged(hasGrants, "holder-unknown", pid);
      primaryGrant = granted;
    }
  }

  interface ExtraPlan {
    item: ExtraEpochEvaluation;
    action: "dead" | "take-over" | "stop-unresponsive";
    grant?: ScopedGrant;
  }
  const extraPlans: ExtraPlan[] = [];
  for (const item of extras) {
    if (
      item.holder.state === "unknown" &&
      options.responsive &&
      !scoped &&
      (await checkResponsive())
    )
      return { kind: "heal", status: "live", epoch: item.extra.epoch };
    if (item.holder.state === "live") {
      if (!options.responsive || (!scoped && (await checkResponsive())))
        return { kind: "heal", status: "live", epoch: item.extra.epoch };
      const ours =
        !!item.uniformMark?.started &&
        item.uniformMark.pid === item.pid &&
        holderState(item.uniformMark).state === "live";
      if (!ours) {
        const granted = checkProjectGrant(
          "take-over",
          item.key,
          item.extra.epoch,
          item.pid,
          item.digest,
        );
        if (!granted)
          return blockedOrChanged(hasGrants, "holder-unknown", item.pid);
        extraPlans.push({ item, action: "take-over", grant: granted });
        continue;
      }
      const granted =
        item.pid !== null
          ? checkProjectGrant(
              "stop-unresponsive",
              item.key,
              item.extra.epoch,
              item.pid,
              item.digest,
            )
          : undefined;
      if (!granted)
        return blockedOrChanged(hasGrants, "owner-unresponsive", item.pid);
      extraPlans.push({ item, action: "stop-unresponsive", grant: granted });
      continue;
    }
    if (item.holder.state === "foreign" || item.holder.state === "unknown") {
      const granted = checkProjectGrant(
        "take-over",
        item.key,
        item.extra.epoch,
        item.pid,
        item.digest,
      );
      if (!granted)
        return blockedOrChanged(
          hasGrants,
          item.holder.state === "foreign" ? "foreign-host" : "holder-unknown",
          item.pid,
          item.holder.state === "foreign" ? item.host : undefined,
        );
      extraPlans.push({ item, action: "take-over", grant: granted });
      continue;
    }
    if (deliveryRequiresGrant(c, root, item.extra.epoch, item.uniformMark)) {
      const granted = checkProjectGrant(
        "take-over",
        item.key,
        item.extra.epoch,
        item.pid,
        item.digest,
      );
      if (!granted)
        return blockedOrChanged(hasGrants, "holder-unknown", item.pid);
      extraPlans.push({ item, action: "dead", grant: granted });
      continue;
    }
    extraPlans.push({ item, action: "dead" });
  }

  // Re-verify full snapshot & outer authority after any async `responsive()` probes.
  if (!checkAuthority()) return healChangedHolder;
  if (hasGrants) {
    const fresh = snapshotProject(c, p);
    if (fullProjectDigest(p, fresh, ledger, scoped) !== fullDigest)
      return healChangedHolder;
    s = fresh;
  }

  // Execute approved unresponsive owner process stops (never signaling take-over holders).
  let stoppedOwner = false;
  if (includePrimary && primaryAction === "stop-unresponsive") {
    if (!primaryStopMark)
      return {
        kind: "heal",
        status: "blocked",
        reason: "owner-unresponsive",
        pid,
      };
    const res = await stopOwnerProcess(primaryStopMark, authority);
    if (res.authorityFailed) return healChangedHolder;
    if (!res.stopped)
      return {
        kind: "heal",
        status: "blocked",
        reason: "owner-unresponsive",
        pid,
      };
    stoppedOwner = true;
    const prevPrimaryEpoch = epoch;
    s = snapshotProject(c, p);
    ({ holder, epoch, pid, host, machine } = holders(s));
    epoch ??= prevPrimaryEpoch;
    includePrimary = active(s);
    if (holder.state !== "dead")
      return {
        kind: "heal",
        status: "blocked",
        reason: "owner-unresponsive",
        pid,
      };
  }
  for (const plan of extraPlans) {
    if (plan.action !== "stop-unresponsive") continue;
    const mark = plan.item.uniformMark;
    if (!mark)
      return {
        kind: "heal",
        status: "blocked",
        reason: "owner-unresponsive",
        pid: plan.item.pid,
      };
    const res = await stopOwnerProcess(mark, authority);
    if (res.authorityFailed) return healChangedHolder;
    if (!res.stopped || holderState(mark).state !== "dead")
      return {
        kind: "heal",
        status: "blocked",
        reason: "owner-unresponsive",
        pid: plan.item.pid,
      };
    stoppedOwner = true;
  }

  // Stop leftover local workers by exact identity (NEVER skipped on same boot).
  let totalStoppedWorkers = 0;
  let anyRestart = false;
  const archiveLedgers: string[] = [];
  let removedStaleLedger = false;

  if (epoch && (includePrimary || stoppedOwner)) {
    const w = await evaluateWorkers(
      ledger,
      epoch,
      {
        reboot: holder.reboot,
        host,
        machine,
        allowForeignTakeOver: primaryAction === "take-over",
        authority,
      },
      true,
    );
    if (w.authorityFailed) return healChangedHolder;
    if (w.running > 0 || w.corruptLedger)
      return {
        kind: "heal",
        status: "blocked",
        reason: "workers-running",
        pid,
      };
    totalStoppedWorkers += w.stopped;
    if (w.restartRequested) anyRestart = true;
    if (w.archiveLedger) archiveLedgers.push(epoch);
  }
  for (const plan of extraPlans) {
    const w = await evaluateWorkers(
      ledger,
      plan.item.extra.epoch,
      {
        reboot: plan.item.holder.reboot,
        host: plan.item.host,
        machine: plan.item.machine,
        allowForeignTakeOver: plan.action === "take-over",
        authority,
      },
      true,
    );
    if (w.authorityFailed) return healChangedHolder;
    if (w.running > 0 || w.corruptLedger)
      return {
        kind: "heal",
        status: "blocked",
        reason: "workers-running",
        pid: plan.item.pid ?? pid,
      };
    totalStoppedWorkers += w.stopped;
    if (w.restartRequested) anyRestart = true;
    if (w.archiveLedger) archiveLedgers.push(plan.item.extra.epoch);
  }
  if (ledgerOnlyEpoch && hasStoppedLedger) {
    const regVal =
      s.registration && s.registration !== "unreadable"
        ? s.registration.value
        : null;
    const w = await evaluateWorkers(
      ledger,
      ledgerOnlyEpoch,
      {
        reboot: false,
        ...(regVal && regVal.epoch === ledgerOnlyEpoch
          ? { host: regVal.host, machine: regVal.machine }
          : {}),
        allowForeignTakeOver: false,
        authority,
      },
      true,
    );
    if (w.authorityFailed) return healChangedHolder;
    if (w.running > 0 || w.corruptLedger)
      return {
        kind: "heal",
        status: "blocked",
        reason: "workers-running",
        pid: null,
      };
    totalStoppedWorkers += w.stopped;
    if (w.restartRequested) anyRestart = true;
    if (w.archiveLedger) archiveLedgers.push(ledgerOnlyEpoch);
    else if (w.hasLedgerFile) removedStaleLedger = true;
  }

  // Preflight delivery resource authorization before mutating disk.
  const expectedOwner = includePrimary
    ? selectedOwnerMark(s, epoch)
    : undefined;
  const preflightDelivery = (
    targetEpoch: string,
    grant: ScopedGrant | undefined,
    owner: Partial<ReturnType<typeof selfMark>> | undefined,
    blockPid: number | null,
  ): HealExecutionOutcome | null => {
    try {
      recoverDeliveryResources(c.files, root, targetEpoch, {
        inspect: true,
        authorizedResources: grant?.deliveryResources,
        expectedOwner: owner,
      });
      return null;
    } catch (error) {
      if (error instanceof ContractError && error.code === "conflict")
        return healChangedHolder;
      return {
        kind: "heal",
        status: "blocked",
        reason: "holder-unknown",
        pid: blockPid,
      };
    }
  };
  if (includePrimary && epoch && ownDelivery) {
    const fail = preflightDelivery(epoch, primaryGrant, expectedOwner, pid);
    if (fail) return fail;
  }
  for (const plan of extraPlans) {
    const fail = preflightDelivery(
      plan.item.extra.epoch,
      plan.grant,
      plan.item.uniformMark,
      plan.item.pid ?? pid,
    );
    if (fail) return fail;
  }

  // Commit mutations with per-step authority verification.
  const decodableHolders: Holder[] = [
    ...(includePrimary && pid !== null ? [holder] : []),
    ...extraPlans
      .filter(({ item }) => !item.extra.corrupt)
      .flatMap(({ item }) => item.extra.holders),
  ];
  const allReboot =
    decodableHolders.length > 0 && decodableHolders.every((h) => h.reboot);
  const cause: RecoveryEvent["cause"] =
    !includePrimary && !extraPlans.length
      ? totalStoppedWorkers > 0
        ? "crash"
        : "storage"
      : allReboot
        ? "reboot"
        : anyRestart
          ? "restart"
          : "crash";

  const actions = new Set<RecoveryEvent["actions"][number]>();
  if (stoppedOwner) actions.add("stopped-owner");
  if (totalStoppedWorkers) actions.add("stopped-workers");
  const archive = log.archive();

  try {
    if (
      includePrimary &&
      epoch &&
      ownDelivery &&
      recoverDeliveryResources(c.files, root, epoch, {
        authorizedResources: primaryGrant?.deliveryResources,
        expectedOwner,
        archive: (path) => archive.keep(path),
        beforeMutate: checkAuthority,
      })
    )
      actions.add("released-locks");

    for (const plan of extraPlans) {
      if (
        recoverDeliveryResources(c.files, root, plan.item.extra.epoch, {
          authorizedResources: plan.grant?.deliveryResources,
          expectedOwner: plan.item.uniformMark,
          archive: (path) => archive.keep(path),
          beforeMutate: checkAuthority,
        })
      )
        actions.add("released-locks");
    }

    if (includePrimary) {
      await waitForRegistry(c, () => reclaim(c, p, s, archive, authority));
      actions.add("released-locks");
    }
  } catch (error) {
    if (error instanceof ContractError && error.code === "conflict")
      return healChangedHolder;
    throw error;
  }

  if (!scoped) {
    for (const path of projectTemporaries(p)) {
      if (!checkAuthority()) return healChangedHolder;
      archive.keep(path);
      actions.add("removed-temporaries");
    }
    if (includePrimary && metadataDamaged(c, p)) {
      if (!checkAuthority()) return healChangedHolder;
      archive.keep(p.service, "service-v1");
      actions.add("archived-state");
    }
  }

  for (const corruptEpoch of archiveLedgers) {
    archive.keep(ledger.path(corruptEpoch));
    actions.add("archived-state");
  }
  if (includePrimary && epoch && !archiveLedgers.includes(epoch))
    ledger.remove(epoch);
  for (const plan of extraPlans)
    if (!archiveLedgers.includes(plan.item.extra.epoch))
      ledger.remove(plan.item.extra.epoch);
  if (
    ledgerOnlyEpoch &&
    removedStaleLedger &&
    !archiveLedgers.includes(ledgerOnlyEpoch)
  ) {
    ledger.remove(ledgerOnlyEpoch);
    if (!totalStoppedWorkers) actions.add("removed-temporaries");
  }

  // After dead-owner locks and workers are settled, clean provably orphaned
  // wave/epic worktrees (leaving user-retained diagnostic worktrees untouched).
  if (!scoped) {
    const orphanHeal = executeOrphanWaveWorktreeCleanup(c, p, {
      authority,
      recordLog: false,
    });
    if (orphanHeal.outcome.status === "blocked") {
      return orphanHeal.outcome;
    }
    if (orphanHeal.removed.length > 0 || orphanHeal.pruned) {
      actions.add("removed-temporaries");
    }
  }

  if (!actions.size) return { kind: "heal", status: "clean" };
  return {
    kind: "heal",
    status: "healed",
    event: log.record({
      scope: "project",
      path: root,
      cause,
      actions: [...actions],
      workers: totalStoppedWorkers,
      archive: archive.used() ? archive.name : null,
    }),
  };
}

/** Selection metadata a crash left half-written (or otherwise undecodable).
 * Unknown extra entries are not damage: a newer release may have added them. */
function metadataDamaged(c: ServiceCoordination, p: ProjectFiles): boolean {
  try {
    if (!c.files.directory(p.service)) return false;
  } catch {
    return false;
  }
  try {
    const format = c.files.read(join(p.service, "format.json"));
    const config = c.files.read(join(p.service, "config.json"));
    if (!format || !config) return true;
    const f = closed(json(format), [
      "schema",
      "root",
      "stateHome",
      "configIdentity",
    ]);
    if (
      f.schema !== "cadence-service-format/1" ||
      f.root !== p.root ||
      f.stateHome !== c.stateHome ||
      f.configIdentity !== config.identity
    )
      return true;
    const selected = decodeOwnerConfig(json(config));
    const host = c.files.read(join(p.service, "host-config.json"));
    if (host && host.identity !== selected.policyIdentity) return true;
    const registration = c.files.read(join(p.service, "registration.json"));
    if (registration) {
      const r = decodeRegistration(json(registration));
      if (
        r.root !== p.root ||
        r.stateHome !== c.stateHome ||
        r.configIdentity !== config.identity
      )
        return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Release a proven-dead owner's fences in the same order an orderly release
 * uses: registration, reservation, capability, owner lock, checkout lock.
 * Re-verifies both project file snapshots and outer authority inside the short
 * exclusive registry section before modifying anything. */
function reclaim(
  c: ServiceCoordination,
  p: ProjectFiles,
  expected: ProjectSnapshot,
  archive: ReturnType<RecoveryLog["archive"]>,
  authority?: AuthorityGuard,
): void {
  c.mutateRegistry((view, mutate) => {
    if (authority && !authority.assertCurrent())
      throw new ContractError("conflict");
    const s = snapshotProject(c, p);
    const regPath = join(p.service, "registration.json");
    const ownerPath = join(p.service, "owner.lock");
    const capPath = join(p.service, "local-capability.json");
    if (
      fileIdentity(regPath, s.registration) !==
        fileIdentity(regPath, expected.registration) ||
      fileIdentity(ownerPath, s.owner) !==
        fileIdentity(ownerPath, expected.owner) ||
      fileIdentity(capPath, s.capability) !==
        fileIdentity(capPath, expected.capability) ||
      fileIdentity(p.checkoutPath, s.checkout) !==
        fileIdentity(p.checkoutPath, expected.checkout) ||
      encoded(s.row ?? null) !== encoded(expected.row ?? null)
    )
      throw new ContractError("conflict");
    mutate();
    const registration = s.registration;
    if (registration === "unreadable")
      archive.keep(join(p.service, "registration.json"));
    else if (registration) {
      if (!registration.value) archive.keep(registration.path);
      else if (registration.value.phase !== "stopped")
        c.files.replace(
          registration.path,
          registration.snapshot,
          encoded({ ...registration.value, phase: "stopped" }),
        );
    }
    if (s.row)
      c.files.replace(
        join(c.registryDirectory, "roots.json"),
        view.snapshot,
        encoded({
          ...view.value,
          entries: view.value.entries.filter((row) => row.root !== p.root),
        }),
        1024 * 1024,
      );
    const drop = (
      path: string,
      value:
        | { snapshot: FileSnapshot }
        | FileSnapshot
        | "unreadable"
        | undefined,
      maximum?: number,
    ) => {
      if (value === undefined) return;
      if (value === "unreadable") {
        archive.keep(path);
        return;
      }
      c.files.remove(
        path,
        "snapshot" in value ? value.snapshot : value,
        maximum,
      );
    };
    drop(join(p.service, "local-capability.json"), s.capability);
    drop(join(p.service, "owner.lock"), s.owner);
    drop(p.checkoutPath, s.checkout, 8192);
  });
}

export async function inspectProject(
  c: ServiceCoordination,
  options: InspectOptions = {},
): Promise<InspectOutcome> {
  const registry = await inspectRegistry(c, { liveWaitMs: options.liveWaitMs });
  if (registry.status === "blocked") return registry;
  return inspectProjectAt(c, c.store.root, options);
}

/** Heal the selected project before its owner starts, the short registry
 * lock first (a crash inside a registry operation leaves both). */
export async function healProject(
  c: ServiceCoordination,
  options: HealOptions = {},
): Promise<HealExecutionOutcome> {
  const registry = await new RegistryHealer(c).heal({
    liveWaitMs: options.liveWaitMs,
    authority: options.authority,
  });
  if (registry.status === "blocked") return registry;
  return healProjectAt(c, c.store.root, options);
}

export interface OrphanWaveWorktree {
  path: string;
  runId: string | null;
  epicId: string | null;
  kind: "integration" | "task" | "prunable";
  identity: string;
  reason: string;
}

export interface WaveCheckpointCheck {
  runId: string;
  epicId: string;
  waveIndex: number;
  ref: string;
  expectedOid: string;
  observedOid: string | null;
  valid: boolean;
}

export interface OrphanWaveWorktreeInspection {
  outcome: InspectOutcome;
  orphans: readonly OrphanWaveWorktree[];
  retained: readonly string[];
  checkpoints: readonly WaveCheckpointCheck[];
  snapshotDigest: string;
}

export interface OrphanWaveWorktreeHealResult {
  outcome: HealExecutionOutcome;
  removed: readonly string[];
  retained: readonly string[];
  checkpoints: readonly WaveCheckpointCheck[];
  pruned: boolean;
}

const WAVE_RECORD_BYTES = 384 * 1024;
const ACTIVE_WAVE_STATES = new Set([
  "planning",
  "executing",
  "integrating",
  "verifying",
]);

function safeSubdirNames(dirPath: string): string[] {
  const out: string[] = [];
  let dir: ReturnType<typeof opendirSync>;
  try {
    dir = opendirSync(dirPath);
  } catch {
    return out;
  }
  try {
    for (let e = dir.readSync(); e; e = dir.readSync()) {
      if (e.isDirectory()) out.push(e.name);
    }
  } finally {
    dir.closeSync();
  }
  return out.sort();
}

function computeWaveWorktreeIdentity(wtPath: string): string | null {
  try {
    const st = lstatSync(wtPath, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    try {
      return `wt:${worktreeIdentity(wtPath)}`;
    } catch {
      return `dir:${st.dev}:${st.ino}:${st.mode}:${st.ctimeNs}:${st.mtimeNs}`;
    }
  } catch {
    return null;
  }
}

interface AnalyzedWaveWorktrees {
  hasGitRepo: boolean;
  worktreeBase: string;
  orphans: OrphanWaveWorktree[];
  retained: string[];
  checkpoints: WaveCheckpointCheck[];
  registeredPaths: Set<string>;
  snapshotDigest: string;
}

/** Readonly scan of committed wave checkpoint refs and orphan vs user-retained
 * wave worktrees strictly under `<stateHome>/cadence-worktrees-v1/<projectHash>/`. */
function analyzeWaveWorktrees(
  c: ServiceCoordination,
  p: ProjectFiles,
): AnalyzedWaveWorktrees {
  const worktreeBase = projectWorktreeRoot(c.stateHome, p.privateRoot);
  const runsDir = join(p.service, "workflows-v1", "runs");
  const hasWorktreeBase = existsSync(worktreeBase);
  const runIds = existsSync(runsDir)
    ? safeSubdirNames(runsDir).filter((name) => {
        try {
          decodeId(name);
          return true;
        } catch {
          return false;
        }
      })
    : [];

  if (!hasWorktreeBase && runIds.length === 0) {
    return {
      hasGitRepo: false,
      worktreeBase,
      orphans: [],
      retained: [],
      checkpoints: [],
      registeredPaths: new Set(),
      snapshotDigest: hash(encoded(["wave-worktrees", p.root, []])),
    };
  }

  let hasGitRepo = false;
  if (existsSync(p.root)) {
    try {
      hasGitRepo =
        gitAnswer(p.root, ["rev-parse", "--git-common-dir"]) !== null;
    } catch {
      hasGitRepo = false;
    }
  }

  const checkpoints: WaveCheckpointCheck[] = [];
  const retainedPaths = new Set<string>();
  const orphanRunReasons = new Map<
    string,
    { runId: string; epicId: string | null; reason: string }
  >();
  const knownWorktreeRoots = new Map<
    string,
    { runId: string; epicId: string | null; retained: boolean; reason: string }
  >();

  for (const runId of runIds) {
    const runDir = join(runsDir, runId);
    let run: WorkflowRun | undefined;
    try {
      const stateSnap = c.files.read(
        join(runDir, "state.json"),
        WAVE_RECORD_BYTES,
      );
      if (stateSnap) {
        run = decodeWorkflowRun(
          parseWireJson(stateSnap.bytes.toString("utf8"), WAVE_RECORD_BYTES),
        );
      }
    } catch {
      /* Corrupt state.json leaves any worktree untouched. */
    }
    let epic: EpicLedger | undefined;
    try {
      const epicSnap = c.files.read(
        join(runDir, "epic.json"),
        WAVE_RECORD_BYTES,
      );
      if (epicSnap) {
        epic = decodeEpicLedger(
          parseWireJson(epicSnap.bytes.toString("utf8"), WAVE_RECORD_BYTES),
        );
      }
    } catch {
      /* Corrupt epic.json leaves any worktree untouched. */
    }

    if (epic && hasGitRepo) {
      for (const wave of epic.waves) {
        if (
          (wave.status === "merged" || wave.status === "done") &&
          wave.checkpointCommit &&
          wave.checkpointRef
        ) {
          const expectedRef = epicCheckpointRef(epic.epicId, wave.index);
          let observedOid: string | null = null;
          if (wave.checkpointRef === expectedRef) {
            try {
              observedOid =
                gitAnswer(p.root, [
                  "rev-parse",
                  "--verify",
                  "--quiet",
                  `${wave.checkpointRef}^{commit}`,
                ])?.trim() ?? null;
            } catch {
              observedOid = null;
            }
          }
          checkpoints.push({
            runId,
            epicId: epic.epicId,
            waveIndex: wave.index,
            ref: wave.checkpointRef,
            expectedOid: wave.checkpointCommit,
            observedOid,
            valid:
              wave.checkpointRef === expectedRef &&
              observedOid === wave.checkpointCommit,
          });
        }
      }
    }

    // Classify explicitly retained user/continuation worktrees FIRST so settled
    // failed/canceled/completed runs (including 1-wave deliveries with epic.json)
    // are NEVER mistakenly treated as abandoned wave orphans.
    const isUserRetained = Boolean(
      run &&
        run.phase === "finished" &&
        ["completed", "failed", "canceled", "unknown", "paused"].includes(
          run.status,
        ) &&
        (run.delivery?.cleanup.status === "retained" ||
          run.delivery?.workspace?.state === "retained" ||
          run.delivery?.integration.status === "branch"),
    );

    const isInterruptedEpic = Boolean(
      !isUserRetained &&
        epic &&
        (run?.status === "queued" ||
          run?.status === "running" ||
          run?.status === "paused" ||
          (run && run.phase !== "finished") ||
          epic.status === "blocked" ||
          epic.status === "paused" ||
          epic.waves.some(
            (w) =>
              ACTIVE_WAVE_STATES.has(w.status) ||
              w.status === "blocked" ||
              w.status === "paused",
          )),
    );

    const recordRunPath = (
      wtPath: string,
      preparing: boolean,
      isRetained: boolean,
      reason: string,
    ) => {
      if (!withinWorkspace(worktreeBase, wtPath) || wtPath === worktreeBase)
        return;
      if (isRetained) {
        retainedPaths.add(wtPath);
        knownWorktreeRoots.set(wtPath, {
          runId,
          epicId: epic?.epicId ?? null,
          retained: true,
          reason: "user-retained diagnostic or continuation worktree",
        });
      } else if (isInterruptedEpic || preparing) {
        orphanRunReasons.set(wtPath, {
          runId,
          epicId: epic?.epicId ?? null,
          reason,
        });
        knownWorktreeRoots.set(wtPath, {
          runId,
          epicId: epic?.epicId ?? null,
          retained: false,
          reason,
        });
      } else {
        knownWorktreeRoots.set(wtPath, {
          runId,
          epicId: epic?.epicId ?? null,
          retained: true,
          reason: "tracked run worktree",
        });
        retainedPaths.add(wtPath);
      }
    };

    if (run?.delivery) {
      const ws = run.delivery.workspace;
      const preparing =
        ws?.state === "preparing" || run.delivery.cleanup.status === "pending";
      recordRunPath(
        run.delivery.worktreeRoot,
        preparing,
        isUserRetained,
        isInterruptedEpic
          ? "abandoned integration worktree from interrupted wave"
          : "unfinished worktree preparation before crash",
      );
      for (const art of run.delivery.artifacts ?? []) {
        recordRunPath(
          art.path,
          art.state === "preparing" || art.state === "ready",
          isUserRetained && art.state === "retained",
          isInterruptedEpic
            ? `abandoned wave task worktree (${art.id})`
            : `unfinished task worktree (${art.id})`,
        );
      }
    }
    if (epic && !isUserRetained) {
      const wfRoot = join(p.service, "workflows-v1");
      if (isEpicLedgerV2(epic)) {
        for (const wave of epic.waves) {
          let tasks: { id: string; worktreePath?: string }[] = [];
          try {
            const detailSnap = c.files.read(
              join(
                wfRoot,
                "runs",
                runId,
                "waves",
                `${hashMilestoneKey(wave.milestoneId)}.json`,
              ),
              WAVE_RECORD_BYTES,
            );
            if (detailSnap) {
              const detail = decodeWaveDetailV2(
                parseWireJson(
                  detailSnap.bytes.toString("utf8"),
                  WAVE_RECORD_BYTES,
                ),
              );
              if (detail.milestoneId === wave.milestoneId) {
                tasks = detail.tasks;
              }
            }
          } catch {
            tasks = [];
          }
          for (const task of tasks) {
            if (task.worktreePath) {
              recordRunPath(
                task.worktreePath,
                true,
                false,
                `abandoned epic wave ${wave.index} task worktree (${task.id})`,
              );
            }
          }
        }
      } else {
        for (const wave of epic.waves) {
          for (const task of wave.tasks) {
            if (task.worktreePath) {
              recordRunPath(
                task.worktreePath,
                true,
                false,
                `abandoned epic wave ${wave.index} task worktree (${task.id})`,
              );
            }
          }
        }
      }
    }
  }

  const registeredPaths = new Set<string>();
  const orphans: OrphanWaveWorktree[] = [];
  const orphanPathsSeen = new Set<string>();
  const retained: string[] = [];
  const retainedSeen = new Set<string>();

  const noteRetained = (wtPath: string) => {
    if (!retainedSeen.has(wtPath)) {
      retainedSeen.add(wtPath);
      retained.push(wtPath);
    }
  };

  const considerCandidate = (
    wtPath: string,
    kind: OrphanWaveWorktree["kind"],
    prunable = false,
  ) => {
    if (!withinWorkspace(worktreeBase, wtPath) || wtPath === worktreeBase)
      return;
    if (orphanPathsSeen.has(wtPath)) return;
    if (
      retainedPaths.has(wtPath) ||
      existsSync(join(wtPath, ".cadence-retain")) ||
      existsSync(
        join(
          worktreeBase,
          relative(worktreeBase, wtPath).split(sep)[0],
          ".cadence-retain",
        ),
      )
    ) {
      noteRetained(wtPath);
      return;
    }
    if (prunable) {
      orphanPathsSeen.add(wtPath);
      const meta = orphanRunReasons.get(wtPath);
      orphans.push({
        path: wtPath,
        runId: meta?.runId ?? null,
        epicId: meta?.epicId ?? null,
        kind: "prunable",
        identity: `prunable:${wtPath}`,
        reason: meta?.reason ?? "prunable git worktree entry",
      });
      return;
    }
    const identity = computeWaveWorktreeIdentity(wtPath);
    if (!identity) return; // Symlink or vanished: never remove symlinks.
    const orphanMeta = orphanRunReasons.get(wtPath);
    const known = knownWorktreeRoots.get(wtPath);
    if (orphanMeta) {
      orphanPathsSeen.add(wtPath);
      orphans.push({
        path: wtPath,
        runId: orphanMeta.runId,
        epicId: orphanMeta.epicId,
        kind,
        identity,
        reason: orphanMeta.reason,
      });
      return;
    }
    if (!known) {
      // Unreferenced worktree directory strictly inside cadence-worktrees-v1/<projectHash>/.
      orphanPathsSeen.add(wtPath);
      orphans.push({
        path: wtPath,
        runId: null,
        epicId: null,
        kind,
        identity,
        reason: "unreferenced orphaned worktree directory",
      });
    }
  };

  if (hasGitRepo) {
    try {
      const output = gitRead(p.root, ["worktree", "list", "--porcelain", "-z"]);
      for (const tree of parseWorktrees(output)) {
        if (
          !withinWorkspace(worktreeBase, tree.path) ||
          tree.path === worktreeBase
        )
          continue;
        registeredPaths.add(tree.path);
        const rel = relative(worktreeBase, tree.path);
        const kind: OrphanWaveWorktree["kind"] = tree.prunable
          ? "prunable"
          : rel.includes("/tasks/") || rel.includes("\\tasks\\")
            ? "task"
            : "integration";
        considerCandidate(tree.path, kind, tree.prunable);
      }
    } catch {
      /* Non-fatal if git worktree listing fails on damaged repo. */
    }
  }

  if (hasWorktreeBase) {
    for (const runFolder of safeSubdirNames(worktreeBase)) {
      const runHome = join(worktreeBase, runFolder);
      const integration = join(runHome, "integration");
      if (existsSync(integration)) {
        considerCandidate(integration, "integration", false);
      }
      const tasksDir = join(runHome, "tasks");
      if (existsSync(tasksDir)) {
        for (const taskDir of safeSubdirNames(tasksDir)) {
          considerCandidate(join(tasksDir, taskDir), "task", false);
        }
      }
    }
  }

  orphans.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  retained.sort();
  checkpoints.sort((a, b) =>
    a.runId !== b.runId
      ? a.runId < b.runId
        ? -1
        : 1
      : a.waveIndex - b.waveIndex,
  );
  const snapshotDigest = hash(
    encoded([
      "wave-worktrees",
      p.root,
      orphans.map((o) => [o.path, o.identity]),
      checkpoints.map((cp) => [
        cp.ref,
        cp.expectedOid,
        cp.observedOid,
        cp.valid,
      ]),
    ]),
  );
  return {
    hasGitRepo,
    worktreeBase,
    orphans,
    retained,
    checkpoints,
    registeredPaths,
    snapshotDigest,
  };
}

function pruneEmptyWaveParents(target: string, stopAt: string): void {
  for (
    let dir = dirname(target);
    dir !== stopAt && withinWorkspace(stopAt, dir);
    dir = dirname(dir)
  ) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
  }
}

function executeOrphanWaveWorktreeCleanup(
  c: ServiceCoordination,
  p: ProjectFiles,
  options: {
    authority?: AuthorityGuard;
    expectedSnapshotDigest?: string;
    recordLog: boolean;
  },
): OrphanWaveWorktreeHealResult {
  const checkAuthority = () =>
    !options.authority || options.authority.assertCurrent();
  if (!checkAuthority()) {
    return {
      outcome: healChangedHolder,
      removed: [],
      retained: [],
      checkpoints: [],
      pruned: false,
    };
  }
  const analyzed = analyzeWaveWorktrees(c, p);
  if (
    options.expectedSnapshotDigest &&
    options.expectedSnapshotDigest !== analyzed.snapshotDigest
  ) {
    return {
      outcome: healChangedHolder,
      removed: [],
      retained: analyzed.retained,
      checkpoints: analyzed.checkpoints,
      pruned: false,
    };
  }
  const badCheckpoint = analyzed.checkpoints.find((cp) => !cp.valid);
  if (badCheckpoint) {
    return {
      outcome: {
        kind: "heal",
        status: "blocked",
        reason: "state-conflict",
        pid: null,
        detail: `Committed wave checkpoint ${badCheckpoint.ref} integrity check failed (expected ${badCheckpoint.expectedOid.slice(0, 12)}, observed ${badCheckpoint.observedOid ? badCheckpoint.observedOid.slice(0, 12) : "missing"}).`,
      },
      removed: [],
      retained: analyzed.retained,
      checkpoints: analyzed.checkpoints,
      pruned: false,
    };
  }
  if (!analyzed.orphans.length) {
    return {
      outcome: { kind: "heal", status: "clean" },
      removed: [],
      retained: analyzed.retained,
      checkpoints: analyzed.checkpoints,
      pruned: false,
    };
  }

  const removed: string[] = [];
  let pruned = false;
  for (const orphan of analyzed.orphans) {
    if (!checkAuthority()) {
      return {
        outcome: healChangedHolder,
        removed,
        retained: analyzed.retained,
        checkpoints: analyzed.checkpoints,
        pruned,
      };
    }
    if (
      !withinWorkspace(analyzed.worktreeBase, orphan.path) ||
      orphan.path === analyzed.worktreeBase
    )
      continue;
    if (orphan.kind === "prunable") {
      pruned = true;
      removed.push(orphan.path);
      continue;
    }
    const currentId = computeWaveWorktreeIdentity(orphan.path);
    if (currentId !== orphan.identity) {
      return {
        outcome: healChangedHolder,
        removed,
        retained: analyzed.retained,
        checkpoints: analyzed.checkpoints,
        pruned,
      };
    }
    if (analyzed.hasGitRepo && analyzed.registeredPaths.has(orphan.path)) {
      try {
        gitRead(p.root, ["worktree", "remove", "--force", orphan.path]);
      } catch {
        /* Fallback below removes broken worktree dir and prunes git admin entry. */
      }
    }
    const longOrphanPath = toWindowsLongPath(orphan.path);
    if (existsSync(longOrphanPath)) {
      const st = lstatSync(longOrphanPath);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        removeDirectoryTreeSafe(orphan.path, analyzed.worktreeBase);
      }
    }
    pruneEmptyWaveParents(orphan.path, analyzed.worktreeBase);
    removed.push(orphan.path);
  }
  if (analyzed.hasGitRepo && (removed.length > 0 || pruned)) {
    try {
      gitRead(p.root, ["worktree", "prune"]);
      pruned = true;
    } catch {
      /* Prune failure is non-fatal once orphan directories are gone. */
    }
  }
  if (!removed.length && !pruned) {
    return {
      outcome: { kind: "heal", status: "clean" },
      removed,
      retained: analyzed.retained,
      checkpoints: analyzed.checkpoints,
      pruned,
    };
  }
  const log = new RecoveryLog(c.files);
  const event = options.recordLog
    ? log.record({
        scope: "project",
        path: p.root,
        cause: "crash",
        actions: ["removed-temporaries"],
        workers: 0,
        archive: null,
      })
    : ({
        schema: "cadence-recovery-event/1",
        id: randomUUID(),
        at: Date.now(),
        scope: "project",
        path: p.root,
        cause: "crash",
        actions: ["removed-temporaries"],
        workers: 0,
        archive: null,
      } as RecoveryEvent);
  return {
    outcome: { kind: "heal", status: "healed", event },
    removed,
    retained: analyzed.retained,
    checkpoints: analyzed.checkpoints,
    pruned,
  };
}

/** Readonly inspection of orphaned wave/epic worktrees and committed wave
 * checkpoint integrity. Never deletes files, prunes Git, or signals processes. */
export async function inspectOrphanWaveWorktrees(
  c: ServiceCoordination,
  root = c.store.root,
  options: InspectOptions = {},
): Promise<OrphanWaveWorktreeInspection> {
  const ownerStatus = await inspectProjectAt(c, root, options);
  const p = projectFiles(c, root);
  if (ownerStatus.status === "live" || ownerStatus.status === "blocked") {
    return {
      outcome: ownerStatus,
      orphans: [],
      retained: [],
      checkpoints: [],
      snapshotDigest:
        ownerStatus.status === "blocked" ? ownerStatus.snapshotDigest : "",
    };
  }
  const analyzed = analyzeWaveWorktrees(c, p);
  const badCheckpoint = analyzed.checkpoints.find((cp) => !cp.valid);
  if (badCheckpoint) {
    const detail = `Committed wave checkpoint ${badCheckpoint.ref} integrity check failed (expected ${badCheckpoint.expectedOid.slice(0, 12)}, observed ${badCheckpoint.observedOid ? badCheckpoint.observedOid.slice(0, 12) : "missing"}).`;
    return {
      outcome: blockedInspect(
        [
          {
            key: `project-owner:${badCheckpoint.runId}`,
            scope: "project",
            root,
            reason: "state-conflict",
            action: null,
            epoch: null,
            pid: null,
            snapshotDigest: analyzed.snapshotDigest,
            detail,
          },
        ],
        analyzed.snapshotDigest,
      ),
      orphans: analyzed.orphans,
      retained: analyzed.retained,
      checkpoints: analyzed.checkpoints,
      snapshotDigest: analyzed.snapshotDigest,
    };
  }
  if (!analyzed.orphans.length) {
    return {
      outcome: { kind: "inspect", status: "clean" },
      orphans: [],
      retained: analyzed.retained,
      checkpoints: analyzed.checkpoints,
      snapshotDigest: analyzed.snapshotDigest,
    };
  }
  return {
    outcome: {
      kind: "inspect",
      status: "reclaimable",
      cause: "crash",
      workers: 0,
      epoch: ownerStatus.status === "reclaimable" ? ownerStatus.epoch : null,
    },
    orphans: analyzed.orphans,
    retained: analyzed.retained,
    checkpoints: analyzed.checkpoints,
    snapshotDigest: analyzed.snapshotDigest,
  };
}

/** Crash-safe cleanup of provably orphaned/abandoned wave worktrees. Refuses
 * whenever a live or blocked owner exists, leaves user-retained diagnostic
 * worktrees untouched, verifies exact worktree identity before removal, and
 * verifies committed wave checkpoint integrity. */
export async function healOrphanWaveWorktrees(
  c: ServiceCoordination,
  root = c.store.root,
  options: HealOptions = {},
): Promise<OrphanWaveWorktreeHealResult> {
  const ownerStatus = await inspectProjectAt(c, root, options);
  if (ownerStatus.status === "live") {
    return {
      outcome: { kind: "heal", status: "live", epoch: ownerStatus.epoch },
      removed: [],
      retained: [],
      checkpoints: [],
      pruned: false,
    };
  }
  if (ownerStatus.status === "blocked") {
    return {
      outcome: {
        kind: "heal",
        status: "blocked",
        reason: ownerStatus.reason,
        pid: ownerStatus.pid,
        ...(ownerStatus.host ? { host: ownerStatus.host } : {}),
        ...(ownerStatus.primary.detail
          ? { detail: ownerStatus.primary.detail }
          : {}),
      },
      removed: [],
      retained: [],
      checkpoints: [],
      pruned: false,
    };
  }
  const p = projectFiles(c, root);
  return executeOrphanWaveWorktreeCleanup(c, p, {
    authority: options.authority,
    expectedSnapshotDigest: options.expectedSnapshotDigest,
    recordLog: true,
  });
}

interface GatewayLock extends Partial<ProcessMark> {
  epoch: string;
}

function decodeGatewayLock(value: unknown): GatewayLock {
  const o = closed(
    value,
    markedKeys(
      value,
      value && typeof value === "object" && Object.hasOwn(value, "pid")
        ? ["epoch", "pid", "host"]
        : ["epoch"],
    ),
  );
  return {
    epoch: decodeId(o.epoch),
    ...(o.pid !== undefined
      ? { pid: integer(o.pid, 1, 2147483647), host: text(o.host, 255, true) }
      : {}),
    ...decodeMarkFields(o),
  };
}

function decodeGatewayRegistration(value: unknown): {
  epoch?: string;
  pid: number;
  host?: string;
  machine?: string | null;
  phase: string;
} {
  const o = value as {
    epoch?: string;
    pid: number;
    host?: string;
    machine?: string | null;
    phase: string;
  };
  if (
    !o ||
    typeof o !== "object" ||
    !["alive", "stopping", "stopped", "quarantined"].includes(o.phase)
  )
    throw new ContractError("corrupt-selected");
  integer(o.pid, 1, 2147483647);
  if (o.machine !== undefined && o.machine !== null) text(o.machine, 128, true);
  if (o.epoch !== undefined) decodeId(o.epoch);
  return o;
}

interface GatewayControlLock extends ProcessMark {
  schema: "cadence-workbench-control-lock/1";
  token: string;
}

function decodeWorkbenchControlLock(value: unknown): GatewayControlLock {
  const o = closed(
    value,
    markedKeys(value, ["schema", "token", "pid", "host"]),
  );
  if (o.schema !== "cadence-workbench-control-lock/1")
    throw new ContractError("corrupt-selected");
  return {
    schema: "cadence-workbench-control-lock/1",
    token: decodeId(o.token),
    pid: integer(o.pid, 1, 2147483647),
    host: text(o.host, 255, true),
    ...decodeMarkFields(o),
  };
}

function readControlLockFile(
  store: GatewayStore,
): Read<GatewayControlLock> | "unreadable" | undefined {
  return readFile(
    store.files,
    store.controlLockPath,
    decodeWorkbenchControlLock,
  );
}

function workbenchStateDigest(
  store: GatewayStore,
  lock: Read<GatewayLock> | "unreadable" | undefined,
  registration:
    | Read<ReturnType<typeof decodeGatewayRegistration>>
    | "unreadable"
    | undefined,
  controlLock?: Read<GatewayControlLock> | "unreadable" | undefined,
  includeControlLock = false,
): string {
  const regEpoch =
    registration && registration !== "unreadable"
      ? (registration.value?.epoch ?? null)
      : null;
  return hash(
    encoded([
      "workbench",
      store.directory,
      fileIdentity(store.path("gateway.lock"), lock),
      fileIdentity(store.path("gateway.json"), registration),
      ...(includeControlLock
        ? [fileIdentity(store.controlLockPath, controlLock)]
        : []),
      selectionIdentity(store.files, store.path("input.json")),
      ledgerFileIdentity(new ProcessLedger(store.files), regEpoch),
    ]),
  );
}

function hasPendingSettlementFiles(store: GatewayStore): boolean {
  const settleDir = store.path("stop-settlement-v1");
  if (!store.files.directory(settleDir)) return false;
  try {
    const d = opendirSync(settleDir);
    try {
      return !!d.readSync();
    } finally {
      d.closeSync();
    }
  } catch {
    return true;
  }
}

interface WorkbenchAnalysis {
  empty: boolean;
  lock: Read<GatewayLock> | "unreadable" | undefined;
  registration:
    | Read<ReturnType<typeof decodeGatewayRegistration>>
    | "unreadable"
    | undefined;
  controlLock: Read<GatewayControlLock> | "unreadable" | undefined;
  fullDigest: string;
  gatewayDigest: string;
  controlResult: ShortLockInspection;
  temporaries: string[];
  value: ReturnType<typeof decodeGatewayRegistration> | null;
  epoch: string | null;
  lockMark: ProcessMark | null;
  epochMismatch: boolean;
  identityConflict: boolean;
  activeNow: boolean;
  damaged: boolean;
  hasPendingSettlement: boolean;
  hasStoppedLedger: boolean;
  holder: Holder;
  pid: number | null;
  foreignHost?: string;
  holderHost?: string;
  holderMachine?: string | null;
  key: HolderKey;
}

/** Shared readonly workbench analysis for `inspectWorkbench` and `healWorkbench`.
 * Computes both `fullDigest` (binding `control.lock`) and `gatewayDigest`
 * (excluding `control.lock`) so TOCTOU checks remain active even after clearing
 * a stale `control.lock`, without invoking `evaluateWorkers`. */
async function analyzeWorkbench(
  store: GatewayStore,
  options: { expectedEpoch?: string; liveWaitMs?: number },
): Promise<WorkbenchAnalysis> {
  const lockPath = store.path("gateway.lock");
  const registrationPath = store.path("gateway.json");
  const controlLock = readControlLockFile(store);
  const dirExists = store.files.directory(store.directory);
  const lock = dirExists
    ? readFile(store.files, lockPath, decodeGatewayLock)
    : undefined;
  const registration = dirExists
    ? readFile(store.files, registrationPath, decodeGatewayRegistration)
    : undefined;
  const fullDigest = workbenchStateDigest(
    store,
    lock,
    registration,
    controlLock,
    true,
  );
  const gatewayDigest = workbenchStateDigest(
    store,
    lock,
    registration,
    undefined,
    false,
  );
  const controlResult = await inspectShortLock(
    store.files,
    store.controlLockPath,
    controlLock,
    decodeWorkbenchControlLock,
    options.liveWaitMs,
  );
  const temporaries = dirExists
    ? [
        ...strayTemporaries(store.directory),
        ...strayTemporaries(store.path("projects")),
        ...strayTemporaries(store.path("stop-settlement-v1")),
      ]
    : [];
  const value =
    registration && registration !== "unreadable" ? registration.value : null;
  const epoch = value?.epoch ?? null;
  const epochMismatch =
    !!options.expectedEpoch && value?.epoch !== options.expectedEpoch;
  const lockEntry = lock && lock !== "unreadable" ? lock : null;
  const lockMark = lockEntry?.value?.pid
    ? (lockEntry.value as ProcessMark)
    : null;
  const identityConflict = !!(
    lockMark &&
    value &&
    value.phase !== "stopped" &&
    !sameRecordedIdentity(lockMark, {
      pid: value.pid,
      host: value.host ?? lockMark.host,
      ...(value.machine !== undefined ? { machine: value.machine } : {}),
    })
  );
  const activeNow = !!(
    lock ||
    registration === "unreadable" ||
    (registration && value?.phase !== "stopped")
  );
  let input: unknown = null;
  try {
    input = dirExists ? store.read() : null;
  } catch {
    input = null;
  }
  const damaged = dirExists && !input;
  const hasPendingSettlement = damaged && hasPendingSettlementFiles(store);
  const ledger = new ProcessLedger(store.files);
  const stoppedEpoch = !activeNow && value?.phase === "stopped" ? epoch : null;
  const hasStoppedLedger =
    !!stoppedEpoch && ledger.inspect(stoppedEpoch).kind !== "absent";

  const found: Holder[] = [];
  let pid: number | null = null;
  let foreignHost: string | undefined;
  let holderHost: string | undefined;
  let holderMachine: string | null | undefined;
  const consider = (mark: ProcessMark, at?: number) => {
    pid ??= mark.pid;
    holderHost ??= mark.host;
    if (holderMachine === undefined && mark.machine !== undefined)
      holderMachine = mark.machine;
    const state = holderState(mark, at);
    if (state.state === "foreign") {
      foreignHost ??= mark.host;
      if (mark.machine !== undefined) holderMachine = mark.machine;
    }
    found.push(state);
  };
  if (lockMark && lockEntry)
    consider(lockMark, stampTime(lockEntry.snapshot.stamp));
  if (value && value.phase !== "stopped") {
    const valueHost = value.host ?? hostname();
    const sameLockIdentity =
      !!lockMark &&
      !!(lockMark.machine || lockMark.boot || lockMark.started) &&
      lockMark.pid === value.pid &&
      lockMark.host === valueHost &&
      (value.machine === undefined ||
        value.machine === null ||
        value.machine === lockMark.machine);
    if (!sameLockIdentity) {
      consider(
        {
          pid: value.pid,
          host: valueHost,
          ...(value.machine !== undefined ? { machine: value.machine } : {}),
        },
        registration && registration !== "unreadable"
          ? stampTime(registration.snapshot.stamp)
          : undefined,
      );
    }
  }
  if (!found.length && lock) {
    const writtenAt =
      lock === "unreadable"
        ? (() => {
            try {
              return lstatSync(lockPath).mtimeMs;
            } catch {
              return Date.now();
            }
          })()
        : (stampTime(lock.snapshot.stamp) ?? Date.now());
    found.push({
      state: Date.now() - writtenAt > 60_000 ? "dead" : "unknown",
      reboot: false,
    });
  }
  return {
    empty: !dirExists && !controlLock,
    lock,
    registration,
    controlLock,
    fullDigest,
    gatewayDigest,
    controlResult,
    temporaries,
    value,
    epoch,
    lockMark,
    epochMismatch,
    identityConflict,
    activeNow,
    damaged,
    hasPendingSettlement,
    hasStoppedLedger,
    holder: combine(found),
    pid,
    foreignHost,
    holderHost,
    holderMachine,
    key: `workbench:${epoch ?? "unknown"}`,
  };
}

/** Readonly inspection of the unified workbench's own lock, control lock,
 * registration and preview workers. Never mutates disk or signals processes. */
export async function inspectWorkbench(
  store: GatewayStore,
  options: InspectOptions = {},
): Promise<InspectOutcome> {
  const a = await analyzeWorkbench(store, options);
  if (a.empty) return { kind: "inspect", status: "clean" };
  if (a.controlResult.status === "live")
    return { kind: "inspect", status: "live", epoch: a.epoch };
  if (a.controlResult.status === "blocked") {
    return blockedInspect(
      [
        {
          key: "workbench-control-lock",
          scope: "workbench",
          root: null,
          reason: a.controlResult.reason,
          action: "take-over",
          epoch: null,
          pid: a.controlResult.pid,
          ...(a.controlResult.reason === "foreign-host" && a.controlResult.host
            ? { host: a.controlResult.host }
            : {}),
          ...(a.controlResult.reason === "foreign-host" &&
          a.controlResult.machine !== undefined
            ? { machine: a.controlResult.machine }
            : {}),
          snapshotDigest: a.fullDigest,
        },
      ],
      a.fullDigest,
    );
  }
  if (a.epochMismatch) {
    return blockedInspect(
      [
        {
          key: a.key,
          scope: "workbench",
          root: null,
          reason: "holder-changed",
          action: null,
          epoch: a.epoch,
          pid: a.value?.pid ?? null,
          snapshotDigest: a.fullDigest,
        },
      ],
      a.fullDigest,
    );
  }
  if (a.identityConflict && a.lockMark) {
    return blockedInspect(
      [
        {
          key: `workbench:${a.epoch ?? "conflict"}`,
          scope: "workbench",
          root: null,
          reason: "state-conflict",
          action: null,
          epoch: a.epoch,
          pid: a.lockMark.pid,
          host: a.lockMark.host,
          snapshotDigest: a.fullDigest,
          detail:
            "workbench lock and registration name different host or process identities",
        },
      ],
      a.fullDigest,
    );
  }
  const hasControlWork = a.controlResult.status === "reclaimable";
  if (
    !a.activeNow &&
    !a.temporaries.length &&
    !a.damaged &&
    !hasControlWork &&
    !a.hasStoppedLedger
  )
    return { kind: "inspect", status: "clean" };

  const ledger = new ProcessLedger(store.files);
  if (
    a.activeNow &&
    a.holder.state === "unknown" &&
    options.responsive &&
    (await options.responsive())
  )
    return { kind: "inspect", status: "live", epoch: a.epoch };
  if (a.activeNow) {
    if (a.holder.state === "foreign" || a.holder.state === "unknown") {
      return blockedInspect(
        [
          await classifyTakeOverHolder(ledger, {
            key: a.key,
            scope: "workbench",
            root: null,
            reason:
              a.holder.state === "foreign" ? "foreign-host" : "holder-unknown",
            epoch: a.epoch,
            pid: a.pid,
            lookupHost: a.holderHost,
            displayHost:
              a.holder.state === "foreign" ? a.foreignHost : undefined,
            machine: a.holderMachine,
            snapshotDigest: a.fullDigest,
          }),
        ],
        a.fullDigest,
      );
    }
    if (a.holder.state === "live") {
      if (!options.responsive || (await options.responsive()))
        return { kind: "inspect", status: "live", epoch: a.epoch };
      const ours = !!(
        a.lockMark?.started &&
        a.lockMark.pid === a.pid &&
        holderState(a.lockMark).state === "live"
      );
      if (!ours) {
        return blockedInspect(
          [
            await classifyTakeOverHolder(ledger, {
              key: a.key,
              scope: "workbench",
              root: null,
              reason: "holder-unknown",
              epoch: a.epoch,
              pid: a.pid,
              lookupHost: a.holderHost,
              machine: a.holderMachine,
              snapshotDigest: a.fullDigest,
            }),
          ],
          a.fullDigest,
        );
      }
      return blockedInspect(
        [
          {
            key: a.key,
            scope: "workbench",
            root: null,
            reason: "owner-unresponsive",
            action: a.pid !== null ? "stop-unresponsive" : null,
            epoch: a.epoch,
            pid: a.pid,
            snapshotDigest: a.fullDigest,
          },
        ],
        a.fullDigest,
      );
    }
  }
  if (a.hasPendingSettlement) {
    return blockedInspect(
      [
        {
          key: `workbench:${a.epoch ?? "conflict"}`,
          scope: "workbench",
          root: null,
          reason: "state-conflict",
          action: null,
          epoch: a.epoch,
          pid: a.pid,
          snapshotDigest: a.fullDigest,
          detail:
            "workbench registration is damaged while pending stop-settlement records still exist",
        },
      ],
      a.fullDigest,
    );
  }
  const workers = await evaluateWorkers(
    ledger,
    a.epoch,
    {
      reboot: a.holder.reboot,
      host: a.holderHost ?? a.value?.host,
      machine: a.holderMachine ?? a.value?.machine,
      allowForeignTakeOver: false,
    },
    false,
  );
  if (workers.running > 0 || workers.corruptLedger) {
    return blockedInspect(
      [
        {
          key: a.key,
          scope: "workbench",
          root: null,
          reason: "workers-running",
          action: null,
          epoch: a.epoch,
          pid: a.pid,
          snapshotDigest: a.fullDigest,
          ...(workers.corruptLedger ? { detail: CORRUPT_LEDGER_DETAIL } : {}),
        },
      ],
      a.fullDigest,
    );
  }
  const cause: RecoveryEvent["cause"] =
    !a.activeNow || a.damaged
      ? workers.stopped > 0
        ? "crash"
        : "storage"
      : a.holder.reboot
        ? "reboot"
        : "crash";
  return {
    kind: "inspect",
    status: "reclaimable",
    cause,
    workers: workers.stopped,
    epoch: a.epoch,
  };
}

/** Heal the unified workbench's own registration, lock, control lock and
 * preview worker ledger. Never deletes/archives unresolved stop-settlement
 * files when archiving damaged state without preserving them in archive. */
export async function healWorkbench(
  store: GatewayStore,
  options: HealOptions = {},
): Promise<HealExecutionOutcome> {
  const log = new RecoveryLog(store.files);
  const lockPath = store.path("gateway.lock");
  const registrationPath = store.path("gateway.json");
  const controlLockPath = store.controlLockPath;
  const grants = options.grants;
  const hasGrants = (grants?.size ?? 0) > 0;
  const checkAuthority = () =>
    !options.authority || options.authority.assertCurrent();
  if (!checkAuthority()) return healChangedHolder;

  const a = await analyzeWorkbench(store, options);
  if (a.empty)
    return hasGrants ? healChangedHolder : { kind: "heal", status: "clean" };
  if (
    options.expectedSnapshotDigest &&
    options.expectedSnapshotDigest !== a.fullDigest
  )
    return healChangedHolder;

  const readCurrentGateway = () => ({
    lock: store.files.directory(store.directory)
      ? readFile(store.files, lockPath, decodeGatewayLock)
      : undefined,
    registration: store.files.directory(store.directory)
      ? readFile(store.files, registrationPath, decodeGatewayRegistration)
      : undefined,
  });
  const fullUnchanged = () => {
    const cur = readCurrentGateway();
    return (
      workbenchStateDigest(
        store,
        cur.lock,
        cur.registration,
        readControlLockFile(store),
        true,
      ) === a.fullDigest
    );
  };
  const gatewayUnchanged = () => {
    const cur = readCurrentGateway();
    return (
      workbenchStateDigest(
        store,
        cur.lock,
        cur.registration,
        undefined,
        false,
      ) === a.gatewayDigest
    );
  };

  // Handle stale/blocked control.lock before touching gateway registration.
  let controlLockCleared = false;
  const archive = log.archive();
  if (a.controlResult.status === "live") {
    if (a.controlResult.changedWhileWaiting && hasGrants)
      return healChangedHolder;
    return { kind: "heal", status: "live", epoch: a.epoch };
  }
  if (a.controlResult.status === "released-while-waiting") {
    if (grants?.has("workbench-control-lock")) return healChangedHolder;
  } else if (
    a.controlResult.status === "blocked" ||
    a.controlResult.status === "reclaimable"
  ) {
    const controlGranted = matchesGrant(grants?.get("workbench-control-lock"), {
      action: "take-over",
      key: "workbench-control-lock",
      scope: "workbench",
      root: null,
      epoch: null,
      pid: a.controlResult.status === "blocked" ? a.controlResult.pid : null,
      snapshotDigest: a.fullDigest,
    });
    if (a.controlResult.status === "blocked" && !controlGranted) {
      return blockedOrChanged(
        hasGrants,
        a.controlResult.reason,
        a.controlResult.pid,
        a.controlResult.reason === "foreign-host"
          ? a.controlResult.host
          : undefined,
      );
    }
    const nowControl = readControlLockFile(store);
    if (nowControl) {
      if (!checkAuthority() || !fullUnchanged()) return healChangedHolder;
      if (nowControl === "unreadable") archive.keep(controlLockPath);
      else store.files.remove(controlLockPath, nowControl.snapshot);
      controlLockCleared = true;
    }
  }

  const stateUnchanged = () =>
    controlLockCleared ? gatewayUnchanged() : fullUnchanged();

  if (a.epochMismatch) return healChangedHolder;
  if (a.identityConflict && a.lockMark) {
    return {
      kind: "heal",
      status: "blocked",
      reason: "state-conflict",
      pid: a.lockMark.pid,
      host: a.lockMark.host,
      detail:
        "workbench lock and registration name different host or process identities",
    };
  }
  if (
    !a.activeNow &&
    !a.temporaries.length &&
    !a.damaged &&
    !a.hasStoppedLedger
  ) {
    if (controlLockCleared) {
      return {
        kind: "heal",
        status: "healed",
        event: log.record({
          scope: "workbench",
          path: null,
          cause: "crash",
          actions: ["released-locks"],
          workers: 0,
          archive: archive.used() ? archive.name : null,
        }),
      };
    }
    return hasGrants ? healChangedHolder : { kind: "heal", status: "clean" };
  }

  const wbGrant = grants?.get(a.key);
  const checkWbGrant = (action: "take-over" | "stop-unresponsive") =>
    matchesGrant(wbGrant, {
      action,
      key: a.key,
      scope: "workbench",
      root: null,
      epoch: a.epoch,
      pid: a.pid,
      snapshotDigest: a.fullDigest,
    });

  // Preserve last-chance responsive probe for confirmed foreign-host takeover.
  if (
    a.activeNow &&
    (a.holder.state === "unknown" ||
      (a.holder.state === "foreign" && !!wbGrant)) &&
    options.responsive &&
    (await options.responsive())
  )
    return { kind: "heal", status: "live", epoch: a.epoch };

  let takenOver = false;
  let stoppedOwner = false;
  if (a.activeNow) {
    if (a.holder.state === "foreign" || a.holder.state === "unknown") {
      if (!checkWbGrant("take-over")) {
        return blockedOrChanged(
          hasGrants,
          a.holder.state === "foreign" ? "foreign-host" : "holder-unknown",
          a.pid,
          a.holder.state === "foreign" ? a.foreignHost : undefined,
        );
      }
      takenOver = true;
    } else if (a.holder.state === "live") {
      if (!options.responsive || (await options.responsive()))
        return { kind: "heal", status: "live", epoch: a.epoch };
      const ours = !!(
        a.lockMark?.started &&
        a.lockMark.pid === a.pid &&
        holderState(a.lockMark).state === "live"
      );
      if (!ours) {
        if (!checkWbGrant("take-over"))
          return blockedOrChanged(hasGrants, "holder-unknown", a.pid);
        takenOver = true;
      } else if (a.pid !== null && checkWbGrant("stop-unresponsive")) {
        if (!checkAuthority() || !stateUnchanged()) return healChangedHolder;
        if (!a.lockMark)
          return {
            kind: "heal",
            status: "blocked",
            reason: "owner-unresponsive",
            pid: a.pid,
          };
        const res = await stopOwnerProcess(a.lockMark, options.authority);
        if (res.authorityFailed) return healChangedHolder;
        if (!res.stopped || holderState(a.lockMark).state !== "dead")
          return {
            kind: "heal",
            status: "blocked",
            reason: "owner-unresponsive",
            pid: a.pid,
          };
        stoppedOwner = true;
      } else {
        return blockedOrChanged(hasGrants, "owner-unresponsive", a.pid);
      }
    }
  }

  // Refuse damaged workbench archival BEFORE stopping workers or mutating temps
  // whenever pending stop-settlement records still exist (drift bug #4 fix).
  if (a.hasPendingSettlement) {
    return {
      kind: "heal",
      status: "blocked",
      reason: "state-conflict",
      pid: a.pid,
      detail:
        "workbench registration is damaged while pending stop-settlement records still exist",
    };
  }

  const ledger = new ProcessLedger(store.files);
  const workers = await evaluateWorkers(
    ledger,
    a.epoch,
    {
      reboot: a.holder.reboot,
      host: a.holderHost ?? a.value?.host,
      machine: a.holderMachine ?? a.value?.machine,
      allowForeignTakeOver: takenOver,
      authority: options.authority,
    },
    true,
  );
  if (workers.authorityFailed) return healChangedHolder;
  if (workers.running > 0 || workers.corruptLedger)
    return {
      kind: "heal",
      status: "blocked",
      reason: "workers-running",
      pid: a.pid,
    };
  if (!checkAuthority() || !stateUnchanged()) return healChangedHolder;

  const cause: RecoveryEvent["cause"] =
    !a.activeNow || a.damaged
      ? workers.stopped > 0
        ? "crash"
        : "storage"
      : a.holder.reboot
        ? "reboot"
        : "crash";

  const actions = new Set<RecoveryEvent["actions"][number]>();
  if (stoppedOwner) actions.add("stopped-owner");
  if (workers.stopped) actions.add("stopped-workers");
  if (controlLockCleared) actions.add("released-locks");
  for (const path of a.temporaries) {
    archive.keep(path);
    actions.add("removed-temporaries");
  }
  if (a.damaged) {
    archive.keep(store.directory, "workbench");
    actions.add("archived-state");
  } else if (a.activeNow) {
    if (
      a.value &&
      a.registration &&
      a.registration !== "unreadable" &&
      a.value.phase !== "stopped"
    )
      store.files.replace(
        registrationPath,
        a.registration.snapshot,
        encoded({ ...a.value, phase: "stopped" }),
      );
    if (a.lock === "unreadable") archive.keep(lockPath);
    else if (a.lock) store.files.remove(lockPath, a.lock.snapshot);
    actions.add("released-locks");
  }
  if (a.epoch) {
    if (workers.archiveLedger) {
      archive.keep(ledger.path(a.epoch));
      actions.add("archived-state");
    } else if (workers.hasLedgerFile) {
      ledger.remove(a.epoch);
      if (!actions.size) actions.add("removed-temporaries");
    } else {
      ledger.remove(a.epoch);
    }
  }
  return {
    kind: "heal",
    status: "healed",
    event: log.record({
      scope: "workbench",
      path: null,
      cause,
      actions: [...actions],
      workers: workers.stopped,
      archive: archive.used() ? archive.name : null,
    }),
  };
}
