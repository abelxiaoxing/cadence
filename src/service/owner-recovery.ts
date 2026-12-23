/** SDK-free local recovery and human-friendly grouped confirmation.
 * Only a caller holding a current user intent may supply `ask`. Background
 * starts, unattended restarts and browser preparation never do.
 *
 * Internally every authorization is a target-scoped, snapshot-bound
 * `ScopedGrant`. Externally prompts describe only the project, machine name,
 * instance/resource count and whether running work would be interrupted — never
 * requiring users to understand internal epochs, hashes, UUIDs or ledgers. */
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { isatty } from "node:tty";
import type { OwnerDiagnosis } from "./autostart.ts";
import { ContractError } from "./contracts/core.ts";
import { ServiceCoordination, waitForRegistry } from "./coordination.ts";
import type { GatewayStore } from "./gateway-store.ts";
import { ownerResponsive } from "./owner-transport.ts";
import {
  type AuthorityGuard,
  type BlockedHolder,
  grantFromBlocked,
  grantMap,
  type HealBlock,
  type HealExecutionOutcome,
  type HealOptions,
  type HolderKey,
  healProjectAt,
  healWorkbench,
  type InspectOutcome,
  inspectProjectAt,
  inspectRegistry,
  inspectWorkbench,
  RegistryHealer,
  type ScopedGrant,
} from "./self-heal.ts";

export type AskRecovery = (question: string) => Promise<boolean>;

interface BlockSummary {
  reason: HealBlock;
  pid: number | null;
  host?: string;
  detail?: string;
}

function explanation(outcome: BlockSummary, target: string): string {
  const pid = outcome.pid === null ? "" : ` (PID ${outcome.pid})`;
  switch (outcome.reason) {
    case "holder-changed":
      return `The instance owning ${target} changed while waiting for confirmation. Cadence left the replacement untouched and made no changes.`;
    case "owner-unresponsive":
      return `Cadence for ${target}${pid} is running but not responding.`;
    case "workers-running":
      return `Cadence cannot confirm that background worker processes for ${target} have exited${outcome.detail ? ` (${outcome.detail})` : ""}. Wait for them to finish or restart the machine before continuing.`;
    case "foreign-host":
      return `Cadence for ${target}${pid} was recorded on another computer or before this computer was renamed (recorded computer ${JSON.stringify(outcome.host ?? "unknown")}, current computer ${JSON.stringify(hostname())}).`;
    case "holder-unknown":
      return `Cadence cannot verify whether the previous instance for ${target}${pid} is still running.`;
    case "state-conflict":
      return `Cadence found conflicting ownership records for ${target}${outcome.detail ? ` (${outcome.detail})` : ""}. Cadence made no changes because taking over conflicting records could disrupt an active instance.`;
  }
}

export interface DiagnosisOptions {
  /** Exact CLI command that can interactively stop an unresponsive owner. */
  stopCommand?: string;
  /** True when an inactive service manager declined to stop an independent instance. */
  inactiveManager?: boolean;
}

export function describeBlock(
  outcome: BlockSummary,
  target: string,
  options: DiagnosisOptions = {},
): string {
  const why = explanation(outcome, target);
  switch (outcome.reason) {
    case "foreign-host":
    case "holder-unknown":
      return `${why} Confirm that no other Cadence instance is using this state on any computer, then run your command in an interactive terminal to continue.\n`;
    case "owner-unresponsive":
      if (options.stopCommand)
        return options.inactiveManager
          ? `${why} An inactive service manager will not stop an independent instance automatically. Wait for it to respond, or stop it explicitly in an interactive terminal: ${options.stopCommand}\n`
          : `${why} Wait for it to respond, or stop it explicitly in an interactive terminal: ${options.stopCommand}\n`;
      return `${why} Wait for it to respond or use an interactive terminal to confirm stopping it.\n`;
    case "state-conflict":
      return `${why} Check whether another Cadence instance is still running for ${target}, inspect its status (\`cadence status --verbose\`), and stop any active instance before retrying.\n`;
    default:
      return `${why}\n`;
  }
}

export function describeDiagnosis(
  diagnosis: OwnerDiagnosis,
  target: string,
  options: DiagnosisOptions = {},
): string {
  const label =
    diagnosis.target === "registry"
      ? "the shared project registry"
      : diagnosis.project
        ? `associated project ${diagnosis.project}`
        : target;
  if (diagnosis.status === "reclaimable")
    return `Cadence will recover the previous state of ${label} automatically at the next start.\n`;
  const extra =
    diagnosis.failedProjects && diagnosis.failedProjects > 1
      ? `(${diagnosis.failedProjects} associated projects did not settle.)\n`
      : "";
  switch (diagnosis.reason) {
    case "registry-locked":
      return `Another Cadence process is updating the shared project registry. Try again in a moment.\n${extra}`;
    case "stop-unconfirmed":
      return `Cadence for ${label} did not confirm its orderly Stop. Check whether it is still running (\`cadence status --verbose\`) before retrying your command.\n${extra}`;
    case "associations-unreadable":
      return `Cadence cannot verify the workbench's associated projects or pending stop records for ${label}. Nothing was cleared or replaced; check whether files under Cadence's private state directory were moved or damaged and restore them before retrying.\n${extra}`;
    case "workspace-ambiguous":
      return `Cadence cannot uniquely prove which project owner belongs to ${label}. Check the original project location and service configuration.\n${extra}`;
    default:
      return (
        describeBlock(
          { ...diagnosis, reason: diagnosis.reason },
          label,
          options,
        ) + extra
      );
  }
}

/** True only when both stdin and stderr are attached to an interactive TTY. */
export function interactiveTerminal(): boolean {
  return isatty(0) && isatty(2);
}

/** Returns `terminalConfirmation` ONLY on a real interactive terminal, else
 * `undefined` so unattended/piped/foreground service invocations never masquerade
 * as interactive user operations. */
export function interactiveConfirmation(): AskRecovery | undefined {
  return interactiveTerminal() ? terminalConfirmation : undefined;
}

/** No piped yes, persistent switch or implicit approval on EOF. */
export async function terminalConfirmation(question: string): Promise<boolean> {
  if (!interactiveTerminal()) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const accepted = await new Promise<boolean>((resolve) => {
      rl.once("close", () => resolve(false));
      rl.once("SIGINT", () => resolve(false));
      rl.question(`${question} [y/N] `, (answer) =>
        resolve(/^y(es)?$/i.test(answer.trim())),
      );
    });
    if (!accepted)
      process.stderr.write("Canceled. Cadence left this instance unchanged.\n");
    return accepted;
  } finally {
    rl.close();
  }
}

/** Group key for Decision 1: same scope + same project root + same action +
 * same origin machine/host may be confirmed in one clear prompt, while distinct
 * machines, distinct actions, and distinct projects/registry/workbench are
 * ALWAYS confirmed separately. */
function confirmationGroupKey(holder: BlockedHolder): string {
  const origin =
    holder.reason === "foreign-host"
      ? `machine:${holder.machine ?? ""}|host:${holder.host ?? "unknown"}`
      : holder.action === "stop-unresponsive"
        ? `pid:${holder.pid ?? "none"}`
        : `host:${holder.host ?? "unknown"}|key:${holder.key}`;
  // Never group signaling local processes together with a signal-free state takeover.
  const willSignal = (holder.localWorkersToStop ?? 0) > 0 ? "signal" : "none";
  return `${holder.scope}\0${holder.root ?? ""}\0${holder.action}\0${holder.reason}\0${willSignal}\0${origin}`;
}

function groupQuestion(
  holders: readonly BlockedHolder[],
  targetLabel: string,
): string {
  const first = holders[0];
  const count = holders.length;
  const totalResources = holders.reduce(
    (sum, h) => sum + (h.resourceCount ?? 0),
    0,
  );
  const totalLocalWorkers = holders.reduce(
    (sum, h) => sum + (h.localWorkersToStop ?? 0),
    0,
  );
  const totalForeignWorkers = holders.reduce(
    (sum, h) => sum + (h.foreignWorkerRecords ?? 0),
    0,
  );
  const scopeDetail =
    count === 1 && totalResources === 0
      ? ""
      : ` (${count} recorded instance${count === 1 ? "" : "s"}${totalResources > 0 ? `, ${totalResources} shared lock${totalResources === 1 ? "" : "s"}` : ""})`;

  if (first.action === "stop-unresponsive") {
    const pid = first.pid === null ? "" : ` (PID ${first.pid})`;
    return `Cadence for ${targetLabel}${pid}${scopeDetail} is running but not responding.\nStop this instance and continue? Any running work it owns will be interrupted.`;
  }
  if (first.reason === "foreign-host") {
    const from = JSON.stringify(first.host ?? "unknown");
    const here = JSON.stringify(hostname());
    const pid = count === 1 && first.pid !== null ? ` (PID ${first.pid})` : "";
    if (totalLocalWorkers > 0) {
      return `Cadence for ${targetLabel}${pid}${scopeDetail} has leftover state from computer ${from} (current computer ${here}), plus ${totalLocalWorkers} running local background worker process${totalLocalWorkers === 1 ? "" : "es"}.\nOnly if no Cadence instance on ${from} is still using this state: take over this state and stop ${totalLocalWorkers === 1 ? "that local worker process" : `those ${totalLocalWorkers} local worker processes`}? Any work those local workers are running will be interrupted.`;
    }
    if (totalForeignWorkers > 0) {
      return `Cadence for ${targetLabel}${pid}${scopeDetail} has leftover state from computer ${from} (current computer ${here}, including ${totalForeignWorkers} recorded background worker${totalForeignWorkers === 1 ? "" : "s"} on ${from}).\nOnly if no Cadence instance on ${from} is still using this state: take over this state and archive those records without signaling any process?`;
    }
    return `Cadence for ${targetLabel}${pid}${scopeDetail} has leftover state from computer ${from} (current computer ${here}).\nOnly if no Cadence instance on ${from} is still using this state: take over this state and continue without signaling any process?`;
  }
  const pid = first.pid === null ? "" : ` (PID ${first.pid})`;
  if (totalLocalWorkers > 0) {
    return `Cadence cannot verify whether the previous instance or shared lock for ${targetLabel}${pid}${scopeDetail} is still in use, and ${totalLocalWorkers} local background worker process${totalLocalWorkers === 1 ? "" : "es"} ${totalLocalWorkers === 1 ? "is" : "are"} still running.\nOnly if no other Cadence instance is using this state on any computer: take over this state and stop ${totalLocalWorkers === 1 ? "that local worker process" : `those ${totalLocalWorkers} local worker processes`}? Any work those local workers are running will be interrupted.`;
  }
  if (totalForeignWorkers > 0) {
    return `Cadence cannot verify whether the previous instance for ${targetLabel}${pid}${scopeDetail} is still running (including ${totalForeignWorkers} recorded background worker${totalForeignWorkers === 1 ? "" : "s"}).\nOnly if no other Cadence instance is using this state on any computer: take over this state and archive those records without signaling the unverified process?`;
  }
  return `Cadence cannot verify whether the previous instance for ${targetLabel}${pid}${scopeDetail} is still running.\nOnly if no other Cadence instance is using this state on any computer: take over this state and continue without signaling the unverified process?`;
}

/** Collect all required target-scoped grants for one inspected target BEFORE
 * mutating disk or signaling processes. Returns `null` if any holder is
 * non-confirmable, disallowed by policy, or declined by the user. */
export async function collectScopedGrants(
  inspected: Extract<InspectOutcome, { status: "blocked" }>,
  targetLabel: string,
  ask: AskRecovery | undefined,
  policy: { allowStop?: boolean } = {},
): Promise<ReadonlyMap<HolderKey, ScopedGrant> | null> {
  if (!ask) return null;
  // Never prompt for partial approval if any holder in the snapshot is a hard
  // non-confirmable block (state-conflict, workers-running, holder-changed)
  // or a disallowed stop-unresponsive under an inactive manager.
  for (const holder of inspected.holders) {
    if (!holder.action) return null;
    if (
      holder.action === "stop-unresponsive" &&
      (policy.allowStop === false || holder.pid === null)
    )
      return null;
  }
  // Group strictly by (scope, project root, action, reason, origin machine/host).
  const groups = new Map<string, BlockedHolder[]>();
  for (const holder of inspected.holders) {
    const k = confirmationGroupKey(holder);
    const list = groups.get(k) ?? [];
    list.push(holder);
    groups.set(k, list);
  }
  const collected: ScopedGrant[] = [];
  for (const group of groups.values()) {
    const accepted = await ask(groupQuestion(group, targetLabel));
    if (!accepted) return null;
    for (const holder of group) {
      const grant = grantFromBlocked(holder);
      if (!grant) return null;
      collected.push(grant);
    }
  }
  return grantMap(collected);
}

/** Inspect first without mutating, collect all required target-scoped grants
 * without holding global locks, then execute real recovery bound to the exact
 * observed snapshot digest and optional outer authority guard. */
export async function recoverTarget(
  targetLabel: string,
  inspect: () => Promise<InspectOutcome>,
  heal: (options: HealOptions) => Promise<HealExecutionOutcome>,
  ask?: AskRecovery,
  policy: {
    allowStop?: boolean;
    /** When true (Pi native pre-flight), leave provably dead `reclaimable`
     * targets for the launched CLI child instead of healing inline. */
    leaveReclaimable?: boolean;
    authority?: AuthorityGuard;
  } = {},
): Promise<HealExecutionOutcome> {
  const observed = await inspect();
  if (observed.status === "clean") return { kind: "heal", status: "clean" };
  if (observed.status === "live")
    return { kind: "heal", status: "live", epoch: observed.epoch };
  if (observed.status === "reclaimable") {
    if (policy.leaveReclaimable) return { kind: "heal", status: "clean" };
    return heal({ authority: policy.authority });
  }
  const grants = await collectScopedGrants(observed, targetLabel, ask, policy);
  if (!grants) {
    return {
      kind: "heal",
      status: "blocked",
      reason: observed.primary.reason,
      pid: observed.primary.pid,
      ...(observed.primary.host ? { host: observed.primary.host } : {}),
      ...(observed.primary.detail ? { detail: observed.primary.detail } : {}),
    };
  }
  return heal({
    grants,
    expectedSnapshotDigest: observed.snapshotDigest,
    authority: policy.authority,
  });
}

/** Registry consent belongs only to this short lock. Resolve it before
 * probing an owner: the lock itself prevents authenticated project access. */
export function recoverRegistry(
  c: ServiceCoordination,
  ask?: AskRecovery,
  authority?: AuthorityGuard,
): Promise<HealExecutionOutcome> {
  const healer = new RegistryHealer(c);
  return recoverTarget(
    "the shared project registry",
    () => inspectRegistry(c),
    (options) => healer.heal(options),
    ask,
    { authority },
  );
}

export async function healAccount(
  c: ServiceCoordination,
  ask?: AskRecovery,
  authority?: AuthorityGuard,
) {
  const registry = await recoverRegistry(c, ask, authority);
  const projects =
    registry.status === "blocked" || registry.status === "live"
      ? []
      : await new RegistryHealer(c).sweep({ authority });
  return { registry, projects };
}

/** Run before decoding a persisted selection or handing a launch off to an
 * unattended manager. The only retries are for short-lived registry writers.
 * For a workbench with an unresolved stop settlement, callers with workbench
 * stop authority should also invoke `settlePendingWorkbenchStop` (wired via
 * `owner-control.ts` / `gateway-cli.ts`). */
export async function prepareOwner(
  target: ServiceCoordination | GatewayStore,
  ask?: AskRecovery,
  mode: "launch" | "managed" | "native" = "launch",
  probe: (
    target: ServiceCoordination | GatewayStore,
  ) => Promise<boolean> = ownerResponsive,
): Promise<OwnerDiagnosis | undefined> {
  const project = target instanceof ServiceCoordination;
  const c = project ? target : new ServiceCoordination(null, target.stateHome);
  try {
    return await waitForRegistry(c, async () => {
      const registry =
        mode === "native"
          ? await recoverRegistry(c, ask)
          : (await healAccount(c, ask)).registry;
      if (registry.status === "blocked")
        return {
          target: "registry" as const,
          status: "blocked" as const,
          reason: registry.reason,
          pid: registry.pid,
          ...(registry.host ? { host: registry.host } : {}),
        };
      if (registry.status === "live" || c.registryLockDiagnostic())
        throw new ContractError("registry-locked");
      const responsive = () => probe(target);
      const result = await recoverTarget(
        project ? c.store.root : "the workbench",
        () =>
          project
            ? inspectProjectAt(c, c.store.root, { responsive })
            : inspectWorkbench(target, { responsive }),
        (options) =>
          project
            ? healProjectAt(c, c.store.root, { ...options, responsive })
            : healWorkbench(target, { ...options, responsive }),
        ask,
        { allowStop: mode !== "managed", leaveReclaimable: mode === "native" },
      );
      if (result.status === "blocked")
        return {
          target: project ? ("project" as const) : ("workbench" as const),
          status: "blocked" as const,
          reason: result.reason,
          pid: result.pid,
          ...(result.host ? { host: result.host } : {}),
        };
      return undefined;
    });
  } catch (error) {
    if (!(error instanceof ContractError && error.code === "registry-locked"))
      throw error;
    return {
      target: "registry",
      status: "blocked",
      reason: "registry-locked",
      pid: null,
    };
  }
}

/** Missing project directory: a clear refusal instead of an opaque one. */
export function missingWorkspace(workspace: string): string | null {
  if (existsSync(workspace)) return null;
  return `The project directory ${workspace} does not exist (moved or deleted).\nRecreate it, choose another project, or switch the background service to the workbench: cadence server install\nCadence releases whatever the old project owner left behind automatically.\n`;
}

/** Missing project directory note for status/stop, which still check recorded owners. */
export function missingWorkspaceNote(workspace: string): string {
  return `Note: the project directory ${workspace} does not exist (moved or deleted).\n`;
}
