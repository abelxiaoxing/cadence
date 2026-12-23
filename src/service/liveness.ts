/** Evidence that a lock holder can no longer act. Startup self-healing reclaims
 * only what this module proves dead; it never guesses from age or a PID alone. */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { win32 } from "node:path";

/** Written into every new lock so a later process can prove its holder gone. */
export interface ProcessMark {
  pid: number;
  host: string;
  /** Stable hashed OS machine identity; survives hostname changes. */
  machine?: string | null;
  /** Kernel boot identity; a different one proves every old process exited. */
  boot?: string | null;
  /** Platform start identity of `pid`; a different one proves PID reuse. */
  started?: string | null;
}
export type HolderState =
  /** The recorded process is running (or cannot be told apart from it). */
  | "live"
  /** Proven gone: different boot, absent PID or a reused PID. */
  | "dead"
  /** Recorded on another host; nothing here can observe it. */
  | "foreign"
  /** The PID exists but neither its identity nor its absence can be shown. */
  | "unknown";
export interface Holder {
  state: HolderState;
  /** The holder belonged to an earlier boot of this machine. */
  reboot: boolean;
}
/** Legacy locks carry no boot identity. Their file must predate this boot by
 * this much before the boot time alone counts as proof (clock steps at boot). */
const LEGACY_BOOT_MARGIN_MS = 10 * 60 * 1000;
/** A live PID that started this long after its lock was written is not the
 * process that wrote it. */
const REUSE_SLACK_MS = 5000;
const LINUX_TICKS_PER_SECOND = 100;
/** 100ns ticks between Windows FILETIME epoch (1601-01-01) and Unix epoch (1970-01-01). */
const WINDOWS_EPOCH_OFFSET_100NS = 116_444_736_000_000_000n;

function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot;
  return root && win32.isAbsolute(root) ? root : "C:\\Windows";
}
function windowsReg(args: string[]): string | null {
  const r = spawnSync(
    win32.join(windowsSystemRoot(), "System32", "reg.exe"),
    args,
    {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  return r.status === 0 ? r.stdout : null;
}
/** Derive a fixed-format, app-scoped machine identity from a raw OS machine ID. */
export function hashMachineId(raw: string): string {
  return createHash("sha256")
    .update("cadence-machine-id/1\0")
    .update(raw.trim().toLowerCase())
    .digest("hex");
}
export function parseLinuxMachineId(text: string): string | null {
  const id = text.trim();
  if (!/^[0-9a-f-]{16,64}$/i.test(id) || /^[0-]+$/.test(id)) return null;
  return hashMachineId(id);
}
export function parseMacMachineUuid(stdout: string): string | null {
  const match = /"IOPlatformUUID"\s*=\s*"([0-9a-f-]{36})"/i.exec(stdout);
  if (!match || /^[0-]+$/.test(match[1])) return null;
  return hashMachineId(match[1]);
}
export function parseWindowsMachineGuid(stdout: string): string | null {
  const match = /\bMachineGuid\s+REG_SZ\s+([0-9a-f-]{36})/i.exec(stdout);
  if (!match || /^[0-]+$/.test(match[1])) return null;
  return hashMachineId(match[1]);
}
export function parseWindowsBootId(stdout: string): string | null {
  const match = /\bBootId\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(stdout);
  if (!match) return null;
  const raw = match[1];
  const value = Number.parseInt(
    raw,
    raw.toLowerCase().startsWith("0x") ? 16 : 10,
  );
  return Number.isSafeInteger(value) && value >= 0 ? `win-boot:${value}` : null;
}
export function parseWindowsFileTime(stdout: string): string | null {
  const value = stdout.trim();
  if (!/^\d{17,20}$/.test(value)) return null;
  try {
    return BigInt(value) > WINDOWS_EPOCH_OFFSET_100NS ? `winft:${value}` : null;
  } catch {
    return null;
  }
}
export function windowsFileTimeToMs(value: string): number | null {
  if (!value.startsWith("winft:")) return null;
  const digits = value.slice("winft:".length);
  if (!/^\d{17,20}$/.test(digits)) return null;
  try {
    const ticks = BigInt(digits);
    if (ticks <= WINDOWS_EPOCH_OFFSET_100NS) return null;
    const ms = Number((ticks - WINDOWS_EPOCH_OFFSET_100NS) / 10_000n);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}
/** Parse `<pid>:<filetime>` lines emitted by the batched Windows process query. */
export function parseWindowsFileTimeBatch(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    const pid = Number(line.slice(0, sep).trim());
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) continue;
    const start = parseWindowsFileTime(line.slice(sep + 1));
    if (start) out.set(pid, start);
  }
  return out;
}

export type MachineRelation = "same" | "foreign" | "unknown";

let cachedMachine: string | null | undefined;
let machineRetryAfter = 0;
const MACHINE_RETRY_MS = 30_000;
/** Stable across hostname changes and reboots on this OS installation; null if unavailable. */
export function machineId(): string | null {
  if (cachedMachine !== undefined) {
    if (cachedMachine !== null || Date.now() < machineRetryAfter)
      return cachedMachine;
  }
  let resolved: string | null = null;
  let definitive = false;
  try {
    if (process.platform === "linux") {
      definitive = true;
      for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        try {
          const parsed = parseLinuxMachineId(readFileSync(path, "utf8"));
          if (parsed) {
            resolved = parsed;
            break;
          }
        } catch (error) {
          const code =
            error instanceof Error && "code" in error ? error.code : undefined;
          if (code !== "ENOENT") definitive = false;
        }
      }
    } else if (process.platform === "darwin") {
      const r = spawnSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (r.status === 0) {
        resolved = parseMacMachineUuid(r.stdout);
        definitive = true;
      }
    } else if (process.platform === "win32") {
      const out = windowsReg([
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
        "/v",
        "MachineGuid",
        "/reg:64",
      ]);
      if (out !== null) {
        resolved = parseWindowsMachineGuid(out);
        definitive = true;
      }
    } else {
      definitive = true;
    }
  } catch {
    resolved = null;
  }
  cachedMachine = resolved;
  machineRetryAfter =
    resolved === null && !definitive
      ? Date.now() + MACHINE_RETRY_MS
      : Number.POSITIVE_INFINITY;
  return cachedMachine;
}
/** Three-state machine identity check. When the mark carries a stable machine
 * ID and the local machine ID is readable, that comparison is authoritative
 * (surviving hostname changes and distinguishing identical hostnames). If the
 * mark carries a machine ID but the local machine ID cannot be read, returns
 * "unknown" (never "foreign") so callers probe live owners instead of treating
 * a transient read failure as another host. Legacy marks without `machine`
 * fall back to comparing hostnames. */
export function machineRelation(
  mark: Pick<ProcessMark, "host" | "machine">,
  current?: { machine?: string | null; host?: string },
): MachineRelation {
  const currentMachine =
    current && "machine" in current ? (current.machine ?? null) : machineId();
  if (mark.machine) {
    if (currentMachine === null) return "unknown";
    return mark.machine === currentMachine ? "same" : "foreign";
  }
  return mark.host === (current?.host ?? hostname()) ? "same" : "foreign";
}
export function sameMachine(
  mark: Pick<ProcessMark, "host" | "machine">,
  current?: { machine?: string | null; host?: string },
): boolean {
  return machineRelation(mark, current) === "same";
}

let cachedBoot: string | null | undefined;
/** Stable for the life of this kernel boot; null where the platform has none. */
export function bootId(): string | null {
  if (cachedBoot !== undefined) return cachedBoot;
  cachedBoot = null;
  try {
    if (process.platform === "linux") {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (/^[0-9a-f-]{36}$/.test(id)) cachedBoot = id;
    } else if (process.platform === "darwin") {
      const r = spawnSync("sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8",
        timeout: 2000,
      });
      const id = r.status === 0 ? r.stdout.trim() : "";
      if (/^[0-9A-Fa-f-]{36}$/.test(id)) cachedBoot = id;
    } else if (process.platform === "win32") {
      const out = windowsReg([
        "query",
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters",
        "/v",
        "BootId",
        "/reg:64",
      ]);
      if (out) cachedBoot = parseWindowsBootId(out);
    }
  } catch {
    cachedBoot = null;
  }
  return cachedBoot;
}
/** Two recorded process marks are consistent when every populated identity
 * field agrees (`pid`, `host`, and optional `machine`/`boot`/`started`). */
export function sameRecordedIdentity(
  a: Pick<ProcessMark, "pid" | "host" | "machine" | "boot" | "started">,
  b: Pick<ProcessMark, "pid" | "host" | "machine" | "boot" | "started">,
): boolean {
  if (a.pid !== b.pid || a.host !== b.host) return false;
  if (a.machine && b.machine && a.machine !== b.machine) return false;
  if (a.boot && b.boot && a.boot !== b.boot) return false;
  if (a.started && b.started && a.started !== b.started) return false;
  return true;
}

/** Wall-clock boot time in ms. */
function bootTime(): number {
  if (process.platform === "linux")
    try {
      const line = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
      if (line) return Number(line[1]) * 1000;
    } catch {
      /* fall back below */
    }
  return Date.now() - uptime() * 1000;
}
function linuxStat(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name may contain spaces and parentheses; fields follow the last ')'.
    return stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(" ");
  } catch {
    return null;
  }
}
/** Clock-independent start identity of a running process, or null. */
export function processStart(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2147483647) return null;
  if (process.platform === "linux") {
    const fields = linuxStat(pid);
    // Field 22 (starttime) is the 20th after the command name.
    const ticks = fields?.[19];
    return ticks && /^\d+$/.test(ticks) ? `ticks:${ticks}` : null;
  }
  if (process.platform === "darwin") {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      env: { ...process.env, LC_ALL: "C" },
    });
    const value = r.status === 0 ? r.stdout.trim() : "";
    return value ? `lstart:${value}` : null;
  }
  if (process.platform === "win32") {
    // Process.StartTime reads _EPROCESS.CreateTime (UTC FILETIME recorded once
    // at process creation; unchanged by later clock or timezone changes).
    const r = spawnSync(
      win32.join(
        windowsSystemRoot(),
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-NoLogo",
        "-Command",
        `try { [Console]::WriteLine([System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc()) } catch {}`,
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return r.status === 0 ? parseWindowsFileTime(r.stdout) : null;
  }
  return null;
}
/** Approximate wall-clock start in ms, for legacy marks without `started`. */
function processStartMs(pid: number): number | null {
  if (process.platform === "linux") {
    const ticks = linuxStat(pid)?.[19];
    return ticks && /^\d+$/.test(ticks)
      ? bootTime() + (Number(ticks) * 1000) / LINUX_TICKS_PER_SECOND
      : null;
  }
  const start = processStart(pid);
  if (start?.startsWith("lstart:")) {
    const ms = Date.parse(start.slice("lstart:".length));
    return Number.isFinite(ms) ? ms : null;
  }
  if (start?.startsWith("winft:")) return windowsFileTimeToMs(start);
  return null;
}
let cachedSelf: string | null | undefined;
/** This process's mark for a new lock. */
export function selfMark(): ProcessMark {
  cachedSelf ??= processStart(process.pid);
  return {
    pid: process.pid,
    host: hostname(),
    machine: machineId(),
    boot: bootId(),
    started: cachedSelf,
  };
}
function probe(pid: number): "alive" | "absent" | "error" {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    // On POSIX, EPERM means the PID belongs to another UID; Cadence state is
    // private to one account, so that process cannot be the holder. On Windows
    // the same user can run elevated and standard processes sharing %LOCALAPPDATA%,
    // so only ESRCH proves absence; EPERM/EACCES stays unknown (fail-closed).
    if (code === "ESRCH") return "absent";
    if (code === "EPERM" && process.platform !== "win32") return "absent";
    return "error";
  }
}
function windowsProcessStartsAsync(
  pids: readonly number[],
  signal?: AbortSignal,
): Promise<Map<number, string>> {
  const unique = [
    ...new Set(
      pids.filter(
        (pid) => Number.isSafeInteger(pid) && pid >= 1 && pid <= 2147483647,
      ),
    ),
  ];
  if (!unique.length || signal?.aborted) return Promise.resolve(new Map());
  const command = `foreach ($id in @(${unique.join(",")})) { try { $ft = [System.Diagnostics.Process]::GetProcessById($id).StartTime.ToFileTimeUtc(); [Console]::WriteLine(([string]$id + ':' + $ft)) } catch {} }`;
  return new Promise((resolve) => {
    execFile(
      win32.join(
        windowsSystemRoot(),
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", command],
      {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        signal,
      },
      (error, stdout) => {
        resolve(error ? new Map() : parseWindowsFileTimeBatch(stdout));
      },
    );
  });
}
function classifyHolder(
  mark: ProcessMark,
  writtenAt: number | undefined,
  getStart: (pid: number) => string | null,
  getStartMs: (pid: number) => number | null,
  current?: { machine?: string | null; host?: string; boot?: string | null },
): Holder {
  const relation = machineRelation(mark, current);
  if (relation === "foreign") return { state: "foreign", reboot: false };
  if (relation === "unknown") return { state: "unknown", reboot: false };
  const boot = current && "boot" in current ? (current.boot ?? null) : bootId();
  if (mark.boot && boot && mark.boot !== boot)
    return { state: "dead", reboot: true };
  const legacyEarlierBoot =
    !mark.boot &&
    writtenAt !== undefined &&
    writtenAt < bootTime() - LEGACY_BOOT_MARGIN_MS;
  if (mark.pid === process.pid) {
    // Our own PID: either this process wrote it, or an earlier process with
    // the same number did (PIDs restart after a reboot, and a container's
    // first process always has the same one).
    const self = selfMark().started;
    if (mark.started && self)
      return mark.started === self ? live() : dead(legacyEarlierBoot);
    const ownStart = Date.now() - process.uptime() * 1000;
    return writtenAt !== undefined && writtenAt < ownStart - REUSE_SLACK_MS
      ? dead(legacyEarlierBoot)
      : live();
  }
  const seen = probe(mark.pid);
  if (seen === "absent") return { state: "dead", reboot: legacyEarlierBoot };
  if (seen === "error") return { state: "unknown", reboot: false };
  if (mark.started) {
    const now = getStart(mark.pid);
    if (now) return now === mark.started ? live() : dead(legacyEarlierBoot);
    // The process may have exited between the probe and this read.
    return probe(mark.pid) === "absent"
      ? dead(legacyEarlierBoot)
      : { state: "unknown", reboot: false };
  }
  // Legacy mark: the holder must have started before it wrote its lock.
  const startedAt = getStartMs(mark.pid);
  if (startedAt !== null && writtenAt !== undefined)
    return startedAt > writtenAt + REUSE_SLACK_MS
      ? dead(legacyEarlierBoot)
      : live();
  if (legacyEarlierBoot) return dead(true);
  return startedAt === null ? { state: "unknown", reboot: false } : live();
}
/** Classify the writer of a lock. `writtenAt` is the lock file's mtime. */
export function holderState(
  mark: ProcessMark,
  writtenAt?: number,
  current?: { machine?: string | null; host?: string; boot?: string | null },
): Holder {
  return classifyHolder(mark, writtenAt, processStart, processStartMs, current);
}
/** Non-blocking batched classification for high-frequency readonly scans
 * (such as activity discovery). On Windows, queries all distinct live PIDs in
 * one async PowerShell call rather than blocking the event loop per PID.
 * Never caches across calls; lock recovery and process termination continue
 * to use fresh `holderState()` verification. */
export async function holderStatesAsync(
  items: readonly { mark: ProcessMark; writtenAt?: number }[],
  signal?: AbortSignal,
): Promise<Holder[]> {
  if (!items.length) return [];
  if (process.platform !== "win32")
    return items.map((item) => holderState(item.mark, item.writtenAt));
  const boot = bootId();
  const needPids: number[] = [];
  for (const { mark } of items) {
    if (machineRelation(mark) !== "same") continue;
    if (mark.boot && boot && mark.boot !== boot) continue;
    if (mark.pid === process.pid) continue;
    if (probe(mark.pid) === "alive") needPids.push(mark.pid);
  }
  const starts = await windowsProcessStartsAsync(needPids, signal);
  return items.map(({ mark, writtenAt }) =>
    classifyHolder(
      mark,
      writtenAt,
      (pid) => starts.get(pid) ?? null,
      (pid) => {
        const value = starts.get(pid);
        return value ? windowsFileTimeToMs(value) : null;
      },
    ),
  );
}
function live(): Holder {
  return { state: "live", reboot: false };
}
function dead(reboot: boolean): Holder {
  return { state: "dead", reboot };
}
/** mtime (ms) from a PrivateFiles stamp (`...:ctimeMs:mtimeMs`). */
export function stampTime(stamp: string): number | undefined {
  const value = Number(stamp.slice(stamp.lastIndexOf(":") + 1));
  return Number.isFinite(value) ? value : undefined;
}
/** Optional mark fields when decoding an existing lock. */
export function decodeMarkFields(o: Record<string, unknown>): {
  machine: string | null;
  boot: string | null;
  started: string | null;
} {
  const field = (value: unknown) =>
    typeof value === "string" && value.length <= 128 ? value : null;
  return {
    machine: field(o.machine),
    boot: field(o.boot),
    started: field(o.started),
  };
}
/** Ask every process in a group to stop, then force it. Resolves true once
 * the group is empty (or the recorded original process exited/reused); false
 * if it is still present or cannot be safely identified. When `mark` is
 * supplied, re-verifies exact start/machine identity before SIGTERM and before
 * SIGKILL so a reused or foreign PID is never signaled. */
export async function stopProcessGroup(
  pgid: number,
  waitMs = 5000,
  mark?: ProcessMark,
): Promise<boolean> {
  const groupGone = () => {
    try {
      process.kill(process.platform === "win32" ? pgid : -pgid, 0);
      return false;
    } catch (error) {
      return (
        error instanceof Error && "code" in error && error.code === "ESRCH"
      );
    }
  };
  const checkIdentity = (): "signal" | "gone" | "unsafe" => {
    if (!mark) return groupGone() ? "gone" : "signal";
    if (!mark.started || mark.pid !== pgid) return "unsafe";
    const state = holderState(mark);
    if (state.state === "foreign" || state.state === "unknown") return "unsafe";
    if (state.state === "dead") {
      if (state.reboot) return "gone";
      // If the leader PID is alive again, it was reused by another process:
      // the original worker already exited; never signal the reused PID/group.
      if (probe(pgid) === "alive") return "gone";
      if (process.platform === "win32") return "gone";
      return groupGone() ? "gone" : "signal";
    }
    return "signal";
  };
  const send = (signal: NodeJS.Signals): "sent" | "gone" | "unsafe" => {
    const allowed = checkIdentity();
    if (allowed !== "signal") return allowed;
    try {
      if (process.platform === "win32") process.kill(pgid, signal);
      else process.kill(-pgid, signal);
    } catch {
      /* already gone, or the next check reports it */
    }
    return "sent";
  };
  const initial = checkIdentity();
  if (initial === "gone") return true;
  if (initial === "unsafe") return false;
  if (send("SIGTERM") === "unsafe") return false;
  const deadline = Date.now() + waitMs;
  let escalated = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const current = checkIdentity();
    if (current === "gone") return true;
    if (current === "unsafe") return false;
    if (!escalated && Date.now() > deadline - waitMs / 2) {
      escalated = true;
      if (send("SIGKILL") === "unsafe") return false;
    }
  }
  const finalSend = send("SIGKILL");
  if (finalSend === "gone") return true;
  if (finalSend === "unsafe") return false;
  await new Promise((resolve) => setTimeout(resolve, 200));
  return checkIdentity() === "gone";
}
