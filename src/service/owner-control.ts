/** Owner selection, orderly Stop, per-project settlement and unified service
 * admission control shared by CLI, gateway and platform service managers.
 * No manager-specific or SDK actions live here. */
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { ContractError, LIMITS } from "../service-contract.ts";
import {
  canonicalAmbientRoot,
  resolveWorkspace,
  withinWorkspace,
} from "../workspace.ts";
import type {
  AssociatedStopFailure,
  AutostartResult,
  OwnerControl,
  OwnerDiagnosis,
  StopOwnerResult,
} from "./autostart.ts";
import { ServiceCoordination, waitForRegistry } from "./coordination.ts";
import {
  type GatewayProject,
  GatewayStore,
  waitForControlLock,
} from "./gateway-store.ts";
import { holderState } from "./liveness.ts";
import { waitForProcessExit } from "./maintenance.ts";
import {
  type AskRecovery,
  collectScopedGrants,
  type DiagnosisOptions,
  describeDiagnosis,
  healAccount,
  interactiveTerminal,
  missingWorkspaceNote,
  prepareOwner,
  recoverRegistry,
  recoverTarget,
  terminalConfirmation,
} from "./owner-recovery.ts";
import {
  type ControlTarget,
  ownerResponsive,
  type StopTransportResult,
  serviceStatus,
  stopService,
} from "./owner-transport.ts";
import { encoded, type FileSnapshot } from "./private-files.ts";
import { deliveryResourceRoots } from "./repository-coordination.ts";
import { readHostConfigAt } from "./runtime.ts";
import {
  type AuthorityGuard,
  fileIdentity,
  type HealExecutionOutcome,
  type HealOutcome,
  type HolderKey,
  healProjectAt,
  healWorkbench,
  type InspectOutcome,
  inspectProjectAt,
  inspectRegistry,
  inspectWorkbench,
  readProjectOwnerMark,
  type ScopedGrant,
} from "./self-heal.ts";
import { serverConfigPath as workbenchConfigPath } from "./server-config.ts";
import {
  createInitialStopSettlement,
  deduplicateAssociatedProjects,
  findPendingProjectStop,
  inspectOrphanSettlementFiles,
  readStopSettlementFile,
  type StopRequestFact,
  type StopSettlementRecord,
  type StopSettlementVia,
  type StopTargetBlock,
  type StopTargetIdentity,
  type StopTargetRecord,
  summarizeStopSettlement,
} from "./stop-settlement.ts";

type SettlementMode =
  | "live-stop"
  | "same-command-continuation"
  | "subsequent-explicit"
  | "unattended";

export interface ServiceMutationRequest {
  action: "install" | "restart" | "stop" | "uninstall";
  /** True when Linux unit is active/activating/deactivating; false when
   * inactive/failed; "unmanaged" on macOS/Windows where no supervisor tracks
   * the detached owner lifetime. */
  managerActive: boolean | "unmanaged";
  previousWorkspace: string | null | undefined;
  targetWorkspace?: string | null;
  serverConfig: string;
  /** True for Linux system units (and user units checking detached boundaries). */
  enforceDetachedBoundary?: boolean;
  /** True when the Linux unit is currently masked (only old target settlement
   * applies; target will not be started). */
  masked?: boolean;
}

export function diagnosisFromOutcome(
  target: OwnerDiagnosis["target"],
  outcome: HealOutcome,
): OwnerDiagnosis | undefined {
  if (outcome.status === "blocked")
    return {
      target,
      status: "blocked",
      reason: outcome.reason,
      pid: outcome.pid,
      ...(outcome.host ? { host: outcome.host } : {}),
    };
  if (outcome.status === "reclaimable")
    return {
      target,
      status: "reclaimable",
      reason: outcome.cause,
      workers: outcome.workers,
    };
  return undefined;
}

function hasEpoch(observed: unknown): observed is { epoch: string } {
  return (
    !!observed &&
    typeof observed === "object" &&
    "epoch" in observed &&
    typeof observed.epoch === "string"
  );
}

type ResolvedProjectControl =
  | {
      kind: "resolved";
      account: ServiceCoordination;
      root: string;
      target: ControlTarget;
      epoch?: string | null;
      missing?: boolean;
      hasDeliveryResources?: boolean;
    }
  | { kind: "absent"; account: ServiceCoordination; root: string }
  | { kind: "ambiguous"; account: ServiceCoordination; root: string };

function hasProjectPrivateState(
  account: ServiceCoordination,
  root: string,
  registryRoots: Set<string>,
  deliveryRoots: Set<string>,
): boolean {
  return (
    account.files.directory(account.directoryForRoot(root)) ||
    registryRoots.has(root) ||
    deliveryRoots.has(root)
  );
}

function hostProvesMissingOwner(
  account: ServiceCoordination,
  root: string,
  missingPath: string,
  resolvedConfig: string | undefined,
): boolean {
  try {
    const host = readHostConfigAt(account, root);
    return (
      !!host &&
      (resolvedConfig
        ? host.tokenSource === "config" && host.tokenFile === resolvedConfig
        : host.cwd === missingPath)
    );
  } catch {
    return false;
  }
}

/** Resolve a project workspace to its authoritative `ServiceCoordination` target.
 * When `workspace` was moved or deleted, uses the account registry, recorded
 * manifests and `host-config.json` (`cwd` / `tokenFile`) to prove which checkout
 * owner belonged to it without ever stopping an unrelated parent owner. */
export function resolveProjectControl(
  workspace: string,
  serverConfig?: string,
  stateHome?: string,
  options: { includeStopped?: boolean } = {},
): ResolvedProjectControl {
  if (existsSync(workspace)) {
    const c = new ServiceCoordination(workspace, stateHome);
    return { kind: "resolved", account: c, root: c.store.root, target: c };
  }
  const account = new ServiceCoordination(null, stateHome);
  const missingPath = canonicalAmbientRoot(workspace);
  const resolvedConfig = serverConfig ? resolve(serverConfig) : undefined;
  const registryRoots = new Set<string>();
  try {
    for (const row of account.registryView()?.value.entries ?? [])
      registryRoots.add(row.root);
  } catch {
    /* Check the private state for each possible ancestor below. */
  }
  const deliveryRoots = new Set(deliveryResourceRoots(account.files));
  const candidateRoots = new Set([...registryRoots, ...deliveryRoots]);
  for (let path = missingPath; ; path = dirname(path)) {
    candidateRoots.add(path);
    if (dirname(path) === path) break;
  }
  const ambiguous = {
    kind: "ambiguous" as const,
    account,
    root: missingPath,
  };
  let match: ResolvedProjectControl | undefined;
  for (const root of candidateRoots) {
    if (
      !withinWorkspace(root, missingPath) ||
      !hasProjectPrivateState(account, root, registryRoots, deliveryRoots)
    )
      continue;
    const current = account.inspectAt(root);
    const hasDelivery = deliveryRoots.has(root);
    if (
      (current.status === "absent" || current.status === "stopped") &&
      !hasDelivery
    )
      continue;
    if (match) return ambiguous;
    if (
      (resolvedConfig || root !== missingPath) &&
      !hostProvesMissingOwner(account, root, missingPath, resolvedConfig)
    )
      return ambiguous;
    match = {
      kind: "resolved",
      account,
      root,
      target: account.targetForRoot(root),
      epoch: "epoch" in current ? current.epoch : null,
      missing: true,
      hasDeliveryResources: hasDelivery,
    };
  }
  if (match) return match;
  if (options.includeStopped) {
    let stoppedMatch: ResolvedProjectControl | undefined;
    for (const root of candidateRoots) {
      if (
        !withinWorkspace(root, missingPath) ||
        !hasProjectPrivateState(account, root, registryRoots, deliveryRoots)
      )
        continue;
      const current = account.inspectAt(root);
      if (current.status !== "stopped") continue;
      if (
        (resolvedConfig || root !== missingPath) &&
        !hostProvesMissingOwner(account, root, missingPath, resolvedConfig)
      )
        continue;
      if (stoppedMatch) return ambiguous;
      stoppedMatch = {
        kind: "resolved",
        account,
        root,
        target: account.targetForRoot(root),
        epoch: "epoch" in current ? current.epoch : null,
        missing: true,
      };
    }
    if (stoppedMatch) return stoppedMatch;
  }
  return { kind: "absent", account, root: missingPath };
}

/** Fail-closed read of the workbench's associated projects. Never falls back to
 * `store.projects()`, which would re-include recovery-retired projects. */
function inspectAssociatedProjects(
  store: GatewayStore,
): { ok: true; projects: GatewayProject[] } | { ok: false } {
  try {
    if (
      !store.files.directory(store.path("projects")) &&
      !store.files.read(store.path("gateway.json"))
    )
      return { ok: true, projects: [] };
    return { ok: true, projects: store.associatedProjects() };
  } catch {
    return { ok: false };
  }
}

function unconfirmedBlock(
  target: "project" | "registry" = "project",
): StopTargetBlock {
  return { target, reason: "stop-unconfirmed", pid: null };
}

function unconfirmed(project: string): AssociatedStopFailure {
  return {
    target: "project",
    project,
    status: "blocked",
    reason: "stop-unconfirmed",
    pid: null,
  };
}

function blockToFailure(
  project: string,
  block: StopTargetBlock,
): AssociatedStopFailure {
  return {
    target: block.target,
    project,
    status: "blocked",
    reason: block.reason,
    pid: block.pid,
    ...(block.host ? { host: block.host } : {}),
  };
}

const ASSOCIATIONS_UNREADABLE: OwnerDiagnosis = {
  target: "workbench",
  status: "blocked",
  reason: "associations-unreadable",
  pid: null,
};

function resolveEffectiveAsk(ask?: AskRecovery): AskRecovery | undefined {
  return ask && (ask !== terminalConfirmation || interactiveTerminal())
    ? ask
    : undefined;
}

function isSameCommandContinuable(t: StopTargetRecord): boolean {
  return (
    t.settlement === "blocked" &&
    t.request !== "unknown" &&
    t.request !== "dispatched" &&
    t.request !== "accepted" &&
    isConfirmableBlockReason(t.block?.reason)
  );
}

function isRegistryLocked(observed: unknown): boolean {
  return (
    !!observed &&
    typeof observed === "object" &&
    "reason" in observed &&
    observed.reason === "registry-locked"
  );
}

/** Poll `target.inspect()` up to `timeoutMs` without issuing any new Stop POST. */
async function waitForEpochStop(
  target: ControlTarget,
  expectedEpoch: string,
  timeoutMs = LIMITS.stopWaitMs,
): Promise<"stopped" | "successor" | "quarantined" | "timeout"> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const sample = target.inspect();
    if (
      "epoch" in sample &&
      sample.epoch !== null &&
      sample.epoch !== expectedEpoch
    )
      return "successor";
    if (sample.status === "stopped") return "stopped";
    if (sample.status === "quarantined") return "quarantined";
    await pause(25);
  }
  return "timeout";
}

/** Pin one verified `localAccess()` snapshot into a ControlTarget so sending
 * Stop uses the exact credentials checked for `expectedEpoch` (no TOCTOU). */
function pinAccessTarget(
  target: ControlTarget,
  access: ReturnType<ControlTarget["localAccess"]>,
): ControlTarget {
  return {
    localAccess: () => access,
    inspect: () => target.inspect(),
    registryLockDiagnostic: target.registryLockDiagnostic
      ? () => target.registryLockDiagnostic?.()
      : undefined,
  };
}

type ExactStopOutcome =
  | { kind: "stopped" }
  | { kind: "stale" }
  | { kind: "refused" }
  | { kind: "ack-lost" }
  | { kind: "accepted-pending" }
  | { kind: "quarantined" }
  | { kind: "registry-locked" };

async function stopExactEpochTarget(
  account: ServiceCoordination,
  target: ControlTarget,
  expectedEpoch: string,
  beforeDispatch?: () => Promise<boolean> | boolean,
): Promise<ExactStopOutcome> {
  let access: ReturnType<ControlTarget["localAccess"]>;
  try {
    access = await waitForRegistry(account, () => target.localAccess());
  } catch (error) {
    if (error instanceof ContractError && error.code === "registry-locked")
      return { kind: "registry-locked" };
    const inspected = target.inspect();
    if (
      "epoch" in inspected &&
      inspected.epoch !== null &&
      inspected.epoch !== expectedEpoch
    )
      return { kind: "stale" };
    return { kind: "ack-lost" };
  }
  if (access.epoch !== expectedEpoch) return { kind: "stale" };
  if (beforeDispatch && !(await beforeDispatch())) return { kind: "refused" };
  const reply = await stopService(
    pinAccessTarget(target, access),
    undefined,
    expectedEpoch,
  );
  switch (reply.status) {
    case "stopped":
      return { kind: "stopped" };
    case "stale":
      return { kind: "stale" };
    case "stop-refused":
      return { kind: "refused" };
    case "stop-accepted-pending":
      return { kind: "accepted-pending" };
    case "quarantined":
      return { kind: "quarantined" };
    default:
      return { kind: "ack-lost" };
  }
}

type TargetSettlementOutcome =
  | {
      kind: "settled";
      request: StopRequestFact;
      via: StopSettlementVia;
    }
  | {
      kind: "awaiting-close";
      request: "accepted";
      block: StopTargetBlock;
    }
  | {
      kind: "blocked";
      request: StopRequestFact;
      block: StopTargetBlock;
    }
  | { kind: "authority-lost" };

function isConfirmableBlockReason(
  reason: AssociatedStopFailure["reason"] | undefined,
): boolean {
  return (
    reason === "foreign-host" ||
    reason === "owner-unresponsive" ||
    reason === "holder-unknown" ||
    reason === "registry-locked"
  );
}

type ProjectHealStepResult =
  | { kind: "settled" }
  | { kind: "live"; epoch: string | null }
  | { kind: "authority-lost" }
  | { kind: "blocked"; block: StopTargetBlock };

/** Execute real recovery for an already-inspected non-clean, non-live project
 * (`reclaimable` or `blocked`), collecting exact `ScopedGrant`s when interactive
 * and checking `authority` before every irreversible step. */
async function healInspectedProject(
  account: ServiceCoordination,
  root: string,
  expectedEpoch: string,
  inspected: Extract<InspectOutcome, { status: "reclaimable" | "blocked" }>,
  options: {
    ask?: AskRecovery;
    responsive: (target: ControlTarget) => Promise<boolean>;
    authority?: AuthorityGuard;
    allowInteractive: boolean;
  },
): Promise<ProjectHealStepResult> {
  const target = account.targetForRoot(root);
  let grants: ReadonlyMap<HolderKey, ScopedGrant> | undefined;
  let expectedSnapshotDigest: string | undefined;
  if (inspected.status === "blocked") {
    if (!options.allowInteractive || !options.ask) {
      return {
        kind: "blocked",
        block: {
          target: "project",
          reason: inspected.primary.reason,
          pid: inspected.primary.pid,
          ...(inspected.primary.host ? { host: inspected.primary.host } : {}),
        },
      };
    }
    const collected = await collectScopedGrants(
      inspected,
      `associated project ${root}`,
      options.ask,
    );
    if (!collected) {
      return {
        kind: "blocked",
        block: {
          target: "project",
          reason: inspected.primary.reason,
          pid: inspected.primary.pid,
          ...(inspected.primary.host ? { host: inspected.primary.host } : {}),
        },
      };
    }
    grants = collected;
    expectedSnapshotDigest = inspected.snapshotDigest;
  }
  if (options.authority && !options.authority.assertCurrent())
    return { kind: "authority-lost" };
  const healed = await healProjectAt(account, root, {
    expectedEpoch,
    responsive: () => options.responsive(target),
    ...(grants ? { grants, expectedSnapshotDigest } : {}),
    authority: options.authority,
  });
  if (healed.status === "healed" || healed.status === "clean")
    return { kind: "settled" };
  if (healed.status === "live") return { kind: "live", epoch: healed.epoch };
  if (healed.status === "blocked" && healed.reason === "holder-changed")
    return { kind: "authority-lost" };
  return {
    kind: "blocked",
    block:
      healed.status === "blocked"
        ? {
            target: "project",
            reason: healed.reason,
            pid: healed.pid,
            ...(healed.host ? { host: healed.host } : {}),
          }
        : unconfirmedBlock(),
  };
}

/** Verify (and if provably dead, actually heal) any lingering exact-epoch
 * workers or delivery resources when a project is already stopped, absent, or
 * moved to a successor epoch. Never treats `reclaimable` as clean without
 * executing real worker shutdown and resource release. */
async function ensureEpochResidualsSettled(
  account: ServiceCoordination,
  root: string,
  expectedEpoch: string,
  options: {
    ask?: AskRecovery;
    responsive: (target: ControlTarget) => Promise<boolean>;
    authority?: AuthorityGuard;
    allowInteractive: boolean;
  },
): Promise<
  { ok: true } | { ok: false; authorityLost?: boolean; block: StopTargetBlock }
> {
  if (options.authority && !options.authority.assertCurrent())
    return { ok: false, authorityLost: true, block: unconfirmedBlock() };
  const target = account.targetForRoot(root);
  const inspected = await inspectProjectAt(account, root, {
    expectedEpoch,
    responsive: () => options.responsive(target),
  });
  if (inspected.status === "clean") return { ok: true };
  if (inspected.status === "live")
    return { ok: false, block: unconfirmedBlock() };
  const res = await healInspectedProject(
    account,
    root,
    expectedEpoch,
    inspected,
    options,
  );
  if (res.kind === "settled") return { ok: true };
  if (res.kind === "authority-lost")
    return { ok: false, authorityLost: true, block: unconfirmedBlock() };
  return {
    ok: false,
    block: res.kind === "blocked" ? res.block : unconfirmedBlock(),
  };
}

/** Shared guard before dispatching a live Stop POST: enforces cross-workbench
 * `findPendingProjectStop` (Decision 2 / P0-C) for both associated-project and
 * direct-CLI Stop paths. */
async function checkPendingProjectStop(
  account: ServiceCoordination,
  target: ControlTarget,
  root: string,
  expectedEpoch: string,
  options: {
    excludeGatewayDir?: string;
    excludeGatewayEpoch?: string;
    allowInteractive: boolean;
    ask?: AskRecovery;
    prompt: string;
  },
): Promise<
  | { kind: "proceed" }
  | { kind: "unreadable" }
  | { kind: "accepted-stopped" }
  | { kind: "accepted-quarantined" }
  | { kind: "unconfirmed" }
> {
  const pending = findPendingProjectStop(account.files, root, expectedEpoch, {
    excludeGatewayDir: options.excludeGatewayDir,
    excludeGatewayEpoch: options.excludeGatewayEpoch,
  });
  if (pending.kind === "none") return { kind: "proceed" };
  if (pending.kind === "unreadable") return { kind: "unreadable" };
  if (pending.request === "accepted") {
    const waited = await waitForEpochStop(target, expectedEpoch);
    if (waited === "stopped") return { kind: "accepted-stopped" };
    if (waited === "quarantined") return { kind: "accepted-quarantined" };
    return { kind: "unconfirmed" };
  }
  // `dispatched` or `unknown`: NEVER automatically dispatch another Stop POST!
  if (!options.allowInteractive || !options.ask) return { kind: "unconfirmed" };
  const ok = await options.ask(options.prompt);
  return ok ? { kind: "proceed" } : { kind: "unconfirmed" };
}

/** Shared exact-epoch settlement for ONE associated project record.
 * Enforces:
 *  - same-command continuation skips unknown/accepted/non-confirmable targets;
 *  - dead `reclaimable` projects ALWAYS execute real worker stop + lock heal;
 *  - bare `absent` never clears an uncertain/accepted Stop without `ownerMark`
 *    process-death proof;
 *  - original `request: "unknown"` is never forged into `"accepted"`, and
 *    `request: "accepted"` is never erased into `"unknown"`. */
async function settleAssociatedTarget(
  record: StopTargetRecord,
  stateHome: string,
  options: {
    mode: SettlementMode;
    ask?: AskRecovery;
    observe?: typeof serviceStatus;
    responsive?: (target: ControlTarget) => Promise<boolean>;
    authority?: AuthorityGuard;
    /** Persists `request: "dispatched"` BEFORE a Stop POST leaves the process. */
    beforeDispatch?: () => Promise<boolean> | boolean;
    /** Current workbench directory & epoch excluded from cross-workbench pending checks. */
    excludeGatewayDir?: string;
    excludeGatewayEpoch?: string;
  },
): Promise<TargetSettlementOutcome> {
  if (record.settlement === "settled" && record.settlementVia) {
    return {
      kind: "settled",
      request: record.request,
      via: record.settlementVia,
    };
  }
  if (options.authority && !options.authority.assertCurrent())
    return { kind: "authority-lost" };

  // During same-command continuation right after live Gateway closed, ONLY
  // resolve confirmable blocks that never had an uncertain/accepted Stop POST.
  if (
    options.mode === "same-command-continuation" &&
    !isSameCommandContinuable(record)
  ) {
    if (record.settlement === "awaiting-close" && record.request === "accepted")
      return {
        kind: "awaiting-close",
        request: "accepted",
        block: record.block ?? unconfirmedBlock(),
      };
    return {
      kind: "blocked",
      request: record.request === "dispatched" ? "unknown" : record.request,
      block: record.block ?? unconfirmedBlock(),
    };
  }

  const root = record.path;
  const expectedEpoch = record.epoch;
  const reqNorm: StopRequestFact =
    record.request === "dispatched" ? "unknown" : record.request;
  const uncertainPriorStop =
    record.request === "dispatched" || record.request === "unknown";

  try {
    if (existsSync(root) && resolveWorkspace(root).root !== root)
      return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };
  } catch {
    return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };
  }

  const account = new ServiceCoordination(null, stateHome);
  const target = account.targetForRoot(root);
  const observe = options.observe ?? serviceStatus;
  const responsive = options.responsive ?? ownerResponsive;
  const allowInteractive =
    options.mode !== "unattended" &&
    options.mode !== "live-stop" &&
    !!options.ask;

  const settleAfterResiduals = async (
    request: StopRequestFact,
    via: StopSettlementVia,
  ): Promise<TargetSettlementOutcome> => {
    const res = await ensureEpochResidualsSettled(
      account,
      root,
      expectedEpoch,
      {
        ask: options.ask,
        responsive,
        authority: options.authority,
        allowInteractive,
      },
    );
    if (!res.ok)
      return res.authorityLost
        ? { kind: "authority-lost" }
        : { kind: "blocked", request, block: res.block };
    return { kind: "settled", request, via };
  };

  const observeOnce = async (): Promise<
    { ok: true; value: unknown } | { ok: false; block: StopTargetBlock }
  > => {
    try {
      const value = await waitForRegistry(account, async () => {
        const st = (await observe(target)) as {
          status?: string;
          reason?: string;
          owner?: string;
          epoch?: string;
        };
        if (st.reason === "registry-locked" && st.owner === "live")
          throw new ContractError("registry-locked");
        return st;
      });
      return { ok: true, value };
    } catch (error) {
      if (error instanceof ContractError && error.code === "registry-locked")
        return {
          ok: false,
          block: { target: "registry", reason: "registry-locked", pid: null },
        };
      return { ok: false, block: unconfirmedBlock() };
    }
  };

  let initial = await observeOnce();
  if (!initial.ok)
    return { kind: "blocked", request: reqNorm, block: initial.block };
  let observed = initial.value;

  if (isRegistryLocked(observed)) {
    const reg = await recoverRegistry(
      account,
      allowInteractive ? options.ask : undefined,
      options.authority,
    );
    if (reg.status === "blocked" && reg.reason === "holder-changed")
      return { kind: "authority-lost" };
    if (reg.status === "healed" || reg.status === "clean") {
      initial = await observeOnce();
      if (!initial.ok)
        return { kind: "blocked", request: reqNorm, block: initial.block };
      observed = initial.value;
      if (isRegistryLocked(observed)) {
        const re = await inspectRegistry(account);
        return {
          kind: "blocked",
          request: reqNorm,
          block:
            re.status === "blocked"
              ? {
                  target: "registry",
                  reason: re.reason,
                  pid: re.pid,
                  ...(re.host ? { host: re.host } : {}),
                }
              : { target: "registry", reason: "registry-locked", pid: null },
        };
      }
    } else if (reg.status === "blocked") {
      return {
        kind: "blocked",
        request: reqNorm,
        block: {
          target: "registry",
          reason: reg.reason,
          pid: reg.pid,
          ...(reg.host ? { host: reg.host } : {}),
        },
      };
    } else {
      return {
        kind: "blocked",
        request: reqNorm,
        block: { target: "registry", reason: "registry-locked", pid: null },
      };
    }
  }

  const status = statusOf(observed);

  // Case A: Observed stopped or absent -> verify closure evidence & residuals!
  if (status === "stopped" || status === "absent") {
    // Unattended startup NEVER clears an unknown-outcome Stop on its own.
    if (options.mode === "unattended" && uncertainPriorStop)
      return { kind: "blocked", request: "unknown", block: unconfirmedBlock() };

    const residuals = await ensureEpochResidualsSettled(
      account,
      root,
      expectedEpoch,
      {
        ask: options.ask,
        responsive,
        authority: options.authority,
        allowInteractive,
      },
    );
    if (!residuals.ok) {
      if (residuals.authorityLost) return { kind: "authority-lost" };
      return { kind: "blocked", request: reqNorm, block: residuals.block };
    }

    const disk = target.inspect();
    if (disk.status === "stopped") {
      if ("epoch" in disk && disk.epoch && disk.epoch !== expectedEpoch) {
        return {
          kind: "settled",
          request: reqNorm,
          via: "successor-moved",
        };
      }
      if ("epoch" in disk && disk.epoch === expectedEpoch) {
        if (uncertainPriorStop)
          return {
            kind: "settled",
            request: "unknown",
            via: "independently-verified",
          };
        if (record.request === "accepted")
          return {
            kind: "settled",
            request: "accepted",
            via: "independently-verified",
          };
        return {
          kind: "settled",
          request: record.request,
          via: "already-stopped",
        };
      }
    }

    // Absent registration (service-v1 missing): NEVER trust bare `absent` to
    // clear an uncertain or accepted Stop unless `ownerMark` proves process death.
    const markDead =
      !!record.ownerMark && holderState(record.ownerMark).state === "dead";
    if (uncertainPriorStop || record.request === "accepted") {
      if (!markDead)
        return {
          kind: record.request === "accepted" ? "awaiting-close" : "blocked",
          request: record.request === "accepted" ? "accepted" : "unknown",
          block: unconfirmedBlock(),
        } as TargetSettlementOutcome;
      return {
        kind: "settled",
        request: record.request === "accepted" ? "accepted" : "unknown",
        via: "independently-verified",
      };
    }
    // Prior request was never sent or refused, and no owner/locks/workers exist on disk.
    if (record.ownerMark && !markDead)
      return {
        kind: "blocked",
        request: record.request,
        block: {
          target: "project",
          reason: "holder-unknown",
          pid: record.ownerMark.pid,
        },
      };
    return {
      kind: "settled",
      request: record.request,
      via: "already-stopped",
    };
  }

  // Case B: Observed alive via authenticated GET /status.
  const handleLiveExactEpoch = async (): Promise<TargetSettlementOutcome> => {
    if (record.request === "accepted")
      return {
        kind: "awaiting-close",
        request: "accepted",
        block: unconfirmedBlock(),
      };
    if (options.mode === "unattended")
      return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };

    if (uncertainPriorStop) {
      // Decision 2: NEVER automatically resend an uncertain Stop POST.
      if (
        options.mode !== "subsequent-explicit" ||
        !allowInteractive ||
        !options.ask
      )
        return {
          kind: "blocked",
          request: "unknown",
          block: unconfirmedBlock(),
        };
      const accepted = await options.ask(
        `The previous Stop reply for associated project ${root} was not received, and this Cadence instance is still running.\nSend a new Stop request to this instance now?`,
      );
      if (!accepted)
        return {
          kind: "blocked",
          request: "unknown",
          block: unconfirmedBlock(),
        };
      if (options.authority && !options.authority.assertCurrent())
        return { kind: "authority-lost" };
      const recheck = await observeOnce();
      if (!recheck.ok)
        return { kind: "blocked", request: "unknown", block: recheck.block };
      if (
        statusOf(recheck.value) !== "alive" ||
        !hasEpoch(recheck.value) ||
        recheck.value.epoch !== expectedEpoch
      )
        return {
          kind: "blocked",
          request: "unknown",
          block: unconfirmedBlock(),
        };
      const reply = await stopExactEpochTarget(account, target, expectedEpoch);
      if (reply.kind === "stopped")
        // Historical request fact remains "unknown" — NEVER forged to "accepted".
        return settleAfterResiduals("unknown", "independently-verified");
      if (reply.kind === "stale")
        return settleAfterResiduals("unknown", "successor-moved");
      return { kind: "blocked", request: "unknown", block: unconfirmedBlock() };
    }

    // `request` is "not-sent" or "refused" (proven not accepted):
    const crossCheck = await checkPendingProjectStop(
      account,
      target,
      root,
      expectedEpoch,
      {
        excludeGatewayDir: options.excludeGatewayDir,
        excludeGatewayEpoch: options.excludeGatewayEpoch,
        allowInteractive:
          options.mode === "subsequent-explicit" && allowInteractive,
        ask: options.ask,
        prompt: `A previous Stop reply for associated project ${root} (from another workbench) was not received, and this Cadence instance is still running.\nSend a new Stop request to this instance now?`,
      },
    );
    if (crossCheck.kind === "unreadable") {
      return {
        kind: "blocked",
        request: record.request,
        block: {
          target: "project",
          reason: "associations-unreadable",
          pid: null,
        },
      };
    }
    if (crossCheck.kind === "accepted-stopped")
      return settleAfterResiduals(record.request, "independently-verified");
    if (crossCheck.kind !== "proceed") {
      return {
        kind: "blocked",
        request: record.request,
        block: unconfirmedBlock(),
      };
    }

    if (options.authority && !options.authority.assertCurrent())
      return { kind: "authority-lost" };
    let dispatched = false;
    const reply = await stopExactEpochTarget(
      account,
      target,
      expectedEpoch,
      async () => {
        if (options.authority && !options.authority.assertCurrent())
          return false;
        if (options.beforeDispatch && !(await options.beforeDispatch()))
          return false;
        dispatched = true;
        return true;
      },
    );
    if (!dispatched && reply.kind === "refused")
      return { kind: "authority-lost" };
    if (reply.kind === "registry-locked")
      return {
        kind: "blocked",
        request: dispatched ? "unknown" : record.request,
        block: { target: "registry", reason: "registry-locked", pid: null },
      };
    if (reply.kind === "stale")
      return settleAfterResiduals(
        dispatched ? "unknown" : record.request,
        "successor-moved",
      );
    if (reply.kind === "stopped")
      return settleAfterResiduals("accepted", "confirmed-stop");
    if (reply.kind === "refused")
      return {
        kind: "blocked",
        request: "refused",
        block: unconfirmedBlock(),
      };
    if (reply.kind === "accepted-pending")
      return {
        kind: "awaiting-close",
        request: "accepted",
        block: unconfirmedBlock(),
      };
    if (reply.kind === "quarantined")
      return {
        kind: "blocked",
        request: "accepted",
        block: unconfirmedBlock(),
      };
    return {
      kind: "blocked",
      request: "unknown",
      block: unconfirmedBlock(),
    };
  };

  // Successor already replaced `expectedEpoch` across alive/stopping/quarantined.
  if (
    (status === "alive" || status === "stopping" || status === "quarantined") &&
    hasEpoch(observed) &&
    observed.epoch !== expectedEpoch
  ) {
    if (options.mode === "unattended" && uncertainPriorStop)
      return { kind: "blocked", request: "unknown", block: unconfirmedBlock() };
    return settleAfterResiduals(reqNorm, "successor-moved");
  }

  if (status === "alive") {
    if (!hasEpoch(observed))
      return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };
    return handleLiveExactEpoch();
  }

  // Case C: Observed stopping -> wait for closure without sending another POST.
  if (status === "stopping" && hasEpoch(observed)) {
    const waited = await waitForEpochStop(target, expectedEpoch);
    if (waited === "successor")
      return settleAfterResiduals(reqNorm, "successor-moved");
    if (waited === "stopped") {
      return settleAfterResiduals(
        reqNorm,
        record.request === "accepted"
          ? "confirmed-stop"
          : uncertainPriorStop
            ? "independently-verified"
            : "already-stopped",
      );
    }
    if (record.request === "accepted")
      return {
        kind: "awaiting-close",
        request: "accepted",
        block: unconfirmedBlock(),
      };
    return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };
  }

  // Case D: Observed quarantined for exact epoch.
  if (status === "quarantined" && hasEpoch(observed))
    return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };

  // Case E: Non-responding / crashed / dead / foreign / conflict project on disk.
  if (options.mode === "unattended" && uncertainPriorStop)
    return { kind: "blocked", request: "unknown", block: unconfirmedBlock() };

  const inspected = await inspectProjectAt(account, root, {
    expectedEpoch,
    responsive: () => responsive(target),
  });
  if (inspected.status === "clean") {
    const disk = target.inspect();
    if (
      disk.status === "absent" &&
      (uncertainPriorStop || record.request === "accepted")
    ) {
      const markDead =
        !!record.ownerMark && holderState(record.ownerMark).state === "dead";
      if (!markDead)
        return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };
    }
    return {
      kind: "settled",
      request: reqNorm,
      via:
        uncertainPriorStop || record.request === "accepted"
          ? "independently-verified"
          : "already-stopped",
    };
  }
  if (inspected.status === "live") {
    if (inspected.epoch && inspected.epoch !== expectedEpoch)
      return settleAfterResiduals(reqNorm, "successor-moved");
    if (inspected.epoch === expectedEpoch) return handleLiveExactEpoch();
    return { kind: "blocked", request: reqNorm, block: unconfirmedBlock() };
  }
  // P0-7 fix: `reclaimable` is ONLY a readonly prediction — MUST execute real
  // worker shutdown, delivery cleanup and lock reclamation before settling!
  const healedStep = await healInspectedProject(
    account,
    root,
    expectedEpoch,
    inspected,
    {
      ask: options.ask,
      responsive,
      authority: options.authority,
      allowInteractive,
    },
  );
  if (healedStep.kind === "settled") {
    return {
      kind: "settled",
      request: reqNorm,
      via:
        uncertainPriorStop || record.request === "accepted"
          ? "independently-verified"
          : "healed-dead",
    };
  }
  if (healedStep.kind === "authority-lost") return { kind: "authority-lost" };
  if (healedStep.kind === "live" && healedStep.epoch === expectedEpoch)
    return handleLiveExactEpoch();
  return {
    kind: "blocked",
    request: reqNorm,
    block:
      healedStep.kind === "blocked" ? healedStep.block : unconfirmedBlock(),
  };
}

/** Shared exact-epoch Stop for one associated project. Thin wrapper over
 * `settleAssociatedTarget` for direct single-project callers and tests. */
export async function stopAssociatedProject(
  project: GatewayProject,
  stateHome: string,
  options: {
    ask?: AskRecovery;
    observe?: typeof serviceStatus;
    responsive?: (target: ControlTarget) => Promise<boolean>;
    authority?: AuthorityGuard;
    mode?: SettlementMode;
  } = {},
): Promise<AssociatedStopFailure | undefined> {
  if (project.epoch === null) return undefined;
  const account = new ServiceCoordination(null, stateHome);
  const record: StopTargetRecord = {
    id: project.id,
    path: project.path,
    epoch: project.epoch,
    ownerMark: readProjectOwnerMark(account, project.path, project.epoch),
    request: "not-sent",
    settlement: "pending",
    settlementVia: null,
    block: null,
  };
  const outcome = await settleAssociatedTarget(record, stateHome, {
    mode: options.mode ?? (options.ask ? "subsequent-explicit" : "live-stop"),
    ask: options.ask,
    observe: options.observe,
    responsive: options.responsive,
    authority: options.authority,
  });
  if (outcome.kind === "settled") return undefined;
  if (outcome.kind === "authority-lost")
    return {
      target: "project",
      project: project.path,
      status: "blocked",
      reason: "holder-changed",
      pid: null,
    };
  return blockToFailure(project.path, outcome.block);
}

/** Snapshot-bound authority guard covering the workbench registration, lock,
 * input, recovery receipt, stop-settlement file and per-project association
 * files. Synchronously verified before every irreversible side effect (and
 * inside `mutateRegistry`) so concurrent changes during `ask()` abort cleanly
 * with ZERO project mutations (P0-2). */
class WorkbenchAuthority implements AuthorityGuard {
  gatewaySnapshot: FileSnapshot;
  gatewayLockId: string | null;
  inputSnapshot: FileSnapshot;
  recoveryId: string | null;
  settlementFile: string | null;
  settlementSnapshot: FileSnapshot | null;
  projectFiles: Map<string, string | null>;
  constructor(
    readonly store: GatewayStore,
    readonly expectedEpoch: string,
    readonly expectedPhase: "stopped" | "crashed",
    init: {
      gatewaySnapshot: FileSnapshot;
      gatewayLockId: string | null;
      inputSnapshot: FileSnapshot;
      recoveryId: string | null;
      settlementFile: string | null;
      settlementSnapshot: FileSnapshot | null;
      projectFiles: Map<string, string | null>;
    },
  ) {
    this.gatewaySnapshot = init.gatewaySnapshot;
    this.gatewayLockId = init.gatewayLockId;
    this.inputSnapshot = init.inputSnapshot;
    this.recoveryId = init.recoveryId;
    this.settlementFile = init.settlementFile;
    this.settlementSnapshot = init.settlementSnapshot;
    this.projectFiles = init.projectFiles;
  }
  static capture(
    store: GatewayStore,
    entry: NonNullable<ReturnType<GatewayStore["readWithSnapshot"]>>,
    gatewaySnapshot: FileSnapshot,
    expectedPhase: "stopped" | "crashed",
    gatewayLockId: string | null,
    settlementFile: string,
    settlementSnapshot: FileSnapshot,
    targets: readonly StopTargetRecord[],
  ): WorkbenchAuthority {
    const rec = entry.value.recovery;
    const recSnap = rec
      ? store.files.read(store.path(rec.receipt), 65536)
      : undefined;
    return new WorkbenchAuthority(store, entry.value.epoch, expectedPhase, {
      gatewaySnapshot,
      gatewayLockId,
      inputSnapshot: entry.input,
      recoveryId: rec ? fileIdentity(store.path(rec.receipt), recSnap) : null,
      settlementFile,
      settlementSnapshot,
      projectFiles: captureProjectSnapshots(
        store,
        targets.map((t) => t.id),
      ),
    });
  }
  assertCurrent(): boolean {
    try {
      const lockSnap = this.store.files.read(this.store.path("gateway.lock"));
      const lockId = fileIdentity(this.store.path("gateway.lock"), lockSnap);
      if (this.expectedPhase === "stopped" && lockId !== null) return false;
      if (lockId !== this.gatewayLockId) return false;
      const entry = this.store.readWithSnapshot();
      if (!entry) return false;
      if (entry.value.epoch !== this.expectedEpoch) return false;
      if (this.expectedPhase === "stopped" && entry.value.phase !== "stopped")
        return false;
      if (
        entry.snapshot.identity !== this.gatewaySnapshot.identity ||
        entry.snapshot.stamp !== this.gatewaySnapshot.stamp
      )
        return false;
      if (
        entry.input.identity !== this.inputSnapshot.identity ||
        entry.input.stamp !== this.inputSnapshot.stamp
      )
        return false;
      const rec = entry.value.recovery;
      const recSnap = rec
        ? this.store.files.read(this.store.path(rec.receipt), 65536)
        : undefined;
      const recId = rec
        ? fileIdentity(this.store.path(rec.receipt), recSnap)
        : null;
      if (recId !== this.recoveryId) return false;
      if (this.settlementFile) {
        const curSettle = this.store.files.read(
          this.store.path(this.settlementFile),
          1024 * 1024,
        );
        const curId = fileIdentity(
          this.store.path(this.settlementFile),
          curSettle,
        );
        const expId = this.settlementSnapshot
          ? `${this.settlementSnapshot.identity}:${this.settlementSnapshot.stamp}`
          : null;
        if (curId !== expId) return false;
      }
      for (const [id, expectedId] of this.projectFiles) {
        const pPath = this.store.path(`projects/${id}.json`);
        const curSnap = this.store.files.read(pPath);
        if (fileIdentity(pPath, curSnap) !== expectedId) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
}

function captureProjectSnapshots(
  store: GatewayStore,
  ids: Iterable<string>,
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const id of ids) {
    const pPath = store.path(`projects/${id}.json`);
    try {
      map.set(id, fileIdentity(pPath, store.files.read(pPath)));
    } catch {
      map.set(id, fileIdentity(pPath, "unreadable"));
    }
  }
  return map;
}

/** Build deduplicated `StopTargetIdentity[]` capturing each project owner's
 * current `ProcessMark` before dispatching any Stop. */
function snapshotStopTargets(
  store: GatewayStore,
  projects: readonly GatewayProject[],
): StopTargetIdentity[] {
  const account = new ServiceCoordination(null, store.stateHome);
  return deduplicateAssociatedProjects(projects).map((p) => ({
    id: p.id,
    path: p.path,
    epoch: p.epoch,
    ownerMark: readProjectOwnerMark(account, p.path, p.epoch),
  }));
}

/** Shared target-by-target settlement driver used by live, stopped, and
 * crashed workbench settlement paths. Persists `dispatched` before every Stop
 * POST and writes each target's real outcome under `control.lock` so partial
 * progress is durably preserved (Refinement 6). */
async function driveSettlementTargets(opts: {
  store: GatewayStore;
  gatewayEpoch: string;
  initialRecord: StopSettlementRecord;
  mode: SettlementMode;
  stateHome: string;
  ask?: AskRecovery;
  observe?: typeof serviceStatus;
  responsive: Probe;
  authority?: WorkbenchAuthority;
  advance: (
    record: StopSettlementRecord,
    index: number,
    updater: (t: StopTargetRecord) => StopTargetRecord,
  ) => Promise<StopSettlementRecord | null>;
}): Promise<{ record: StopSettlementRecord; authorityLost: boolean }> {
  let record = opts.initialRecord;
  let authorityLost = false;
  for (let i = 0; i < record.targets.length; i++) {
    const current = record.targets[i];
    if (current.settlement === "settled") continue;
    if (opts.authority && !opts.authority.assertCurrent()) {
      authorityLost = true;
      break;
    }
    const outcome = await settleAssociatedTarget(current, opts.stateHome, {
      mode: opts.mode,
      ask: opts.mode === "unattended" ? undefined : opts.ask,
      observe: opts.observe,
      responsive: opts.responsive,
      authority: opts.authority,
      excludeGatewayDir: opts.store.directory,
      excludeGatewayEpoch: opts.gatewayEpoch,
      beforeDispatch: async () => {
        if (opts.authority && !opts.authority.assertCurrent()) return false;
        const next = await opts.advance(record, i, (t) => ({
          ...t,
          request: "dispatched",
          settlement: "blocked",
          settlementVia: null,
          block: unconfirmedBlock(),
        }));
        if (!next) return false;
        record = next;
        return true;
      },
    });
    if (outcome.kind === "authority-lost") {
      authorityLost = true;
      break;
    }
    const latestCurrent = record.targets[i];
    const nextTarget = applyTargetOutcome(latestCurrent, outcome);
    if (encoded(nextTarget) !== encoded(latestCurrent)) {
      if (opts.authority && !opts.authority.assertCurrent()) {
        authorityLost = true;
        break;
      }
      const next = await opts.advance(record, i, () => nextTarget);
      if (!next) {
        authorityLost = true;
        break;
      }
      record = next;
    }
  }
  return { record, authorityLost };
}

/** Shared post-loop verification and clearance for stopped & crashed workbench
 * settlements: re-checks authority, remaining failures, zero lingering exact-
 * epoch locks/workers/delivery resources, and clears under `control.lock`. */
async function finalizeWorkbenchSettlement(opts: {
  store: GatewayStore;
  mode:
    | { phase: "stopped" }
    | { phase: "crashed"; lockIdentity: string | null };
  epoch: string;
  authority: WorkbenchAuthority;
  record: StopSettlementRecord;
  authorityLost: boolean;
  responsive: Probe;
  refuseOptions?: { gatewayStopped?: boolean; epoch?: string | null };
}): Promise<StopOwnerResult | undefined> {
  if (opts.authorityLost || !opts.authority.assertCurrent())
    return "unconfirmed";
  const remaining = summarizeStopSettlement(opts.record);
  if (remaining) return refusedJoin(remaining, opts.refuseOptions);
  const account = new ServiceCoordination(null, opts.store.stateHome);
  if (!(await reverifyAllTargetsClean(account, opts.record, opts.responsive)))
    return badAssociations();
  if (!opts.authority.assertCurrent()) return "unconfirmed";
  const cleared = await waitForControlLock(opts.store, () =>
    opts.store.clearSettlement(
      opts.mode,
      opts.epoch,
      opts.authority.gatewaySnapshot,
      opts.authority.settlementSnapshot as FileSnapshot,
      opts.record.revision,
    ),
  );
  if (!cleared) return "unconfirmed";
  return undefined;
}

/** Live Gateway stop helper: creates and persists the per-project
 * `stop-settlement-v1/<epoch>.json` BEFORE dispatching any Stop POST, advances
 * each target under `control.lock` (`dispatched` before POST, real result after
 * POST), and returns both the summary failure and the settlement ref/record. */
export async function runLiveGatewayProjectStops(
  store: GatewayStore,
  gatewayEpoch: string,
  targets: readonly GatewayProject[],
  stateHome: string,
  observe: typeof serviceStatus = serviceStatus,
  responsive: Probe = ownerResponsive,
): Promise<{
  failure?: AssociatedStopFailure;
  settlementRef: { file: string; targetsSha256: string } | null;
  record: StopSettlementRecord | null;
}> {
  const identities = snapshotStopTargets(store, targets);
  if (identities.length === 0)
    return { failure: undefined, settlementRef: null, record: null };
  const initial = createInitialStopSettlement(gatewayEpoch, identities);
  const started = await waitForControlLock(store, () =>
    store.beginStopSettlement(initial),
  );
  let snapshot = started.snapshot;
  const driven = await driveSettlementTargets({
    store,
    gatewayEpoch,
    initialRecord: started.record,
    mode: "live-stop",
    stateHome,
    observe,
    responsive,
    advance: async (rec, idx, updater) => {
      try {
        const updated = await waitForControlLock(store, () =>
          store.updateLiveStopTarget(snapshot, rec.revision, idx, updater),
        );
        snapshot = updated.snapshot;
        return updated.record;
      } catch {
        return null;
      }
    },
  });
  const failure = summarizeStopSettlement(driven.record);
  return {
    failure,
    settlementRef: failure ? started.ref : null,
    record: driven.record,
  };
}

function applyTargetOutcome(
  current: StopTargetRecord,
  outcome: TargetSettlementOutcome,
): StopTargetRecord {
  if (outcome.kind === "settled") {
    return {
      ...current,
      request: outcome.request,
      settlement: "settled",
      settlementVia: outcome.via,
      block: null,
    };
  }
  if (outcome.kind === "awaiting-close") {
    return {
      ...current,
      request: "accepted",
      settlement: "awaiting-close",
      settlementVia: null,
      block: outcome.block,
    };
  }
  if (outcome.kind === "authority-lost") {
    return {
      ...current,
      request: current.request === "dispatched" ? "unknown" : current.request,
      settlement: "blocked",
      settlementVia: null,
      block: { target: "project", reason: "holder-changed", pid: null },
    };
  }
  return {
    ...current,
    request: outcome.request,
    settlement: "blocked",
    settlementVia: null,
    block: outcome.block,
  };
}

function refusedJoin(
  diagnosis: AssociatedStopFailure,
  options: { gatewayStopped?: boolean; epoch?: string | null } = {},
) {
  return {
    status:
      options.gatewayStopped || diagnosis.reason === "stop-unconfirmed"
        ? "unconfirmed"
        : "unavailable",
    ...(options.epoch ? { epoch: options.epoch } : {}),
    ...(options.gatewayStopped ? { gateway: "stopped" as const } : {}),
    diagnosis,
  };
}

function badAssociations(): StopOwnerResult {
  return { status: "unavailable", diagnosis: ASSOCIATIONS_UNREADABLE };
}

function statusOf(value: unknown): string {
  return value && typeof value === "object" && "status" in value
    ? String(value.status)
    : "unavailable";
}

/** Readonly diagnosis of associated projects (never mutates disk). */
async function diagnoseAssociatedProjects(
  store: GatewayStore,
  responsive: (target: ControlTarget) => Promise<boolean> = ownerResponsive,
): Promise<OwnerDiagnosis | undefined> {
  const assoc = inspectAssociatedProjects(store);
  if (!assoc.ok) return ASSOCIATIONS_UNREADABLE;
  const account = new ServiceCoordination(null, store.stateHome);
  for (const project of deduplicateAssociatedProjects(assoc.projects)) {
    const target = account.targetForRoot(project.path);
    const own = await inspectProjectAt(account, project.path, {
      expectedEpoch: project.epoch,
      responsive: () => responsive(target),
    });
    if (own.status === "blocked")
      return {
        target: "project",
        project: project.path,
        status: "blocked",
        reason: own.primary.reason,
        pid: own.primary.pid,
        ...(own.primary.host ? { host: own.primary.host } : {}),
      };
    if (own.status === "reclaimable")
      return {
        target: "project",
        project: project.path,
        status: "reclaimable",
        reason: own.cause,
        workers: own.workers,
      };
  }
  return undefined;
}

/** High-impact pre-clearance re-verification (Refinement 2): even for targets
 * already marked `settlement: "settled"`, verify that NO active lock/row,
 * residual delivery resource or surviving/corrupt worker remains for that
 * exact epoch before clearing `stopSettlement` from `gateway.json`. */
async function reverifyAllTargetsClean(
  account: ServiceCoordination,
  record: StopSettlementRecord,
  responsive: Probe,
): Promise<boolean> {
  for (const t of record.targets) {
    if (t.settlement !== "settled") return false;
    const target = account.targetForRoot(t.path);
    const inspected = await inspectProjectAt(account, t.path, {
      expectedEpoch: t.epoch,
      responsive: () => responsive(target),
    });
    if (inspected.status !== "clean") return false;
  }
  return true;
}

/** Settle remaining associated projects after a gateway epoch is already stopped,
 * driving the authoritative `stop-settlement-v1/<epoch>.json` under
 * `control.lock` and guarding every project recovery with `WorkbenchAuthority`.
 *
 * Enforces Decision 3 (legacy multi-project `stopFailure` without complete
 * target evidence refuses with `associations-unreadable`) and Refinement 2/5
 * (missing/corrupt settlement or conflicting `projects/<id>.json` refuses). */
export async function settleStoppedWorkbench(
  store: GatewayStore,
  epoch: string | null,
  responsive: Probe,
  ask: AskRecovery | undefined,
  options: {
    includeEpoch?: boolean;
    mode: SettlementMode;
    registryRequired?: boolean;
    /** Only used when settling a freshly recovered workbench that has no
     * `stopSettlement` yet (attaches an initial settlement from `associated`). */
    initialAssociated?: readonly GatewayProject[];
  },
): Promise<StopOwnerResult> {
  if (!epoch) return "unconfirmed";
  const epochOption = options.includeEpoch ? epoch : undefined;
  const account = new ServiceCoordination(null, store.stateHome);

  // 1. Read exact stopped gateway snapshot (must have no gateway.lock).
  if (store.files.read(store.path("gateway.lock"))) return "unconfirmed";
  let entry: ReturnType<GatewayStore["readWithSnapshot"]>;
  try {
    entry = store.readWithSnapshot();
  } catch {
    return badAssociations();
  }
  if (entry?.value.phase !== "stopped" || entry.value.epoch !== epoch)
    return "unconfirmed";

  // 2. Resolve authoritative settlement record (handling new format, crash
  //    points 2 & 9, and Decision 3 for legacy `stopFailure`).
  let gwSnapshot = entry.snapshot;
  let settlementRecord: StopSettlementRecord | null = null;
  let settlementSnapshot: FileSnapshot | null = null;
  let settlementFile: string | null = entry.value.stopSettlement?.file ?? null;

  if (entry.value.stopSettlement) {
    const read = readStopSettlementFile(
      store.files,
      store.directory,
      epoch,
      entry.value.stopSettlement,
    );
    if (read.kind !== "ok") return badAssociations();
    settlementRecord = read.record;
    settlementSnapshot = read.snapshot;
    // Cross-check existing `projects/` files: missing file is allowed when
    // `stopSettlement` is hash-verified (P0-3), but a corrupt `projects/` file,
    // damaged recovery receipt, or an entry whose epoch contradicts this same
    // stopped gateway's settlement fails closed!
    const assoc = inspectAssociatedProjects(store);
    if (!assoc.ok) return badAssociations();
    for (const proj of assoc.projects) {
      const match = settlementRecord.targets.find((t) => t.id === proj.id);
      if (match && proj.epoch !== null && proj.epoch !== match.epoch)
        return badAssociations();
    }
  } else {
    // Check for orphan settlement file for this epoch (Crash Points 2 & 9).
    const orphan = inspectOrphanSettlementFiles(
      store.files,
      store.directory,
      epoch,
    );
    if (orphan.status === "corrupt") return badAssociations();
    if (orphan.status === "unsettled") {
      // Attach the discovered unsettled file under control.lock (Crash Point 2).
      const attached = await waitForControlLock(store, () =>
        store.attachStoppedSettlement(epoch, gwSnapshot, orphan.record),
      );
      if (!attached) return "unconfirmed";
      gwSnapshot = attached.gatewaySnapshot;
      settlementRecord = attached.record;
      settlementSnapshot = attached.settlementSnapshot;
      settlementFile = attached.ref.file;
    } else if (entry.value.stopFailure) {
      // Legacy `stopFailure` WITHOUT `stopSettlement`:
      // Decision 3 (Scheme B): multi-project legacy summary CANNOT prove the
      // complete failed target set -> strict `associations-unreadable`!
      if ((entry.value.stopFailure.failedProjects ?? 1) > 1)
        return badAssociations();
      const assoc = inspectAssociatedProjects(store);
      if (!assoc.ok) return badAssociations();
      const targetProject = assoc.projects.find(
        (p) => p.path === entry.value.stopFailure?.project,
      );
      if (!targetProject || targetProject.epoch === null)
        return badAssociations();
      // Upgrade single-project proven legacy stopFailure into an explicit
      // settlement record preserving its original failure reason.
      const base = createInitialStopSettlement(
        epoch,
        snapshotStopTargets(store, [targetProject]),
      );
      const legacyFailure = entry.value.stopFailure;
      const upgraded: StopSettlementRecord = {
        ...base,
        targets: base.targets.map((t) => ({
          ...t,
          request:
            legacyFailure.reason === "stop-unconfirmed"
              ? "unknown"
              : "not-sent",
          settlement: "blocked",
          settlementVia: null,
          block: {
            target: legacyFailure.target,
            reason: legacyFailure.reason,
            pid: legacyFailure.pid,
            ...(legacyFailure.host ? { host: legacyFailure.host } : {}),
          },
        })),
      };
      const attached = await waitForControlLock(store, () =>
        store.attachStoppedSettlement(epoch, gwSnapshot, upgraded),
      );
      if (!attached) return "unconfirmed";
      gwSnapshot = attached.gatewaySnapshot;
      settlementRecord = attached.record;
      settlementSnapshot = attached.settlementSnapshot;
      settlementFile = attached.ref.file;
    } else if (
      options.initialAssociated &&
      options.initialAssociated.length > 0
    ) {
      const identities = snapshotStopTargets(store, options.initialAssociated);
      if (identities.length === 0)
        return epochOption
          ? { status: "stopped", epoch: epochOption }
          : "stopped";
      // Fast readonly check: if EVERY associated project is already cleanly
      // settled for its exact epoch (no active owner/locks/workers/delivery
      // and valid workspace path), avoid creating a redundant settlement file.
      let allClean = true;
      for (const item of identities) {
        try {
          if (
            existsSync(item.path) &&
            resolveWorkspace(item.path).root !== item.path
          ) {
            allClean = false;
            break;
          }
        } catch {
          allClean = false;
          break;
        }
        const t = account.targetForRoot(item.path);
        const disk = t.inspect();
        if (
          (disk.status === "unavailable" ||
            disk.status === "stopping" ||
            disk.status === "quarantined") &&
          "epoch" in disk &&
          disk.epoch === item.epoch
        ) {
          allClean = false;
          break;
        }
        const inspected = await inspectProjectAt(account, item.path, {
          expectedEpoch: item.epoch,
          responsive: () => responsive(t),
        });
        if (inspected.status !== "clean") {
          allClean = false;
          break;
        }
      }
      if (allClean)
        return epochOption
          ? { status: "stopped", epoch: epochOption }
          : "stopped";
      const created = createInitialStopSettlement(epoch, identities);
      const attached = await waitForControlLock(store, () =>
        store.attachStoppedSettlement(epoch, gwSnapshot, created),
      );
      if (!attached) return "unconfirmed";
      gwSnapshot = attached.gatewaySnapshot;
      settlementRecord = attached.record;
      settlementSnapshot = attached.settlementSnapshot;
      settlementFile = attached.ref.file;
    } else {
      // Cleanly stopped workbench with no pending targets; prune any already-settled orphan file (Crash Point 9).
      if (orphan.removableSettledFiles.length > 0) {
        try {
          await waitForControlLock(store, () => {
            const recheck = inspectOrphanSettlementFiles(
              store.files,
              store.directory,
              epoch,
            );
            if (recheck.status === "clean") {
              for (const f of recheck.removableSettledFiles)
                rmSync(f, { force: true });
            }
          });
        } catch {
          /* ignore busy prune on clean stop */
        }
      }
      return epochOption
        ? { status: "stopped", epoch: epochOption }
        : "stopped";
    }
  }

  if (!settlementRecord || !settlementSnapshot || !settlementFile)
    return "unconfirmed";

  // 3. Build WorkbenchAuthority guard covering gateway + settlement + every target's project file.
  const authority = WorkbenchAuthority.capture(
    store,
    entry,
    gwSnapshot,
    "stopped",
    null,
    settlementFile,
    settlementSnapshot,
    settlementRecord.targets,
  );

  // 4. Heal registry lock if required, strictly guarded by WorkbenchAuthority.
  const hasUnsettled = settlementRecord.targets.some(
    (t) => t.settlement !== "settled",
  );
  if (options.registryRequired || hasUnsettled) {
    const reg = await recoverRegistry(
      account,
      options.mode === "unattended" ? undefined : ask,
      authority,
    );
    if (reg.status === "blocked") {
      if (reg.reason === "holder-changed") return "unconfirmed";
      const firstUnsettled =
        settlementRecord.targets.find((t) => t.settlement !== "settled") ??
        settlementRecord.targets[0];
      const regFailure: AssociatedStopFailure = {
        target: "registry",
        project: firstUnsettled?.path ?? store.directory,
        status: "blocked",
        reason: reg.reason,
        pid: reg.pid,
        ...(reg.host ? { host: reg.host } : {}),
      };
      if (!authority.assertCurrent()) return "unconfirmed";
      return refusedJoin(regFailure, {
        gatewayStopped: true,
        epoch: epochOption,
      });
    }
  }

  // 5. Process each unsettled target sequentially via shared settlement driver.
  const driven = await driveSettlementTargets({
    store,
    gatewayEpoch: epoch,
    initialRecord: settlementRecord,
    mode: options.mode,
    stateHome: store.stateHome,
    ask,
    responsive,
    authority,
    advance: async (rec, idx, updater) => {
      const adv = await waitForControlLock(store, () =>
        store.advanceSettlementTarget(
          { phase: "stopped" },
          epoch,
          authority.gatewaySnapshot,
          authority.settlementSnapshot as FileSnapshot,
          rec.revision,
          idx,
          updater,
        ),
      );
      if (!adv) return null;
      authority.gatewaySnapshot = adv.gatewaySnapshot;
      authority.settlementSnapshot = adv.settlementSnapshot;
      return adv.record;
    },
  });

  // 6. Re-verify zero lingering residuals and clear under `control.lock`.
  const finalized = await finalizeWorkbenchSettlement({
    store,
    mode: { phase: "stopped" },
    epoch,
    authority,
    record: driven.record,
    authorityLost: driven.authorityLost,
    responsive,
    refuseOptions: { gatewayStopped: true, epoch: epochOption },
  });
  if (finalized) return finalized;
  return epochOption ? { status: "stopped", epoch: epochOption } : "stopped";
}

function transportToStopOwnerResult(
  reply: StopTransportResult,
  includeEpoch: boolean,
): StopOwnerResult {
  if (reply.status === "stopped")
    return includeEpoch ? { status: "stopped", epoch: reply.epoch } : "stopped";
  if (reply.status === "quarantined")
    return includeEpoch
      ? { status: "quarantined", epoch: reply.epoch }
      : "quarantined";
  if (reply.status === "gateway-stopped-partial")
    return {
      status: "unconfirmed",
      ...(includeEpoch ? { epoch: reply.epoch } : {}),
      gateway: "stopped",
      diagnosis: reply.diagnosis,
    };
  return includeEpoch && reply.epoch
    ? { status: "unconfirmed", epoch: reply.epoch }
    : "unconfirmed";
}

/** Verify (and if provably dead/local exact-identity, actually stop) any
 * leftover preview workers in `process-ledger-v1/<epoch>.json` for a stopped
 * workbench before reporting `"stopped"` or admitting service mutations (P0-A). */
async function ensureWorkbenchResidualsSettled(
  store: GatewayStore,
  epoch: string | null,
  responsive: Probe,
): Promise<OwnerDiagnosis | undefined> {
  if (!epoch) return undefined;
  const wb = await inspectWorkbench(store, {
    expectedEpoch: epoch,
    responsive: () => responsive(store),
  });
  if (wb.status === "clean") return undefined;
  if (wb.status === "reclaimable") {
    const healed = await healWorkbench(store, {
      expectedEpoch: epoch,
      responsive: () => responsive(store),
    });
    if (healed.status === "clean" || healed.status === "healed")
      return undefined;
    return diagnosisFromOutcome("workbench", healed);
  }
  if (wb.status === "blocked") return diagnosisFromOutcome("workbench", wb);
  return {
    target: "workbench",
    status: "blocked",
    reason: "holder-unknown",
    pid: null,
  };
}

/** A management command must not switch owners between observation and POST.
 * Unlike an obsolete project association, a changed service is not settled. */
async function stopObserved(
  c: ControlTarget,
  observed: unknown,
  expected: string | null,
  includeEpoch = false,
  continuation?: { responsive: Probe; ask?: AskRecovery },
): Promise<StopOwnerResult> {
  if (!hasEpoch(observed) || observed.epoch !== expected) return "unconfirmed";
  if (c instanceof GatewayStore && !inspectAssociatedProjects(c).ok)
    return badAssociations();
  const holder =
    process.platform === "win32" && c instanceof GatewayStore
      ? c.holderMark()
      : undefined;
  const reply = await stopService(c, undefined, observed.epoch);
  if (reply.status === "stopped" && holder) await waitForProcessExit(holder);
  if (reply.status === "stale") return "unconfirmed";

  // A live gateway has no interactive terminal. When it closed itself cleanly
  // except for associated project/registry blocks, check the authoritative
  // stop-settlement record and ONLY continue targets that have confirmable
  // blocks (never re-evaluating `stop-outcome-unknown` or `accepted-pending`!).
  if (
    c instanceof GatewayStore &&
    continuation?.ask &&
    reply.status === "gateway-stopped-partial"
  ) {
    const entry = c.readWithSnapshot();
    if (
      entry?.value.phase !== "stopped" ||
      entry.value.epoch !== observed.epoch ||
      !entry.value.stopSettlement
    )
      return transportToStopOwnerResult(reply, includeEpoch);
    const read = readStopSettlementFile(
      c.files,
      c.directory,
      observed.epoch,
      entry.value.stopSettlement,
    );
    if (read.kind !== "ok") return badAssociations();
    const hasConfirmable = read.record.targets.some(isSameCommandContinuable);
    if (!hasConfirmable) return transportToStopOwnerResult(reply, includeEpoch);
    return settleStoppedWorkbench(
      c,
      observed.epoch,
      continuation.responsive,
      continuation.ask,
      {
        includeEpoch,
        mode: "same-command-continuation",
        registryRequired: read.record.targets.some(
          (t) => t.block?.target === "registry",
        ),
      },
    );
  }
  if (c instanceof GatewayStore && reply.status === "stopped") {
    const wbDiag = await ensureWorkbenchResidualsSettled(
      c,
      observed.epoch,
      continuation?.responsive ?? ownerResponsive,
    );
    if (wbDiag) return { status: "unavailable", diagnosis: wbDiag };
  }
  return transportToStopOwnerResult(reply, includeEpoch);
}

async function stopLive(
  c: ControlTarget,
  expected: string | null,
  includeEpoch = false,
  continuation?: { responsive: Probe; ask?: AskRecovery },
): Promise<StopOwnerResult> {
  if (!expected) return "unconfirmed";
  const observed = await serviceStatus(c);
  if (
    !hasEpoch(observed) ||
    observed.epoch !== expected ||
    !("status" in observed)
  )
    return "unconfirmed";
  if (observed.status === "alive")
    return stopObserved(c, observed, expected, includeEpoch, continuation);
  if (observed.status === "stopped") {
    if (c instanceof GatewayStore) {
      const result = c.inspect();
      if (result.epoch !== expected || result.status !== "stopped")
        return "unconfirmed";
      if (result.diagnosis)
        return {
          status: "unconfirmed",
          ...(includeEpoch ? { epoch: expected } : {}),
          gateway: "stopped",
          diagnosis: result.diagnosis,
        };
    }
    return includeEpoch ? { status: "stopped", epoch: expected } : "stopped";
  }
  return observed.status === "quarantined" ? "quarantined" : "unconfirmed";
}

type Probe = (target: ControlTarget) => Promise<boolean>;

/** Snapshot before the network wait, then require both the authenticated
 * reply and the credentials used for Stop to name this same incarnation. */
async function observeForStop(
  target: ControlTarget,
  selectedEpoch?: string | null,
) {
  let epoch = selectedEpoch ?? null;
  try {
    if (selectedEpoch === undefined) epoch = target.inspect().epoch ?? null;
    const observed = await serviceStatus(target);
    if (hasEpoch(observed) && observed.epoch !== epoch)
      return { status: "unconfirmed", epoch, observed };
    return { status: statusOf(observed), epoch, observed };
  } catch {
    return { status: "unavailable", epoch, observed: undefined };
  }
}

export async function settleWorkbench(
  store: GatewayStore,
  responsive: Probe,
  ask?: AskRecovery,
  sample?: Awaited<ReturnType<typeof observeForStop>>,
  includeEpoch = false,
  mode: SettlementMode = "subsequent-explicit",
): Promise<StopOwnerResult> {
  const { status, epoch, observed } = sample ?? (await observeForStop(store));
  if (status === "absent" && epoch) return "unconfirmed";
  if (status === "alive")
    return stopObserved(store, observed, epoch, includeEpoch, {
      responsive,
      ask,
    });
  if (
    status === "unconfirmed" ||
    ((status === "stopping" || status === "quarantined") && hasEpoch(observed))
  )
    return status;

  const probe = () => responsive(store);
  const expectedEpoch = epoch ?? undefined;
  const associated = inspectAssociatedProjects(store);
  if (!associated.ok) return badAssociations();

  // Already stopped workbench: settle any pending stopSettlement / stopFailure,
  // or any exact-epoch associated projects still active after an uncoordinated release,
  // AND verify/clean any leftover preview workers for this stopped epoch (P0-A).
  if (status === "stopped") {
    const settled = await settleStoppedWorkbench(
      store,
      epoch,
      responsive,
      ask,
      {
        includeEpoch,
        mode,
        initialAssociated: associated.projects,
      },
    );
    const isStopped =
      settled === "stopped" ||
      (typeof settled !== "string" && settled.status === "stopped");
    if (isStopped) {
      const wbDiag = await ensureWorkbenchResidualsSettled(
        store,
        epoch,
        responsive,
      );
      if (wbDiag) return { status: "unavailable", diagnosis: wbDiag };
    }
    return settled;
  }

  // Crashed / blocked / absent workbench: inspect first.
  const inspected = await inspectWorkbench(store, {
    responsive: probe,
    expectedEpoch,
  });
  if (inspected.status === "live")
    return stopLive(store, epoch, includeEpoch, { responsive, ask });
  if (status === "absent" && inspected.status === "clean") return "stopped";

  if (inspected.status === "blocked") {
    const grants =
      mode !== "unattended"
        ? await collectScopedGrants(inspected, "the workbench", ask)
        : null;
    if (!grants) {
      return {
        status: "unavailable",
        diagnosis: diagnosisFromOutcome("workbench", inspected),
      };
    }
    const currentAssoc = inspectAssociatedProjects(store);
    if (
      !currentAssoc.ok ||
      JSON.stringify(currentAssoc.projects) !==
        JSON.stringify(associated.projects)
    )
      return badAssociations();
    const outcome = await healWorkbench(store, {
      responsive: probe,
      expectedEpoch,
      grants,
      expectedSnapshotDigest: inspected.snapshotDigest,
    });
    if (outcome.status === "live")
      return stopLive(store, epoch, includeEpoch, { responsive, ask });
    if (outcome.status === "blocked")
      return {
        status: "unavailable",
        diagnosis: diagnosisFromOutcome("workbench", outcome),
      };
    const after = store.inspect();
    if (after.status === "absent") return "stopped";
    if (after.status !== "stopped" || after.epoch !== epoch)
      return "unconfirmed";
    return settleStoppedWorkbench(store, epoch, responsive, ask, {
      includeEpoch,
      mode,
      initialAssociated: associated.projects,
    });
  }

  // Crashed (`reclaimable`) workbench: bind a crashed-workbench authority guard
  // so concurrent replacement during associated-project prompts aborts BEFORE
  // mutating any project locks (P0-2 crashed path!).
  let crashedEntry: ReturnType<GatewayStore["readWithSnapshot"]>;
  try {
    crashedEntry = store.readWithSnapshot();
  } catch {
    crashedEntry = undefined;
  }
  const crashedLock = store.files.read(store.path("gateway.lock"));
  const crashedEpoch = crashedEntry?.value.epoch ?? epoch;
  const orphanSettle = crashedEpoch
    ? inspectOrphanSettlementFiles(store.files, store.directory, crashedEpoch)
    : ({ status: "clean", removableSettledFiles: [] } as const);
  if (orphanSettle.status === "corrupt") return badAssociations();

  // If the crashed gateway already published a `stopSettlement` pointer in
  // gateway.json (Crash Points 3-7 during live stop), heal the dead gateway
  // registration to stopped FIRST while preserving the settlement record, then
  // resume exact per-project settlement!
  if (crashedEntry && crashedEpoch && crashedEntry.value.stopSettlement) {
    const healedGw = await healWorkbench(store, {
      responsive: probe,
      expectedEpoch: crashedEpoch,
    });
    if (healedGw.status === "live")
      return stopLive(store, crashedEpoch, includeEpoch, { responsive, ask });
    if (healedGw.status === "blocked")
      return {
        status: "unavailable",
        diagnosis: diagnosisFromOutcome("workbench", healedGw),
      };
    return settleStoppedWorkbench(store, crashedEpoch, responsive, ask, {
      includeEpoch,
      mode,
    });
  }

  // Crashed gateway with associated projects (or an existing crashed-epoch
  // settlement file from an earlier interrupted attempt): persist and drive
  // `stop-settlement-v1/<crashedEpoch>.json` under `control.lock` guarded by
  // `crashedAuthority` BEFORE healing `gateway.lock`, so even crashed-workbench
  // recovery preserves `beforeDispatch` (`dispatched`/`unknown`), partial
  // progress, and zero-resend protection across retries!
  if (
    crashedEntry &&
    crashedEpoch &&
    (associated.projects.length > 0 || orphanSettle.status === "unsettled")
  ) {
    const crashedLockId = fileIdentity(store.path("gateway.lock"), crashedLock);
    const identities =
      orphanSettle.status === "unsettled"
        ? []
        : snapshotStopTargets(store, associated.projects);
    const seedRecord =
      orphanSettle.status === "unsettled"
        ? orphanSettle.record
        : identities.length > 0
          ? createInitialStopSettlement(crashedEpoch, identities)
          : null;
    if (seedRecord) {
      const crashedMode = {
        phase: "crashed" as const,
        lockIdentity: crashedLockId,
      };
      const ensured = await waitForControlLock(store, () =>
        store.ensureSettlement(
          crashedMode,
          crashedEpoch,
          crashedEntry.snapshot,
          seedRecord,
        ),
      );
      if (!ensured) return "unconfirmed";
      const crashedAuthority = WorkbenchAuthority.capture(
        store,
        crashedEntry,
        crashedEntry.snapshot,
        "crashed",
        crashedLockId,
        ensured.ref.file,
        ensured.settlementSnapshot,
        ensured.record.targets,
      );
      const account = await healAccount(
        new ServiceCoordination(null, store.stateHome),
        mode === "unattended" ? undefined : ask,
        crashedAuthority,
      );
      if (account.registry.status === "blocked")
        return {
          status: "unavailable",
          diagnosis: diagnosisFromOutcome("registry", account.registry),
        };
      if (!crashedAuthority.assertCurrent()) return "unconfirmed";

      const driven = await driveSettlementTargets({
        store,
        gatewayEpoch: crashedEpoch,
        initialRecord: ensured.record,
        mode,
        stateHome: store.stateHome,
        ask,
        responsive,
        authority: crashedAuthority,
        advance: async (rec, idx, updater) => {
          const adv = await waitForControlLock(store, () =>
            store.advanceSettlementTarget(
              crashedMode,
              crashedEpoch,
              crashedAuthority.gatewaySnapshot,
              crashedAuthority.settlementSnapshot as FileSnapshot,
              rec.revision,
              idx,
              updater,
            ),
          );
          if (!adv) return null;
          crashedAuthority.settlementSnapshot = adv.settlementSnapshot;
          return adv.record;
        },
      });
      const finalized = await finalizeWorkbenchSettlement({
        store,
        mode: crashedMode,
        epoch: crashedEpoch,
        authority: crashedAuthority,
        record: driven.record,
        authorityLost: driven.authorityLost,
        responsive,
      });
      if (finalized) return finalized;
    }
  } else {
    const account = await healAccount(
      new ServiceCoordination(null, store.stateHome),
      mode === "unattended" ? undefined : ask,
    );
    if (account.registry.status === "blocked")
      return {
        status: "unavailable",
        diagnosis: diagnosisFromOutcome("registry", account.registry),
      };
  }

  const own = await healWorkbench(store, {
    responsive: probe,
    expectedEpoch,
  });
  if (own.status === "live")
    return stopLive(store, epoch, includeEpoch, { responsive, ask });
  if (own.status === "healed" || own.status === "clean")
    return includeEpoch && epoch ? { status: "stopped", epoch } : "stopped";
  return {
    status: "unavailable",
    diagnosis: diagnosisFromOutcome("workbench", own),
  };
}

export const ambiguousWorkspace = {
  target: "project",
  status: "blocked",
  reason: "workspace-ambiguous",
  pid: null,
} as const;
const lockedRegistry = {
  target: "registry",
  status: "blocked",
  reason: "registry-locked",
  pid: null,
} as const;

/** Settle a single project (used by direct CLI `cadence stop --workspace` and
 * service managers). Checks `findPendingProjectStop` before sending a live
 * Stop POST so direct CLI cannot bypass an unresolved workbench Stop's
 * unknown-outcome or accepted-pending guard (Decision 2). */
async function settleProject(
  project: ResolvedProjectControl,
  config: string | undefined,
  responsive: Probe,
  ask?: AskRecovery,
  sample?: Awaited<ReturnType<typeof observeForStop>>,
  includeEpoch = false,
): Promise<StopOwnerResult> {
  if (project.kind === "ambiguous")
    return { status: "unavailable", diagnosis: ambiguousWorkspace };
  const { account, root } = project;
  if (project.kind === "absent") return "stopped";
  const { target } = project;
  const { status, observed, epoch } =
    sample ?? (await observeForStop(target, project.epoch));

  const bound = () => {
    if (!config) return true;
    const host = readHostConfigAt(account, root);
    return host?.tokenSource === "config" && host.tokenFile === resolve(config);
  };

  const stopBound = async (): Promise<StopOwnerResult> => {
    if (!bound())
      return { status: "unavailable", diagnosis: ambiguousWorkspace };
    const liveEpoch = hasEpoch(observed) ? observed.epoch : epoch;
    const verifyResidualsAfterStop = async (
      settledEpoch: string | null,
    ): Promise<StopOwnerResult> => {
      if (!settledEpoch)
        return includeEpoch ? { status: "stopped", epoch: null } : "stopped";
      const res = await ensureEpochResidualsSettled(
        account,
        root,
        settledEpoch,
        {
          ask,
          responsive,
          allowInteractive: !!ask,
        },
      );
      if (!res.ok) {
        if (res.authorityLost) return "unconfirmed";
        return {
          status: "unavailable",
          diagnosis: blockToFailure(root, res.block),
        };
      }
      return includeEpoch
        ? { status: "stopped", epoch: settledEpoch }
        : "stopped";
    };
    if (liveEpoch) {
      const pending = await checkPendingProjectStop(
        account,
        target,
        root,
        liveEpoch,
        {
          allowInteractive: !!ask,
          ask,
          prompt: `A previous Stop reply for project ${root} was not received, and this Cadence instance is still running.\nSend a new Stop request to stop it now?`,
        },
      );
      if (pending.kind === "unreadable") return badAssociations();
      if (pending.kind === "accepted-stopped")
        return verifyResidualsAfterStop(liveEpoch);
      if (pending.kind === "accepted-quarantined") return "quarantined";
      if (pending.kind === "unconfirmed") {
        return {
          status: "unconfirmed",
          ...(includeEpoch ? { epoch: liveEpoch } : {}),
          diagnosis: unconfirmed(root),
        };
      }
    }
    const stopped =
      status === "alive"
        ? await stopObserved(target, observed, epoch, includeEpoch)
        : await stopLive(target, epoch, includeEpoch);
    if (stopped === "stopped") return verifyResidualsAfterStop(liveEpoch);
    if (typeof stopped !== "string" && stopped.status === "stopped")
      return verifyResidualsAfterStop(stopped.epoch ?? liveEpoch);
    return stopped;
  };

  if (
    (status === "absent" || status === "stopped") &&
    !project.hasDeliveryResources
  ) {
    // Still verify no conflict or leftover workers for the stopped epoch.
    const inspected = await inspectProjectAt(account, root, {
      ...(epoch ? { expectedEpoch: epoch } : {}),
      responsive: () => responsive(target),
    });
    if (inspected.status === "clean")
      return status === "absent" && epoch ? "unconfirmed" : "stopped";
    if (inspected.status === "blocked")
      return {
        status: "unavailable",
        diagnosis: diagnosisFromOutcome("project", inspected),
      };
  }
  if (status === "alive") return stopBound();
  if (
    status === "unconfirmed" ||
    ((status === "stopping" || status === "quarantined") && hasEpoch(observed))
  )
    return status;

  try {
    const outcome = await waitForRegistry(account, async () => {
      const healed = await healAccount(account, ask);
      if (healed.registry.status === "blocked")
        return { source: "registry" as const, own: healed.registry };
      if (healed.registry.status === "live" || account.registryLockDiagnostic())
        throw new ContractError("registry-locked");
      const own: HealExecutionOutcome = await recoverTarget(
        root,
        () =>
          inspectProjectAt(account, root, {
            responsive: () => responsive(target),
            ...(epoch ? { expectedEpoch: epoch } : {}),
          }),
        (o) =>
          healProjectAt(account, root, {
            ...o,
            responsive: () => responsive(target),
            ...(epoch ? { expectedEpoch: epoch } : {}),
          }),
        ask && bound() ? ask : undefined,
      );
      return { source: "project" as const, own };
    });
    if (outcome.own.status === "live") return stopBound();
    if (outcome.own.status === "clean" || outcome.own.status === "healed")
      return includeEpoch && epoch ? { status: "stopped", epoch } : "stopped";
    return {
      status: "unavailable",
      diagnosis: diagnosisFromOutcome(outcome.source, outcome.own),
    };
  } catch (error) {
    if (error instanceof ContractError && error.code === "registry-locked")
      return { status: "unavailable", diagnosis: lockedRegistry };
    throw error;
  }
}

/** A blocked shared lock can hide a perfectly healthy project owner. Clear
 * only that lock before selecting the Stop epoch, never retry the Stop POST. */
async function prepareStop(stateHome: string | undefined, ask?: AskRecovery) {
  const account = new ServiceCoordination(null, stateHome);
  if (!account.registryLockDiagnostic()) return;
  const lock = await recoverRegistry(account, ask);
  if (lock.status === "live") return lockedRegistry;
  if (lock.status === "blocked")
    return {
      target: "registry" as const,
      status: "blocked" as const,
      reason: lock.reason,
      pid: lock.pid,
      ...(lock.host ? { host: lock.host } : {}),
    };
}

function formatTerminalStopReply(
  reply: StopOwnerResult,
  label: string,
  extra: Record<string, unknown> = {},
  diagnosisOptions: DiagnosisOptions = {},
) {
  if (typeof reply === "string")
    return {
      status: reply === "stopping" ? "unconfirmed" : reply,
      ...extra,
    };
  if (reply.diagnosis)
    process.stderr.write(
      (reply.gateway === "stopped"
        ? "Cadence workbench stopped; associated project Stop was not confirmed.\n"
        : "") + describeDiagnosis(reply.diagnosis, label, diagnosisOptions),
    );
  return { ...reply, ...extra };
}

/** Prepare a workbench before starting a new owner: heals dead locks/registry
 * AND settles any unresolved `stopSettlement`/`stopFailure` from the previous
 * stopped epoch so `GatewayStore.acquire()` never drops unsettled failures. */
export async function prepareWorkbenchForStart(
  store: GatewayStore,
  ask?: AskRecovery,
  mode: "launch" | "managed" = "launch",
  probe: Probe = ownerResponsive,
): Promise<OwnerDiagnosis | undefined> {
  // Never treat a non-TTY `terminalConfirmation` function reference as an
  // interactive user operation (P1-D): unattended/non-TTY startups stay `"unattended"`.
  const effectiveAsk =
    mode === "managed" ? undefined : resolveEffectiveAsk(ask);
  const canPrompt = !!effectiveAsk;
  const diag = await prepareOwner(store, effectiveAsk, mode, probe);
  if (diag) return diag;
  try {
    const inspected = store.inspect();
    if (inspected.status === "stopped" && inspected.diagnosis) {
      const settled = await settleStoppedWorkbench(
        store,
        inspected.epoch ?? null,
        probe,
        effectiveAsk,
        { mode: canPrompt ? "subsequent-explicit" : "unattended" },
      );
      if (settled === "stopped") return undefined;
      if (typeof settled !== "string" && settled.diagnosis)
        return settled.diagnosis;
      return inspected.diagnosis;
    }
  } catch {
    return ASSOCIATIONS_UNREADABLE;
  }
  return undefined;
}

/** Direct workbench Stop preserves its authenticated acknowledgement (including
 * epoch). An absent owner is not an acknowledgement, and a failed POST is never retried. */
export async function stopFromTerminal(
  target: GatewayStore,
  ask?: AskRecovery,
  diagnosisOptions: DiagnosisOptions = {},
) {
  const effectiveAsk = resolveEffectiveAsk(ask);
  const diagnosis = await prepareStop(target.stateHome, effectiveAsk);
  if (diagnosis) {
    process.stderr.write(
      describeDiagnosis(diagnosis, "the shared project registry"),
    );
    return { status: "unavailable", diagnosis };
  }
  const sample = await observeForStop(target);
  const { status } = sample;
  if (status === "absent") return { status: "unconfirmed" };
  if (status === "stopped") {
    const hasDiag = !!target.inspect().diagnosis;
    const wb = hasDiag
      ? null
      : await inspectWorkbench(target, {
          responsive: () => ownerResponsive(target),
        });
    if (!hasDiag && wb?.status === "clean") return { status: "unconfirmed" };
  }
  const reply = await settleWorkbench(
    target,
    ownerResponsive,
    effectiveAsk,
    sample,
    true,
    "subsequent-explicit",
  );
  return formatTerminalStopReply(reply, "the workbench", {}, diagnosisOptions);
}

/** Unified direct CLI project Stop for both existing and moved/deleted directories.
 * Never creates a missing directory or guesses across unrelated ancestor checkouts. */
export async function stopProjectFromTerminal(
  workspace: string,
  stateHome: string | undefined,
  ask?: AskRecovery,
  diagnosisOptions: DiagnosisOptions = {},
  responsive: Probe = ownerResponsive,
) {
  const effectiveAsk = resolveEffectiveAsk(ask);
  const missing = !existsSync(workspace);
  const diagnosis = await prepareStop(stateHome, effectiveAsk);
  if (diagnosis) {
    if (missing) process.stderr.write(missingWorkspaceNote(workspace));
    process.stderr.write(
      describeDiagnosis(diagnosis, "the shared project registry"),
    );
    return {
      status: "unavailable",
      ...(missing ? { workspaceMissing: true } : {}),
      diagnosis,
    };
  }
  const resolved = resolveProjectControl(workspace, undefined, stateHome);
  if (resolved.kind === "ambiguous") {
    if (missing) process.stderr.write(missingWorkspaceNote(workspace));
    process.stderr.write(describeDiagnosis(ambiguousWorkspace, workspace));
    return {
      status: "unavailable",
      ...(missing ? { workspaceMissing: true } : {}),
      diagnosis: ambiguousWorkspace,
    };
  }
  if (resolved.kind === "absent") {
    if (missing) process.stderr.write(missingWorkspaceNote(workspace));
    return {
      status: "unconfirmed",
      ...(missing ? { workspaceMissing: true } : {}),
    };
  }
  const sample = await observeForStop(resolved.target, resolved.epoch);
  if (
    (sample.status === "absent" || sample.status === "stopped") &&
    !resolved.hasDeliveryResources
  ) {
    const inspected = await inspectProjectAt(resolved.account, resolved.root, {
      ...(sample.epoch ? { expectedEpoch: sample.epoch } : {}),
      responsive: () => responsive(resolved.target),
    });
    if (inspected.status === "clean") {
      if (missing) process.stderr.write(missingWorkspaceNote(workspace));
      return {
        status: "unconfirmed",
        ...(missing ? { workspaceMissing: true } : {}),
      };
    }
  }
  if (missing) process.stderr.write(missingWorkspaceNote(workspace));
  const reply = await settleProject(
    resolved,
    undefined,
    responsive,
    effectiveAsk,
    sample,
    true,
  );
  return formatTerminalStopReply(
    reply,
    resolved.root,
    missing ? { workspace: resolved.root, workspaceMissing: true } : {},
    diagnosisOptions,
  );
}

function unsettledAutostart(
  workspace: string | null,
  reply: StopOwnerResult,
): AutostartResult | undefined {
  const st = typeof reply === "string" ? reply : reply.status;
  if (st === "stopped") return undefined;
  return {
    status: st === "quarantined" || st === "unavailable" ? st : "unconfirmed",
    workspace,
    ...(typeof reply !== "string" && reply.diagnosis
      ? { diagnosis: reply.diagnosis }
      : {}),
    ...(typeof reply !== "string" && reply.gateway
      ? { gateway: reply.gateway }
      : {}),
  };
}

function detachedLiveRefusal(
  workspace: string | null,
  enforceDetachedBoundary: boolean,
): AutostartResult {
  return {
    status: enforceDetachedBoundary ? "project-running" : "unavailable",
    workspace,
  };
}

/** Readonly feasibility check for a target workspace when switching service
 * targets on `server install`: fails BEFORE stopping the currently healthy
 * previous service if the new target already has an independent live owner,
 * an unresolved state conflict, or an unconfirmed stop failure. */
async function preflightInactiveTarget(
  workspace: string | null,
  serverConfig: string,
  stateHome: string | undefined,
  responsive: Probe,
  enforceDetachedBoundary: boolean,
): Promise<AutostartResult | undefined> {
  if (workspace === null) {
    const store = new GatewayStore(serverConfig, stateHome);
    let inspected: ReturnType<GatewayStore["inspect"]>;
    try {
      inspected = store.inspect();
    } catch {
      return {
        status: "unavailable",
        workspace: null,
        diagnosis: ASSOCIATIONS_UNREADABLE,
      };
    }
    if (inspected.status === "stopped" && inspected.diagnosis)
      return {
        status: "unconfirmed",
        workspace: null,
        gateway: "stopped",
        diagnosis: inspected.diagnosis,
      };
    const wb = await inspectWorkbench(store, {
      responsive: () => responsive(store),
    });
    if (wb.status === "blocked" && wb.primary.action === null)
      return {
        status: "unavailable",
        workspace: null,
        diagnosis: diagnosisFromOutcome("workbench", wb),
      };
    if (wb.status === "live") {
      const status = statusOf(
        await serviceStatus(store).catch(() => ({ status: "unavailable" })),
      );
      if (status === "alive")
        return enforceDetachedBoundary
          ? { status: "project-running", workspace: null }
          : undefined;
      if (status === "stopping" || status === "quarantined")
        return { status: "unavailable", workspace: null };
    }
    return undefined;
  }
  const resolved = resolveProjectControl(workspace, serverConfig, stateHome, {
    includeStopped: true,
  });
  if (resolved.kind === "ambiguous")
    return { status: "unavailable", workspace, diagnosis: ambiguousWorkspace };
  if (resolved.kind === "absent") return undefined;
  const status = statusOf(
    await serviceStatus(resolved.target).catch(() => ({
      status: "unavailable",
    })),
  );
  if (status === "alive")
    return enforceDetachedBoundary
      ? { status: "project-running", workspace }
      : undefined;
  if (status === "stopping" || status === "quarantined")
    return { status: "unavailable", workspace };
  const proj = await inspectProjectAt(resolved.account, resolved.root, {
    responsive: () => responsive(resolved.target),
  });
  if (proj.status === "blocked" && proj.primary.action === null)
    return {
      status: "unavailable",
      workspace,
      diagnosis: diagnosisFromOutcome("project", proj),
    };
  return undefined;
}

/** Settle a target whose platform service manager is `inactive` / `failed`
 * (or absent on first install):
 *  - NEVER sends Stop POST to an independent live detached owner;
 *  - NEVER offers to signal an unresponsive detached owner;
 *  - DOES settle an already-stopped workbench's pending exact-epoch
 *    `stopSettlement` / `stopFailure` and any provably dead leftover locks/workers;
 *  - REFUSES whenever anything remains unsettled. */
async function settleInactiveTarget(
  workspace: string | null,
  serverConfig: string,
  stateHome: string | undefined,
  responsive: Probe,
  ask: AskRecovery | undefined,
  enforceDetachedBoundary: boolean,
): Promise<AutostartResult | undefined> {
  const regDiag = await prepareStop(stateHome, ask);
  if (regDiag) return { status: "unavailable", workspace, diagnosis: regDiag };

  if (workspace === null) {
    const store = new GatewayStore(serverConfig, stateHome);
    let inspected: ReturnType<GatewayStore["inspect"]>;
    try {
      inspected = store.inspect();
    } catch {
      return {
        status: "unavailable",
        workspace: null,
        diagnosis: ASSOCIATIONS_UNREADABLE,
      };
    }
    if (inspected.status === "stopped") {
      if (inspected.diagnosis) {
        const unsettled = unsettledAutostart(
          null,
          await settleStoppedWorkbench(
            store,
            inspected.epoch ?? null,
            responsive,
            ask,
            { mode: "subsequent-explicit" },
          ),
        );
        if (unsettled) return unsettled;
      }
      const wbDiag = await ensureWorkbenchResidualsSettled(
        store,
        inspected.epoch ?? null,
        responsive,
      );
      if (wbDiag)
        return { status: "unavailable", workspace: null, diagnosis: wbDiag };
      return undefined;
    }
    if (inspected.status === "quarantined")
      return { status: "quarantined", workspace: null };
    const wb = await inspectWorkbench(store, {
      responsive: () => responsive(store),
    });
    if (wb.status === "clean") return undefined;
    if (wb.status === "live") {
      const status = statusOf(
        await serviceStatus(store).catch(() => ({ status: "unavailable" })),
      );
      if (status === "quarantined")
        return { status: "quarantined", workspace: null };
      if (status === "stopping")
        return { status: "unavailable", workspace: null };
      return detachedLiveRefusal(null, enforceDetachedBoundary);
    }
    if (wb.status === "blocked") {
      const grants = await collectScopedGrants(wb, "the workbench", ask, {
        allowStop: false,
      });
      if (!grants)
        return {
          status: "unavailable",
          workspace: null,
          diagnosis: diagnosisFromOutcome("workbench", wb),
        };
      const healed = await healWorkbench(store, {
        responsive: () => responsive(store),
        grants,
        expectedSnapshotDigest: wb.snapshotDigest,
      });
      if (healed.status === "blocked")
        return {
          status: "unavailable",
          workspace: null,
          diagnosis: diagnosisFromOutcome("workbench", healed),
        };
      if (healed.status === "live")
        return detachedLiveRefusal(null, enforceDetachedBoundary);
      const assoc = inspectAssociatedProjects(store);
      if (!assoc.ok)
        return {
          status: "unavailable",
          workspace: null,
          diagnosis: ASSOCIATIONS_UNREADABLE,
        };
      const after = store.inspect();
      if (after.status === "stopped" && after.epoch) {
        return unsettledAutostart(
          null,
          await settleStoppedWorkbench(store, after.epoch, responsive, ask, {
            mode: "subsequent-explicit",
            initialAssociated: assoc.projects,
          }),
        );
      }
      return undefined;
    }
    return unsettledAutostart(
      null,
      await settleWorkbench(
        store,
        responsive,
        ask,
        undefined,
        false,
        "subsequent-explicit",
      ),
    );
  }

  // Project target behind an inactive unit.
  const resolved = resolveProjectControl(workspace, serverConfig, stateHome, {
    includeStopped: true,
  });
  if (resolved.kind === "ambiguous")
    return { status: "unavailable", workspace, diagnosis: ambiguousWorkspace };
  if (resolved.kind === "absent") return undefined;
  const status = statusOf(
    await serviceStatus(resolved.target).catch(() => ({
      status: "unavailable",
    })),
  );
  if (status === "alive")
    return detachedLiveRefusal(workspace, enforceDetachedBoundary);
  if (status === "stopping" || status === "quarantined")
    return {
      status: status === "quarantined" ? "quarantined" : "unavailable",
      workspace,
    };
  const outcome = await recoverTarget(
    resolved.root,
    () =>
      inspectProjectAt(resolved.account, resolved.root, {
        responsive: () => responsive(resolved.target),
      }),
    (o) =>
      healProjectAt(resolved.account, resolved.root, {
        ...o,
        responsive: () => responsive(resolved.target),
      }),
    ask,
    { allowStop: false },
  );
  if (outcome.status === "clean" || outcome.status === "healed")
    return undefined;
  if (outcome.status === "live")
    return detachedLiveRefusal(workspace, enforceDetachedBoundary);
  return {
    status: "unavailable",
    workspace,
    diagnosis: diagnosisFromOutcome("project", outcome),
  };
}

/** Unified service mutation admission gate shared by ALL platform managers
 * (Linux user, Linux system, macOS LaunchAgent, Windows login Run) as well as
 * upgrade/rollback. Decouples platform unit active state from Cadence
 * lifecycle settlement while enforcing target-first feasibility checks and
 * detached-owner boundaries. */
async function admitServiceMutationWithControl(
  control: OwnerControl,
  req: ServiceMutationRequest,
  stateHome: string | undefined,
  responsive: Probe,
  ask: AskRecovery | undefined,
): Promise<AutostartResult | undefined> {
  const switching =
    (req.action === "install" || req.action === "restart") &&
    req.previousWorkspace !== undefined &&
    req.targetWorkspace !== undefined &&
    req.targetWorkspace !== req.previousWorkspace;
  const enforceDetached = req.enforceDetachedBoundary ?? false;

  // 1. Target-first readonly feasibility check when switching targets on install:
  //    never stop a currently healthy old service if the requested new target
  //    already has an independent live owner or unrecoverable conflict.
  if (switching && !req.masked && req.targetWorkspace !== undefined) {
    const preflight = await preflightInactiveTarget(
      req.targetWorkspace,
      req.serverConfig,
      stateHome,
      responsive,
      enforceDetached,
    );
    if (preflight) return preflight;
    if (enforceDetached) {
      const targetStatus = await control.ownerStatus(
        req.targetWorkspace,
        req.serverConfig,
      );
      if (targetStatus === "alive")
        return { status: "project-running", workspace: req.targetWorkspace };
      if (targetStatus !== "absent" && targetStatus !== "stopped")
        return { status: "unavailable", workspace: req.targetWorkspace };
    }
  }

  // 2. Settle previous target (when a generated definition already exists).
  if (req.previousWorkspace !== undefined) {
    if (req.managerActive === true || req.managerActive === "unmanaged") {
      if (req.managerActive === true && enforceDetached) {
        const oldStatus = await control.ownerStatus(
          req.previousWorkspace,
          req.serverConfig,
        );
        if (oldStatus === "absent")
          return { status: "unavailable", workspace: req.previousWorkspace };
      }
      const unsettled = unsettledAutostart(
        req.previousWorkspace,
        await control.stopOwner(req.previousWorkspace, req.serverConfig),
      );
      if (unsettled) return unsettled;
    } else {
      // Inactive/failed manager: check detached boundary first, then settle any
      // pending exact-epoch workbench stopSettlement or dead leftover state.
      if (enforceDetached) {
        const oldStatus = await control.ownerStatus(
          req.previousWorkspace,
          req.serverConfig,
        );
        if (oldStatus !== "absent" && oldStatus !== "stopped") {
          return {
            status: oldStatus === "alive" ? "project-running" : "unavailable",
            workspace: req.previousWorkspace,
          };
        }
      }
      const unsettled = await settleInactiveTarget(
        req.previousWorkspace,
        req.serverConfig,
        stateHome,
        responsive,
        ask,
        enforceDetached,
      );
      if (unsettled) return unsettled;
    }
  }

  // 3. Prepare new target on install/restart (also covers first install when
  //    previousWorkspace === undefined, including settling any CLI-stopped
  //    workbench's pending stopSettlement before starting!).
  if (
    (req.action === "install" || req.action === "restart") &&
    !req.masked &&
    req.targetWorkspace !== undefined &&
    (req.previousWorkspace === undefined ||
      req.targetWorkspace !== req.previousWorkspace ||
      req.managerActive === false)
  ) {
    const targetBlocked = await settleInactiveTarget(
      req.targetWorkspace,
      req.serverConfig,
      stateHome,
      responsive,
      ask,
      enforceDetached,
    );
    if (targetBlocked) return targetBlocked;
  }

  return undefined;
}

/** Orderly owner control for service managers and pre-stop settlement on Linux.
 * Provably dead leftover state is recovered automatically; live or blocked
 * holders stay fenced and surface their exact diagnosis. */
export function createOwnerControl(
  stateHome?: string,
  options: {
    responsive?: (target: ControlTarget) => Promise<boolean>;
    ask?: AskRecovery;
  } = {},
): OwnerControl {
  const responsive = options.responsive ?? ownerResponsive;
  const control: OwnerControl = {
    async prepareStart(workspace, config) {
      if (workspace === null) {
        return prepareWorkbenchForStart(
          new GatewayStore(config, stateHome),
          options.ask,
          "managed",
          responsive,
        );
      }
      return prepareOwner(
        new ServiceCoordination(workspace, stateHome),
        options.ask,
        "managed",
        responsive,
      );
    },
    async admitServiceMutation(req, activeControl) {
      return admitServiceMutationWithControl(
        activeControl ?? control,
        req,
        stateHome,
        responsive,
        options.ask,
      );
    },
    async ownerStatus(workspace, config) {
      try {
        if (workspace === null)
          return statusOf(
            await serviceStatus(
              new GatewayStore(
                config ?? workbenchConfigPath(homedir()),
                stateHome,
              ),
            ),
          );
        const resolved = resolveProjectControl(workspace, config, stateHome, {
          includeStopped: true,
        });
        if (resolved.kind !== "resolved")
          return resolved.kind === "absent" ? "absent" : "unavailable";
        return statusOf(await serviceStatus(resolved.target));
      } catch {
        return "unavailable";
      }
    },
    async diagnoseOwner(workspace, config) {
      try {
        const account = new ServiceCoordination(null, stateHome);
        const reg = await inspectRegistry(account);
        if (reg.status === "live") return lockedRegistry;
        const regDiag = diagnosisFromOutcome("registry", reg);
        if (regDiag) return regDiag;
        if (workspace === null) {
          const store = new GatewayStore(
            config ?? workbenchConfigPath(homedir()),
            stateHome,
          );
          const own = await inspectWorkbench(store, {
            responsive: () => responsive(store),
          });
          const ownDiag = diagnosisFromOutcome("workbench", own);
          if (ownDiag) return ownDiag;
          const persisted = store.inspect().diagnosis;
          if (persisted) return persisted;
          return await diagnoseAssociatedProjects(store, responsive);
        }
        const resolved = resolveProjectControl(workspace, config, stateHome);
        if (resolved.kind === "absent") return undefined;
        if (resolved.kind === "ambiguous") return ambiguousWorkspace;
        const own = await inspectProjectAt(resolved.account, resolved.root, {
          responsive: () => responsive(resolved.target),
        });
        return diagnosisFromOutcome("project", own);
      } catch {
        return undefined;
      }
    },
    async stopOwner(workspace, config) {
      try {
        const diagnosis = await prepareStop(stateHome, options.ask);
        if (diagnosis) return { status: "unavailable", diagnosis };
        return workspace === null
          ? await settleWorkbench(
              new GatewayStore(
                config ?? workbenchConfigPath(homedir()),
                stateHome,
              ),
              responsive,
              options.ask,
              undefined,
              false,
              "subsequent-explicit",
            )
          : await settleProject(
              resolveProjectControl(workspace, config, stateHome),
              config,
              responsive,
              options.ask,
            );
      } catch {
        return "unavailable";
      }
    },
  };
  return control;
}

export const ownerControl: OwnerControl = createOwnerControl();
