/** Account-scoped workbench coordination, not a TaskStore or an execution cwd.
 * Cross-process metadata transitions (acquire, release, stop-settlement
 * progression and clearance) serialize through a short exclusive `control.lock`
 * with exact holder identity so concurrent processes cannot overwrite each
 * other's updates or drop unresolved stop failures. */
import { randomBytes, randomUUID } from "node:crypto";
import { opendirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalAmbientRoot, defaultStateHome } from "../workspace.ts";
import { AccessMaterial } from "./auth.ts";
import type { AssociatedStopFailure, OwnerDiagnosis } from "./autostart.ts";
import { decodeHttpPolicy, type HttpPolicy } from "./config.ts";
import {
  ContractError,
  closed,
  decodeHash,
  decodeId,
  integer,
  literal,
  oneOf,
  text,
} from "./contracts/core.ts";
import type { ProjectEntry as GatewayProject } from "./contracts/gateway.ts";
import { decodeProjectEntry, type ProjectEntry } from "./contracts/gateway.ts";
import { markedKeys } from "./coordination.ts";
import {
  decodeMarkFields,
  holderState,
  type ProcessMark,
  selfMark,
  stampTime,
} from "./liveness.ts";
import {
  encoded,
  type FileSnapshot,
  hash,
  json,
  PrivateFiles,
} from "./private-files.ts";
import {
  archiveSettlementHistory,
  assertValidTargetTransition,
  decodeStopSettlement,
  inspectOrphanSettlementFiles,
  isValidStopSettlementPath,
  readRetiredProjects,
  readStopSettlementFile,
  STOP_BLOCK_REASONS,
  STOP_SETTLEMENT_BYTES,
  type StopSettlementRecord,
  type StopSettlementRef,
  type StopTargetRecord,
  stopSettlementRelativePath,
  summarizeStopSettlement,
} from "./stop-settlement.ts";

export interface GatewayInput {
  kind: "workbench";
  serverConfig: string;
  stateHome: string;
  agentDir: string;
  policy: HttpPolicy;
}
export function decodeGatewayInput(value: unknown): GatewayInput {
  const o = closed(value, [
    "kind",
    "serverConfig",
    "stateHome",
    "agentDir",
    "policy",
  ]);
  const absolute = (v: unknown) => {
    const p = text(v, 4096, true);
    if (resolve(p) !== p) throw new ContractError("invalid");
    return p;
  };
  return {
    kind: literal(o.kind, "workbench"),
    serverConfig: absolute(o.serverConfig),
    stateHome: absolute(o.stateHome),
    agentDir: absolute(o.agentDir),
    policy: decodeHttpPolicy(o.policy),
  };
}
interface GatewayRegistration {
  schema: "cadence-workbench-registration/1";
  epoch: string;
  id: string;
  endpoint: string;
  capability: string;
  selection: string;
  pid: number;
  /** Older registrations omitted this; recovery requires explicit host attestation. */
  host?: string;
  /** Stable hashed OS machine identity (absent in older registrations). */
  machine?: string | null;
  /** Compact summary published with this epoch's stopped phase, never copied to the next owner. */
  stopFailure?: AssociatedStopFailure;
  /** Immutable pointer to the authoritative per-project stop settlement record. */
  stopSettlement?: StopSettlementRef;
  /** Explicit recovery acknowledges old associations without deleting their references. */
  recovery?: { receipt: string; sha256: string; stamp: string };
  phase: "alive" | "stopping" | "stopped" | "quarantined";
}

export type { ProjectEntry as GatewayProject } from "./contracts/gateway.ts";

/** Raised ONLY when `control.lock` already exists (`EEXIST`), distinct from an
 * inner snapshot/revision conflict so callers can briefly wait on live holders. */
class ControlLockBusy extends ContractError {
  constructor() {
    super("conflict");
  }
}

interface ControlLockDiagnostic {
  owner: "live" | "absent" | "ambiguous" | "unreadable";
}

function decodeGatewayProject(value: unknown): ProjectEntry {
  const project = decodeProjectEntry(value);
  if (
    resolve(project.path) !== project.path ||
    resolve(project.cwd) !== project.cwd
  )
    throw new ContractError("corrupt-selected");
  return project;
}
function decodeStopFailure(value: unknown): AssociatedStopFailure {
  const has = (key: string) =>
    !!value && typeof value === "object" && Object.hasOwn(value, key);
  const o = closed(value, [
    "target",
    "project",
    "status",
    "reason",
    "pid",
    ...(has("host") ? ["host"] : []),
    ...(has("failedProjects") ? ["failedProjects"] : []),
  ]);
  return {
    target: oneOf(o.target, ["project", "registry"]),
    project: text(o.project, 4096, true),
    status: literal(o.status, "blocked"),
    reason: oneOf(o.reason, STOP_BLOCK_REASONS),
    pid: o.pid === null ? null : integer(o.pid, 1, 2147483647),
    ...(has("host") ? { host: text(o.host, 255, true) } : {}),
    ...(has("failedProjects")
      ? { failedProjects: integer(o.failedProjects, 2, 128) }
      : {}),
  };
}
function decodeControlLock(snapshot: FileSnapshot) {
  const raw = json(snapshot);
  const o = closed(raw, markedKeys(raw, ["schema", "token", "pid", "host"]));
  return {
    schema: literal(o.schema, "cadence-workbench-control-lock/1"),
    token: decodeId(o.token),
    pid: integer(o.pid, 1, 2147483647),
    host: text(o.host, 255, true),
    ...decodeMarkFields(o),
  };
}
function registration(value: unknown): GatewayRegistration {
  const has = (key: string) =>
    !!value && typeof value === "object" && Object.hasOwn(value, key);
  const hasHost = has("host");
  const hasMachine = has("machine");
  const hasFailure = has("stopFailure");
  const hasSettlement = has("stopSettlement");
  const hasRecovery = has("recovery");
  const o = closed(value, [
    "schema",
    "epoch",
    "id",
    "endpoint",
    "capability",
    "selection",
    "pid",
    "phase",
    ...(hasHost ? ["host"] : []),
    ...(hasMachine ? ["machine"] : []),
    ...(hasRecovery ? ["recovery"] : []),
    ...(hasFailure ? ["stopFailure"] : []),
    ...(hasSettlement ? ["stopSettlement"] : []),
  ]);
  if (hasFailure && o.phase !== "stopped")
    throw new ContractError("corrupt-selected");
  if (hasSettlement && o.phase === "alive")
    throw new ContractError("corrupt-selected");
  let recovery: GatewayRegistration["recovery"];
  if (hasRecovery) {
    const r = closed(o.recovery, ["receipt", "sha256", "stamp"]);
    const receipt = text(r.receipt, 128, true);
    if (
      !/^recovery-v1\/[a-f0-9]{64}\/(?:0|[1-9][0-9]{0,2})\.json$/.test(receipt)
    )
      throw new ContractError("corrupt-selected");
    recovery = {
      receipt,
      sha256: decodeHash(r.sha256),
      stamp: text(r.stamp, 512, true),
    };
  }
  let stopSettlement: StopSettlementRef | undefined;
  if (hasSettlement) {
    const s = closed(o.stopSettlement, ["file", "targetsSha256"]);
    const file = text(s.file, 128, true);
    if (!isValidStopSettlementPath(file))
      throw new ContractError("corrupt-selected");
    stopSettlement = { file, targetsSha256: decodeHash(s.targetsSha256) };
  }
  const endpoint = text(o.endpoint, 128, true),
    capability = text(o.capability, 43, true);
  if (
    !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(endpoint) ||
    !/^[A-Za-z0-9_-]{43}$/.test(capability)
  )
    throw new ContractError("corrupt-selected");
  const epoch = decodeId(o.epoch);
  if (
    stopSettlement &&
    stopSettlement.file !== stopSettlementRelativePath(epoch)
  )
    throw new ContractError("corrupt-selected");
  return {
    schema: literal(o.schema, "cadence-workbench-registration/1"),
    epoch,
    id: decodeId(o.id),
    endpoint,
    capability,
    selection: decodeHash(o.selection),
    pid: integer(o.pid, 1, 2147483647),
    ...(hasHost ? { host: text(o.host, 255, true) } : {}),
    ...(hasMachine
      ? { machine: o.machine === null ? null : text(o.machine, 128, true) }
      : {}),
    ...(recovery ? { recovery } : {}),
    ...(hasFailure ? { stopFailure: decodeStopFailure(o.stopFailure) } : {}),
    ...(stopSettlement ? { stopSettlement } : {}),
    phase: oneOf(o.phase, ["alive", "stopping", "stopped", "quarantined"]),
  };
}

const associationsUnreadable: OwnerDiagnosis = {
  target: "workbench",
  status: "blocked",
  reason: "associations-unreadable",
  pid: null,
};

export class GatewayStore {
  readonly files: PrivateFiles;
  readonly directory: string;
  readonly stateHome: string;
  private lock: FileSnapshot | undefined;
  private selected: FileSnapshot | undefined;
  private inputFile: FileSnapshot | undefined;
  private value: GatewayRegistration | undefined;
  constructor(
    readonly serverConfig: string,
    stateHome = defaultStateHome(),
  ) {
    this.stateHome = canonicalAmbientRoot(stateHome);
    this.files = new PrivateFiles(join(this.stateHome, "cadence-assistant-v1"));
    this.directory = join(
      this.files.namespace,
      "workbenches-v1",
      hash(resolve(serverConfig)),
    );
  }
  path(name: string): string {
    return join(this.directory, name);
  }
  /** Sibling exclusive lock outside `this.directory` so acquiring on an empty
   * workbench never creates `this.directory` before `gateway.json`, and
   * archiving damaged `this.directory` never disturbs a live control lock. */
  get controlLockPath(): string {
    return join(
      dirname(this.directory),
      `${basename(this.directory)}.control.lock`,
    );
  }
  /** Short-lived exclusive lock serializing cross-process workbench control
   * metadata mutations (acquire, release, stop-settlement transitions/clear).
   * Never held across prompts, network calls or worker exit waits. */
  withControlLock<T>(operation: () => T): T {
    this.files.directory(dirname(this.directory), true);
    const lockPath = this.controlLockPath;
    const mark = selfMark();
    const lockBytes = encoded({
      schema: "cadence-workbench-control-lock/1",
      token: randomUUID(),
      pid: process.pid,
      host: mark.host,
      machine: mark.machine,
      boot: mark.boot,
      started: mark.started,
    });
    const acquireLock = (): FileSnapshot =>
      this.files.create(lockPath, lockBytes);
    let lock: FileSnapshot;
    try {
      lock = acquireLock();
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      )
        throw error;
      // Only reclaim an existing control.lock if its exact snapshot proves the
      // holding process on this machine is dead; foreign/unknown/live locks
      // stay fenced as ControlLockBusy.
      let reclaimed = false;
      try {
        const existing = this.files.read(lockPath);
        if (existing) {
          const holder = holderState(
            decodeControlLock(existing),
            stampTime(existing.stamp),
          );
          if (holder.state === "dead") {
            this.files.remove(lockPath, existing);
            reclaimed = true;
          }
        }
      } catch {
        reclaimed = false;
      }
      if (!reclaimed) throw new ControlLockBusy();
      try {
        lock = acquireLock();
      } catch (retryError) {
        if (
          retryError instanceof Error &&
          "code" in retryError &&
          retryError.code === "EEXIST"
        )
          throw new ControlLockBusy();
        throw retryError;
      }
    }
    try {
      return operation();
    } finally {
      try {
        this.files.remove(lockPath, lock);
      } catch {
        /* lock already replaced or removed */
      }
    }
  }
  controlLockDiagnostic(): ControlLockDiagnostic | undefined {
    try {
      const lock = this.files.read(this.controlLockPath);
      if (!lock) return undefined;
      const value = decodeControlLock(lock);
      const holder = holderState(value, stampTime(lock.stamp)).state;
      return {
        owner:
          holder === "live"
            ? "live"
            : holder === "dead"
              ? "absent"
              : "ambiguous",
      };
    } catch {
      return { owner: "unreadable" };
    }
  }
  readWithSnapshot():
    | {
        value: GatewayRegistration;
        snapshot: FileSnapshot;
        input: FileSnapshot;
      }
    | undefined {
    const file = this.files.read(this.path("gateway.json"));
    if (!file) {
      if (this.files.directory(this.directory))
        throw new ContractError("corrupt-selected");
      return undefined;
    }
    const value = registration(json(file));
    const selected = this.files.read(this.path("input.json"));
    if (!selected || hash(selected.bytes) !== value.selection)
      throw new ContractError("corrupt-selected");
    decodeGatewayInput(json(selected));
    return { value, snapshot: file, input: selected };
  }
  read(): GatewayRegistration | undefined {
    return this.readWithSnapshot()?.value;
  }
  /** The selection the workbench last started with, if it ever did. */
  input(): GatewayInput | undefined {
    const entry = this.readWithSnapshot();
    return entry ? decodeGatewayInput(json(entry.input)) : undefined;
  }
  /** Verify that an active `gateway.lock` does not contradict `gateway.json` on
   * recorded host/pid/machine (keeps HTTP status/stop consistent with `inspectWorkbench`, P2-E). */
  private hasActiveLockConflict(value: GatewayRegistration): boolean {
    if (value.phase === "stopped") return false;
    let lockSnap: FileSnapshot | undefined;
    try {
      lockSnap = this.files.read(this.path("gateway.lock"));
    } catch {
      return true;
    }
    if (!lockSnap) return false;
    try {
      const raw = json(lockSnap);
      if (!raw || typeof raw !== "object") return true;
      const o = raw as Record<string, unknown>;
      if (o.pid === undefined) return false;
      const lockPid = integer(o.pid, 1, 2147483647);
      const lockHost = text(o.host, 255, true);
      const lockMark = decodeMarkFields(o);
      if (lockPid !== value.pid) return true;
      if (value.host !== undefined && lockHost !== value.host) return true;
      if (
        lockMark.machine &&
        value.machine &&
        lockMark.machine !== value.machine
      )
        return true;
      return false;
    } catch {
      return true;
    }
  }
  localAccess(): { endpoint: string; epoch: string; capability: string } {
    const value = this.read();
    if (
      !value ||
      value.phase === "stopped" ||
      this.hasActiveLockConflict(value)
    )
      throw new ContractError("unavailable");
    return {
      endpoint: value.endpoint,
      epoch: value.epoch,
      capability: value.capability,
    };
  }
  /** Readonly snapshot of the current lock holder, for waiting on process exit
   * after orderly Stop on platforms where lingering handles lock files or ports. */
  holderMark(): { mark: ProcessMark; writtenAt?: number } | undefined {
    try {
      const file = this.files.read(this.path("gateway.lock"));
      if (!file) return undefined;
      const raw = json(file);
      const o = closed(raw, markedKeys(raw, ["epoch", "pid", "host"]));
      return {
        mark: {
          pid: integer(o.pid, 1, 2147483647),
          host: text(o.host, 255, true),
          ...decodeMarkFields(o),
        },
        writtenAt: stampTime(file.stamp),
      };
    } catch {
      return undefined;
    }
  }
  /** Authoritative readonly view of workbench state. When `stopSettlement`
   * exists, derives pending diagnosis from the verified settlement file rather
   * than trusting a potentially stale or permissive `stopFailure` summary.
   * For legacy `stopFailure` without `stopSettlement`, refuses unreadable or
   * multi-project summaries whose complete target set cannot be proven. */
  inspect(): {
    status: string;
    epoch?: string;
    diagnosis?: OwnerDiagnosis;
  } {
    const value = this.read();
    if (!value) return { status: "absent" };
    if (this.hasActiveLockConflict(value))
      return { status: "unavailable", epoch: value.epoch };
    const status =
      value.phase === "stopped" && this.files.read(this.path("gateway.lock"))
        ? "stopping"
        : value.phase;
    if (status === "stopped") {
      if (value.stopSettlement) {
        const read = readStopSettlementFile(
          this.files,
          this.directory,
          value.epoch,
          value.stopSettlement,
        );
        if (read.kind !== "ok")
          return {
            status,
            epoch: value.epoch,
            diagnosis: associationsUnreadable,
          };
        const summary = summarizeStopSettlement(read.record);
        // Never select a more permissive view when summary and settlement disagree.
        if (summary) return { status, epoch: value.epoch, diagnosis: summary };
        if (value.stopFailure)
          return { status, epoch: value.epoch, diagnosis: value.stopFailure };
        return {
          status,
          epoch: value.epoch,
          diagnosis: associationsUnreadable,
        };
      }
      // Guard Crash Points 2 & 9: an orphan unsettled/corrupt stop-settlement
      // file without a gateway.json pointer must never look cleanly stopped.
      const orphan = inspectOrphanSettlementFiles(
        this.files,
        this.directory,
        value.epoch,
      );
      if (orphan.status === "corrupt")
        return {
          status,
          epoch: value.epoch,
          diagnosis: associationsUnreadable,
        };
      if (orphan.status === "unsettled") {
        const summary = summarizeStopSettlement(orphan.record);
        return {
          status,
          epoch: value.epoch,
          diagnosis: summary ?? associationsUnreadable,
        };
      }
      if (value.stopFailure) {
        // Decision 3 (strict fail-closed): legacy multi-project stopFailure
        // cannot prove the complete original failed target set; single-project
        // legacy stopFailure requires its target to still exist in associatedProjects.
        if ((value.stopFailure.failedProjects ?? 1) > 1)
          return {
            status,
            epoch: value.epoch,
            diagnosis: associationsUnreadable,
          };
        try {
          const assoc = this.associatedProjects();
          const found = assoc.some(
            (p) => p.path === value.stopFailure?.project,
          );
          if (!found)
            return {
              status,
              epoch: value.epoch,
              diagnosis: associationsUnreadable,
            };
        } catch {
          return {
            status,
            epoch: value.epoch,
            diagnosis: associationsUnreadable,
          };
        }
        return { status, epoch: value.epoch, diagnosis: value.stopFailure };
      }
    }
    return {
      status,
      epoch: value.epoch,
      ...(value.stopFailure ? { diagnosis: value.stopFailure } : {}),
    };
  }
  acquire(
    endpoint: string,
    token: string | null,
    input: GatewayInput,
  ): { registration: GatewayRegistration; access: AccessMaterial } {
    return this.withControlLock(() => {
      const previous = this.read();
      if (previous && previous.phase !== "stopped")
        throw new ContractError("quarantine");
      // Hard floor (P0-1): never start a new workbench epoch while the previous
      // stopped epoch still has an unresolved stopFailure or stopSettlement.
      if (previous?.stopFailure || previous?.stopSettlement)
        throw new ContractError("quarantine");
      const orphan = inspectOrphanSettlementFiles(
        this.files,
        this.directory,
        previous?.epoch ?? null,
      );
      if (orphan.status !== "clean") throw new ContractError("quarantine");
      for (const settledFile of orphan.removableSettledFiles)
        rmSync(settledFile, { force: true });
      if (previous?.recovery) this.associatedProjects();
      const mark = selfMark();
      this.lock = this.files.create(
        this.path("gateway.lock"),
        encoded({
          epoch: randomUUID(),
          pid: process.pid,
          host: mark.host,
          machine: mark.machine,
          boot: mark.boot,
          started: mark.started,
        }),
      );
      // A failed initialization intentionally leaves this exact lock in place.
      const source = { serverConfig: this.serverConfig, token };
      if (!previous)
        AccessMaterial.initialize(this.files, this.directory, source);
      const access = new AccessMaterial(
        this.files,
        this.directory,
        source,
        () => this.assert(),
      );
      this.selected = this.files.read(this.path("gateway.json"));
      if (
        previous &&
        (!this.selected ||
          encoded(registration(json(this.selected))) !== encoded(previous))
      )
        throw new ContractError("conflict");
      const beforeInput = this.files.read(this.path("input.json"));
      const inputBytes = encoded(decodeGatewayInput(input));
      this.inputFile = beforeInput
        ? this.files.replace(this.path("input.json"), beforeInput, inputBytes)
        : this.files.create(this.path("input.json"), inputBytes);
      this.value = {
        schema: "cadence-workbench-registration/1",
        epoch: randomUUID(),
        id: previous?.id ?? randomUUID(),
        endpoint,
        capability: randomBytes(32).toString("base64url"),
        selection: hash(inputBytes),
        pid: process.pid,
        host: mark.host,
        machine: mark.machine,
        ...(previous?.recovery ? { recovery: previous.recovery } : {}),
        phase: "alive",
      };
      this.selected = this.selected
        ? this.files.replace(
            this.path("gateway.json"),
            this.selected,
            encoded(this.value),
          )
        : this.files.create(this.path("gateway.json"), encoded(this.value));
      return { registration: this.value, access };
    });
  }
  assert(): void {
    if (!this.lock || !this.selected) throw new ContractError("unavailable");
    this.files.assert(this.path("gateway.lock"), this.lock);
    this.files.assert(this.path("input.json"), this.inputFile);
    this.files.assert(this.path("gateway.json"), this.selected);
  }
  private publishPhaseLocked(
    phase: GatewayRegistration["phase"],
    failure?: AssociatedStopFailure,
    settlement?: StopSettlementRef | null,
  ): void {
    this.assert();
    if (!this.value || !this.selected) throw new ContractError("unavailable");
    const {
      stopFailure: _previousFailure,
      stopSettlement: previousSettlement,
      ...rest
    } = this.value;
    const nextSettlement =
      settlement === undefined
        ? phase === "alive"
          ? undefined
          : previousSettlement
        : (settlement ?? undefined);
    const next: GatewayRegistration = {
      ...rest,
      phase,
      ...(failure ? { stopFailure: decodeStopFailure(failure) } : {}),
      ...(nextSettlement ? { stopSettlement: nextSettlement } : {}),
    };
    this.selected = this.files.replace(
      this.path("gateway.json"),
      this.selected,
      encoded(next),
    );
    this.value = next;
  }
  phase(phase: GatewayRegistration["phase"]): void {
    this.withControlLock(() => {
      this.publishPhaseLocked(phase);
    });
  }
  /** Live owner creates and binds the initial per-project stop settlement
   * record before dispatching any Stop POST. */
  beginStopSettlement(record: StopSettlementRecord): {
    record: StopSettlementRecord;
    snapshot: FileSnapshot;
    ref: StopSettlementRef;
  } {
    return this.withControlLock(() => {
      this.assert();
      if (!this.value || this.value.epoch !== record.gatewayEpoch)
        throw new ContractError("conflict");
      const validated = decodeStopSettlement(record);
      const rel = stopSettlementRelativePath(validated.gatewayEpoch);
      const fullPath = this.path(rel);
      const snapshot = this.files.create(
        fullPath,
        encoded(validated),
        STOP_SETTLEMENT_BYTES,
      );
      const ref: StopSettlementRef = {
        file: rel,
        targetsSha256: validated.targetsSha256,
      };
      this.publishPhaseLocked("stopping", undefined, ref);
      return { record: validated, snapshot, ref };
    });
  }
  private replaceTargetLocked(
    rel: string,
    read: { record: StopSettlementRecord; snapshot: FileSnapshot },
    expectedSnapshot: FileSnapshot,
    expectedRevision: number,
    index: number,
    updater: (current: StopTargetRecord) => StopTargetRecord,
  ): { record: StopSettlementRecord; snapshot: FileSnapshot } | null {
    if (
      read.snapshot.identity !== expectedSnapshot.identity ||
      read.snapshot.stamp !== expectedSnapshot.stamp ||
      read.record.revision !== expectedRevision
    )
      return null;
    const currentTarget = read.record.targets[index];
    if (!currentTarget) return null;
    const nextTarget = updater(currentTarget);
    assertValidTargetTransition(currentTarget, nextTarget);
    const targets = read.record.targets.slice();
    targets[index] = nextTarget;
    const nextRecord = decodeStopSettlement({
      ...read.record,
      revision: read.record.revision + 1,
      targets,
    });
    const snapshot = this.files.replace(
      this.path(rel),
      read.snapshot,
      encoded(nextRecord),
      STOP_SETTLEMENT_BYTES,
    );
    return { record: nextRecord, snapshot };
  }
  private withCheckedGateway<T>(
    mode:
      | { phase: "stopped"; requireSettlement?: boolean }
      | { phase: "crashed"; lockIdentity: string | null },
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    op: (entry: {
      value: GatewayRegistration;
      snapshot: FileSnapshot;
    }) => T | null,
  ): T | null {
    if (!this.files.directory(this.directory)) return null;
    try {
      return this.withControlLock(() => {
        const curLock = this.files.read(this.path("gateway.lock"));
        if (mode.phase === "stopped") {
          if (curLock) return null;
        } else {
          const curLockId = curLock
            ? `${curLock.identity}:${curLock.stamp}`
            : null;
          if (curLockId !== mode.lockIdentity) return null;
        }
        const entry = this.readWithSnapshot();
        if (
          !entry ||
          entry.value.epoch !== expectedEpoch ||
          entry.snapshot.identity !== expectedGatewaySnapshot.identity ||
          entry.snapshot.stamp !== expectedGatewaySnapshot.stamp
        )
          return null;
        if (
          mode.phase === "stopped" &&
          (entry.value.phase !== "stopped" ||
            (mode.requireSettlement && !entry.value.stopSettlement))
        )
          return null;
        return op(entry);
      });
    } catch (error) {
      if (error instanceof ControlLockBusy) throw error;
      return null;
    }
  }
  /** Live owner advances one target inside its own active stop-settlement
   * record under the exclusive `control.lock`. */
  updateLiveStopTarget(
    expectedSnapshot: FileSnapshot,
    expectedRevision: number,
    index: number,
    updater: (current: StopTargetRecord) => StopTargetRecord,
  ): { record: StopSettlementRecord; snapshot: FileSnapshot } {
    return this.withControlLock(() => {
      this.assert();
      if (!this.value) throw new ContractError("unavailable");
      const rel = stopSettlementRelativePath(this.value.epoch);
      const read = readStopSettlementFile(
        this.files,
        this.directory,
        this.value.epoch,
        this.value.stopSettlement,
      );
      if (read.kind !== "ok") throw new ContractError("corrupt-selected");
      const updated = this.replaceTargetLocked(
        rel,
        read,
        expectedSnapshot,
        expectedRevision,
        index,
        updater,
      );
      if (!updated) throw new ContractError("conflict");
      return updated;
    });
  }
  release(
    failure?: AssociatedStopFailure,
    settlement?: StopSettlementRef | null,
    completedRecord?: StopSettlementRecord,
  ): void {
    this.withControlLock(() => {
      if (!failure && !settlement && completedRecord)
        archiveSettlementHistory(this.files, this.directory, completedRecord);
      this.publishPhaseLocked("stopped", failure, settlement ?? null);
      this.files.remove(this.path("gateway.lock"), this.lock as FileSnapshot);
      if (!failure && !settlement && this.value) {
        const rel = stopSettlementRelativePath(this.value.epoch);
        rmSync(this.path(rel), { force: true });
      }
    });
  }
  /** Create or adopt a stop-settlement file under `control.lock` for either an
   * already-stopped epoch (binding `stopSettlement` + `stopFailure` into
   * `gateway.json`) or a crashed epoch (keeping `gateway.json` untouched). */
  ensureSettlement(
    mode:
      | { phase: "stopped" }
      | { phase: "crashed"; lockIdentity: string | null },
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    record: StopSettlementRecord,
  ): {
    gatewaySnapshot: FileSnapshot;
    settlementSnapshot: FileSnapshot;
    record: StopSettlementRecord;
    ref: StopSettlementRef;
  } | null {
    return this.withCheckedGateway(
      mode,
      expectedEpoch,
      expectedGatewaySnapshot,
      (entry) => {
        const validated = decodeStopSettlement(record);
        if (validated.gatewayEpoch !== expectedEpoch) return null;
        const rel = stopSettlementRelativePath(expectedEpoch);
        const existing = readStopSettlementFile(
          this.files,
          this.directory,
          expectedEpoch,
        );
        if (existing.kind === "corrupt") return null;
        const finalRecord =
          existing.kind === "ok" ? existing.record : validated;
        const settlementSnapshot =
          existing.kind === "ok"
            ? existing.snapshot
            : this.files.create(
                this.path(rel),
                encoded(validated),
                STOP_SETTLEMENT_BYTES,
              );
        const ref: StopSettlementRef = {
          file: rel,
          targetsSha256: finalRecord.targetsSha256,
        };
        let gatewaySnapshot = entry.snapshot;
        if (mode.phase === "stopped") {
          const summary = summarizeStopSettlement(finalRecord);
          const { stopFailure: _prev, ...rest } = entry.value;
          const nextReg: GatewayRegistration = {
            ...rest,
            stopSettlement: ref,
            ...(summary ? { stopFailure: summary } : {}),
          };
          gatewaySnapshot = this.files.replace(
            this.path("gateway.json"),
            entry.snapshot,
            encoded(nextReg),
          );
        }
        return {
          gatewaySnapshot,
          settlementSnapshot,
          record: finalRecord,
          ref,
        };
      },
    );
  }
  /** Advance one target inside a stopped or crashed epoch's stop-settlement
   * record under `control.lock`, verifying both gateway and settlement snapshots. */
  advanceSettlementTarget(
    mode:
      | { phase: "stopped" }
      | { phase: "crashed"; lockIdentity: string | null },
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    expectedSettlementSnapshot: FileSnapshot,
    expectedRevision: number,
    index: number,
    updater: (current: StopTargetRecord) => StopTargetRecord,
  ): {
    gatewaySnapshot: FileSnapshot;
    settlementSnapshot: FileSnapshot;
    record: StopSettlementRecord;
  } | null {
    return this.withCheckedGateway(
      mode.phase === "stopped"
        ? { phase: "stopped", requireSettlement: true }
        : mode,
      expectedEpoch,
      expectedGatewaySnapshot,
      (entry) => {
        const rel =
          mode.phase === "stopped"
            ? (entry.value.stopSettlement as StopSettlementRef).file
            : stopSettlementRelativePath(expectedEpoch);
        const read = readStopSettlementFile(
          this.files,
          this.directory,
          expectedEpoch,
          mode.phase === "stopped" ? entry.value.stopSettlement : undefined,
        );
        if (read.kind !== "ok") return null;
        const updated = this.replaceTargetLocked(
          rel,
          read,
          expectedSettlementSnapshot,
          expectedRevision,
          index,
          updater,
        );
        if (!updated) return null;
        let gatewaySnapshot = entry.snapshot;
        if (mode.phase === "stopped") {
          const summary = summarizeStopSettlement(updated.record);
          if (
            encoded(entry.value.stopFailure ?? null) !==
            encoded(summary ?? null)
          ) {
            const { stopFailure: _prev, ...rest } = entry.value;
            const nextReg: GatewayRegistration = {
              ...rest,
              ...(summary ? { stopFailure: summary } : {}),
            };
            gatewaySnapshot = this.files.replace(
              this.path("gateway.json"),
              entry.snapshot,
              encoded(nextReg),
            );
          }
        }
        return {
          gatewaySnapshot,
          settlementSnapshot: updated.snapshot,
          record: updated.record,
        };
      },
    );
  }
  /** Archive (when noteworthy) and remove a fully settled stop-settlement record
   * under `control.lock`, also clearing `stopSettlement`/`stopFailure` from
   * `gateway.json` in stopped mode. */
  clearSettlement(
    mode:
      | { phase: "stopped" }
      | { phase: "crashed"; lockIdentity: string | null },
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    expectedSettlementSnapshot: FileSnapshot,
    expectedRevision: number,
  ): FileSnapshot | null {
    return this.withCheckedGateway(
      mode.phase === "stopped"
        ? { phase: "stopped", requireSettlement: true }
        : mode,
      expectedEpoch,
      expectedGatewaySnapshot,
      (entry) => {
        const rel =
          mode.phase === "stopped"
            ? (entry.value.stopSettlement as StopSettlementRef).file
            : stopSettlementRelativePath(expectedEpoch);
        const read = readStopSettlementFile(
          this.files,
          this.directory,
          expectedEpoch,
          mode.phase === "stopped" ? entry.value.stopSettlement : undefined,
        );
        if (
          read.kind !== "ok" ||
          read.snapshot.identity !== expectedSettlementSnapshot.identity ||
          read.snapshot.stamp !== expectedSettlementSnapshot.stamp ||
          read.record.revision !== expectedRevision ||
          read.record.targets.some((t) => t.settlement !== "settled")
        )
          return null;
        archiveSettlementHistory(this.files, this.directory, read.record);
        let gatewaySnapshot = entry.snapshot;
        if (mode.phase === "stopped") {
          const {
            stopFailure: _prevFailure,
            stopSettlement: _prevSettlement,
            ...rest
          } = entry.value;
          gatewaySnapshot = this.files.replace(
            this.path("gateway.json"),
            entry.snapshot,
            encoded(rest),
          );
        }
        rmSync(this.path(rel), { force: true });
        return gatewaySnapshot;
      },
    );
  }
  attachStoppedSettlement(
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    record: StopSettlementRecord,
  ) {
    return this.ensureSettlement(
      { phase: "stopped" },
      expectedEpoch,
      expectedGatewaySnapshot,
      record,
    );
  }
  advanceStoppedSettlementTarget(
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    expectedSettlementSnapshot: FileSnapshot,
    expectedRevision: number,
    index: number,
    updater: (current: StopTargetRecord) => StopTargetRecord,
  ) {
    return this.advanceSettlementTarget(
      { phase: "stopped" },
      expectedEpoch,
      expectedGatewaySnapshot,
      expectedSettlementSnapshot,
      expectedRevision,
      index,
      updater,
    );
  }
  clearStoppedSettlement(
    expectedEpoch: string,
    expectedGatewaySnapshot: FileSnapshot,
    expectedSettlementSnapshot: FileSnapshot,
    expectedRevision: number,
  ) {
    return this.clearSettlement(
      { phase: "stopped" },
      expectedEpoch,
      expectedGatewaySnapshot,
      expectedSettlementSnapshot,
      expectedRevision,
    );
  }
  projects(): GatewayProject[] {
    const directory = this.path("projects");
    if (!this.files.directory(directory)) return [];
    const stream = opendirSync(directory),
      out: GatewayProject[] = [];
    try {
      for (let entry = stream.readSync(); entry; entry = stream.readSync()) {
        if (
          !entry.isFile() ||
          !/^[a-f0-9]{64}\.json$/.test(entry.name) ||
          out.length >= 128
        )
          throw new ContractError("corrupt-selected");
        const file = this.files.read(join(directory, entry.name));
        if (!file) throw new ContractError("corrupt-selected");
        const project = decodeGatewayProject(json(file));
        if (
          entry.name !== `${project.id}.json` ||
          (hash(project.path) !== project.id &&
            hash(`directory\0${project.cwd}`) !== project.id)
        )
          throw new ContractError("corrupt-selected");
        out.push(project);
      }
    } finally {
      stream.closeSync();
    }
    return out;
  }
  /** Recovery retires exact old associations, not projects or outcomes. An
   * explicit Send preparation replaces the reference incarnation and associates it again. */
  associatedProjects(): GatewayProject[] {
    const projects = this.projects().filter(
        (project) => project.epoch !== null,
      ),
      recovery = this.read()?.recovery;
    if (!recovery) return projects;
    const retired = readRetiredProjects(this.files, this.directory, recovery);
    return projects.filter(
      (project) =>
        !retired.some(
          (row) =>
            row.id === project.id &&
            row.stamp ===
              this.files.read(this.path(`projects/${project.id}.json`))?.stamp,
        ),
    );
  }
  saveProject(project: GatewayProject): void {
    this.assert();
    const p = decodeGatewayProject(project),
      path = this.path(`projects/${p.id}.json`),
      before = this.files.read(path);
    if (!before && this.projects().length >= 128)
      throw new ContractError("capacity");
    if (before) {
      const old = decodeGatewayProject(json(before));
      if (old.id !== p.id || old.path !== p.path)
        throw new ContractError("conflict");
      this.files.replace(path, before, encoded(p));
    } else this.files.create(path, encoded(p));
  }
}

/** Short backoff when another live Cadence process holds the millisecond-long
 * workbench `control.lock`. Never breaks, expires or reclaims a live lock;
 * dead, foreign or unreadable locks fail immediately. */
export async function waitForControlLock<T>(
  store: GatewayStore,
  action: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const intervalMs = Math.max(1, options.intervalMs ?? 20);
  const deadline = performance.now() + timeoutMs;
  let unreadableAttempts = 0;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof ControlLockBusy)) throw error;
      const diag = store.controlLockDiagnostic();
      if (diag && diag.owner !== "live") {
        if (diag.owner === "unreadable" && ++unreadableAttempts <= 2) {
          /* retry briefly on concurrent create/unlink */
        } else {
          throw error;
        }
      } else {
        unreadableAttempts = 0;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(intervalMs, remaining)),
      );
    }
  }
}
