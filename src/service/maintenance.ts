/** Restart and upgrade that outlive the service they replace.
 *
 * On Linux, stopping a systemd unit ends every process in its cgroup, so the
 * CLI refuses to run inside the unit it would stop and the WebUI hands the
 * operation to a transient unit outside that cgroup. On Windows, the WebUI
 * runs the same CLI in a detached process outside the package directory and
 * tracks single-job exclusivity with a liveness-verified private lock file.
 * Management-only and SDK-free. */
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  type AutostartResult,
  type AutostartSystem,
  generatedUnit,
  serviceConfigPath,
  serviceName,
  unitActiveState,
  unitEnvironment,
  unitWorkspace,
} from "./autostart.ts";
import {
  ContractError,
  closed,
  decodeId,
  integer,
  literal,
  text,
} from "./contracts/core.ts";
import {
  decodeMaintenanceJob,
  decodeVersion,
  type MaintenanceJob,
  type MaintenanceReason,
  type ServiceEntry,
} from "./contracts/gateway.ts";
import { markedKeys } from "./coordination.ts";
import { GatewayStore } from "./gateway-store.ts";
import {
  fetchVersions,
  type InstallationResult,
  installation,
  installVersion,
  PACKAGE,
  type PackageCommand,
  type PackageCommands,
  registryCommand,
} from "./installation.ts";
import {
  bootId,
  decodeMarkFields,
  holderState,
  holderStatesAsync,
  machineId,
  type ProcessMark,
  processStart,
  selfMark,
  stampTime,
} from "./liveness.ts";
import {
  generatedLauncher,
  launcherCliPath,
  launcherDirectory,
  launcherEnvironment,
  launcherServerConfig,
  launcherWorkspace,
  maintenanceLogPath,
  RUN_VALUE,
} from "./login-run.ts";
import { encoded, type FileSnapshot, json } from "./private-files.ts";

/** systemd stops a job that runs longer; a restart takes seconds, npm minutes. */
const JOB_SECONDS = 1800;
/** A restart waits for its owner to become ready (see observeStarted). */
const RESTART_MS = 5 * 60_000;
const MAINTENANCE_LOCK_FILE = "maintenance.lock";
const MAINTENANCE_LOCK_SCHEMA = "cadence-maintenance-lock/1";

function canonicalComparePath(path: string, platform: NodeJS.Platform): string {
  let normalized: string;
  try {
    normalized = realpathSync(path);
  } catch {
    normalized = resolve(path);
  }
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}
export function sameServicePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    canonicalComparePath(a, platform) === canonicalComparePath(b, platform)
  );
}

/** Wait briefly for a stopped Windows process to finish closing handles/ports
 * after its orderly Stop released registration; never signals the process. */
export async function waitForProcessExit(
  holder: { mark: ProcessMark; writtenAt?: number } | undefined,
  waitMs = 5000,
): Promise<void> {
  if (!holder) return;
  const deadline = performance.now() + waitMs;
  let delayMs = 50;
  while (performance.now() < deadline) {
    const [observed] = await holderStatesAsync([holder]);
    if (observed?.state === "dead") return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await pause(Math.min(delayMs, remaining));
    delayMs = Math.min(delayMs * 2, 200);
  }
}

export function serviceUnitInfo(
  s: AutostartSystem,
): NonNullable<ServiceEntry["unit"]> {
  return s.platform === "win32"
    ? { name: RUN_VALUE, scope: "user", manager: "windows-run" }
    : { name: s.unit, scope: s.scope ?? "user", manager: "systemd" };
}

/** The systemd hierarchy path in a /proc/<pid>/cgroup text. */
export function cgroupPath(textValue: string | undefined): string | undefined {
  const lines = textValue?.split("\n") ?? [];
  const find = (pattern: RegExp) =>
    lines.map((line) => pattern.exec(line)?.[1]).find(Boolean);
  // Hybrid hosts track units in the named systemd hierarchy; v2 has only 0::.
  return find(/^\d+:name=systemd:(\/.*)$/) ?? find(/^0::(\/.*)$/);
}

/** Whether stopping the selected unit would also end this process. */
export function insideUnit(s: AutostartSystem): boolean {
  if (s.platform !== "linux") return false;
  const own = cgroupPath(s.cgroup());
  if (!own) return false;
  const unit = s
    .systemctl(["show", "--property=ControlGroup", "--value", s.unit])
    .stdout.trim();
  return unit !== "" && (own === unit || own.startsWith(`${unit}/`));
}

export interface SupervisingContext {
  serverConfig?: string;
  stateHome?: string;
}

/** The generated workbench service this process runs under.
 * On Linux, systemd's InvocationID proves the exact running instance.
 * On Windows, the generated workbench `cadence.vbs` must match this exact
 * package copy, server configuration and default state home. */
export function supervisingUnit(
  env: NodeJS.ProcessEnv,
  system: (selection: {
    scope?: "user" | "system";
    name?: string;
  }) => AutostartSystem,
  context?: SupervisingContext,
): AutostartSystem | undefined {
  const probe = system({});
  if (probe.platform === "win32") {
    const launcher = generatedLauncher(probe);
    if (typeof launcher !== "string" || launcherWorkspace(launcher) !== null)
      return undefined;
    const cli = launcherCliPath(launcher);
    if (
      !cli ||
      !sameServicePath(cli, join(probe.root, "src", "service-cli.mjs"), "win32")
    )
      return undefined;
    if (context?.serverConfig) {
      if (
        !sameServicePath(
          serviceConfigPath(probe),
          context.serverConfig,
          "win32",
        )
      )
        return undefined;
      const configured = launcherServerConfig(launcher);
      if (
        configured &&
        !sameServicePath(configured, context.serverConfig, "win32")
      )
        return undefined;
    }
    if (context?.stateHome) {
      const local = probe.env.LOCALAPPDATA;
      const expectedStateHome =
        local && isAbsolute(local)
          ? local
          : join(probe.home, "AppData", "Local");
      if (!sameServicePath(expectedStateHome, context.stateHome, "win32"))
        return undefined;
    }
    return probe;
  }
  const path = cgroupPath(probe.cgroup());
  const match =
    path &&
    /\/cadence(?:-([A-Za-z0-9][A-Za-z0-9_-]{0,47}))?\.service$/.exec(path);
  if (!path || !match || !env.INVOCATION_ID) return undefined;
  const s = system({
    scope: /\/user@[0-9]+\.service\//.test(path) ? "user" : "system",
    name: match[1],
  });
  const invocation = s
    .systemctl(["show", "--property=InvocationID", "--value", s.unit])
    .stdout.trim();
  if (invocation !== env.INVOCATION_ID) return undefined;
  const content = generatedUnit(s);
  return typeof content === "string" && unitWorkspace(content) === null
    ? s
    : undefined;
}

/** Unit names cannot contain dots, so this never names a Cadence service. */
export function maintenanceUnit(s: AutostartSystem): string {
  return s.unit.replace(/\.service$/, ".maintenance.service");
}

export function installedVersion(root: string): string {
  const value: unknown = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  if (!value || typeof value !== "object" || !("name" in value))
    throw new ContractError("invalid");
  literal(value.name, PACKAGE);
  return decodeVersion("version" in value ? value.version : undefined);
}

/** The workbench's latest WebUI job, one private file beside its registration. */
export class MaintenanceRecord {
  constructor(private readonly store: GatewayStore) {}
  private get path(): string {
    return this.store.path("maintenance.json");
  }
  read(): MaintenanceJob | null {
    const file = this.store.files.read(this.path);
    if (!file) return null;
    const o = closed(json(file), ["schema", "job"]);
    literal(o.schema, "cadence-maintenance-job/1");
    return decodeMaintenanceJob(o.job);
  }
  write(job: MaintenanceJob): void {
    const bytes = encoded({ schema: "cadence-maintenance-job/1", job });
    const current = this.store.files.read(this.path);
    if (current) this.store.files.replace(this.path, current, bytes);
    else this.store.files.create(this.path, bytes);
  }
  /** Publish before spawning so a fast child can report its own result. A
   * refused launch or a malformed definition must not leave a running job. */
  launch(s: AutostartSystem, job: MaintenanceJob, confirmedWork: string): void {
    this.write(job);
    let launched = false;
    try {
      launched = launchJob(s, job, confirmedWork, this.store);
      if (!launched) throw new ContractError("unavailable");
    } finally {
      if (!launched) this.finish(job.id, "failed", "refused", job.from);
    }
  }
  /** Settles only the job it names; a newer request is never overwritten. */
  finish(
    id: string,
    state: MaintenanceJob["state"],
    reason: MaintenanceReason | null,
    version: string | null,
  ): void {
    const job = this.read();
    if (job?.id !== id || job.state !== "running") return;
    this.write({ ...job, state, reason, version, endedAt: Date.now() });
  }
}

interface MaintenanceLock {
  schema: typeof MAINTENANCE_LOCK_SCHEMA;
  jobId: string;
  mark: ProcessMark;
  at: number;
}
type MaintenanceLockRead =
  | { kind: "absent" }
  | { kind: "ok"; path: string; file: FileSnapshot; lock: MaintenanceLock }
  | { kind: "corrupt"; path: string; file?: FileSnapshot };
function encodeMaintenanceLock(jobId: string, mark: ProcessMark): string {
  return encoded({
    schema: MAINTENANCE_LOCK_SCHEMA,
    jobId,
    pid: mark.pid,
    host: mark.host,
    machine: mark.machine ?? null,
    boot: mark.boot ?? null,
    started: mark.started ?? null,
    at: Date.now(),
  });
}
function readMaintenanceLock(store: GatewayStore): MaintenanceLockRead {
  const path = store.path(MAINTENANCE_LOCK_FILE);
  let file: FileSnapshot | undefined;
  try {
    file = store.files.read(path);
  } catch {
    return { kind: "corrupt", path };
  }
  if (!file) return { kind: "absent" };
  try {
    const raw = json(file);
    const o = closed(
      raw,
      markedKeys(raw, ["schema", "jobId", "pid", "host", "at"]),
    );
    literal(o.schema, MAINTENANCE_LOCK_SCHEMA);
    const lock: MaintenanceLock = {
      schema: MAINTENANCE_LOCK_SCHEMA,
      jobId: decodeId(o.jobId),
      mark: {
        pid: integer(o.pid, 1, 2147483647),
        host: text(o.host, 255, true),
        ...decodeMarkFields(o),
      },
      at: integer(o.at, 0),
    };
    return { kind: "ok", path, file, lock };
  } catch {
    return { kind: "corrupt", path, file };
  }
}
export function writeMaintenanceLock(
  store: GatewayStore,
  jobId: string,
  mark: ProcessMark,
): void {
  const path = store.path(MAINTENANCE_LOCK_FILE);
  const bytes = encodeMaintenanceLock(jobId, mark);
  const current = store.files.read(path);
  if (current) store.files.replace(path, current, bytes);
  else store.files.create(path, bytes);
}
/** Claim a matching maintenance lock from the spawned maintenance worker so
 * liveness tracks the worker's own verified ProcessMark instead of the parent
 * gateway placeholder. */
export function claimMaintenanceLock(store: GatewayStore, jobId: string): void {
  const entry = readMaintenanceLock(store);
  if (entry.kind !== "ok" || entry.lock.jobId !== jobId) return;
  try {
    store.files.replace(
      entry.path,
      entry.file,
      encodeMaintenanceLock(jobId, selfMark()),
    );
  } catch {
    /* already claimed, released or superseded */
  }
}
export function releaseMaintenanceLock(
  store: GatewayStore,
  jobId: string,
): void {
  const entry = readMaintenanceLock(store);
  if (entry.kind !== "ok" || entry.lock.jobId !== jobId) return;
  try {
    store.files.remove(entry.path, entry.file);
  } catch {
    /* already removed or superseded by a newer job */
  }
}
export function maintenanceLockActive(store: GatewayStore): boolean {
  const entry = readMaintenanceLock(store);
  if (entry.kind !== "ok") return false;
  return (
    holderState(entry.lock.mark, stampTime(entry.file.stamp)).state !== "dead"
  );
}
/** Non-blocking liveness check for high-frequency gateway polls on Windows. */
export async function maintenanceLockActiveAsync(
  store: GatewayStore,
): Promise<boolean> {
  const entry = readMaintenanceLock(store);
  if (entry.kind !== "ok") return false;
  const [observed] = await holderStatesAsync([
    { mark: entry.lock.mark, writtenAt: stampTime(entry.file.stamp) },
  ]);
  return observed?.state !== "dead";
}

/** Runs `cadence server <action> --job <id>` outside the service with the
 * environment the service's definition bakes, so it observes the same state
 * home and Pi sources. One job runs at a time. */
export function launchJob(
  s: AutostartSystem,
  job: MaintenanceJob,
  confirmedWork: string,
  store?: GatewayStore,
): boolean {
  if (s.platform === "win32") {
    const launcher = generatedLauncher(s);
    if (typeof launcher !== "string" || launcherWorkspace(launcher) !== null)
      return false;
    const targetStore = store ?? new GatewayStore(serviceConfigPath(s));
    if (maintenanceLockActive(targetStore)) return false;
    // Reserve the single-job lock with our own mark before spawning so a lock
    // write failure never orphans a child and a fast child sees its own jobId.
    try {
      writeMaintenanceLock(targetStore, job.id, selfMark());
    } catch {
      return false;
    }
    const dir = launcherDirectory(s);
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      releaseMaintenanceLock(targetStore, job.id);
      return false;
    }
    const env: NodeJS.ProcessEnv = {
      ...s.env,
      ...Object.fromEntries(launcherEnvironment(launcher)),
    };
    delete env.CADENCE_SUPERVISED;
    delete env.PI_OFFLINE;
    delete env.NO_COLOR;
    let logFd: number;
    try {
      logFd = openSync(maintenanceLogPath(s), "w");
    } catch {
      releaseMaintenanceLock(targetStore, job.id);
      return false;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        s.node,
        [
          join(s.root, "src", "service-cli.mjs"),
          "server",
          job.action,
          ...(job.to ? ["--to", job.to] : []),
          "--job",
          job.id,
          "--confirmed-work",
          confirmedWork,
        ],
        {
          cwd: dir,
          env,
          detached: true,
          windowsHide: true,
          stdio: ["ignore", logFd, logFd],
        },
      );
    } catch {
      releaseMaintenanceLock(targetStore, job.id);
      return false;
    } finally {
      closeSync(logFd);
    }
    child.on("error", () => {});
    if (!child.pid) {
      releaseMaintenanceLock(targetStore, job.id);
      return false;
    }
    child.unref();
    try {
      const settled = new MaintenanceRecord(targetStore).read();
      if (settled?.id === job.id && settled.state !== "running") {
        releaseMaintenanceLock(targetStore, job.id);
      } else {
        const current = readMaintenanceLock(targetStore);
        if (
          current.kind === "ok" &&
          current.lock.jobId === job.id &&
          current.lock.mark.pid === process.pid
        ) {
          const mark: ProcessMark = {
            pid: child.pid,
            host: hostname(),
            machine: machineId(),
            boot: bootId(),
            started: processStart(child.pid),
          };
          const after = new MaintenanceRecord(targetStore).read();
          if (after?.id === job.id && after.state !== "running") {
            releaseMaintenanceLock(targetStore, job.id);
          } else {
            targetStore.files.replace(
              current.path,
              current.file,
              encodeMaintenanceLock(job.id, mark),
            );
          }
        }
      }
    } catch {
      // Child already claimed/released the lock or exited; never report a
      // spawned maintenance job as refused.
    }
    return true;
  }
  const content = generatedUnit(s);
  if (typeof content !== "string") return false;
  const scope = s.scope === "system" ? "--system" : "--user";
  const name = serviceName(s);
  const result = spawnSync(
    "systemd-run",
    [
      scope,
      `--unit=${maintenanceUnit(s)}`,
      `--description=Cadence ${job.action} requested from the WebUI`,
      "--collect",
      "--quiet",
      `--property=RuntimeMaxSec=${JOB_SECONDS}`,
      // The gateway's HOME, which a user unit inherits from its manager.
      ...[...new Map([["HOME", s.home], ...unitEnvironment(content)])].map(
        ([key, value]) => `--setenv=${key}=${value}`,
      ),
      "--",
      s.node,
      join(s.root, "src", "service-cli.mjs"),
      "server",
      job.action,
      scope,
      ...(name ? ["--name", name] : []),
      ...(job.to ? ["--to", job.to] : []),
      "--job",
      job.id,
      "--confirmed-work",
      confirmedWork,
    ],
    { stdio: "ignore", timeout: 20_000 },
  );
  return !result.error && result.status === 0;
}

export function jobRunning(s: AutostartSystem, store?: GatewayStore): boolean {
  if (s.platform === "win32")
    return maintenanceLockActive(
      store ?? new GatewayStore(serviceConfigPath(s)),
    );
  return unitActiveState(s, maintenanceUnit(s)).active;
}
/** Async counterpart for gateway routes so Windows liveness probes do not block
 * the HTTP/WebSocket event loop. */
export async function jobRunningAsync(
  s: AutostartSystem,
  store?: GatewayStore,
): Promise<boolean> {
  if (s.platform === "win32")
    return maintenanceLockActiveAsync(
      store ?? new GatewayStore(serviceConfigPath(s)),
    );
  return unitActiveState(s, maintenanceUnit(s)).active;
}

type Run = { status: number | null; stdout: string };
function run(
  command: string,
  args: string[],
  timeout: number,
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, {
      cwd: options?.cwd,
      env: options?.env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout,
      windowsHide: true,
    });
    let stdout = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 1 << 20) stdout += chunk;
    });
    child.once("error", () => resolveRun({ status: null, stdout: "" }));
    child.once("close", (status) => resolveRun({ status, stdout }));
  });
}

export interface Release {
  version: string;
  deprecated: boolean;
}
/** The registry's exact version for a tag or version; undefined when it
 * cannot be resolved to one version. */
export async function release(
  spec: string | undefined,
  command: PackageCommand,
  manager: "npm" | "bun" = "npm",
): Promise<Release | undefined> {
  const name = `${PACKAGE}@${spec ?? "latest"}`;
  // Bun 1.3's info accepts only one property, silently ignoring the second.
  // Read its complete version metadata so a deprecated release stays refused.
  const result = await command(
    manager === "bun"
      ? ["info", name, "--json"]
      : ["view", name, "version", "deprecated", "--json"],
  );
  if (result.status !== 0) return undefined;
  try {
    // One field present prints a string; both print an object. npm 12 keeps
    // a top-level array even for one result; unwrap exactly that one layer.
    let value: unknown = JSON.parse(result.stdout);
    if (manager === "bun") {
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !("name" in value) ||
        !("version" in value)
      )
        return undefined;
      literal(value.name, PACKAGE);
      return {
        version: decodeVersion(value.version),
        deprecated:
          "deprecated" in value && typeof value.deprecated === "string",
      };
    }
    if (Array.isArray(value)) {
      if (value.length !== 1) return undefined;
      value = value[0];
    }
    if (typeof value === "string")
      return { version: decodeVersion(value), deprecated: false };
    const o = closed(value, ["version", "deprecated"]);
    return {
      version: decodeVersion(o.version),
      deprecated: typeof o.deprecated === "string",
    };
  } catch {
    return undefined;
  }
}

/** Refused/unknown installations do not fall back to a different registry
 * client. Both the WebUI check and the upgrade use this exact selection. */
export function releaseForInstallation(
  selected: InstallationResult,
  commands: PackageCommands,
  spec?: string,
): Promise<Release | undefined> {
  return "manager" in selected
    ? release(spec, registryCommand(selected, commands), selected.manager)
    : Promise.resolve(undefined);
}

/** Starts the installed copy's own `server restart`, which rewrites the
 * definition for that version and waits for its owner. Its stderr (which
 * carries the private link) is not forwarded into a journal. */
export async function restartInstalled(s: AutostartSystem): Promise<boolean> {
  const name = serviceName(s);
  const platformArgs =
    s.platform === "linux"
      ? [
          s.scope === "system" ? "--system" : "--user",
          ...(name ? ["--name", name] : []),
        ]
      : [];
  const cwd =
    s.platform === "win32" && existsSync(launcherDirectory(s))
      ? launcherDirectory(s)
      : s.home;
  const result = await run(
    s.node,
    [
      join(s.root, "src", "service-cli.mjs"),
      "server",
      "restart",
      ...platformArgs,
    ],
    RESTART_MS,
    { cwd, env: s.env },
  );
  if (result.status !== 0) return false;
  try {
    const value: unknown = JSON.parse(
      result.stdout.trim().split("\n").at(-1) ?? "",
    );
    return (
      !!value &&
      typeof value === "object" &&
      "status" in value &&
      value.status === "started" &&
      "service" in value &&
      value.service === "alive"
    );
  } catch {
    return false;
  }
}

export interface UpgradeResult extends AutostartResult {
  from?: string;
  to?: string;
  version?: string;
  reason?: MaintenanceReason;
}
export interface UpgradePorts {
  commands: PackageCommands;
  /** The platform's orderly service Stop. */
  stop(): Promise<AutostartResult>;
  /** Whether the installed copy restarted and its owner became ready. */
  restart(): Promise<boolean>;
}
/** Fetch first, while the service still runs; then stop, install and start
 * the new copy. A copy that does not become ready is replaced by the previous
 * version again. Never a range: `to` is one exact version or the latest. */
export async function upgradeService(
  s: AutostartSystem,
  to: string | undefined,
  ports: UpgradePorts,
): Promise<UpgradeResult> {
  const selected = await installation(s, ports.commands);
  if (!("manager" in selected)) return { status: selected.route };
  const currentVersion = () => {
    try {
      return installedVersion(s.root);
    } catch {
      return undefined;
    }
  };
  const from = installedVersion(s.root);
  const target = await releaseForInstallation(selected, ports.commands, to);
  if (!target || (to !== undefined && target.version !== to))
    return { status: "failed", reason: "fetch-failed", from };
  const versions = { from, to: target.version };
  if (target.version === from)
    return { status: "current", version: from, ...versions };
  if (target.deprecated) return { status: "deprecated", ...versions };
  if (!(await fetchVersions(selected, [target.version, from], ports.commands)))
    return { status: "failed", reason: "fetch-failed", ...versions };
  // A long fetch cannot authorize changing a newly pinned/replaced copy.
  if (
    currentVersion() !== from ||
    JSON.stringify(await installation(s, ports.commands)) !==
      JSON.stringify(selected)
  )
    return { status: "failed", reason: "refused", ...versions };
  const stopped = await ports.stop();
  if (stopped.status !== "stopped")
    return { ...stopped, reason: "stop-unconfirmed", ...versions };
  const install = (version: string) =>
    installVersion(selected, version, ports.commands);
  const settled = (status: string, reason?: MaintenanceReason) => ({
    status,
    ...(reason ? { reason } : {}),
    ...versions,
    version: currentVersion(),
  });
  const installed =
    (await install(target.version)).status === 0 &&
    currentVersion() === target.version;
  if (installed) {
    if (await ports.restart()) return settled("upgraded");
    // Failure to observe readiness is not proof that the new owner exited.
    // Its own orderly Stop must join it before any downgrade touches its code.
    const stoppedNew = await ports.stop();
    if (stoppedNew.status !== "stopped")
      return {
        ...stoppedNew,
        ...settled(stoppedNew.status, "stop-unconfirmed"),
      };
  }
  // Never restart a partially installed or wrong copy. Both install failure
  // and an unready new owner restore the prefetched version with its manager.
  const reason = installed ? "not-ready" : "install-failed";
  if (
    (await install(from)).status === 0 &&
    currentVersion() === from &&
    (await ports.restart())
  )
    return settled(installed ? "rolled-back" : "failed", reason);
  return settled("failed", reason);
}

/** The outcome a finished CLI job records for the WebUI. */
export function jobOutcome(
  action: MaintenanceJob["action"],
  result: UpgradeResult & { service?: string },
): { state: MaintenanceJob["state"]; reason: MaintenanceReason | null } {
  if (action === "upgrade") {
    if (result.status === "upgraded" || result.status === "current")
      return { state: "ready", reason: null };
    if (result.status === "rolled-back")
      return { state: "rolled-back", reason: "not-ready" };
    return { state: "failed", reason: result.reason ?? "refused" };
  }
  if (result.status === "started")
    return result.service === "alive"
      ? { state: "ready", reason: null }
      : { state: "failed", reason: "not-ready" };
  if (result.status === "failed")
    return { state: "failed", reason: "not-ready" };
  return {
    state: "failed",
    reason: ["unconfirmed", "quarantined", "unavailable"].includes(
      result.status,
    )
      ? "stop-unconfirmed"
      : "refused",
  };
}
