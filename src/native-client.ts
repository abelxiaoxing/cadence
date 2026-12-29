/** Native attachment only. No SDK/auth resolution, worker or storage mutation. */

import { existsSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Agent, Dispatcher1Wrapper } from "undici";
import { nativeBuild } from "./native-build.ts";
import { ServiceCoordination } from "./service/coordination.ts";
import { ServiceClient } from "./service-client.ts";
import { ContractError, type SessionBootstrap } from "./service-contract.ts";
import { HttpServiceTransport } from "./service-http-client.ts";
import { effectiveWorkspace } from "./workspace.ts";

export const MANAGEMENT_GUIDANCE =
  "Cadence owner absent or unavailable. Start it with cadence start --workspace <path> (it recovers automatically from an unclean shutdown), or inspect it with cadence status --verbose --workspace <path>. No service was started and no embedded executor is available.";

const UNIT = "cadence.service";
const LABEL = "com.abelxiaoxing.cadence";
/** Exists only when systemd booted the machine (sd_booted); without it there
 * is no user manager, and `server install` reports unavailable. */
const SYSTEMD_BOOTED = "/run/systemd/system";
const xdg = (value: string | undefined, fallback: string) =>
  value && isAbsolute(value) ? value : fallback;
/** The definition `cadence server install` writes, or undefined without a
 * supported user service manager. */
function definition(o: AutostartObservation): string | undefined {
  switch (o.platform) {
    case "linux":
      return existsSync(o.systemd)
        ? o.uid === 0
          ? join(o.systemUnitDirectory ?? "/etc/systemd/system", UNIT)
          : join(
              xdg(o.env.XDG_DATA_HOME, join(o.home, ".local", "share")),
              "systemd",
              "user",
              UNIT,
            )
        : undefined;
    case "darwin":
      return join(o.home, "Library", "LaunchAgents", `${LABEL}.plist`);
    case "win32":
      return join(
        xdg(o.env.LOCALAPPDATA, join(o.home, "AppData", "Local")),
        "cadence-server",
        "cadence.vbs",
      );
    default:
      return undefined;
  }
}
const bootStart = (o: AutostartObservation) =>
  o.platform === "linux" && (o.uid === 0 || o.env.CADENCE_LINGER !== "0");
/** Pi's managed copy puts no `cadence` bin on PATH; CADENCE_LINGER=0 keeps
 * the suggested command login-only, too. */
const cliCommand = (o: AutostartObservation) =>
  piUserCopy(o)
    ? `node ${JSON.stringify(join(o.root, "src", "service-cli.mjs"))}`
    : "cadence";
const installCommand = (o: AutostartObservation) =>
  `${cliCommand(o)} server install${o.platform === "linux" && o.uid === 0 ? " --system" : o.platform === "linux" && o.env.CADENCE_LINGER === "0" ? " --no-linger" : ""}`;
/** The explicit command that stops one project owner. Text only. */
export function projectStopCommand(
  workspace: string,
  o: AutostartObservation = hostObservation(),
): string {
  return `${cliCommand(o)} stop --workspace ${JSON.stringify(workspace)}`;
}

/** Name the explicit command while no background service is registered.
 * Reads paths only. */
export function autostartHint(
  o: AutostartObservation = hostObservation(),
): string {
  const path = definition(o);
  if (!path || existsSync(path)) return "";
  return `\nTo run the shared service and WebUI (default http://127.0.0.1:17423) ${bootStart(o) ? "at boot" : "at login"}: ${installCommand(o)}`;
}

export interface AutostartObservation {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Package root; installed copies, not checkouts, get the startup notice. */
  root: string;
  /** logind keeps one flag file per lingering user name. */
  lingerFile: string;
  /** Exists only on a systemd-booted machine. */
  systemd: string;
  uid?: number;
  /** Only supplied by readonly observation tests. */
  systemUnitDirectory?: string;
}
function hostObservation(): AutostartObservation {
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    // No passwd entry: linger is unobservable, so it reads as off.
  }
  return {
    platform: process.platform,
    env: process.env,
    home: homedir(),
    root: fileURLToPath(new URL("..", import.meta.url)),
    lingerFile: user ? join("/var/lib/systemd/linger", user) : "",
    systemd: SYSTEMD_BOOTED,
    uid: process.getuid?.(),
  };
}
/** Same selection as Pi's getAgentDir: PI_CODING_AGENT_DIR or ~/.pi/agent. */
function piUserCopy(o: AutostartObservation): boolean {
  const selected = o.env.PI_CODING_AGENT_DIR;
  const agent = !selected
    ? join(o.home, ".pi", "agent")
    : resolve(
        selected === "~"
          ? o.home
          : selected.startsWith("~/")
            ? join(o.home, selected.slice(2))
            : selected,
      );
  try {
    const managed = join(
      agent,
      "npm",
      "node_modules",
      "@abelxiaoxing",
      "cadence",
    );
    return realpathSync(managed) === realpathSync(o.root);
  } catch {
    return false;
  }
}
/** An npm or Pi package copy; a checkout loaded with `pi -e` is explicit by design. */
function installedCopy(o: AutostartObservation): boolean {
  return piUserCopy(o) || resolve(o.root).split(sep).includes("node_modules");
}
/** Startup-card warning while the background service needs a human step.
 * Path observations only: nothing is created, spawned or started. A machine
 * without a supported user service manager, a disabled or (also runtime-)
 * masked Linux unit and CADENCE_AUTOSTART=0 are quiet; CADENCE_LINGER=0 never
 * suggests linger. */
export function autostartNotice(
  o: AutostartObservation = hostObservation(),
): string | undefined {
  if (o.env.CADENCE_AUTOSTART === "0") return;
  const path = definition(o);
  if (!path) return;
  if (!existsSync(path))
    return installedCopy(o)
      ? `Cadence服务：后台服务未安装，WebUI（默认 http://127.0.0.1:17423）不会运行。安装并${bootStart(o) ? "开机" : "登录后"}自启：${installCommand(o)}`
      : undefined;
  if (o.platform !== "linux" || o.uid === 0) return;
  const config = xdg(o.env.XDG_CONFIG_HOME, join(o.home, ".config"));
  const user = join(config, "systemd", "user");
  const runtime = o.env.XDG_RUNTIME_DIR;
  if (
    existsSync(join(user, UNIT)) ||
    (runtime &&
      isAbsolute(runtime) &&
      existsSync(join(runtime, "systemd", "user", UNIT))) ||
    !existsSync(join(user, "default.target.wants", UNIT)) ||
    o.env.CADENCE_LINGER === "0" ||
    existsSync(o.lingerFile)
  )
    return;
  return "Cadence服务：linger 未开启，仅在登录后启动、注销时停止。开机启动：loginctl enable-linger";
}

/** Pi exits right after its session_shutdown handlers settle. An unsent
 * detach leaves the attachment holding one of the owner's viewer slots until
 * its idle expiry, so a departing session waits briefly for the detach; a
 * slow or absent owner never holds Pi's quit longer than `ms`. */
export async function departure(detaching: Promise<void>, ms = 1500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    detaching.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

interface NativeAttachment {
  owner: ServiceCoordination;
  epoch: string;
  network: Agent;
  networkClose?: Promise<void>;
  transport: HttpServiceTransport;
  client: ServiceClient;
  session?: SessionBootstrap;
}

export class NativeConnection {
  private attachment?: NativeAttachment;
  private pending?:
    | { kind: "attach"; cwd: string; promise: Promise<ServiceClient> }
    | { kind: "refresh"; promise: Promise<SessionBootstrap> }
    | { kind: "detach"; promise: Promise<void> };

  get client() {
    return !this.pending || this.pending.kind === "refresh"
      ? this.attachment?.client
      : undefined;
  }
  get session() {
    return this.client && this.attachment?.session;
  }
  // Reserve the entire transition synchronously, including any preceding
  // release. Only the last queued transition can make the connection idle.
  private after<T>(previous: Promise<unknown>, start: () => Promise<T>) {
    const promise = previous.then(start).finally(() => {
      if (this.pending?.promise === promise) this.pending = undefined;
    });
    return promise;
  }
  attach(cwd: string): Promise<ServiceClient> {
    if (this.pending?.kind === "attach" && this.pending.cwd === cwd)
      return this.pending.promise;
    const promise = this.after(this.detach(), () => this.open(cwd));
    this.pending = { kind: "attach", cwd, promise };
    return promise;
  }
  private async open(cwd: string): Promise<ServiceClient> {
    // Bind registry observation to this owner, never the next session's cwd.
    const owner = new ServiceCoordination(effectiveWorkspace(cwd).workspace);
    const access = owner.localAccess();
    const transport = new HttpServiceTransport({
      origin: access.endpoint,
      localCapability: access.capability,
      build: nativeBuild,
      // Bound finite requests, not the entire streaming archive. Export keeps
      // caller cancellation and the owner's download-idle policy, like WebUI.
      requestTimeoutMs: 10000,
      // Local capability MUST stay on direct numeric loopback even when the Pi
      // process routes provider auth through a proxy. Public per-request Node
      // dispatcher only: never replace/restore the parent's global dispatcher.
      fetch: (url, init) =>
        globalThis.fetch(url, Object.assign({}, init, { dispatcher })),
    });
    // Node 22/24 built-in fetch bundles undici 6/7, whose legacy handlers an
    // undici 8 Agent rejects. The public wrapper adapts them on every line.
    const network = new Agent();
    const dispatcher = new Dispatcher1Wrapper(network);
    const client = new ServiceClient(transport);
    const attachment = {
      owner,
      epoch: access.epoch,
      network,
      transport,
      client,
    };
    this.attachment = attachment;
    await this.readSession(attachment);
    return client;
  }
  refresh(): Promise<SessionBootstrap> {
    if (this.pending?.kind === "refresh") return this.pending.promise;
    if (this.pending?.kind === "attach")
      return this.pending.promise.then((client) => {
        const attachment = this.attachment;
        if (attachment?.client !== client || !attachment.session)
          throw new ContractError("stale");
        return attachment.session;
      });
    const attachment = this.attachment;
    if (this.pending || !attachment?.session)
      return Promise.reject(new ContractError("unavailable"));
    const promise = this.after(Promise.resolve(), () =>
      this.readSession(attachment),
    );
    this.pending = { kind: "refresh", promise };
    return promise;
  }
  private async readSession(attachment: NativeAttachment) {
    const reply = await attachment.client.session();
    if (reply.kind === "error") throw new ContractError(reply.error.code);
    if (
      reply.value.authority !== "local" ||
      reply.value.epoch !== attachment.epoch
    )
      throw new ContractError("stale");
    attachment.session = reply.value;
    return reply.value;
  }
  /** Forget an attachment only when the registry proves its owner instance is
   * gone: absent, stopped, or replaced by another epoch. Its slot ended with
   * that process, so no detach request is sent and a later attach may proceed.
   * A live or unobservable same-epoch owner keeps the exact attachment. */
  forgetSuperseded(): boolean {
    const attachment = this.attachment;
    if (!attachment || this.pending || attachment.networkClose) return false;
    let observed: { status: string; epoch?: string | null };
    try {
      observed = attachment.owner.inspect();
    } catch {
      return false;
    }
    const epoch = observed.epoch;
    const gone =
      observed.status === "absent" ||
      (observed.status === "stopped" &&
        (epoch === null || epoch === attachment.epoch)) ||
      (typeof epoch === "string" && epoch !== attachment.epoch);
    if (!gone) return false;
    this.attachment = undefined;
    void attachment.network.close().catch(() => {});
    return true;
  }
  detach(): Promise<void> {
    if (this.pending?.kind === "detach") return this.pending.promise;
    if (!this.pending && !this.attachment) return Promise.resolve();
    // Even a lost bootstrap reply may have allocated a slot. Wait for the
    // writer, then release its exact transport before any later open can run.
    const settled = this.pending?.promise.catch(() => {}) ?? Promise.resolve();
    const promise = this.after(settled, async () => {
      const attachment = this.attachment;
      if (!attachment) return;
      attachment.session = undefined;
      await attachment.transport.detach();
      attachment.networkClose ??= Promise.resolve().then(() =>
        attachment.network.close(),
      );
      await attachment.networkClose;
      this.attachment = undefined;
    });
    this.pending = { kind: "detach", promise };
    return promise;
  }
}
