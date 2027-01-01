import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnvFile } from "../skills/_shared/load-config.mjs";
import { CONFIG_TEMPLATE } from "../src/install-config.ts";
import { autostartHint, autostartNotice } from "../src/native-client.ts";
import * as autostart from "../src/service/autostart.ts";
import {
  type AutostartSystem,
  autostartStatus,
  buildUnit,
  configureAutostart,
  removeAutostart,
  serviceConfigPath,
  servicePath,
  serviceUnit,
  stopAutostart,
  unitPath,
} from "../src/service/autostart.ts";
import {
  managementMain,
  ownerResponsive,
  serviceStatus,
  stopService,
} from "../src/service/cli.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { GatewayStore } from "../src/service/gateway-store.ts";
import {
  buildPlist,
  configureLaunchAgent,
  launchAgentStatus,
  plistPath,
  removeLaunchAgent,
  stopLaunchAgent,
} from "../src/service/launchd.ts";
import { bootId, machineId, selfMark } from "../src/service/liveness.ts";
import {
  buildLauncher,
  configureLoginRun,
  launcherCliPath,
  launcherEnvironment,
  launcherPath,
  launcherServerConfig,
  launcherWorkspace,
  loginRunStatus,
  RUN_KEY,
  removeLoginRun,
  stopLoginRun,
} from "../src/service/login-run.ts";
import {
  createOwnerControl,
  runLiveGatewayProjectStops,
  stopAssociatedProject,
  stopFromTerminal,
} from "../src/service/owner-control.ts";
import { encoded, hash } from "../src/service/private-files.ts";
import { RecoveryLog } from "../src/service/recovery-log.ts";
import {
  ensureServerConfig,
  serverConfigPath,
} from "../src/service/server-config.ts";
import { createInitialStopSettlement } from "../src/service/stop-settlement.ts";
import {
  configureSystemService,
  stopSystemService,
  systemServiceStatus,
} from "../src/service/system-service.ts";
import { publicError } from "../src/service-contract.ts";

const repository = fileURLToPath(new URL("..", import.meta.url));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function temporary(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** Exercise the real CLI against a controlled host, never the enclosing
 * service manager. HOME alone cannot isolate the parent's cgroup. */
async function managedServer(s: AutostartSystem, ...argv: string[]) {
  const previousExit = process.exitCode;
  let stdout = "",
    stderr = "";
  const host = vi.spyOn(autostart, "hostSystem").mockReturnValue(s);
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    process.exitCode = 0;
    await managementMain(
      ["server", ...argv],
      new URL("../src/service-host.mjs", import.meta.url),
    );
    return { status: process.exitCode, stdout, stderr };
  } finally {
    process.exitCode = previousExit;
    host.mockRestore();
    out.mockRestore();
    err.mockRestore();
  }
}

const AGENT = "com.abelxiaoxing.cadence";
const APPROVED =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
interface Fake {
  s: AutostartSystem;
  home: string;
  calls: string[];
  unit: string;
  state: {
    enabled: string;
    active: boolean;
    linger: boolean | undefined;
    /** launchd job loaded; launchd or Windows owner running */
    loaded: boolean;
    running: boolean;
    disabled: boolean;
    run: boolean;
    approved?: string;
  };
  /** interactive flag of each enable-linger attempt */
  lingerAttempts: boolean[];
  /** what the authenticated orderly Stop answers */
  stop: { reply: string };
}
/** npm global layout (<prefix>/lib/node_modules/@abelxiaoxing/cadence) with
 * its optional Pi SDK. */
function fake(
  options: {
    platform?: NodeJS.Platform;
    auth?: boolean;
    sdk?: boolean;
    /** logind allows enable-linger without a password prompt */
    lingerAllowed?: boolean;
    /** the prompted attempt succeeds */
    lingerPrompt?: boolean;
  } = {},
): Fake {
  const home = temporary("cadence-server-");
  const agent = join(home, ".pi", "agent");
  const root = join(
    home,
    "prefix",
    "lib",
    "node_modules",
    "@abelxiaoxing",
    "cadence",
  );
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(agent, { recursive: true });
  if (options.auth !== false) writeFileSync(join(agent, "auth.json"), "{}");
  if (options.sdk !== false)
    for (const name of ["pi-coding-agent", "pi-ai"]) {
      const sdk = join(root, "node_modules", "@earendil-works", name);
      mkdirSync(sdk, { recursive: true });
      writeFileSync(join(sdk, "package.json"), "{}");
    }
  const platform = options.platform ?? "linux";
  const calls: string[] = [];
  const state: Fake["state"] = {
    enabled: "not-found",
    active: false,
    linger: false,
    loaded: false,
    running: false,
    disabled: false,
    run: false,
  };
  const lingerAttempts: boolean[] = [];
  const stop = { reply: "stopped" };
  const s: AutostartSystem = {
    platform,
    env: {
      PATH: `${root}/node_modules/.bin:/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin:/home/u/.bun/bin:/usr/bin:/usr/bin`,
      LANG: "C.UTF-8",
      ...(platform === "win32"
        ? { LOCALAPPDATA: join(home, "AppData", "Local") }
        : {}),
    },
    home,
    node: "/usr/bin/node",
    root,
    unit: "cadence.service",
    uid: 501,
    cgroup: () => undefined,
    systemctl(args) {
      calls.push(args.join(" "));
      if (args[0] === "is-enabled")
        return {
          status: state.enabled === "enabled" ? 0 : 1,
          stdout: `${state.enabled}\n`,
        };
      if (args[0] === "is-active")
        return {
          status: state.active ? 0 : 3,
          stdout: state.active ? "active\n" : "inactive\n",
        };
      if (args[0] === "enable") state.enabled = "enabled";
      if (args[0] === "start") state.active = true;
      if (args[0] === "stop") state.active = false;
      if (args.join(" ") === "disable --now cadence.service") {
        state.enabled = "disabled";
        state.active = false;
      }
      return { status: 0, stdout: "" };
    },
    linger: () => state.linger,
    enableLinger(interactive) {
      calls.push(interactive ? "enable-linger --prompt" : "enable-linger");
      lingerAttempts.push(interactive);
      const ok = interactive
        ? options.lingerPrompt !== false
        : options.lingerAllowed !== false;
      if (ok) state.linger = true;
      return ok;
    },
    launchctl(args) {
      calls.push(`launchctl ${args.join(" ")}`);
      switch (args[0]) {
        case "print":
          return {
            status: state.loaded ? 0 : 113,
            stdout: state.loaded
              ? `${args[1]} = {\n\tstate = ${state.running ? "running" : "not running"}\n}\n`
              : "",
          };
        case "print-disabled":
          return {
            status: 0,
            stdout: `disabled services = {\n${state.disabled ? `\t"${AGENT}" => disabled\n` : ""}}\n`,
          };
        case "bootout":
          state.loaded = false;
          state.running = false;
          break;
        case "enable":
          state.disabled = false;
          break;
        case "bootstrap":
          if (state.disabled) return { status: 119, stdout: "" };
          state.loaded = true;
          state.running = true;
      }
      return { status: 0, stdout: "" };
    },
    reg(args) {
      calls.push(`reg ${args.join(" ")}`);
      const approved = args[1] === APPROVED;
      if (args[0] === "query") {
        const value = approved
          ? state.approved && `REG_BINARY    ${state.approved}`
          : state.run && "REG_SZ    (data)";
        return value
          ? { status: 0, stdout: `\r\n    Cadence    ${value}\r\n` }
          : { status: 1, stdout: "" };
      }
      if (args[0] === "add") state.run = true;
      if (args[0] === "delete") {
        if (approved) state.approved = undefined;
        else state.run = false;
      }
      return { status: 0, stdout: "" };
    },
    launch(path) {
      calls.push(`launch ${path}`);
      state.running = true;
      return true;
    },
    async stopOwner(workspace) {
      calls.push(`stop-owner ${workspace}`);
      if (stop.reply === "stopped") state.running = false;
      return stop.reply;
    },
    async ownerStatus(workspace) {
      calls.push(`owner-status ${workspace}`);
      return state.running ? "alive" : "absent";
    },
  };
  const unit = join(
    home,
    ".local",
    "share",
    "systemd",
    "user",
    "cadence.service",
  );
  return { s, home, calls, unit, state, lingerAttempts, stop };
}

// systemd user units are Linux-only; the generated file uses Linux paths/PATH.
describe.skipIf(process.platform !== "linux")("systemd user service", () => {
  it("install writes the unit, enables it, starts a project-less workbench on the default route and lingers without a prompt", async () => {
    const f = fake();
    expect(await configureAutostart(f.s, "install", undefined, true)).toEqual({
      status: "started",
      unit: f.unit,
      workspace: null,
      linger: "enabled",
    });
    expect(f.lingerAttempts).toEqual([false]);
    expect(existsSync(join(f.home, "cadence"))).toBe(false);
    expect(f.calls).toEqual([
      "show-environment",
      "is-enabled cadence.service",
      "is-active cadence.service",
      "daemon-reload",
      "enable cadence.service",
      "reset-failed cadence.service",
      "start cadence.service",
      "enable-linger",
    ]);
    const text = readFileSync(f.unit, "utf8");
    const cli = join(f.s.root, "src", "service-cli.mjs");
    const config = join(f.home, ".pi", "agent", "cadence", ".env");
    expect(text).toMatch(
      /^# Generated by @abelxiaoxing\/cadence; `cadence server install`/,
    );
    expect(text).toContain(
      `ExecStart="/usr/bin/node" "${cli}" "workbench" "start" "--foreground" "--server-config" "${config}"\n`,
    );
    expect(text).toContain(
      `ExecStop=-"/usr/bin/node" "${cli}" "workbench" "stop" "--server-config" "${config}"`,
    );
    expect(text).toContain(`WorkingDirectory=${f.s.root}\n`);
    expect(text).toContain(`ConditionPathExists=${cli}\n`);
    expect(text).not.toContain(
      `ConditionPathExists=${join(f.home, ".pi", "agent", "auth.json")}\n`,
    );
    for (const name of ["pi-coding-agent", "pi-ai"])
      expect(text).not.toContain(
        `ConditionPathExists=${join(f.s.root, "node_modules", "@earendil-works", name, "package.json")}\n`,
      );
    // npm lifecycle bins are not the user's search path.
    expect(text).toContain('Environment="PATH=/home/u/.bun/bin:/usr/bin"');
    expect(text).toContain('Environment="LANG=C.UTF-8"');
    expect(text).not.toContain("PI_CODING_AGENT_DIR");
    expect(text).toContain("KillMode=mixed\n");
    expect(text).toContain("RestartPreventExitStatus=78\n");
    expect(text).toContain("WantedBy=default.target\n");
    // No --port: CADENCE_PORT and CADENCE_TOKEN in the .env select them.
    expect(text).not.toContain("--port");
  });

  it("linger asks for a password only when logind needs authorization, after the start; opt-outs and an existing linger attempt nothing", async () => {
    const prompted = fake({ lingerAllowed: false });
    prompted.state.active = true;
    expect(
      await configureAutostart(prompted.s, "install", undefined, true),
    ).toMatchObject({ status: "started", linger: "enabled" });
    expect(prompted.lingerAttempts).toEqual([false, true]);
    // An interrupted password prompt must not leave the stopped owner down.
    expect(prompted.calls).toContain("stop cadence.service");
    expect(prompted.calls.slice(-3)).toEqual([
      "start cadence.service",
      "enable-linger",
      "enable-linger --prompt",
    ]);
    const refused = fake({ lingerAllowed: false, lingerPrompt: false });
    expect(
      (await configureAutostart(refused.s, "install", undefined, true)).linger,
    ).toBe("refused");
    const off = fake();
    expect(
      (await configureAutostart(off.s, "install", undefined, false)).linger,
    ).toBe("off");
    const on = fake();
    on.state.linger = true;
    expect(
      (await configureAutostart(on.s, "install", undefined, true)).linger,
    ).toBe("on");
    // No logind answer: nothing is reported or attempted.
    const unknown = fake();
    unknown.state.linger = undefined;
    expect(
      await configureAutostart(unknown.s, "install", undefined, true),
    ).not.toHaveProperty("linger");
    for (const g of [off, on, unknown]) expect(g.lingerAttempts).toEqual([]);
  });

  it("without Pi's auth.json the unit is enabled with boot start but not started, avoiding a quarantined first owner", async () => {
    const f = fake({ auth: false });
    const project = join(f.home, "project");
    mkdirSync(project);
    expect(
      await configureAutostart(f.s, "install", project, true),
    ).toMatchObject({
      status: "waiting-for-pi-login",
      linger: "enabled",
    });
    expect(f.calls).toContain("enable cadence.service");
    expect(f.calls).not.toContain("start cadence.service");
  });

  it("restart rewrites the unit with the current Node, stopping with the old definition first, and keeps workspace, enablement and linger", async () => {
    const f = fake();
    const ws = join(f.home, "projects", "kept");
    mkdirSync(ws, { recursive: true });
    await configureAutostart(f.s, "install", ws);
    f.calls.length = 0;
    f.s.node = "/opt/node-24/bin/node";
    expect(await configureAutostart(f.s, "restart")).toEqual({
      status: "started",
      unit: f.unit,
      workspace: ws,
    });
    expect(f.calls).toEqual([
      "show-environment",
      "is-enabled cadence.service",
      "is-active cadence.service",
      `stop-owner ${ws}`,
      "stop cadence.service",
      "daemon-reload",
      "reset-failed cadence.service",
      "start cadence.service",
    ]);
    expect(f.lingerAttempts).toEqual([]);
    expect(readFileSync(f.unit, "utf8")).toContain(
      'ExecStart="/opt/node-24/bin/node"',
    );
  });

  it("restart needs an installed unit and keeps disable and mask; install re-enables a disabled unit, never a masked one", async () => {
    const fresh = fake();
    expect(await configureAutostart(fresh.s, "restart")).toEqual({
      status: "absent",
    });
    expect(fresh.calls).toEqual(["show-environment"]);
    expect(existsSync(fresh.unit)).toBe(false);
    expect(existsSync(join(fresh.home, "cadence"))).toBe(false);
    const f = fake();
    await configureAutostart(f.s, "install");
    f.state.enabled = "disabled";
    f.state.active = false;
    f.calls.length = 0;
    expect((await configureAutostart(f.s, "restart")).status).toBe("started");
    expect(f.calls).not.toContain("enable cadence.service");
    expect(f.state.enabled).toBe("disabled");
    f.state.enabled = "masked";
    f.state.active = false;
    f.calls.length = 0;
    expect((await configureAutostart(f.s, "restart")).status).toBe("masked");
    expect(f.calls.at(-1)).toBe("daemon-reload");
    const masked = await configureAutostart(f.s, "install", undefined, true);
    expect(masked.status).toBe("masked");
    expect(masked).not.toHaveProperty("linger");
    expect(f.lingerAttempts).toEqual([]);
    f.state.enabled = "disabled";
    expect((await configureAutostart(f.s, "install")).status).toBe("started");
    expect(f.state.enabled).toBe("enabled");
  });

  it("a custom Pi agent directory is followed and baked for the service", async () => {
    const f = fake();
    const custom = join(f.home, "pi-agent");
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, "auth.json"), "{}");
    f.s.env.PI_CODING_AGENT_DIR = "~/pi-agent";
    expect((await configureAutostart(f.s, "install")).status).toBe("started");
    const text = readFileSync(f.unit, "utf8");
    expect(text).toContain(`Environment="PI_CODING_AGENT_DIR=${custom}"`);
    expect(text).not.toContain(
      `ConditionPathExists=${join(custom, "auth.json")}`,
    );
  });

  it("without a resolvable Pi SDK nothing is written", async () => {
    const f = fake({ sdk: false });
    const project = join(f.home, "project");
    mkdirSync(project);
    expect(await configureAutostart(f.s, "install", project)).toEqual({
      status: "missing-pi-sdk",
    });
    expect(f.calls).toEqual(["show-environment"]);
    expect(existsSync(f.unit)).toBe(false);
    expect(existsSync(join(f.home, "cadence"))).toBe(false);
  });

  it("foreign unit files and missing user managers are reported without effects", async () => {
    const f = fake();
    mkdirSync(join(f.unit, ".."), { recursive: true });
    writeFileSync(f.unit, "[Unit]\nDescription=mine\n");
    for (const result of [
      await configureAutostart(f.s, "install"),
      await configureAutostart(f.s, "restart"),
      await stopAutostart(f.s),
      await removeAutostart(f.s),
    ])
      expect(result).toEqual({ status: "foreign", unit: f.unit });
    expect(readFileSync(f.unit, "utf8")).toBe("[Unit]\nDescription=mine\n");
    expect(f.calls).toEqual(["show-environment", "show-environment"]);
    const g = fake();
    g.s.systemctl = (args) => {
      g.calls.push(args.join(" "));
      return { status: 1, stdout: "" };
    };
    expect(await configureAutostart(g.s, "install")).toEqual({
      status: "unavailable",
    });
    expect(existsSync(g.unit)).toBe(false);
  });

  it("explicit workspaces must be existing absolute directories", async () => {
    const f = fake();
    await expect(
      configureAutostart(f.s, "install", "relative/dir"),
    ).rejects.toThrow();
    await expect(
      configureAutostart(f.s, "install", join(f.home, "missing")),
    ).rejects.toThrow();
    expect(existsSync(f.unit)).toBe(false);
  });

  it("refuses a private-state ancestor without redirecting, and never creates a default workspace", async () => {
    const f = fake();
    await expect(configureAutostart(f.s, "install", "~")).rejects.toThrow();
    expect(existsSync(join(f.home, "cadence"))).toBe(false);
    expect(existsSync(f.unit)).toBe(false);
    const g = fake();
    g.s.env.XDG_STATE_HOME = join(g.home, "..", "state");
    expect(await configureAutostart(g.s, "install", "~")).toMatchObject({
      workspace: g.home,
    });
  });

  it("escapes systemd specifiers, variables and quotes; refuses control characters", () => {
    const text = buildUnit({
      node: "/usr/bin/node",
      cli: "/opt/a b/src/service-cli.mjs",
      workspace: '/w/100%$HOME"x',
      serverConfig: "/h/$s%.json",
      agentDir: "/p",
      sdk: [],
      environment: [["LANG", 'a"b\\c%']],
    });
    expect(text).toContain('WorkingDirectory=/w/100%%$HOME"x\n');
    expect(text).toContain(
      'ExecStart="/usr/bin/node" "/opt/a b/src/service-cli.mjs" "start" "--foreground" "--workspace" "/w/100%%$$HOME\\"x" "--server-config" "/h/$$s%%.json"\n',
    );
    expect(text).toContain('Environment="LANG=a\\"b\\\\c%%"');
    expect(() =>
      buildUnit({
        node: "/usr/bin/node",
        cli: "/c",
        workspace: "/w\nExecStartPre=/bin/false",
        serverConfig: "/s",
        agentDir: "/p",
        sdk: [],
        environment: [],
      }),
    ).toThrow();
  });

  it("servicePath drops npm lifecycle entries and relative entries", () => {
    expect(
      servicePath("/x/node_modules/.bin:relative:/npm/node-gyp-bin:/a:/b:/a"),
    ).toBe("/a:/b");
    expect(servicePath(undefined)).toBe("/usr/local/bin:/usr/bin:/bin");
  });

  it("stop settles orderly before systemctl stop and keeps the unit enabled; uninstall settles and deletes only the generated unit", async () => {
    const f = fake();
    await configureAutostart(f.s, "install");
    expect(autostartStatus(f.s)).toEqual({
      status: "active",
      enabled: "enabled",
      unit: f.unit,
      workspace: null,
      linger: "off",
    });
    f.calls.length = 0;
    expect(await stopAutostart(f.s)).toEqual({
      status: "stopped",
      unit: f.unit,
      workspace: null,
    });
    expect(f.calls).toEqual([
      "show-environment",
      "is-active cadence.service",
      "stop-owner null",
      "stop cadence.service",
    ]);
    expect(f.state.enabled).toBe("enabled");
    f.calls.length = 0;
    expect(await removeAutostart(f.s)).toEqual({
      status: "removed",
      unit: f.unit,
    });
    expect(f.calls).toEqual([
      "show-environment",
      "is-active cadence.service",
      "disable --now cadence.service",
      "daemon-reload",
      "reset-failed cadence.service",
    ]);
    expect(existsSync(f.unit)).toBe(false);
    expect(existsSync(join(f.home, "cadence"))).toBe(false);
    expect(await removeAutostart(f.s)).toEqual({ status: "absent" });
    expect(await stopAutostart(f.s)).toEqual({ status: "absent" });
    expect(autostartStatus(f.s)).toEqual({ status: "absent" });
  });

  it("refuses user stop/restart/uninstall when orderly owner stop is unsettled and treats activating/deactivating as active", async () => {
    const f = fake();
    await configureAutostart(f.s, "install");
    f.stop.reply = "quarantined";
    f.calls.length = 0;
    expect((await stopAutostart(f.s)).status).toBe("quarantined");
    expect(f.calls).not.toContain("stop cadence.service");
    expect((await removeAutostart(f.s)).status).toBe("quarantined");
    expect(f.calls).not.toContain("disable --now cadence.service");
    expect(existsSync(f.unit)).toBe(true);
    f.stop.reply = "stopped";
    for (const transient of ["activating", "deactivating"]) {
      const base = f.s.systemctl;
      f.s.systemctl = (args) =>
        args[0] === "is-active"
          ? { status: 3, stdout: `${transient}\n` }
          : base(args);
      f.calls.length = 0;
      expect((await stopAutostart(f.s)).status).toBe("stopped");
      expect(f.calls).toContain("stop-owner null");
      expect(f.calls).toContain("stop cadence.service");
      f.s.systemctl = base;
    }
  });

  it("the management CLI exposes the server commands and refuses others without effects", {
    tags: ["slow"],
  }, () => {
    const data = temporary("cadence-server-cli-");
    const cli = join(repository, "src", "service-cli.mjs");
    const env = { ...process.env, XDG_DATA_HOME: data };
    const run = (...argv: string[]) =>
      spawnSync(process.execPath, [cli, ...argv], { encoding: "utf8", env });
    const help = run("--help").stdout;
    expect(help).toContain(
      "cadence server install [--workspace PATH] [--no-linger]|status|restart|stop|uninstall",
    );
    // The `cadence-service` bin is the same client.
    const alias = spawnSync(
      process.execPath,
      [join(repository, "src", "cadence-service.mjs"), "--help"],
      { encoding: "utf8", env },
    );
    expect(alias.stdout).toBe(help);
    const status = run("server", "status");
    expect(status.stdout).toBe('{"status":"absent"}\n');
    expect(status.status).toBe(0);
    for (const argv of [
      ["server", "refresh"],
      ["server", "stop", "--workspace", data],
      ["autostart", "install"],
    ]) {
      const refused = run(...argv);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toBe(
        'Cadence did not understand the command or one of its paths (see cadence --help).\n{"error":"service-refused","code":"invalid"}\n',
      );
    }
    expect(readdirSync(data)).toEqual([]);
  });
});

// launchd paths and the baked PATH are POSIX; Windows splits PATH on `;`.
describe.skipIf(process.platform === "win32")("macOS LaunchAgent", () => {
  it("install writes a login agent without KeepAlive and loads it, which starts a project-less workbench", async () => {
    const f = fake({ platform: "darwin" });
    const path = plistPath(f.s);
    const ws = null;
    expect(await configureLaunchAgent(f.s, "install")).toEqual({
      status: "started",
      unit: path,
      workspace: ws,
    });
    expect(path).toBe(
      join(f.home, "Library", "LaunchAgents", `${AGENT}.plist`),
    );
    expect(f.calls).toEqual([
      `launchctl print gui/501/${AGENT}`,
      `launchctl enable gui/501/${AGENT}`,
      `launchctl bootstrap gui/501 ${path}`,
    ]);
    const text = readFileSync(path, "utf8");
    const cli = join(f.s.root, "src", "service-cli.mjs");
    expect(text).toMatch(
      /^<\?xml version="1.0" encoding="UTF-8"\?>\n<!-- Generated by @abelxiaoxing\/cadence/,
    );
    expect(text).toContain(
      [
        "\t<array>",
        "\t\t<string>/usr/bin/node</string>",
        `\t\t<string>${cli}</string>`,
        "\t\t<string>workbench</string>",
        "\t\t<string>start</string>",
        "\t\t<string>--foreground</string>",
        "\t\t<string>--server-config</string>",
        `\t\t<string>${join(f.home, ".pi", "agent", "cadence", ".env")}</string>`,
        "\t</array>",
      ].join("\n"),
    );
    expect(text).toContain(
      `\t<key>WorkingDirectory</key>\n\t<string>${f.s.root}</string>\n`,
    );
    expect(text).toContain(
      "\t\t<key>PATH</key>\n\t\t<string>/home/u/.bun/bin:/usr/bin</string>\n",
    );
    expect(text).toContain("\t<key>RunAtLoad</key>\n\t<true/>\n");
    expect(text).not.toContain("KeepAlive");
    expect(text).toContain(
      `<string>${join(f.home, "Library", "Logs", "cadence.log")}</string>`,
    );
  });

  it("reinstalling stops the owner orderly before unloading; an unconfirmed Stop changes nothing", async () => {
    const f = fake({ platform: "darwin" });
    const path = plistPath(f.s);
    const ws = null;
    await configureLaunchAgent(f.s, "install");
    f.calls.length = 0;
    f.s.node = "/opt/node-24/bin/node";
    expect((await configureLaunchAgent(f.s, "install")).status).toBe("started");
    expect(f.calls).toEqual([
      `stop-owner ${ws}`,
      `launchctl print gui/501/${AGENT}`,
      `launchctl bootout gui/501/${AGENT}`,
      `launchctl enable gui/501/${AGENT}`,
      `launchctl bootstrap gui/501 ${path}`,
    ]);
    const kept = readFileSync(path, "utf8");
    expect(kept).toContain("<string>/opt/node-24/bin/node</string>");
    // A Stop still settling is a refusal too, reported as unconfirmed.
    for (const [reply, status] of [
      ["unconfirmed", "unconfirmed"],
      ["quarantined", "quarantined"],
      ["unavailable", "unavailable"],
      ["stopping", "unconfirmed"],
    ]) {
      f.stop.reply = reply;
      f.calls.length = 0;
      f.s.node = "/opt/other/bin/node";
      expect(await configureLaunchAgent(f.s, "restart")).toEqual({
        status,
        workspace: ws,
        unit: path,
      });
      expect(await removeLaunchAgent(f.s)).toEqual({
        status,
        workspace: ws,
        unit: path,
      });
      expect(f.calls).toEqual([`stop-owner ${ws}`, `stop-owner ${ws}`]);
      expect(readFileSync(path, "utf8")).toBe(kept);
      expect(f.state.loaded).toBe(true);
    }
  });

  it("restart needs an agent and keeps `launchctl disable`; install undoes it", async () => {
    const fresh = fake({ platform: "darwin" });
    expect(await configureLaunchAgent(fresh.s, "restart")).toEqual({
      status: "absent",
    });
    expect(fresh.calls).toEqual([]);
    const f = fake({ platform: "darwin" });
    await configureLaunchAgent(f.s, "install");
    f.state.disabled = true;
    f.calls.length = 0;
    expect(await configureLaunchAgent(f.s, "restart")).toMatchObject({
      status: "disabled",
    });
    expect(f.calls).toContain("launchctl print-disabled gui/501");
    expect(f.calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(
      false,
    );
    expect(await configureLaunchAgent(f.s, "install")).toMatchObject({
      status: "started",
    });
    expect(f.state.disabled).toBe(false);
  });

  it("without Pi's auth.json the agent is written for the next login but not loaded", async () => {
    const f = fake({ platform: "darwin", auth: false });
    const project = join(f.home, "project");
    mkdirSync(project);
    expect(await configureLaunchAgent(f.s, "install", project)).toMatchObject({
      status: "waiting-for-pi-login",
    });
    expect(existsSync(plistPath(f.s))).toBe(true);
    expect(f.calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(
      false,
    );
  });

  it("stop runs only the orderly Stop and leaves the agent loaded for the next login", async () => {
    const f = fake({ platform: "darwin" });
    const path = plistPath(f.s);
    const ws = null;
    await configureLaunchAgent(f.s, "install");
    f.calls.length = 0;
    expect(await stopLaunchAgent(f.s)).toEqual({
      status: "stopped",
      workspace: ws,
      unit: path,
    });
    expect(f.calls).toEqual([`stop-owner ${ws}`]);
    expect(f.state.loaded).toBe(true);
    f.stop.reply = "unconfirmed";
    expect(await stopLaunchAgent(f.s)).toEqual({
      status: "unconfirmed",
      workspace: ws,
      unit: path,
    });
  });

  it("uninstall stops orderly, unloads and deletes only the generated agent; status reads it back", async () => {
    const f = fake({ platform: "darwin" });
    const path = plistPath(f.s);
    const ws = null;
    await configureLaunchAgent(f.s, "install");
    expect(launchAgentStatus(f.s)).toEqual({
      status: "active",
      enabled: "enabled",
      unit: path,
      workspace: ws,
    });
    f.state.running = false;
    expect(launchAgentStatus(f.s).status).toBe("inactive");
    f.calls.length = 0;
    expect(await removeLaunchAgent(f.s)).toEqual({
      status: "removed",
      unit: path,
    });
    expect(f.calls).toEqual([
      `stop-owner ${ws}`,
      `launchctl print gui/501/${AGENT}`,
      `launchctl bootout gui/501/${AGENT}`,
    ]);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(f.home, "cadence"))).toBe(false);
    expect(await removeLaunchAgent(f.s)).toEqual({ status: "absent" });
    expect(await stopLaunchAgent(f.s)).toEqual({ status: "absent" });
    expect(launchAgentStatus(f.s)).toEqual({ status: "absent" });
  });

  it("foreign agents, a missing SDK and a missing GUI domain are reported without effects", async () => {
    const f = fake({ platform: "darwin" });
    const path = plistPath(f.s);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "<plist>mine</plist>\n");
    for (const result of [
      await configureLaunchAgent(f.s, "install"),
      await stopLaunchAgent(f.s),
      await removeLaunchAgent(f.s),
      launchAgentStatus(f.s),
    ])
      expect(result).toEqual({ status: "foreign", unit: path });
    expect(readFileSync(path, "utf8")).toBe("<plist>mine</plist>\n");
    expect(f.calls).toEqual([]);
    const sdk = fake({ platform: "darwin", sdk: false });
    const project = join(sdk.home, "project");
    mkdirSync(project);
    expect(await configureLaunchAgent(sdk.s, "install", project)).toEqual({
      status: "missing-pi-sdk",
    });
    expect(existsSync(plistPath(sdk.s))).toBe(false);
    const nobody = fake({ platform: "darwin" });
    nobody.s.uid = undefined;
    expect(await configureLaunchAgent(nobody.s, "install")).toEqual({
      status: "unavailable",
    });
  });

  it("escapes XML, keeps such a workspace across restarts and refuses control characters", async () => {
    const f = fake({ platform: "darwin" });
    const ws = join(f.home, "a&b<c>");
    mkdirSync(ws);
    await configureLaunchAgent(f.s, "install", ws);
    expect(readFileSync(plistPath(f.s), "utf8")).toContain(
      `<string>${join(f.home, "a&amp;b&lt;c&gt;")}</string>`,
    );
    expect(await configureLaunchAgent(f.s, "restart")).toMatchObject({
      status: "started",
      workspace: ws,
    });
    expect(() =>
      buildPlist({
        node: "/n",
        cli: "/c",
        workspace: "/w\n</string>",
        serverConfig: "/s",
        environment: [],
        log: "/l",
      }),
    ).toThrow();
  });
});

describe("Windows login Run entry", () => {
  const decode = (path: string) => {
    const bytes = readFileSync(path);
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    return bytes.subarray(2).toString("utf16le");
  };

  it("install writes a UTF-16 launcher, registers the Run entry and starts it without a window", async () => {
    const f = fake({ platform: "win32" });
    const path = launcherPath(f.s);
    const ws = null;
    expect(path).toBe(
      join(f.home, "AppData", "Local", "cadence-server", "cadence.vbs"),
    );
    expect(await configureLoginRun(f.s, "install")).toEqual({
      status: "started",
      unit: path,
      workspace: ws,
    });
    expect(f.calls).toEqual([
      `reg query ${RUN_KEY} /v Cadence`,
      `reg add ${RUN_KEY} /v Cadence /t REG_SZ /d "C:\\Windows\\System32\\wscript.exe" "${path}" /f`,
      `reg delete ${APPROVED} /v Cadence /f`,
      `launch ${path}`,
    ]);
    const cli = join(f.s.root, "src", "service-cli.mjs");
    expect(decode(path).split("\r\n")).toEqual([
      "' Generated by @abelxiaoxing/cadence; `cadence server install` and `restart` rewrite this file.",
      `' Started at login by ${RUN_KEY}\\Cadence; window style 0 hides the console.`,
      'Set shell = CreateObject("WScript.Shell")',
      "' Cadence workbench gateway; no project workspace",
      `shell.CurrentDirectory = "${dirname(path)}"`,
      `shell.Run """/usr/bin/node"" ""${cli}"" workbench start --server-config ""${join(f.home, ".pi", "agent", "cadence", ".env")}""", 0, False`,
      "",
    ]);
    expect(dirname(path)).not.toBe(f.s.root);
    const launcherText = decode(path);
    expect(launcherWorkspace(launcherText)).toBeNull();
    expect(launcherCliPath(launcherText)).toBe(cli);
    expect(launcherServerConfig(launcherText)).toBe(
      join(f.home, ".pi", "agent", "cadence", ".env"),
    );
    expect(launcherEnvironment(launcherText)).toEqual([]);
  });

  it("preserves explicit non-secret package-manager path overrides in cadence.vbs without baking credentials", async () => {
    const f = fake({ platform: "win32" });
    Object.assign(f.s.env, {
      BUN_INSTALL: join(f.home, "bun"),
      NPM_CONFIG_PREFIX: join(f.home, "npm-global"),
      NPM_TOKEN: "secret-token",
      npm_config_registry: "https://secret@registry.invalid",
    });
    expect((await configureLoginRun(f.s, "install")).status).toBe("started");
    const env = Object.fromEntries(
      launcherEnvironment(decode(launcherPath(f.s))),
    );
    expect(env).toEqual({
      BUN_INSTALL: join(f.home, "bun"),
      NPM_CONFIG_PREFIX: join(f.home, "npm-global"),
    });
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.npm_config_registry).toBeUndefined();
  });

  it("a Run value or launcher that Cadence did not generate is left unchanged", async () => {
    const f = fake({ platform: "win32" });
    f.state.run = true;
    expect(await configureLoginRun(f.s, "install")).toEqual({
      status: "foreign",
      unit: `${RUN_KEY}\\Cadence`,
    });
    expect(f.calls).toEqual([`reg query ${RUN_KEY} /v Cadence`]);
    expect(existsSync(launcherPath(f.s))).toBe(false);
    const g = fake({ platform: "win32" });
    const path = launcherPath(g.s);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "WScript.Echo 1\r\n");
    for (const result of [
      await configureLoginRun(g.s, "install"),
      await stopLoginRun(g.s),
      await removeLoginRun(g.s),
      await loginRunStatus(g.s),
    ])
      expect(result).toEqual({ status: "foreign", unit: path });
    expect(readFileSync(path, "utf8")).toBe("WScript.Echo 1\r\n");
    expect(g.calls).toEqual([]);
  });

  it("reinstalling stops the owner orderly first; an unconfirmed Stop changes nothing", async () => {
    const f = fake({ platform: "win32" });
    const path = launcherPath(f.s);
    const ws = null;
    await configureLoginRun(f.s, "install");
    f.calls.length = 0;
    f.s.node = "C:\\node\\node.exe";
    expect((await configureLoginRun(f.s, "install")).status).toBe("started");
    expect(f.calls[0]).toBe(`stop-owner ${ws}`);
    expect(decode(path)).toContain('shell.Run """C:\\node\\node.exe""');
    const kept = readFileSync(path);
    f.stop.reply = "unconfirmed";
    f.calls.length = 0;
    f.s.node = "C:\\other\\node.exe";
    expect(await configureLoginRun(f.s, "restart")).toEqual({
      status: "unconfirmed",
      workspace: ws,
      unit: path,
    });
    expect(await removeLoginRun(f.s)).toEqual({
      status: "unconfirmed",
      workspace: ws,
      unit: path,
    });
    expect(f.calls).toEqual([`stop-owner ${ws}`, `stop-owner ${ws}`]);
    expect(readFileSync(path).equals(kept)).toBe(true);
    expect(f.state.run).toBe(true);
  });

  it("restart keeps the Run entry and a Task Manager disable; install undoes the disable; status reports both", async () => {
    const f = fake({ platform: "win32" });
    const path = launcherPath(f.s);
    const ws = null;
    expect(await configureLoginRun(f.s, "restart")).toEqual({
      status: "absent",
    });
    await configureLoginRun(f.s, "install");
    f.state.approved = "030000000000000000000000";
    f.calls.length = 0;
    expect((await configureLoginRun(f.s, "restart")).status).toBe("started");
    expect(f.calls).toEqual([`stop-owner ${ws}`, `launch ${path}`]);
    expect(await loginRunStatus(f.s)).toEqual({
      status: "active",
      enabled: "disabled",
      unit: path,
      workspace: ws,
    });
    await configureLoginRun(f.s, "install");
    f.state.running = false;
    expect(await loginRunStatus(f.s)).toEqual({
      status: "inactive",
      enabled: "enabled",
      unit: path,
      workspace: ws,
    });
  });

  it("without Pi's auth.json the entry is registered for the next login but nothing starts", async () => {
    const f = fake({ platform: "win32", auth: false });
    const project = join(f.home, "project");
    mkdirSync(project);
    expect(await configureLoginRun(f.s, "install", project)).toMatchObject({
      status: "waiting-for-pi-login",
    });
    expect(f.state.run).toBe(true);
    expect(f.calls.some((c) => c.startsWith("launch"))).toBe(false);
  });

  it("stop runs only the orderly Stop; uninstall stops orderly and deletes both registry values and only the generated launcher", async () => {
    const f = fake({ platform: "win32" });
    const path = launcherPath(f.s);
    const ws = null;
    await configureLoginRun(f.s, "install");
    f.calls.length = 0;
    expect(await stopLoginRun(f.s)).toEqual({
      status: "stopped",
      workspace: ws,
      unit: path,
    });
    expect(f.calls).toEqual([`stop-owner ${ws}`]);
    expect(f.state.run).toBe(true);
    f.state.approved = "020000000000000000000000";
    f.calls.length = 0;
    expect(await removeLoginRun(f.s)).toEqual({
      status: "removed",
      unit: path,
    });
    expect(f.calls).toEqual([
      `stop-owner ${ws}`,
      `reg query ${RUN_KEY} /v Cadence`,
      `reg delete ${RUN_KEY} /v Cadence /f`,
      `reg query ${APPROVED} /v Cadence`,
      `reg delete ${APPROVED} /v Cadence /f`,
    ]);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(f.home, "cadence"))).toBe(false);
    expect(await removeLoginRun(f.s)).toEqual({ status: "absent" });
    expect(await loginRunStatus(f.s)).toEqual({ status: "absent" });
  });

  it("bakes only a custom Pi agent directory, doubles VBScript quotes and refuses quoted paths", async () => {
    const f = fake({ platform: "win32" });
    const custom = join(f.home, "pi-agent");
    mkdirSync(custom);
    writeFileSync(join(custom, "auth.json"), "{}");
    f.s.env.PI_CODING_AGENT_DIR = "~/pi-agent";
    await configureLoginRun(f.s, "install");
    expect(decode(launcherPath(f.s))).toContain(
      `\r\nSet env = shell.Environment("Process")\r\nenv("PI_CODING_AGENT_DIR") = "${custom}"\r\n`,
    );
    const input = {
      node: "C:\\n.exe",
      cli: "C:\\c.mjs",
      workspace: "C:\\w",
      serverConfig: "C:\\s.json",
      environment: [["X", 'a"b']] as [string, string][],
    };
    expect(buildLauncher(input)).toContain('\r\nenv("X") = "a""b"\r\n');
    expect(() => buildLauncher({ ...input, workspace: 'C:\\w"x' })).toThrow();
  });

  const unusedPort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });

  it("server restart/install heals provably dead leftover workbench state instead of failing with unavailable", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    }).registration;
    // Simulate a prior crash (phase: "alive", absent PID, same machine even after hostname rename).
    const oldHost = machineId() ? `${hostname()}-before-rename` : hostname();
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: 2147483646,
        host: oldHost,
        machine: machineId(),
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({
        ...reg,
        pid: 2147483646,
        host: oldHost,
        machine: machineId(),
        phase: "alive",
      }),
      { mode: 0o600 },
    );

    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    f.s.stopOwner = realOwner.stopOwner;
    f.s.ownerStatus = realOwner.ownerStatus;
    f.s.diagnoseOwner = realOwner.diagnoseOwner;
    await configureLoginRun(f.s, "install");
    // Write a dead crashed state again now that cadence.vbs exists (so restart runs settle()).
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: 2147483646,
        host: oldHost,
        machine: machineId(),
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({
        ...reg,
        pid: 2147483646,
        host: oldHost,
        machine: machineId(),
        phase: "alive",
      }),
      { mode: 0o600 },
    );
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const restarted = await configureLoginRun(f.s, "restart");
      expect(restarted).toEqual({
        status: "started",
        unit: launcherPath(f.s),
        workspace: null,
      });
      expect(store.inspect().status).toBe("stopped");
      expect(existsSync(store.path("gateway.lock"))).toBe(false);
    } finally {
      err.mockRestore();
    }
  });

  it.each(["install", "restart"] as const)(
    "Windows %s confirms a legacy rename once and continues to a single launch",
    async (mode) => {
      const f = fake({ platform: "win32" });
      const state = join(f.home, "AppData", "Local");
      const config = serverConfigPath(f.home);
      if (mode === "restart") await configureLoginRun(f.s, "install");
      const store = new GatewayStore(config, state);
      const reg = store.acquire("http://127.0.0.1:17423", "tok", {
        kind: "workbench",
        serverConfig: config,
        stateHome: state,
        agentDir: join(f.home, "agent"),
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port: 17423,
          proxy: null,
        },
      }).registration;
      const old = { pid: 22912, host: `${hostname()}-old`, machine: null };
      const lock = encoded({
        epoch: reg.epoch,
        ...old,
        boot: null,
        started: null,
      });
      writeFileSync(store.path("gateway.lock"), lock);
      writeFileSync(store.path("gateway.json"), encoded({ ...reg, ...old }));
      const ask = vi.fn(async (_question: string) => false);
      Object.assign(
        f.s,
        createOwnerControl(state, { ask, responsive: async () => false }),
      );
      f.calls.length = 0;
      expect(await configureLoginRun(f.s, mode)).toMatchObject({
        status: "unavailable",
        diagnosis: { reason: "foreign-host" },
      });
      expect(readFileSync(store.path("gateway.lock"), "utf8")).toBe(lock);
      expect(f.calls.some((c) => /^(launch |reg (add|delete))/.test(c))).toBe(
        false,
      );
      expect(ask).toHaveBeenCalledTimes(1);
      ask.mockClear().mockResolvedValue(true);
      expect(await configureLoginRun(f.s, mode)).toMatchObject({
        status: "started",
        workspace: null,
      });
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask.mock.calls[0][0]).toContain(old.host);
      expect(ask.mock.calls[0][0]).toContain("PID 22912");
      expect(ask.mock.calls[0][0]).not.toContain(reg.capability);
      expect(f.calls.filter((c) => c.startsWith("launch "))).toEqual([
        `launch ${launcherPath(f.s)}`,
      ]);
      expect(store.inspect().status).toBe("stopped");
      expect(existsSync(store.path("gateway.lock"))).toBe(false);
    },
  );

  it("server restart/install surfaces foreign-host and holder-unknown diagnosis instead of opaque unavailable", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    await configureLoginRun(f.s, "install");
    const keptLauncher = readFileSync(launcherPath(f.s));
    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    }).registration;
    const { machine: _omit, ...legacyReg } = reg;
    const foreignHost = `${hostname()}-old`;
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: 22912,
        host: foreignHost,
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({
        ...legacyReg,
        pid: 22912,
        host: foreignHost,
        phase: "alive",
      }),
      { mode: 0o600 },
    );
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    f.s.stopOwner = realOwner.stopOwner;
    f.s.ownerStatus = realOwner.ownerStatus;
    f.s.diagnoseOwner = realOwner.diagnoseOwner;

    const previousExit = process.exitCode;
    let stdout = "",
      stderr = "";
    const hostSpy = vi.spyOn(autostart, "hostSystem").mockReturnValue(f.s);
    const outSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      });
    const errSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        stderr += String(chunk);
        return true;
      });
    try {
      process.exitCode = 0;
      await managementMain(
        ["server", "restart"],
        new URL("../src/service-host.mjs", import.meta.url),
      );
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(stdout)).toEqual({
        status: "unavailable",
        workspace: null,
        unit: launcherPath(f.s),
        diagnosis: {
          target: "workbench",
          status: "blocked",
          reason: "foreign-host",
          pid: 22912,
          host: foreignHost,
        },
      });
      expect(stderr).toContain("unavailable: foreign-host");
      expect(stderr).toContain(foreignHost);
      expect(stderr).toContain("PID 22912");
      expect(stderr).toContain("interactive terminal");
      // State and launcher were left untouched.
      expect(readFileSync(launcherPath(f.s)).equals(keptLauncher)).toBe(true);
      expect(existsSync(store.path("gateway.lock"))).toBe(true);

      // Young unreadable lock (without a foreign registration) -> holder-unknown diagnosis.
      if (process.platform !== "win32") {
        writeFileSync(
          store.path("gateway.json"),
          encoded({
            ...reg,
            phase: "stopped",
          }),
          { mode: 0o600 },
        );
        rmSync(store.path("gateway.lock"));
        writeFileSync(store.path("gateway.lock"), "{", { mode: 0o644 });
        stdout = "";
        stderr = "";
        process.exitCode = 0;
        await managementMain(
          ["server", "install"],
          new URL("../src/service-host.mjs", import.meta.url),
        );
        expect(process.exitCode).toBe(1);
        expect(JSON.parse(stdout)).toEqual({
          status: "unavailable",
          workspace: null,
          unit: launcherPath(f.s),
          diagnosis: {
            target: "workbench",
            status: "blocked",
            reason: "holder-unknown",
            pid: null,
          },
        });
        expect(stderr).toContain("unavailable: holder-unknown");
        expect(stderr).toContain("interactive terminal");
        chmodSync(store.path("gateway.lock"), 0o600);
      }
    } finally {
      process.exitCode = previousExit;
      hostSpy.mockRestore();
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  /** Start a minimal authenticated loopback admin server for an acquired project lease. */
  async function startFakeProjectOwner(
    projectDir: string,
    stateHome: string,
    options: {
      acceptStop?: boolean;
      port?: number;
      onStop?: () => void;
      replaceAfterStatus?: boolean;
      hostConfig?: {
        cwd: string;
        agentDir: string;
        tokenSource: "generated" | "config";
        tokenFile: string | null;
      };
    } = {},
  ) {
    let lease: ReturnType<ServiceCoordination["acquire"]> | undefined;
    let stopCalls = 0;
    const server = createHttpServer((req, res) => {
      if (!lease) {
        res.statusCode = 503;
        res.end();
        return;
      }
      const c = lease.coordination;
      const expectedCap = c.localAccess().capability;
      if (req.headers["x-cadence-local"] !== expectedCap) {
        res.statusCode = 401;
        res.end();
        return;
      }
      const epoch = lease.registration.epoch;
      if (req.url === "/local/v1/admin/status") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            kind: "ok",
            value: { status: "alive", epoch, actions: true },
          }),
        );
        if (options.replaceAfterStatus) {
          options.replaceAfterStatus = false;
          lease.release();
          lease = c.acquire(ownerConfig);
        }
        return;
      }
      if (req.url === "/local/v1/admin/stop" && req.method === "POST") {
        stopCalls++;
        options.onStop?.();
        if (options.acceptStop === false) {
          res.statusCode = 503;
          res.end();
          return;
        }
        const held = lease;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({ kind: "ok", value: { status: "accepted", epoch } }),
        );
        setImmediate(() => {
          try {
            held.release();
          } catch {
            /* already released */
          }
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(options.port ?? 0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const endpoint = `http://127.0.0.1:${port}`;
    const hostConfig = options.hostConfig
      ? {
          schema: "cadence-service-host/1" as const,
          http: {
            schema: "cadence-service-http/1" as const,
            host: "127.0.0.1" as const,
            port,
            proxy: null,
          },
          cwd: options.hostConfig.cwd,
          agentDir: options.hostConfig.agentDir,
          tokenSource: options.hostConfig.tokenSource,
          tokenFile: options.hostConfig.tokenFile,
        }
      : undefined;
    const c = new ServiceCoordination(projectDir, stateHome);
    const ownerConfig = {
      schema: "cadence-service-owner-config/1" as const,
      endpoint,
      policyIdentity: hostConfig
        ? hash(encoded(hostConfig))
        : hash(`policy-${projectDir}`),
    };
    if (hostConfig) {
      c.initialize(ownerConfig);
      writeFileSync(c.path("host-config.json"), encoded(hostConfig), {
        mode: 0o600,
      });
    }
    lease = c.acquire(ownerConfig);
    return {
      c,
      lease,
      endpoint,
      stopCalls: () => stopCalls,
      close: () =>
        new Promise<void>((resolve) => {
          try {
            lease?.release();
          } catch {
            /* already released */
          }
          server.close(() => resolve());
        }),
    };
  }

  it("a workbench replacement between authenticated status and Stop is never signalled", async () => {
    const f = fake({ platform: "win32" });
    const state = join(f.home, "state"),
      config = serverConfigPath(f.home);
    let stops = 0;
    const store = new GatewayStore(config, state);
    const server = createHttpServer((req, res) => {
      const { epoch, capability } = store.localAccess();
      if (req.headers["x-cadence-local"] !== capability) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === "POST") {
        stops++;
        res.writeHead(409).end();
        return;
      }
      const input = store.input();
      if (!input) throw new Error("missing gateway input");
      store.release();
      store.acquire(`http://127.0.0.1:${input.policy.port}`, "tok", input);
      res.end(encoded({ kind: "ok", value: { status: "alive", epoch } }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("missing port");
      const port = address.port;
      const { registration } = store.acquire(
        `http://127.0.0.1:${port}`,
        "tok",
        {
          kind: "workbench",
          serverConfig: config,
          stateHome: store.stateHome,
          agentDir: join(f.home, "agent"),
          policy: {
            schema: "cadence-service-http/1",
            host: "127.0.0.1",
            port,
            proxy: null,
          },
        },
      );
      expect(await createOwnerControl(state).stopOwner(null, config)).toBe(
        "unconfirmed",
      );
      expect(store.localAccess().epoch).not.toBe(registration.epoch);
      expect(stops).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a service Stop cannot follow a project replacement after authenticated status", async () => {
    const f = fake({ platform: "win32" });
    const state = join(f.home, "state"),
      root = join(f.home, "workspace");
    mkdirSync(root);
    const owner = await startFakeProjectOwner(root, state, {
      replaceAfterStatus: true,
    });
    try {
      const reply = await createOwnerControl(state).stopOwner(root);
      expect(owner.stopCalls()).toBe(0);
      expect(reply).toBe("unconfirmed");
      expect(owner.c.localAccess().epoch).not.toBe(
        owner.lease.registration.epoch,
      );
    } finally {
      await owner.close();
    }
  });

  it.each(["stopped child record", "independent generated owner"])(
    "a missing Git subdirectory checks the active service binding: %s",
    async (scenario) => {
      const f = fake({ platform: "win32" });
      const state = join(f.home, "state"),
        repo = join(f.home, "repo"),
        cwd = join(repo, "app");
      const config = serverConfigPath(f.home);
      mkdirSync(cwd, { recursive: true });
      const independent = scenario === "independent generated owner";
      if (!independent) {
        const old = new ServiceCoordination(cwd, state);
        old
          .acquire({
            schema: "cadence-service-owner-config/1",
            endpoint: "http://127.0.0.1:15565",
            policyIdentity: hash("old"),
          })
          .release();
      }
      expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
      const owner = await startFakeProjectOwner(cwd, state, {
        hostConfig: {
          cwd,
          agentDir: join(f.home, "agent"),
          tokenSource: independent ? "generated" : "config",
          tokenFile: independent ? null : config,
        },
      });
      try {
        rmSync(cwd, { recursive: true });
        const reply = await createOwnerControl(state).stopOwner(cwd, config);
        if (independent) {
          expect(owner.stopCalls()).toBe(0);
          expect(reply).toMatchObject({
            status: "unavailable",
            diagnosis: { reason: "workspace-ambiguous" },
          });
        } else {
          expect(owner.stopCalls()).toBe(1);
          expect(reply).toBe("stopped");
          expect(owner.c.inspect().status).toBe("stopped");
        }
      } finally {
        await owner.close();
      }
    },
  );

  it("joins thrown and explicit project failures once and continues to remaining projects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "autostart-join-"));
    const stateHome = join(dir, "state");
    const cfg = join(dir, "config.env");
    const store = new GatewayStore(cfg, stateHome);
    const { registration } = store.acquire(
      "http://127.0.0.1:17424",
      "fake-".repeat(8),
      {
        kind: "workbench",
        stateHome: store.stateHome,
        serverConfig: store.serverConfig,
        agentDir: dir,
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port: 17424,
          proxy: null,
        },
      },
    );
    const entries = ["a-first", "b-second", "c-last"].map((name) => {
      const path = join(dir, name);
      return { id: hash(path), path, cwd: path, epoch: randomUUID() };
    });
    const calls: string[] = [];
    const { failure, settlementRef } = await runLiveGatewayProjectStops(
      store,
      registration.epoch,
      [entries[0], ...entries],
      stateHome,
      async (target) => {
        const idx = calls.length;
        calls.push(entries[idx]!.path);
        if (idx === 0) throw Error("unexpected observation error");
        if (idx === 1)
          return { status: "quarantined", epoch: entries[1]!.epoch };
        return target.inspect();
      },
      async () => false,
    );
    expect(calls).toEqual(entries.map((e) => e.path));
    expect(failure).toEqual({
      target: "project",
      status: "blocked",
      reason: "stop-unconfirmed",
      project: entries[0].path,
      pid: null,
      failedProjects: 2,
    });
    store.release(failure, settlementRef);
  });

  it("a closed gateway with an incomplete join refuses launcher removal and names the failed project", async () => {
    const f = fake({ platform: "win32" });
    await configureLoginRun(f.s, "install");
    const before = readFileSync(launcherPath(f.s));
    const diagnosis = {
      target: "project",
      status: "blocked",
      reason: "stop-unconfirmed",
      pid: null,
      project: join(f.home, "project"),
    } as const;
    f.s.stopOwner = async () => ({
      status: "unconfirmed",
      gateway: "stopped",
      diagnosis,
    });
    const result = await managedServer(f.s, "uninstall");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "unconfirmed",
      gateway: "stopped",
      diagnosis,
    });
    expect(result.stderr).toContain("workbench stopped");
    expect(result.stderr).toContain(diagnosis.project);
    expect(readFileSync(launcherPath(f.s))).toEqual(before);
    expect(f.state.run).toBe(true);
  });

  it("a failed project lookup is not successful settlement, and does not skip other projects", async () => {
    const f = fake({ platform: "win32" });
    const state = join(f.home, "state"),
      config = serverConfigPath(f.home);
    const port = await unusedPort();
    const store = new GatewayStore(config, state);
    store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig: config,
      stateHome: state,
      agentDir: join(f.home, "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    });
    const a = join(f.home, "a"),
      b = join(f.home, "b");
    mkdirSync(a);
    mkdirSync(b);
    const moved = await startFakeProjectOwner(a, state),
      kept = await startFakeProjectOwner(b, state);
    try {
      for (const owner of [moved, kept]) {
        const path = owner.c.store.root;
        store.saveProject({
          path,
          id: hash(path),
          cwd: path,
          epoch: owner.lease.registration.epoch,
        });
      }
      store.release();
      renameSync(a, `${a}-moved`);
      writeFileSync(a, "a regular file");
      const control = createOwnerControl(state);
      for (let i = 0; i < 2; i++)
        expect(await control.stopOwner(null, config)).toMatchObject({
          status: "unconfirmed",
          diagnosis: {
            reason: "stop-unconfirmed",
            project: moved.c.store.root,
          },
        });
      expect(kept.stopCalls()).toBe(1);
      expect(moved.stopCalls()).toBe(0);
    } finally {
      await moved.close();
      await kept.close();
    }
  });

  it("a missing projects directory cannot bypass a referenced recovery receipt", async () => {
    const f = fake({ platform: "win32" });
    const state = join(f.home, "state"),
      config = serverConfigPath(f.home);
    const port = await unusedPort();
    const store = new GatewayStore(config, state);
    const { registration } = store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig: config,
      stateHome: state,
      agentDir: join(f.home, "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    });
    store.release();
    const recovery = {
      receipt: `recovery-v1/${hash("receipt")}/0.json`,
      stamp: "missing",
      sha256: hash("missing"),
    };
    writeFileSync(
      store.path("gateway.json"),
      encoded({ ...registration, phase: "stopped", recovery }),
    );
    expect(existsSync(store.path("projects"))).toBe(false);
    expect(
      await createOwnerControl(state).stopOwner(null, config),
    ).toMatchObject({
      status: "unavailable",
      diagnosis: { reason: "associations-unreadable" },
    });
  });

  it("stopOwner never reports stopped when a moved project directory still has a live owner, and stops reachable moved owners orderly", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });

    // Case A: project directory removed while its owner PID is live and NOT answering -> blocked, NOT stopped.
    const movedSilent = join(f.home, "moved-silent");
    mkdirSync(movedSilent);
    const silentCoord = new ServiceCoordination(movedSilent, stateHome);
    const silentPort = await unusedPort();
    const silentLease = silentCoord.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${silentPort}`,
      policyIdentity: hash("silent-policy"),
    });
    rmSync(movedSilent, { recursive: true });
    try {
      const reply = await realOwner.stopOwner(movedSilent);
      expect(reply).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "project",
          status: "blocked",
          reason: "owner-unresponsive",
          pid: process.pid,
        },
      });
      // Registry reservation and lock stay intact while the process is live.
      const account = new ServiceCoordination(null, stateHome);
      expect(
        account
          .registryView()
          ?.value.entries.some((r) => r.root === silentLease.registration.root),
      ).toBe(true);
    } finally {
      silentLease.release();
    }

    // Case B: project directory removed while its owner IS reachable -> authenticated Stop runs and settles it.
    const movedLive = join(f.home, "moved-live");
    mkdirSync(movedLive);
    const live = await startFakeProjectOwner(movedLive, stateHome);
    rmSync(movedLive, { recursive: true });
    try {
      expect(await realOwner.stopOwner(movedLive)).toBe("stopped");
      expect(live.stopCalls()).toBe(1);
      const account = new ServiceCoordination(null, stateHome);
      expect(account.registryView()?.value.entries).toEqual([]);
    } finally {
      await live.close();
    }
  });

  it("crashed workbench recovery joins live exact-epoch associated projects and refuses stopped when one does not confirm", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    }).registration;

    const projA = join(f.home, "proj-a");
    const projB = join(f.home, "proj-b");
    mkdirSync(projA);
    mkdirSync(projB);
    const ownerA = await startFakeProjectOwner(projA, stateHome, {
      acceptStop: true,
    });
    const ownerB = await startFakeProjectOwner(projB, stateHome, {
      acceptStop: false,
    });
    // projA matches exact epoch; projB has an OLDER epoch (independent newer owner must stay untouched).
    store.saveProject({
      id: hash(ownerA.c.store.root),
      path: ownerA.c.store.root,
      cwd: ownerA.c.store.root,
      epoch: ownerA.lease.registration.epoch,
    });
    store.saveProject({
      id: hash(ownerB.c.store.root),
      path: ownerB.c.store.root,
      cwd: ownerB.c.store.root,
      epoch: randomUUID(), // Different epoch than ownerB's live epoch
    });
    const simulateWorkbenchCrash = () => {
      writeFileSync(
        store.path("gateway.lock"),
        encoded({
          epoch: randomUUID(),
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        store.path("gateway.json"),
        encoded({
          ...reg,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          phase: "alive",
        }),
        { mode: 0o600 },
      );
    };
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      // Exact-epoch projA is stopped orderly; different-epoch projB is left untouched.
      simulateWorkbenchCrash();
      expect(await realOwner.stopOwner(null, serverConfig)).toBe("stopped");
      expect(ownerA.stopCalls()).toBe(1);
      expect(ownerB.stopCalls()).toBe(0);
      expect(store.inspect().status).toBe("stopped");

      // Now associate projB with its exact live epoch (which refuses Stop) -> stopOwner returns unconfirmed!
      const store2 = new GatewayStore(serverConfig, stateHome);
      store2.acquire(`http://127.0.0.1:${port}`, "tok", {
        kind: "workbench",
        serverConfig,
        stateHome: store2.stateHome,
        agentDir: join(f.home, ".pi", "agent"),
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port,
          proxy: null,
        },
      });
      store2.saveProject({
        id: hash(ownerB.c.store.root),
        path: ownerB.c.store.root,
        cwd: ownerB.c.store.root,
        epoch: ownerB.lease.registration.epoch,
      });
      simulateWorkbenchCrash();
      expect(await realOwner.stopOwner(null, serverConfig)).toEqual({
        status: "unconfirmed",
        diagnosis: {
          target: "project",
          project: ownerB.c.store.root,
          status: "blocked",
          reason: "stop-unconfirmed",
          pid: null,
        },
      });
      expect(ownerB.stopCalls()).toBe(1);
    } finally {
      errSpy.mockRestore();
      await ownerA.close();
      await ownerB.close();
    }
  });

  it("exact-epoch Stop rejects a successor owner when registration changes between eligibility check and Stop", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const projSwapped = join(f.home, "toctou-swapped");
    const projKept = join(f.home, "toctou-kept");
    mkdirSync(projSwapped);
    mkdirSync(projKept);
    const stopTargets: string[] = [];
    const ownerA = await startFakeProjectOwner(projSwapped, stateHome, {
      onStop: () => stopTargets.push("A"),
    });
    const ownerKept = await startFakeProjectOwner(projKept, stateHome, {
      onStop: () => stopTargets.push("kept"),
    });
    let ownerB: Awaited<ReturnType<typeof startFakeProjectOwner>> | undefined;
    const epochA = ownerA.lease.registration.epoch;
    try {
      // 1. Recovery stopAssociatedProject: deterministically hand off from A to B
      // right after observe() confirms epoch A, before Stop reads credentials.
      let swapped = false;
      const result = await stopAssociatedProject(
        {
          id: hash(ownerA.c.store.root),
          path: ownerA.c.store.root,
          cwd: ownerA.c.store.root,
          epoch: epochA,
        },
        stateHome,
        {
          observe: async (target) => {
            const observed = await serviceStatus(target);
            if (!swapped) {
              swapped = true;
              const ownerAPort = Number(new URL(ownerA.endpoint).port);
              await ownerA.close();
              ownerB = await startFakeProjectOwner(projSwapped, stateHome, {
                port: ownerAPort,
                onStop: () => stopTargets.push("B"),
              });
            }
            return observed;
          },
        },
      );
      expect(swapped).toBe(true);
      expect(result).toBeUndefined();
      expect(ownerB).toBeDefined();
      expect(ownerB?.stopCalls()).toBe(0);
      expect(stopTargets).toEqual([]);
      expect(ownerB?.c.localAccess().epoch).toBe(
        ownerB?.lease.registration.epoch,
      );

      // 2. Direct stopService with expectedEpoch refuses pre-send before opening HTTP.
      if (!ownerB) throw new Error("expected successor ownerB");
      const staleReply = await stopService(ownerB.c, undefined, epochA);
      expect(staleReply).toEqual({ status: "stale", epoch: epochA });
      expect(ownerB.stopCalls()).toBe(0);
      expect(stopTargets).toEqual([]);

      // 3. Unchanged exact-epoch owner stops normally.
      expect(
        await stopAssociatedProject(
          {
            id: hash(ownerKept.c.store.root),
            path: ownerKept.c.store.root,
            cwd: ownerKept.c.store.root,
            epoch: ownerKept.lease.registration.epoch,
          },
          stateHome,
        ),
      ).toBeUndefined();
      expect(ownerKept.stopCalls()).toBe(1);
      expect(stopTargets).toEqual(["kept"]);
      expect(ownerKept.c.inspect().status).toBe("stopped");
    } finally {
      await ownerA.close();
      await ownerB?.close();
      await ownerKept.close();
    }
  });

  it("recovery receipt verification fails closed and never stops recovery-retired projects", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    }).registration;

    const projRetired = join(f.home, "proj-retired");
    const projActive = join(f.home, "proj-active");
    const projOrdinary = join(f.home, "proj-ordinary");
    for (const p of [projRetired, projActive, projOrdinary]) mkdirSync(p);
    const ownerRetired = await startFakeProjectOwner(projRetired, stateHome);
    const ownerActive = await startFakeProjectOwner(projActive, stateHome);
    const ownerOrdinary = await startFakeProjectOwner(projOrdinary, stateHome);
    const retiredId = hash(ownerRetired.c.store.root);
    const activeId = hash(ownerActive.c.store.root);
    store.saveProject({
      id: retiredId,
      path: ownerRetired.c.store.root,
      cwd: ownerRetired.c.store.root,
      epoch: ownerRetired.lease.registration.epoch,
    });
    store.saveProject({
      id: activeId,
      path: ownerActive.c.store.root,
      cwd: ownerActive.c.store.root,
      epoch: ownerActive.lease.registration.epoch,
    });
    const retiredSnap = store.files.read(
      store.path(`projects/${retiredId}.json`),
    );
    if (!retiredSnap) throw new Error("missing retired project snapshot");
    const receiptName = `recovery-v1/${"a".repeat(64)}/0.json`;
    const receiptPath = store.path(receiptName);
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    const validReceiptBytes = encoded({
      schema: "cadence-workbench-recovery/1",
      retiredProjects: [{ id: retiredId, stamp: retiredSnap.stamp }],
    });
    writeFileSync(receiptPath, validReceiptBytes, { mode: 0o600 });
    const validReceiptSnap = store.files.read(receiptPath, 65536);
    if (!validReceiptSnap) throw new Error("missing recovery receipt");
    const writeCrashedWithRecovery = (
      recovery: { receipt: string; sha256: string; stamp: string } | undefined,
    ) => {
      writeFileSync(
        store.path("gateway.lock"),
        encoded({
          epoch: randomUUID(),
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        store.path("gateway.json"),
        encoded({
          ...reg,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          phase: "alive",
          ...(recovery ? { recovery } : {}),
        }),
        { mode: 0o600 },
      );
    };
    const validRecovery = {
      receipt: receiptName,
      sha256: validReceiptSnap.identity,
      stamp: validReceiptSnap.stamp,
    };
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      // Case 2: recovery receipt missing -> fail closed, 0 Stops.
      writeCrashedWithRecovery(validRecovery);
      rmSync(receiptPath);
      expect(await realOwner.stopOwner(null, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "workbench",
          status: "blocked",
          reason: "associations-unreadable",
          pid: null,
        },
      });
      expect(ownerRetired.stopCalls()).toBe(0);
      expect(ownerActive.stopCalls()).toBe(0);

      // Case 3a: receipt content changed (digest mismatch) -> fail closed, 0 Stops.
      writeFileSync(
        receiptPath,
        encoded({
          schema: "cadence-workbench-recovery/1",
          retiredProjects: [],
        }),
        { mode: 0o600 },
      );
      expect(await realOwner.stopOwner(null, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "workbench",
          status: "blocked",
          reason: "associations-unreadable",
          pid: null,
        },
      });
      expect(ownerRetired.stopCalls()).toBe(0);
      expect(ownerActive.stopCalls()).toBe(0);

      // Case 3b: receipt stamp changed (same bytes, altered mtime) -> fail closed, 0 Stops.
      writeFileSync(receiptPath, validReceiptBytes, { mode: 0o600 });
      const shifted = Date.now() / 1000 + 10;
      utimesSync(receiptPath, shifted, shifted);
      expect(await realOwner.stopOwner(null, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "workbench",
          status: "blocked",
          reason: "associations-unreadable",
          pid: null,
        },
      });
      expect(ownerRetired.stopCalls()).toBe(0);
      expect(ownerActive.stopCalls()).toBe(0);

      // Case 4: receipt corrupt JSON -> fail closed, 0 Stops.
      writeFileSync(receiptPath, "{corrupt-receipt", { mode: 0o600 });
      expect(await realOwner.stopOwner(null, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "workbench",
          status: "blocked",
          reason: "associations-unreadable",
          pid: null,
        },
      });
      expect(ownerRetired.stopCalls()).toBe(0);
      expect(ownerActive.stopCalls()).toBe(0);

      // Case 1: valid recovery receipt excludes retired project and stops active project only.
      writeFileSync(receiptPath, validReceiptBytes, { mode: 0o600 });
      const restoredSnap = store.files.read(receiptPath, 65536);
      if (!restoredSnap) throw new Error("missing restored receipt");
      writeCrashedWithRecovery({
        receipt: receiptName,
        sha256: restoredSnap.identity,
        stamp: restoredSnap.stamp,
      });
      expect(await realOwner.stopOwner(null, serverConfig)).toBe("stopped");
      expect(ownerRetired.stopCalls()).toBe(0);
      expect(ownerActive.stopCalls()).toBe(1);
      // Historical retired project record and receipt stay preserved.
      expect(existsSync(store.path(`projects/${retiredId}.json`))).toBe(true);
      expect(existsSync(receiptPath)).toBe(true);

      // Case 5: ordinary unretired valid project (no recovery receipt) still stops normally.
      const ordinaryPort = await unusedPort();
      const ordinaryConfig = join(f.home, "ordinary.env");
      writeFileSync(
        ordinaryConfig,
        `CADENCE_PORT=${ordinaryPort}\nCADENCE_TOKEN=ordinary-token-0123456789abcdef\n`,
        { mode: 0o600 },
      );
      const ordinaryStore = new GatewayStore(ordinaryConfig, stateHome);
      const ordinaryReg = ordinaryStore.acquire(
        `http://127.0.0.1:${ordinaryPort}`,
        "ordinary-token-0123456789abcdef",
        {
          kind: "workbench",
          serverConfig: ordinaryConfig,
          stateHome: ordinaryStore.stateHome,
          agentDir: join(f.home, ".pi", "agent"),
          policy: {
            schema: "cadence-service-http/1",
            host: "127.0.0.1",
            port: ordinaryPort,
            proxy: null,
          },
        },
      ).registration;
      ordinaryStore.saveProject({
        id: hash(ownerOrdinary.c.store.root),
        path: ownerOrdinary.c.store.root,
        cwd: ownerOrdinary.c.store.root,
        epoch: ownerOrdinary.lease.registration.epoch,
      });
      writeFileSync(
        ordinaryStore.path("gateway.lock"),
        encoded({
          epoch: randomUUID(),
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        ordinaryStore.path("gateway.json"),
        encoded({
          ...ordinaryReg,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          phase: "alive",
        }),
        { mode: 0o600 },
      );
      expect(await realOwner.stopOwner(null, ordinaryConfig)).toBe("stopped");
      expect(ownerOrdinary.stopCalls()).toBe(1);
    } finally {
      errSpy.mockRestore();
      await ownerRetired.close();
      await ownerActive.close();
      await ownerOrdinary.close();
    }
  });

  it("repeated recovery stays refused while associations or workbench metadata are damaged, then settles once repaired", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    f.s.stopOwner = realOwner.stopOwner;
    f.s.ownerStatus = realOwner.ownerStatus;
    f.s.diagnoseOwner = realOwner.diagnoseOwner;
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    expect((await configureLoginRun(f.s, "install")).status).toBe("started");
    const launcherBefore = readFileSync(launcherPath(f.s), "utf8");

    const store = new GatewayStore(serverConfig, stateHome);
    const reg = store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    }).registration;
    const projLive = join(f.home, "repeat-live");
    mkdirSync(projLive);
    const ownerLive = await startFakeProjectOwner(projLive, stateHome);
    store.saveProject({
      id: hash(ownerLive.c.store.root),
      path: ownerLive.c.store.root,
      cwd: ownerLive.c.store.root,
      epoch: ownerLive.lease.registration.epoch,
    });
    const corruptProjectPath = store.path(`projects/${"b".repeat(64)}.json`);
    writeFileSync(corruptProjectPath, "{not-valid-json", { mode: 0o600 });
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: 2147483646,
        host: hostname(),
        machine: machineId(),
        boot: bootId(),
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({
        ...reg,
        pid: 2147483646,
        host: hostname(),
        machine: machineId(),
        phase: "alive",
      }),
      { mode: 0o600 },
    );
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      // Three consecutive runs against the same damaged associations must all refuse identically.
      for (const action of [
        () => configureLoginRun(f.s, "restart"),
        () => stopLoginRun(f.s),
        () => removeLoginRun(f.s),
      ]) {
        const res = await action();
        expect(res).toMatchObject({
          status: "unavailable",
          diagnosis: {
            target: "workbench",
            status: "blocked",
            reason: "associations-unreadable",
            pid: null,
          },
        });
      }
      // Live owner, gateway lock, launcher and Run entry remain completely untouched.
      expect(ownerLive.stopCalls()).toBe(0);
      expect(existsSync(store.path("gateway.lock"))).toBe(true);
      expect(
        JSON.parse(readFileSync(store.path("gateway.json"), "utf8")).phase,
      ).toBe("alive");
      expect(readFileSync(launcherPath(f.s), "utf8")).toBe(launcherBefore);
      expect(f.state.run).toBe(true);

      // Even if gateway.json is already stopped, corrupt projects/ still refuses repeatedly.
      const stoppedPort = await unusedPort();
      const stoppedConfig = join(f.home, "stopped-repeat.env");
      writeFileSync(
        stoppedConfig,
        `CADENCE_PORT=${stoppedPort}\nCADENCE_TOKEN=stopped-repeat-token-0123456789ab\n`,
        { mode: 0o600 },
      );
      const stoppedStore = new GatewayStore(stoppedConfig, stateHome);
      stoppedStore.acquire(
        `http://127.0.0.1:${stoppedPort}`,
        "stopped-repeat-token-0123456789ab",
        {
          kind: "workbench",
          serverConfig: stoppedConfig,
          stateHome: stoppedStore.stateHome,
          agentDir: join(f.home, ".pi", "agent"),
          policy: {
            schema: "cadence-service-http/1",
            host: "127.0.0.1",
            port: stoppedPort,
            proxy: null,
          },
        },
      );
      stoppedStore.saveProject({
        id: hash(ownerLive.c.store.root),
        path: ownerLive.c.store.root,
        cwd: ownerLive.c.store.root,
        epoch: ownerLive.lease.registration.epoch,
      });
      stoppedStore.release();
      writeFileSync(
        stoppedStore.path(`projects/${"c".repeat(64)}.json`),
        "{broken",
        { mode: 0o600 },
      );
      for (let i = 0; i < 2; i++)
        expect(await realOwner.stopOwner(null, stoppedConfig)).toEqual({
          status: "unavailable",
          diagnosis: {
            target: "workbench",
            status: "blocked",
            reason: "associations-unreadable",
            pid: null,
          },
        });

      // Damaged gateway.json while projects/ exists also refuses across repeated runs without archiving projects/.
      const dmgPort = await unusedPort();
      const dmgConfig = join(f.home, "damaged-repeat.env");
      writeFileSync(
        dmgConfig,
        `CADENCE_PORT=${dmgPort}\nCADENCE_TOKEN=damaged-repeat-token-0123456789ab\n`,
        { mode: 0o600 },
      );
      const dmgStore = new GatewayStore(dmgConfig, stateHome);
      dmgStore.acquire(
        `http://127.0.0.1:${dmgPort}`,
        "damaged-repeat-token-0123456789ab",
        {
          kind: "workbench",
          serverConfig: dmgConfig,
          stateHome: dmgStore.stateHome,
          agentDir: join(f.home, ".pi", "agent"),
          policy: {
            schema: "cadence-service-http/1",
            host: "127.0.0.1",
            port: dmgPort,
            proxy: null,
          },
        },
      );
      dmgStore.saveProject({
        id: hash(ownerLive.c.store.root),
        path: ownerLive.c.store.root,
        cwd: ownerLive.c.store.root,
        epoch: ownerLive.lease.registration.epoch,
      });
      writeFileSync(dmgStore.path("gateway.json"), "{corrupt-gateway", {
        mode: 0o600,
      });
      rmSync(dmgStore.path("gateway.lock"));
      for (let i = 0; i < 3; i++) {
        expect(await realOwner.stopOwner(null, dmgConfig)).toEqual({
          status: "unavailable",
          diagnosis: {
            target: "workbench",
            status: "blocked",
            reason: "associations-unreadable",
            pid: null,
          },
        });
        expect(existsSync(dmgStore.path("projects"))).toBe(true);
      }
      expect(ownerLive.stopCalls()).toBe(0);

      // Once the corrupt project record is resolved, recovery settles cleanly.
      rmSync(corruptProjectPath);
      expect((await stopLoginRun(f.s)).status).toBe("stopped");
      expect(ownerLive.stopCalls()).toBe(1);
      expect(store.inspect().status).toBe("stopped");
    } finally {
      errSpy.mockRestore();
      await ownerLive.close();
    }
  });

  it("missing or renamed Git checkout roots and subdirectories prove host-config ownership and never stop independent parent owners", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    const agentDir = join(f.home, ".pi", "agent");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port: await unusedPort() });
    const otherServerConfig = join(f.home, "other-service.env");
    writeFileSync(
      otherServerConfig,
      `CADENCE_PORT=${await unusedPort()}\nCADENCE_TOKEN=other-service-token-0123456789abc\n`,
      { mode: 0o600 },
    );
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    const gitInit = (dir: string) => {
      mkdirSync(dir, { recursive: true });
      const init = spawnSync("git", ["init"], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(init.status, init.stderr).toBe(0);
    };
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const closers: (() => Promise<void>)[] = [];
    try {
      // 1. Direct Git checkout root moved -> live responsive owner stops cleanly.
      const repoRoot = join(f.home, "git-root-moved");
      gitInit(repoRoot);
      const ownerRoot = await startFakeProjectOwner(repoRoot, stateHome, {
        hostConfig: {
          cwd: repoRoot,
          agentDir,
          tokenSource: "config",
          tokenFile: serverConfig,
        },
      });
      closers.push(ownerRoot.close);
      renameSync(repoRoot, `${repoRoot}-relocated`);
      expect(await realOwner.stopOwner(repoRoot, serverConfig)).toBe("stopped");
      expect(ownerRoot.stopCalls()).toBe(1);
      expect(existsSync(repoRoot)).toBe(false);

      // 2. Git checkout subdirectory deleted -> live responsive owner stops cleanly without recreating dir.
      const repoDel = join(f.home, "git-sub-deleted");
      const subDel = join(repoDel, "frontend");
      gitInit(repoDel);
      mkdirSync(subDel);
      const ownerDel = await startFakeProjectOwner(subDel, stateHome, {
        hostConfig: {
          cwd: subDel,
          agentDir,
          tokenSource: "config",
          tokenFile: serverConfig,
        },
      });
      closers.push(ownerDel.close);
      rmSync(subDel, { recursive: true });
      expect(await realOwner.stopOwner(subDel, serverConfig)).toBe("stopped");
      expect(ownerDel.stopCalls()).toBe(1);
      expect(existsSync(subDel)).toBe(false);

      // 3. Git checkout subdirectory renamed -> live responsive owner stops cleanly.
      const repoRen = join(f.home, "git-sub-renamed");
      const subRen = join(repoRen, "frontend");
      gitInit(repoRen);
      mkdirSync(subRen);
      const ownerRen = await startFakeProjectOwner(subRen, stateHome, {
        hostConfig: {
          cwd: subRen,
          agentDir,
          tokenSource: "config",
          tokenFile: serverConfig,
        },
      });
      closers.push(ownerRen.close);
      renameSync(subRen, join(repoRen, "frontend-v2"));
      expect(await realOwner.stopOwner(subRen, serverConfig)).toBe("stopped");
      expect(ownerRen.stopCalls()).toBe(1);
      expect(existsSync(subRen)).toBe(false);

      // 4 & 5. Git checkout subdirectory deleted while owner is live & unresponsive -> blocks, NOT stopped.
      const repoSilent = join(f.home, "git-sub-unresponsive");
      const subSilent = join(repoSilent, "frontend");
      gitInit(repoSilent);
      mkdirSync(subSilent);
      const silentPort = await unusedPort();
      const silentHostConfig = {
        schema: "cadence-service-host/1" as const,
        http: {
          schema: "cadence-service-http/1" as const,
          host: "127.0.0.1" as const,
          port: silentPort,
          proxy: null,
        },
        cwd: subSilent,
        agentDir,
        tokenSource: "config" as const,
        tokenFile: serverConfig,
      };
      const silentCoord = new ServiceCoordination(subSilent, stateHome);
      const silentOwnerConfig = {
        schema: "cadence-service-owner-config/1" as const,
        endpoint: `http://127.0.0.1:${silentPort}`,
        policyIdentity: hash(encoded(silentHostConfig)),
      };
      silentCoord.initialize(silentOwnerConfig);
      writeFileSync(
        silentCoord.path("host-config.json"),
        encoded(silentHostConfig),
        { mode: 0o600 },
      );
      const silentLease = silentCoord.acquire(silentOwnerConfig);
      closers.push(async () => {
        try {
          silentLease.release();
        } catch {
          /* already released */
        }
      });
      rmSync(subSilent, { recursive: true });
      expect(await realOwner.stopOwner(subSilent, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "project",
          status: "blocked",
          reason: "owner-unresponsive",
          pid: process.pid,
        },
      });
      silentLease.release();

      // 6. Git checkout subdirectory deleted while owner is dead -> self-heals cleanly.
      const repoDead = join(f.home, "git-sub-dead");
      const subDead = join(repoDead, "frontend");
      gitInit(repoDead);
      mkdirSync(subDead);
      const deadPort = await unusedPort();
      const deadHostConfig = {
        schema: "cadence-service-host/1" as const,
        http: {
          schema: "cadence-service-http/1" as const,
          host: "127.0.0.1" as const,
          port: deadPort,
          proxy: null,
        },
        cwd: subDead,
        agentDir,
        tokenSource: "config" as const,
        tokenFile: serverConfig,
      };
      const deadCoord = new ServiceCoordination(subDead, stateHome);
      const deadOwnerConfig = {
        schema: "cadence-service-owner-config/1" as const,
        endpoint: `http://127.0.0.1:${deadPort}`,
        policyIdentity: hash(encoded(deadHostConfig)),
      };
      deadCoord.initialize(deadOwnerConfig);
      writeFileSync(
        deadCoord.path("host-config.json"),
        encoded(deadHostConfig),
        { mode: 0o600 },
      );
      const deadLease = deadCoord.acquire(deadOwnerConfig);
      const regBefore = deadCoord.registryView();
      if (regBefore) {
        writeFileSync(
          join(deadCoord.registryDirectory, "roots.json"),
          encoded({
            ...regBefore.value,
            entries: regBefore.value.entries.map((e) =>
              e.root === deadCoord.store.root ? { ...e, pid: 2147483646 } : e,
            ),
          }),
          { mode: 0o600 },
        );
      }
      writeFileSync(
        deadCoord.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch: deadLease.registration.epoch,
          token: deadLease.registration.ownerToken,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        deadCoord.path("registration.json"),
        encoded({
          ...deadLease.registration,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          phase: "idle",
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        deadCoord.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: deadLease.checkout.token,
          runId: deadLease.checkout.runId,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          root: deadCoord.store.root,
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      rmSync(subDead, { recursive: true });
      expect(await realOwner.stopOwner(subDead, serverConfig)).toBe("stopped");
      expect(deadCoord.inspectAt(deadCoord.store.root).status).toBe("stopped");

      // 7. Independent live owner in parent repo (generated token, root cwd) -> NEVER stopped, refuses safely.
      const repoIndep = join(f.home, "git-sub-independent");
      const subIndep = join(repoIndep, "frontend");
      gitInit(repoIndep);
      mkdirSync(subIndep);
      const ownerIndep = await startFakeProjectOwner(repoIndep, stateHome, {
        hostConfig: {
          cwd: repoIndep,
          agentDir,
          tokenSource: "generated",
          tokenFile: null,
        },
      });
      closers.push(ownerIndep.close);
      rmSync(subIndep, { recursive: true });
      expect(await realOwner.stopOwner(subIndep, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "project",
          status: "blocked",
          reason: "workspace-ambiguous",
          pid: null,
        },
      });
      expect(ownerIndep.stopCalls()).toBe(0);
      expect(ownerIndep.c.localAccess().epoch).toBe(
        ownerIndep.lease.registration.epoch,
      );

      // 7b. Independent live owner in parent repo bound to a DIFFERENT serverConfig -> NEVER stopped.
      const repoOther = join(f.home, "git-sub-other-service");
      const subOther = join(repoOther, "frontend");
      gitInit(repoOther);
      mkdirSync(subOther);
      const ownerOther = await startFakeProjectOwner(subOther, stateHome, {
        hostConfig: {
          cwd: subOther,
          agentDir,
          tokenSource: "config",
          tokenFile: otherServerConfig,
        },
      });
      closers.push(ownerOther.close);
      rmSync(subOther, { recursive: true });
      expect(await realOwner.stopOwner(subOther, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "project",
          status: "blocked",
          reason: "workspace-ambiguous",
          pid: null,
        },
      });
      expect(ownerOther.stopCalls()).toBe(0);

      // 8. Ambiguous parent owner without host-config.json (or with corrupt host-config.json) -> refuses safely, 0 Stops.
      const repoAmbig = join(f.home, "git-sub-ambiguous");
      const subAmbig = join(repoAmbig, "frontend");
      gitInit(repoAmbig);
      mkdirSync(subAmbig);
      const ownerAmbig = await startFakeProjectOwner(repoAmbig, stateHome);
      closers.push(ownerAmbig.close);
      rmSync(subAmbig, { recursive: true });
      expect(await realOwner.stopOwner(subAmbig, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "project",
          status: "blocked",
          reason: "workspace-ambiguous",
          pid: null,
        },
      });
      expect(ownerAmbig.stopCalls()).toBe(0);
      writeFileSync(ownerAmbig.c.path("host-config.json"), "{corrupt-host", {
        mode: 0o600,
      });
      expect(await realOwner.stopOwner(subAmbig, serverConfig)).toEqual({
        status: "unavailable",
        diagnosis: {
          target: "project",
          status: "blocked",
          reason: "workspace-ambiguous",
          pid: null,
        },
      });
      expect(ownerAmbig.stopCalls()).toBe(0);
    } finally {
      errSpy.mockRestore();
      for (const close of closers) await close();
    }
  });

  it("workbench server install, restart, stop and uninstall preserve associated-project diagnosis in JSON and stderr without leaking secrets", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    const realOwner = createOwnerControl(stateHome, {
      responsive: (c) => ownerResponsive(c, 5),
    });
    f.s.stopOwner = realOwner.stopOwner;
    f.s.ownerStatus = realOwner.ownerStatus;
    f.s.diagnoseOwner = realOwner.diagnoseOwner;
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    const tokenLine = readFileSync(serverConfig, "utf8")
      .split("\n")
      .find((line) => line.startsWith("CADENCE_TOKEN="));
    const secretToken = tokenLine?.slice("CADENCE_TOKEN=".length).trim() ?? "";
    expect(secretToken.length).toBeGreaterThan(10);
    expect((await configureLoginRun(f.s, "install")).status).toBe("started");

    const store = new GatewayStore(serverConfig, stateHome);
    const baseReg = store.acquire(`http://127.0.0.1:${port}`, secretToken, {
      kind: "workbench",
      serverConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    }).registration;
    const crashWorkbench = () => {
      writeFileSync(
        store.path("gateway.lock"),
        encoded({
          epoch: randomUUID(),
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          boot: bootId(),
          started: null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        store.path("gateway.json"),
        encoded({
          ...baseReg,
          pid: 2147483646,
          host: hostname(),
          machine: machineId(),
          phase: "alive",
        }),
        { mode: 0o600 },
      );
    };
    const clearProjects = () => {
      rmSync(store.path("projects"), { recursive: true, force: true });
      rmSync(store.path("stop-settlement-v1"), {
        recursive: true,
        force: true,
      });
    };
    const recordProject = (root: string, epoch: string) => {
      mkdirSync(store.path("projects"), { recursive: true, mode: 0o700 });
      const id = hash(root);
      writeFileSync(
        store.path(`projects/${id}.json`),
        encoded({ id, path: root, cwd: root, epoch }),
        { mode: 0o600 },
      );
    };
    const writeBlockedProjectState = async (
      dir: string,
      opts: {
        pid: number;
        host: string;
        machine?: string | null;
        boot?: string | null;
        started?: string | null;
      },
    ) => {
      mkdirSync(dir, { recursive: true });
      const silentPort = await unusedPort();
      const c = new ServiceCoordination(dir, stateHome);
      const lease = c.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${silentPort}`,
        policyIdentity: hash(`blocked-${dir}`),
      });
      const cap = c.localAccess().capability;
      const { machine: _drop, ...regBase } = lease.registration;
      const nextReg = {
        ...regBase,
        pid: opts.pid,
        host: opts.host,
        ...(opts.machine !== undefined ? { machine: opts.machine } : {}),
        phase: "idle" as const,
      };
      writeFileSync(
        c.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch: lease.registration.epoch,
          token: lease.registration.ownerToken,
          pid: opts.pid,
          host: opts.host,
          ...(opts.machine !== undefined ? { machine: opts.machine } : {}),
          boot: opts.boot ?? null,
          started: opts.started ?? null,
        }),
        { mode: 0o600 },
      );
      writeFileSync(c.path("registration.json"), encoded(nextReg), {
        mode: 0o600,
      });
      writeFileSync(
        c.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: lease.checkout.token,
          runId: lease.checkout.runId,
          pid: opts.pid,
          host: opts.host,
          ...(opts.machine !== undefined ? { machine: opts.machine } : {}),
          root: c.store.root,
          boot: opts.boot ?? null,
          started: opts.started ?? null,
        }),
        { mode: 0o600 },
      );
      const rv = c.registryView();
      if (rv) {
        writeFileSync(
          join(c.registryDirectory, "roots.json"),
          encoded({
            ...rv.value,
            entries: rv.value.entries.map((row) =>
              row.root === c.store.root
                ? {
                    ...row,
                    pid: opts.pid,
                    host: opts.host,
                    ...(opts.machine !== undefined
                      ? { machine: opts.machine }
                      : { machine: null }),
                  }
                : row,
            ),
          }),
          { mode: 0o600 },
        );
      }
      return {
        c,
        root: c.store.root,
        epoch: lease.registration.epoch,
        capability: cap,
      };
    };

    const projForeign = await writeBlockedProjectState(
      join(f.home, "diag-foreign"),
      {
        pid: 44321,
        host: "other-computer",
        machine: undefined,
        boot: null,
        started: null,
      },
    );
    const projUnknown = await writeBlockedProjectState(
      join(f.home, "diag-unknown"),
      {
        pid: process.pid,
        host: hostname(),
        machine: machineId(),
        boot: null,
        started: null,
      },
    );
    const self = selfMark();
    const projUnresponsive = await writeBlockedProjectState(
      join(f.home, "diag-unresponsive"),
      {
        pid: process.pid,
        host: hostname(),
        machine: self.machine,
        boot: self.boot,
        started: self.started,
      },
    );
    const projRefuseDir = join(f.home, "diag-refuse");
    const projOkDir = join(f.home, "diag-ok");
    mkdirSync(projRefuseDir);
    mkdirSync(projOkDir);
    const ownerRefuse = await startFakeProjectOwner(projRefuseDir, stateHome, {
      acceptStop: false,
    });
    const ownerOk = await startFakeProjectOwner(projOkDir, stateHome, {
      acceptStop: true,
    });
    const secrets = [
      secretToken,
      projForeign.capability,
      projUnknown.capability,
      projUnresponsive.capability,
      ownerRefuse.c.localAccess().capability,
      ownerOk.c.localAccess().capability,
    ];
    const assertNoSecrets = (combined: string) => {
      for (const s of secrets) expect(combined).not.toContain(s);
    };
    try {
      // 1. foreign-host associated project across restart, install, stop, uninstall.
      clearProjects();
      recordProject(projForeign.root, projForeign.epoch);
      crashWorkbench();
      for (const action of ["restart", "install", "stop", "uninstall"]) {
        const res = await managedServer(f.s, action);
        expect(res.status).toBe(1);
        expect(JSON.parse(res.stdout)).toMatchObject({
          status: "unavailable",
          diagnosis: {
            target: "project",
            project: projForeign.root,
            status: "blocked",
            reason: "foreign-host",
            pid: 44321,
            host: "other-computer",
          },
        });
        expect(res.stderr).toContain("foreign-host");
        expect(res.stderr).toContain("other-computer");
        expect(res.stderr).toContain("PID 44321");
        expect(res.stderr).toContain(projForeign.root);
        expect(res.stderr).toContain("interactive terminal");
        assertNoSecrets(res.stdout + res.stderr);
      }

      // 2. holder-unknown associated project.
      clearProjects();
      recordProject(projUnknown.root, projUnknown.epoch);
      crashWorkbench();
      const unknownRes = await managedServer(f.s, "restart");
      expect(unknownRes.status).toBe(1);
      expect(JSON.parse(unknownRes.stdout)).toMatchObject({
        status: "unavailable",
        diagnosis: {
          target: "project",
          project: projUnknown.root,
          status: "blocked",
          reason: "holder-unknown",
          pid: process.pid,
        },
      });
      expect(unknownRes.stderr).toContain("holder-unknown");
      expect(unknownRes.stderr).toContain(projUnknown.root);
      assertNoSecrets(unknownRes.stdout + unknownRes.stderr);

      // 3. owner-unresponsive associated project.
      clearProjects();
      recordProject(projUnresponsive.root, projUnresponsive.epoch);
      crashWorkbench();
      const unresponsiveRes = await managedServer(f.s, "stop");
      expect(unresponsiveRes.status).toBe(1);
      expect(JSON.parse(unresponsiveRes.stdout)).toMatchObject({
        status: "unavailable",
        diagnosis: {
          target: "project",
          project: projUnresponsive.root,
          status: "blocked",
          reason: "owner-unresponsive",
          pid: process.pid,
        },
      });
      expect(unresponsiveRes.stderr).toContain("owner-unresponsive");
      expect(unresponsiveRes.stderr).toContain(projUnresponsive.root);
      assertNoSecrets(unresponsiveRes.stdout + unresponsiveRes.stderr);

      // 4. Live Stop refused -> stop-unconfirmed (never fabricates foreign-host).
      clearProjects();
      recordProject(
        ownerRefuse.c.store.root,
        ownerRefuse.lease.registration.epoch,
      );
      crashWorkbench();
      const refuseRes = await managedServer(f.s, "restart");
      expect(refuseRes.status).toBe(1);
      expect(JSON.parse(refuseRes.stdout)).toMatchObject({
        status: "unconfirmed",
        diagnosis: {
          target: "project",
          project: ownerRefuse.c.store.root,
          status: "blocked",
          reason: "stop-unconfirmed",
          pid: null,
        },
      });
      expect(refuseRes.stderr).toContain("did not confirm its orderly Stop");
      expect(refuseRes.stderr).not.toContain("foreign-host");
      assertNoSecrets(refuseRes.stdout + refuseRes.stderr);

      // 5. Multiple projects: partial success still stops projOk, reports failedProjects: 2.
      clearProjects();
      recordProject(ownerOk.c.store.root, ownerOk.lease.registration.epoch);
      recordProject(projForeign.root, projForeign.epoch);
      recordProject(
        ownerRefuse.c.store.root,
        ownerRefuse.lease.registration.epoch,
      );
      crashWorkbench();
      const multiRes = await managedServer(f.s, "restart");
      expect(multiRes.status).toBe(1);
      expect(ownerOk.stopCalls()).toBe(1);
      expect(ownerOk.c.inspect().status).toBe("stopped");
      const multiJson = JSON.parse(multiRes.stdout);
      expect(multiJson.diagnosis).toMatchObject({
        target: "project",
        status: "blocked",
        failedProjects: 2,
      });
      expect(["foreign-host", "stop-unconfirmed"]).toContain(
        multiJson.diagnosis.reason,
      );
      expect(multiRes.stderr).toContain("2 associated projects did not settle");
      assertNoSecrets(multiRes.stdout + multiRes.stderr);

      // diagnoseOwner also surfaces associated-project diagnosis even when gateway.json is stopped.
      clearProjects();
      recordProject(projForeign.root, projForeign.epoch);
      rmSync(store.path("gateway.lock"), { force: true });
      writeFileSync(
        store.path("gateway.json"),
        encoded({ ...baseReg, phase: "stopped" }),
        { mode: 0o600 },
      );
      expect(await realOwner.diagnoseOwner?.(null, serverConfig)).toEqual({
        target: "project",
        project: projForeign.root,
        status: "blocked",
        reason: "foreign-host",
        pid: 44321,
        host: "other-computer",
      });
    } finally {
      await ownerRefuse.close();
      await ownerOk.close();
    }
  });

  it("confirmed workbench takeover persists stopFailure on partial project stop, updates/clears on retry, stays consistent across status views, and never touches a replacement epoch", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    const agentDir = join(f.home, ".pi", "agent");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentDir, "auth.json"), "{}", { mode: 0o600 });
    const port = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port });
    const store = new GatewayStore(serverConfig, stateHome);
    const { registration: reg } = store.acquire(
      `http://127.0.0.1:${port}`,
      "tok",
      {
        kind: "workbench",
        serverConfig,
        stateHome: store.stateHome,
        agentDir,
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port,
          proxy: null,
        },
      },
    );
    // Record a pre-existing historical recovery event to verify clearing stopFailure keeps audit history.
    new RecoveryLog(store.files).record({
      scope: "workbench",
      path: null,
      cause: "crash",
      actions: ["released-locks"],
      workers: 0,
      archive: null,
    });

    const dirA = join(f.home, "wb-retry-a");
    const dirB = join(f.home, "wb-retry-b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    let allowStopA = false;
    const allowStopB = false;
    const startToggleOwner = async (dir: string, allow: () => boolean) => {
      let lease: ReturnType<ServiceCoordination["acquire"]> | undefined;
      let calls = 0;
      const server = createHttpServer((req, res) => {
        if (!lease) {
          res.statusCode = 503;
          res.end();
          return;
        }
        const c = lease.coordination;
        if (req.headers["x-cadence-local"] !== c.localAccess().capability) {
          res.statusCode = 401;
          res.end();
          return;
        }
        const ep = lease.registration.epoch;
        if (req.url === "/local/v1/admin/status") {
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "alive", epoch: ep, actions: true },
            }),
          );
          return;
        }
        if (req.url === "/local/v1/admin/stop" && req.method === "POST") {
          calls++;
          if (!allow()) {
            res.statusCode = 503;
            res.end(
              JSON.stringify({
                kind: "error",
                error: publicError("unavailable", "none"),
              }),
            );
            return;
          }
          const held = lease;
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "accepted", epoch: ep },
            }),
          );
          setImmediate(() => {
            try {
              held.release();
            } catch {
              /* released */
            }
          });
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const addr = server.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      const c = new ServiceCoordination(dir, stateHome);
      const hc = {
        schema: "cadence-service-host/1" as const,
        http: {
          schema: "cadence-service-http/1" as const,
          host: "127.0.0.1" as const,
          port: p,
          proxy: null,
        },
        cwd: c.store.root,
        agentDir,
        tokenSource: "generated" as const,
        tokenFile: null,
      };
      const oc = {
        schema: "cadence-service-owner-config/1" as const,
        endpoint: `http://127.0.0.1:${p}`,
        policyIdentity: hash(encoded(hc)),
      };
      c.initialize(oc);
      writeFileSync(c.path("host-config.json"), encoded(hc), { mode: 0o600 });
      lease = c.acquire(oc);
      return {
        c,
        port: p,
        epoch: lease.registration.epoch,
        stopCalls: () => calls,
        close: () =>
          new Promise<void>((r) => {
            try {
              lease?.release();
            } catch {
              /* released */
            }
            server.close(() => r());
          }),
      };
    };

    const ownerA = await startToggleOwner(dirA, () => allowStopA);
    const ownerB = await startToggleOwner(dirB, () => allowStopB);
    let successorB:
      | Awaited<ReturnType<typeof startFakeProjectOwner>>
      | undefined;
    store.saveProject({
      id: hash(ownerA.c.store.root),
      path: ownerA.c.store.root,
      cwd: ownerA.c.store.root,
      epoch: ownerA.epoch,
    });
    store.saveProject({
      id: hash(ownerB.c.store.root),
      path: ownerB.c.store.root,
      cwd: ownerB.c.store.root,
      epoch: ownerB.epoch,
    });

    // Put workbench in blocked foreign-host state.
    writeFileSync(
      store.path("gateway.lock"),
      encoded({
        epoch: randomUUID(),
        pid: 44123,
        host: `${hostname()}-old`,
        machine: null,
        boot: null,
        started: null,
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      store.path("gateway.json"),
      encoded({
        ...reg,
        pid: 44123,
        host: `${hostname()}-old`,
        machine: null,
        phase: "alive",
      }),
      { mode: 0o600 },
    );

    const runDirect = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const outSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation((c) => {
          out.push(String(c));
          return true;
        });
      const errSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((c) => {
          err.push(String(c));
          return true;
        });
      const prev = process.exitCode;
      process.exitCode = 0;
      try {
        await managementMain(
          [...args],
          new URL("./never-start.mjs", import.meta.url),
        );
        return {
          code: process.exitCode ?? 0,
          stdout: out.join(""),
          stderr: err.join(""),
        };
      } finally {
        process.exitCode = prev;
        outSpy.mockRestore();
        errSpy.mockRestore();
      }
    };

    try {
      // 1. Confirmed takeover heals workbench to stopped, then both projects refuse Stop ->
      // returns gateway: "stopped", status: "unconfirmed", failedProjects: 2, persists stopFailure.
      const ask = vi.fn(async () => true);
      const errMute = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      let firstReply: unknown;
      try {
        firstReply = await stopFromTerminal(store, ask);
      } finally {
        errMute.mockRestore();
      }
      expect(ask).toHaveBeenCalledTimes(1);
      const expectedProjects = [ownerA.c.store.root, ownerB.c.store.root];
      expect(firstReply).toMatchObject({
        status: "unconfirmed",
        epoch: reg.epoch,
        gateway: "stopped",
        diagnosis: {
          target: "project",
          reason: "stop-unconfirmed",
          failedProjects: 2,
        },
      });
      const firstFailedProject = (
        firstReply as { diagnosis: { project: string } }
      ).diagnosis.project;
      expect(expectedProjects).toContain(firstFailedProject);
      expect(store.inspect()).toMatchObject({
        status: "stopped",
        epoch: reg.epoch,
        diagnosis: {
          project: firstFailedProject,
          reason: "stop-unconfirmed",
          failedProjects: 2,
        },
      });

      // 2. Plain status and status --verbose consistently report unresolved stopFailure and exit 1.
      const stPlain = await runDirect([
        "status",
        "--server-config",
        serverConfig,
        "--state-home",
        stateHome,
      ]);
      expect(stPlain.code).toBe(1);
      expect(JSON.parse(stPlain.stdout)).toMatchObject({
        status: "stopped",
        epoch: reg.epoch,
        diagnosis: {
          project: firstFailedProject,
          reason: "stop-unconfirmed",
          failedProjects: 2,
        },
      });
      expect(stPlain.stderr).toContain(
        "associated project Stop was not confirmed",
      );

      const stVerbose = await runDirect([
        "status",
        "--verbose",
        "--server-config",
        serverConfig,
        "--state-home",
        stateHome,
        "--agent-dir",
        agentDir,
      ]);
      expect(stVerbose.code).toBe(1);
      const verboseBefore = JSON.parse(stVerbose.stdout);
      expect(verboseBefore.details.status).toBe("attention");
      expect(verboseBefore.details.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: "Workbench",
            status: "blocked",
            reason: "stop-unconfirmed",
            project: firstFailedProject,
            failedProjects: 2,
          }),
        ]),
      );
      expect(stVerbose.stderr).not.toContain("Workbench: OK");

      // 3. Project A now accepts Stop, Project B still refuses -> retry updates stopFailure to ONLY Project B.
      allowStopA = true;
      const retry1 = await runDirect([
        "stop",
        "--server-config",
        serverConfig,
        "--state-home",
        stateHome,
      ]);
      expect(retry1.code).toBe(1);
      expect(JSON.parse(retry1.stdout)).toMatchObject({
        status: "unconfirmed",
        epoch: reg.epoch,
        gateway: "stopped",
        diagnosis: {
          project: ownerB.c.store.root,
          reason: "stop-unconfirmed",
        },
      });
      expect(store.inspect().diagnosis).toEqual({
        target: "project",
        project: ownerB.c.store.root,
        status: "blocked",
        reason: "stop-unconfirmed",
        pid: null,
      });

      // 4. Project B moves to a successor epoch -> retry leaves successor untouched and clears stopFailure!
      await ownerB.close();
      successorB = await startFakeProjectOwner(dirB, stateHome, {
        acceptStop: true,
        port: ownerB.port,
        hostConfig: {
          cwd: ownerB.c.store.root,
          agentDir,
          tokenSource: "generated",
          tokenFile: null,
        },
      });
      const retry2 = await runDirect([
        "stop",
        "--server-config",
        serverConfig,
        "--state-home",
        stateHome,
      ]);
      expect(retry2.code).toBe(0);
      expect(JSON.parse(retry2.stdout)).toMatchObject({
        status: "stopped",
        epoch: reg.epoch,
      });
      expect(successorB.stopCalls()).toBe(0);
      expect(store.inspect()).toEqual({ status: "stopped", epoch: reg.epoch });

      // 5. After clearing, plain status and verbose status both agree OK (exit 0) while preserving audit history.
      const stPlainAfter = await runDirect([
        "status",
        "--server-config",
        serverConfig,
        "--state-home",
        stateHome,
      ]);
      expect(stPlainAfter.code).toBe(0);
      expect(JSON.parse(stPlainAfter.stdout)).toEqual({
        status: "stopped",
        epoch: reg.epoch,
      });
      const stVerboseAfter = await runDirect([
        "status",
        "--verbose",
        "--server-config",
        serverConfig,
        "--state-home",
        stateHome,
        "--agent-dir",
        agentDir,
      ]);
      expect(stVerboseAfter.code).toBe(0);
      const verboseAfter = JSON.parse(stVerboseAfter.stdout);
      expect(verboseAfter.details.status).toBe("ok");
      expect(verboseAfter.details.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ target: "Workbench", status: "clean" }),
        ]),
      );
      expect(verboseAfter.details.recent.length).toBeGreaterThanOrEqual(1);

      // 6. Live concurrent gateway replacement DURING retry -> returns unconfirmed and never modifies new epoch!
      const raceDir = join(f.home, "wb-retry-race");
      mkdirSync(raceDir);
      let raceServerClosed = false;
      let raceLease: ReturnType<ServiceCoordination["acquire"]> | undefined;
      let nextStore: GatewayStore | undefined;
      let nextRegEpoch: string | undefined;
      const raceServer = createHttpServer((req, res) => {
        if (!raceLease) {
          res.statusCode = 503;
          res.end();
          return;
        }
        const c = raceLease.coordination;
        if (req.headers["x-cadence-local"] !== c.localAccess().capability) {
          res.statusCode = 401;
          res.end();
          return;
        }
        const ep = raceLease.registration.epoch;
        if (req.url === "/local/v1/admin/status") {
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "alive", epoch: ep, actions: true },
            }),
          );
          return;
        }
        if (req.url === "/local/v1/admin/stop" && req.method === "POST") {
          // While Stop is in flight for the old gateway epoch, simulate another
          // operator finishing the old settlement and starting a brand-new gateway epoch!
          if (!nextStore) {
            const stale = store.readWithSnapshot();
            if (stale?.value.stopSettlement) {
              const {
                stopFailure: _f,
                stopSettlement: _s,
                ...cleanReg
              } = stale.value;
              writeFileSync(store.path("gateway.json"), encoded(cleanReg), {
                mode: 0o600,
              });
              rmSync(store.path(stale.value.stopSettlement.file), {
                force: true,
              });
            }
            nextStore = new GatewayStore(serverConfig, stateHome);
            const inp = nextStore.input();
            if (!inp) throw new Error("missing input");
            nextRegEpoch = nextStore.acquire(
              `http://127.0.0.1:${port}`,
              "tok",
              inp,
            ).registration.epoch;
          }
          const held = raceLease;
          res.end(
            JSON.stringify({
              kind: "ok",
              value: { status: "accepted", epoch: ep },
            }),
          );
          setImmediate(() => {
            try {
              held.release();
            } catch {
              /* released */
            }
          });
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      await new Promise<void>((r) => raceServer.listen(0, "127.0.0.1", r));
      const racePort =
        (raceServer.address() as { port: number } | null)?.port ?? 0;
      const raceCoord = new ServiceCoordination(raceDir, stateHome);
      raceLease = raceCoord.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${racePort}`,
        policyIdentity: hash("race"),
      });
      try {
        // Persist a protocol-refused stopSettlement for reg.epoch referencing raceDir, then run stop retry.
        writeFileSync(
          store.path(`projects/${hash(raceCoord.store.root)}.json`),
          encoded({
            id: hash(raceCoord.store.root),
            path: raceCoord.store.root,
            cwd: raceCoord.store.root,
            epoch: raceLease.registration.epoch,
          }),
          { mode: 0o600 },
        );
        const beforeSnap = store.readWithSnapshot();
        if (!beforeSnap) throw new Error("missing gateway snapshot");
        const baseSettlement = createInitialStopSettlement(reg.epoch, [
          {
            id: hash(raceCoord.store.root),
            path: raceCoord.store.root,
            epoch: raceLease.registration.epoch,
            ownerMark: null,
          },
        ]);
        const refusedSettlement = {
          ...baseSettlement,
          targets: baseSettlement.targets.map((t) => ({
            ...t,
            request: "refused" as const,
            settlement: "blocked" as const,
            settlementVia: null,
            block: {
              target: "project" as const,
              reason: "stop-unconfirmed" as const,
              pid: null,
            },
          })),
        };
        expect(
          store.attachStoppedSettlement(
            reg.epoch,
            beforeSnap.snapshot,
            refusedSettlement,
          ),
        ).not.toBeNull();
        const racedRetry = await runDirect([
          "stop",
          "--server-config",
          serverConfig,
          "--state-home",
          stateHome,
        ]);
        expect(racedRetry.code).toBe(1);
        expect(JSON.parse(racedRetry.stdout)).toEqual({
          status: "unconfirmed",
        });
        expect(nextRegEpoch).toBeDefined();
        expect(nextStore?.inspect()).toEqual({
          status: "alive",
          epoch: nextRegEpoch,
        });
        nextStore?.release();
      } finally {
        if (!raceServerClosed) {
          raceServerClosed = true;
          try {
            raceLease?.release();
          } catch {
            /* released */
          }
          raceServer.closeAllConnections?.();
          await new Promise<void>((r) => raceServer.close(() => r()));
        }
      }
    } finally {
      await ownerA.close();
      await ownerB.close();
      await successorB?.close();
    }
  });

  it("interactive terminal Stop continues a live gateway's confirmable associated-project block without resending live Stop POSTs", async () => {
    const f = fake({ platform: "win32" });
    const stateHome = join(f.home, "AppData", "Local");
    const agentDir = join(f.home, ".pi", "agent");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const gwPort = await unusedPort();
    const serverConfig = serverConfigPath(f.home);
    ensureServerConfig(f.home, { port: gwPort });

    // Associated project 1: foreign-host (needs interactive confirmation; gateway cannot ask).
    const blockedDir = join(f.home, "gw-cont-blocked");
    mkdirSync(blockedDir);
    const blockedCoord = new ServiceCoordination(blockedDir, stateHome);
    const blockedLease = blockedCoord.acquire({
      schema: "cadence-service-owner-config/1",
      endpoint: `http://127.0.0.1:${await unusedPort()}`,
      policyIdentity: hash("blocked"),
    });
    const blockedEpoch = blockedLease.registration.epoch;
    const patchBlocked = () => {
      writeFileSync(
        blockedCoord.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch: blockedEpoch,
          token: blockedLease.registration.ownerToken,
          pid: 44888,
          host: "other-host-box",
          machine: null,
          boot: null,
          started: null,
        }),
        { mode: 0o600 },
      );
      const { machine: _m, ...rb } = blockedLease.registration;
      writeFileSync(
        blockedCoord.path("registration.json"),
        encoded({
          ...rb,
          pid: 44888,
          host: "other-host-box",
          machine: null,
          phase: "idle",
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        blockedCoord.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: blockedLease.checkout.token,
          runId: blockedLease.checkout.runId,
          pid: 44888,
          host: "other-host-box",
          machine: null,
          root: blockedCoord.store.root,
          boot: null,
          started: null,
        }),
        { mode: 0o600 },
      );
      const rv = blockedCoord.registryView();
      if (rv) {
        writeFileSync(
          join(blockedCoord.registryDirectory, "roots.json"),
          encoded({
            ...rv.value,
            entries: rv.value.entries.map((row) =>
              row.root === blockedCoord.store.root
                ? { ...row, pid: 44888, host: "other-host-box", machine: null }
                : row,
            ),
          }),
          { mode: 0o600 },
        );
      }
    };
    patchBlocked();

    // Associated project 2: live owner that refuses Stop (gateway already tried once).
    const liveDir = join(f.home, "gw-cont-live");
    mkdirSync(liveDir);
    const liveOwner = await startFakeProjectOwner(liveDir, stateHome, {
      acceptStop: false,
    });

    const store = new GatewayStore(serverConfig, stateHome);
    let gwStops = 0;
    const gwServer = createHttpServer((req, res) => {
      const access = store.localAccess();
      if (req.headers["x-cadence-local"] !== access.capability) {
        res.statusCode = 401;
        res.end();
        return;
      }
      if (req.url === "/local/v1/admin/status") {
        res.end(
          JSON.stringify({
            kind: "ok",
            value: { status: "alive", epoch: access.epoch },
          }),
        );
        return;
      }
      if (req.url === "/local/v1/admin/stop" && req.method === "POST") {
        gwStops++;
        res.end(
          JSON.stringify({
            kind: "ok",
            value: { status: "accepted", epoch: access.epoch },
          }),
        );
        // Simulate real gateway Stop: authoritative per-project stopSettlement + store.release().
        void (async () => {
          const { failure, settlementRef } = await runLiveGatewayProjectStops(
            store,
            access.epoch,
            store.associatedProjects(),
            stateHome,
            undefined,
            async () => false,
          );
          store.release(failure, settlementRef);
        })();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => gwServer.listen(gwPort, "127.0.0.1", r));
    const gwInput = {
      kind: "workbench" as const,
      serverConfig,
      stateHome: store.stateHome,
      agentDir,
      policy: {
        schema: "cadence-service-http/1" as const,
        host: "127.0.0.1" as const,
        port: gwPort,
        proxy: null,
      },
    };
    try {
      // Case A: live gateway has BOTH blocked project and live refusing project ->
      // interactive Stop asks for blocked project and resolves it, but NEVER resends Stop POST to liveOwner!
      const { registration: regA } = store.acquire(
        `http://127.0.0.1:${gwPort}`,
        "tok",
        gwInput,
      );
      store.saveProject({
        id: hash(blockedCoord.store.root),
        path: blockedCoord.store.root,
        cwd: blockedCoord.store.root,
        epoch: blockedEpoch,
      });
      store.saveProject({
        id: hash(liveOwner.c.store.root),
        path: liveOwner.c.store.root,
        cwd: liveOwner.c.store.root,
        epoch: liveOwner.lease.registration.epoch,
      });
      const askA = vi.fn(async () => true);
      const errMute = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      let resA: unknown;
      try {
        resA = await stopFromTerminal(store, askA);
      } finally {
        errMute.mockRestore();
      }
      expect(gwStops).toBe(1);
      expect(askA).toHaveBeenCalledTimes(1);
      expect(existsSync(blockedCoord.path("owner.lock"))).toBe(false);
      // Live owner was attempted ONCE by the gateway and NOT resent during continuation!
      expect(liveOwner.stopCalls()).toBe(1);
      expect(resA).toMatchObject({
        status: "unconfirmed",
        epoch: regA.epoch,
        gateway: "stopped",
        diagnosis: {
          project: liveOwner.c.store.root,
          reason: "stop-unconfirmed",
        },
      });
      // stopFailure updated to reflect only the still-unsettled liveOwner.
      expect(store.inspect().diagnosis).toMatchObject({
        project: liveOwner.c.store.root,
        reason: "stop-unconfirmed",
      });

      // Case B: live gateway has ONLY a confirmable blocked project -> settles completely in one Stop command!
      const blocked2Dir = join(f.home, "gw-cont-blocked-only");
      mkdirSync(blocked2Dir);
      const b2 = new ServiceCoordination(blocked2Dir, stateHome);
      const b2Lease = b2.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("b2"),
      });
      const b2Epoch = b2Lease.registration.epoch;
      writeFileSync(
        b2.path("owner.lock"),
        encoded({
          schema: "cadence-service-owner-lock/1",
          epoch: b2Epoch,
          token: b2Lease.registration.ownerToken,
          pid: 44999,
          host: "other-host-2",
          machine: null,
          boot: null,
          started: null,
        }),
        { mode: 0o600 },
      );
      const { machine: _m2, ...rb2 } = b2Lease.registration;
      writeFileSync(
        b2.path("registration.json"),
        encoded({
          ...rb2,
          pid: 44999,
          host: "other-host-2",
          machine: null,
          phase: "idle",
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        b2.store.lockPath,
        JSON.stringify({
          schema: "cadence-assistant-lock/1",
          token: b2Lease.checkout.token,
          runId: b2Lease.checkout.runId,
          pid: 44999,
          host: "other-host-2",
          machine: null,
          root: b2.store.root,
          boot: null,
          started: null,
        }),
        { mode: 0o600 },
      );
      const rv2 = b2.registryView();
      if (rv2) {
        writeFileSync(
          join(b2.registryDirectory, "roots.json"),
          encoded({
            ...rv2.value,
            entries: rv2.value.entries.map((row) =>
              row.root === b2.store.root
                ? { ...row, pid: 44999, host: "other-host-2", machine: null }
                : row,
            ),
          }),
          { mode: 0o600 },
        );
      }
      // Settle Case A cleanly (since GatewayStore.acquire refuses unresolved stopSettlement per P0-1).
      await liveOwner.close();
      expect(await stopFromTerminal(store, async () => false)).toEqual({
        status: "stopped",
        epoch: regA.epoch,
      });
      rmSync(store.path("projects"), { recursive: true, force: true });
      const { registration: regB } = store.acquire(
        `http://127.0.0.1:${gwPort}`,
        "tok",
        gwInput,
      );
      store.saveProject({
        id: hash(b2.store.root),
        path: b2.store.root,
        cwd: b2.store.root,
        epoch: b2Epoch,
      });
      // Declining confirmation during live-gateway continuation keeps state untouched & persists stopFailure.
      const askDecline = vi.fn(async () => false);
      const errDecline = vi
        .spyOn(process.stderr, "write")
        .mockReturnValue(true);
      let declineRes: unknown;
      try {
        declineRes = await stopFromTerminal(store, askDecline);
      } finally {
        errDecline.mockRestore();
      }
      expect(askDecline).toHaveBeenCalledTimes(1);
      expect(declineRes).toMatchObject({
        status: "unconfirmed",
        epoch: regB.epoch,
        gateway: "stopped",
        diagnosis: {
          project: b2.store.root,
          reason: "foreign-host",
        },
      });
      expect(existsSync(b2.path("owner.lock"))).toBe(true);
      expect(store.inspect().diagnosis).toMatchObject({
        project: b2.store.root,
        reason: "foreign-host",
      });

      // Confirming on retry settles b2 and clears stopFailure.
      const askB = vi.fn(async () => true);
      expect(await stopFromTerminal(store, askB)).toEqual({
        status: "stopped",
        epoch: regB.epoch,
      });
      expect(askB).toHaveBeenCalledTimes(1);
      expect(store.inspect()).toEqual({ status: "stopped", epoch: regB.epoch });
    } finally {
      await liveOwner.close();
      await new Promise<void>((r) => gwServer.close(() => r()));
    }
  });

  it("inactive service managers refuse stopping an unresponsive detached owner and print the exact stop command for named, custom state-home, Pi-install and project targets", async () => {
    const f = fake({ platform: "linux" });
    const stateHome = join(f.home, "custom-state");
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    f.s.env.XDG_STATE_HOME = stateHome;
    f.s.unit = serviceUnit("work");
    // Simulate Pi-managed installation path so guidance uses `node ".../service-cli.mjs"`.
    const piRoot = join(
      f.home,
      ".pi",
      "agent",
      "npm",
      "node_modules",
      "@abelxiaoxing",
      "cadence",
    );
    mkdirSync(join(piRoot, "src"), { recursive: true });
    for (const pkg of ["pi-coding-agent", "pi-ai"]) {
      const pkgDir = join(
        f.home,
        ".pi",
        "agent",
        "npm",
        "node_modules",
        "@earendil-works",
        pkg,
      );
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: `@earendil-works/${pkg}`, version: "1.5.0" }),
      );
    }
    f.s.root = piRoot;

    const namedConfig = serviceConfigPath(f.s);
    const port = await unusedPort();
    ensureServerConfig(f.home, { name: "work", port });
    const store = new GatewayStore(namedConfig, stateHome);
    store.acquire(`http://127.0.0.1:${port}`, "tok", {
      kind: "workbench",
      serverConfig: namedConfig,
      stateHome: store.stateHome,
      agentDir: join(f.home, ".pi", "agent"),
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    });
    const ask = vi.fn(async () => true);
    const control = createOwnerControl(stateHome, {
      responsive: async () => false,
      ask,
    });
    f.s.prepareStart = control.prepareStart;
    f.s.stopOwner = control.stopOwner;
    f.s.ownerStatus = control.ownerStatus;
    f.s.diagnoseOwner = control.diagnoseOwner;
    f.state.active = false;

    const hostSpy = vi.spyOn(autostart, "hostSystem").mockReturnValue(f.s);
    const out: string[] = [];
    const err: string[] = [];
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out.push(String(c));
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((c) => {
      err.push(String(c));
      return true;
    });
    const prev = process.exitCode;
    process.exitCode = 0;
    try {
      await managementMain(
        ["server", "install", "--name", "work", "--port", String(port)],
        new URL("./never-start.mjs", import.meta.url),
      );
      expect(process.exitCode).toBe(1);
      expect(ask).not.toHaveBeenCalled();
      expect(JSON.parse(out.join(""))).toMatchObject({
        status: "unavailable",
        diagnosis: {
          target: "workbench",
          status: "blocked",
          reason: "owner-unresponsive",
          pid: process.pid,
        },
      });
      const stderr = err.join("");
      expect(stderr).toContain("inactive service manager");
      expect(stderr).toContain(
        `node ${JSON.stringify(join(piRoot, "src", "service-cli.mjs"))} stop --server-config ${JSON.stringify(namedConfig)} --state-home ${JSON.stringify(stateHome)}`,
      );

      // Also verify project --workspace inactive manager refusal names exact --workspace + --state-home.
      const projDir = join(f.home, "inactive-proj");
      mkdirSync(projDir);
      const projCoord = new ServiceCoordination(projDir, stateHome);
      const projLease = projCoord.acquire({
        schema: "cadence-service-owner-config/1",
        endpoint: `http://127.0.0.1:${await unusedPort()}`,
        policyIdentity: hash("inactive-proj"),
      });
      try {
        out.length = 0;
        err.length = 0;
        process.exitCode = 0;
        await managementMain(
          [
            "server",
            "install",
            "--name",
            "work",
            "--port",
            String(port),
            "--workspace",
            projDir,
          ],
          new URL("./never-start.mjs", import.meta.url),
        );
        expect(process.exitCode).toBe(1);
        expect(ask).not.toHaveBeenCalled();
        const projStderr = err.join("");
        expect(projStderr).toContain("inactive service manager");
        expect(projStderr).toContain(
          `node ${JSON.stringify(join(piRoot, "src", "service-cli.mjs"))} stop --workspace ${JSON.stringify(projCoord.store.root)} --state-home ${JSON.stringify(stateHome)}`,
        );
        expect(projStderr).not.toContain('--workspace "null"');
      } finally {
        projLease.release();
      }
    } finally {
      process.exitCode = prev;
      hostSpy.mockRestore();
      outSpy.mockRestore();
      errSpy.mockRestore();
      store.release();
    }
  });
});

describe("startup guidance", () => {
  /** Path observation inputs; the package root is a checkout unless moved. */
  function observation() {
    const home = temporary("cadence-notice-");
    const checkout = join(home, "work", "cadence");
    mkdirSync(checkout, { recursive: true });
    const o = {
      platform: "linux" as NodeJS.Platform,
      env: {} as NodeJS.ProcessEnv,
      home,
      root: checkout,
      lingerFile: join(home, "linger", "u"),
      systemd: join(home, "run-systemd-system"),
    };
    mkdirSync(o.systemd);
    const global = join(
      home,
      "prefix",
      "lib",
      "node_modules",
      "@abelxiaoxing",
      "cadence",
    );
    mkdirSync(global, { recursive: true });
    return { o, home, checkout, global };
  }

  /** `cadence server <argv>` for an isolated home; callers pass a missing
   * workspace so that nothing can register even if a check regressed. */
  function server(home: string, ...argv: string[]) {
    return spawnSync(
      process.execPath,
      [join(repository, "src", "service-cli.mjs"), "server", ...argv],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_DATA_HOME: join(home, "data"),
          LOCALAPPDATA: join(home, "local"),
        },
      },
    );
  }
  const WEBUI =
    /\n# Cadence WebUI for `cadence server install`: edit, then run `cadence server restart`\.\n# The token admits anyone who has it to your workspace; keep it private\.\nCADENCE_PORT=17423\nCADENCE_TOKEN=([A-Za-z0-9_-]{43})\n$/;

  it("server install creates the research template with the WebUI port and a random token, then only adds missing keys", async () => {
    const home = temporary("cadence-template-");
    const s = { ...fake().s, home };
    const file = join(home, ".pi", "agent", "cadence", ".env");
    const first = await managedServer(
      s,
      "install",
      "--workspace",
      join(home, "missing"),
    );
    expect(first.status).toBe(1);
    expect(first.stderr).toContain(
      `Cadence created the research configuration template ${file}\n`,
    );
    expect(first.stderr).toContain(
      `Cadence added CADENCE_PORT=17423 and a random private CADENCE_TOKEN to ${file}\n`,
    );
    const text = readFileSync(file, "utf8");
    expect(text.startsWith(CONFIG_TEMPLATE)).toBe(true);
    const token = WEBUI.exec(text.slice(CONFIG_TEMPLATE.length))?.[1];
    expect(token).toBeDefined();
    // Never shown: the link is printed only by a started owner.
    expect(first.stdout + first.stderr).not.toContain(token);
    // The research skills still read the same file.
    expect(parseEnvFile(text)).toMatchObject({
      GROK_API_URL: "https://api.x.ai/v1",
      CADENCE_PORT: "17423",
      CADENCE_TOKEN: token,
    });
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    }
    // Another home gets another token.
    const other = temporary("cadence-template-");
    await managedServer(
      { ...s, home: other },
      "install",
      "--workspace",
      join(other, "missing"),
    );
    expect(
      parseEnvFile(
        readFileSync(join(other, ".pi", "agent", "cadence", ".env"), "utf8"),
      ).CADENCE_TOKEN,
    ).not.toBe(token);
    // An existing file keeps every byte; only the missing keys are appended.
    writeFileSync(file, "GROK_API_KEY=keep-me");
    const second = await managedServer(
      s,
      "install",
      "--workspace",
      join(home, "missing"),
    );
    expect(second.stderr).not.toContain("research configuration template");
    const kept = readFileSync(file, "utf8");
    expect(kept.startsWith("GROK_API_KEY=keep-me\n")).toBe(true);
    expect(WEBUI.test(kept.slice("GROK_API_KEY=keep-me".length))).toBe(true);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }))
        if (entry.isDirectory()) walk(join(dir, entry.name));
        else files.push(relative(home, join(dir, entry.name)));
    };
    walk(home);
    expect(files).toEqual([join(".pi", "agent", "cadence", ".env")]);
  });

  it("the CLI refuses its own service before any template or management effects", async () => {
    const { s } = fake();
    const group =
      "/user.slice/user-1000.slice/user@1000.service/app.slice/cadence.service";
    s.cgroup = () => `0::${group}/worker\n`;
    const manager = vi.fn(() => ({ status: 0, stdout: `${group}\n` }));
    s.systemctl = manager;
    for (const action of [
      "install",
      "restart",
      "stop",
      "uninstall",
      "upgrade",
    ]) {
      const result = await managedServer(s, action);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        status: "inside-service",
        unit: s.unit,
      });
      expect(result.stderr).toContain(
        "This command runs inside cadence.service",
      );
      expect(existsSync(join(s.home, ".pi", "agent", "cadence", ".env"))).toBe(
        false,
      );
    }
    expect(manager.mock.calls).toEqual(
      Array.from({ length: 5 }, () => [
        ["show", "--property=ControlGroup", "--value", s.unit],
      ]),
    );
  });

  it("server install and restart keep a configured port and token; an unusable .env refuses before any change", {
    tags: ["slow"],
  }, () => {
    const home = temporary("cadence-server-config-");
    const file = join(home, ".pi", "agent", "cadence", ".env");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Only the token, shorter than a generated one: the port is added after
    // the existing lines, with their CRLF endings.
    const own = 'GROK_API_KEY=k\r\nCADENCE_TOKEN="my-own-private"\r\n';
    writeFileSync(file, own, { mode: 0o600 });
    const first = server(home, "install", "--workspace", join(home, "missing"));
    expect(first.stderr).toContain(
      `Cadence added CADENCE_PORT=17423 to ${file}\n`,
    );
    const text = readFileSync(file, "utf8");
    expect(text.startsWith(own)).toBe(true);
    expect(text.slice(own.length)).toMatch(
      /^\r\n# [^\r\n]*\r\n# [^\r\n]*\r\nCADENCE_PORT=17423\r\n$/,
    );
    expect(first.stdout + first.stderr).not.toContain("my-own-private");
    for (const argv of [
      ["install", "--workspace", join(home, "missing")],
      ["restart"],
    ]) {
      const again = server(home, ...argv);
      expect(again.stderr).not.toContain("Cadence added");
      expect(readFileSync(file, "utf8")).toBe(text);
    }
    const token = "CADENCE_TOKEN=my-own-private-token-0123456789abcdef";
    // Each refusal names its reason and line, never a byte of the file.
    for (const [bad, reason] of [
      [
        `CADENCE_PORT=0\n${token}\n`,
        "has CADENCE_PORT on line 1 that is not a whole number from 1 to 65535",
      ],
      [
        `CADENCE_PORT=70000\n${token}\n`,
        "has CADENCE_PORT on line 1 that is not a whole number from 1 to 65535",
      ],
      [
        `CADENCE_PORT=017423\n${token}\n`,
        "has CADENCE_PORT on line 1 that is not a whole number from 1 to 65535",
      ],
      [
        `CADENCE_PORT=17423\nCADENCE_TOKEN=${"a".repeat(1025)}\n`,
        "has CADENCE_TOKEN on line 2 that is over 1024 bytes or has control characters",
      ],
      [
        `CADENCE_PORT=17423\n${token}\n\n${token}\n`,
        "sets CADENCE_TOKEN twice (lines 2 and 4); keep one",
      ],
      [
        `CADENCE_PORT=17423\nCADENCE_PORT=17424\n${token}\n`,
        "sets CADENCE_PORT twice (lines 1 and 2); keep one",
      ],
      [
        `CADENCE_PORT=17423\n${token}\nnot a setting\n`,
        "has no KEY=value setting on line 3, which the research skills refuse too",
      ],
      [
        `GROK_API_KEY=k\nexport TAVILY_API_KEY=t\n${token}\n`,
        'has an invalid name on line 2 (letters, digits and _ only, no "export"), which the research skills refuse too',
      ],
      [
        `CADENCE_PORT=17423\nCADENCE_TOKEN="my-own-private-token-0123456789abcdef\n`,
        "has an unterminated quote on line 2, which the research skills refuse too",
      ],
    ]) {
      writeFileSync(file, bad);
      const refused = server(
        home,
        "install",
        "--workspace",
        join(home, "missing"),
      );
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        `Cadence changed nothing: ${file} ${reason}.\n`,
      );
      expect(refused.stdout + refused.stderr).not.toContain("my-own-private");
      expect(readFileSync(file, "utf8")).toBe(bad);
      expect(existsSync(join(home, "data"))).toBe(false);
      expect(existsSync(join(home, "cadence"))).toBe(false);
    }
  });

  // Mode bits and links are POSIX facts; Windows has neither check.
  it.skipIf(process.platform === "win32")(
    "a .env made by hand, under umask 002 or by a dotfiles manager is accepted like Pi's sources; only ownership and content refuse",
    { tags: ["slow"] },
    () => {
      const missing = (home: string) => [
        "install",
        "--workspace",
        join(home, "missing"),
      ];
      // Older docs had users `mkdir -p ~/.pi/agent/cadence`; an editor then
      // made the .env 0644. Cadence appends and writes it 0600.
      const hand = temporary("cadence-env-hand-");
      const handFile = join(hand, ".pi", "agent", "cadence", ".env");
      mkdirSync(dirname(handFile), { recursive: true, mode: 0o755 });
      chmodSync(dirname(handFile), 0o755);
      writeFileSync(handFile, "GROK_API_KEY=keep-me\n", { mode: 0o644 });
      chmodSync(handFile, 0o644);
      const appended = server(hand, ...missing(hand));
      expect(appended.stderr).toContain(
        `Cadence added CADENCE_PORT=17423 to ${handFile}\n`,
      );
      expect(appended.stderr).not.toContain("changed nothing");
      expect(appended.stderr).not.toContain("Note:");
      const handText = readFileSync(handFile, "utf8");
      expect(handText.startsWith("GROK_API_KEY=keep-me\n")).toBe(true);
      expect(statSync(handFile).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(handFile)).mode & 0o777).toBe(0o755);

      // umask 002 with both keys set: nothing is rewritten, the mode stays
      // and a note names chmod.
      const shared = temporary("cadence-env-umask-");
      const sharedFile = join(shared, ".pi", "agent", "cadence", ".env");
      mkdirSync(dirname(sharedFile), { recursive: true });
      chmodSync(dirname(sharedFile), 0o775);
      const full =
        "CADENCE_PORT=18000\nCADENCE_TOKEN=my-own-private-token-0123456789abcdef\n";
      writeFileSync(sharedFile, full);
      chmodSync(sharedFile, 0o664);
      const noted = server(shared, ...missing(shared));
      expect(noted.stderr).not.toContain("changed nothing");
      expect(noted.stderr).not.toContain("Cadence added");
      expect(noted.stderr).toContain(
        `Note: other users can read ${sharedFile}; chmod 600 ${JSON.stringify(sharedFile)} keeps CADENCE_TOKEN private.\n`,
      );
      expect(readFileSync(sharedFile, "utf8")).toBe(full);
      expect(statSync(sharedFile).mode & 0o777).toBe(0o664);

      // A symlinked ~/.pi and a stow-style symlinked .env: the keys go into
      // the real file and both links stay links.
      const dot = temporary("cadence-env-dotfiles-");
      const repo = join(dot, "dotfiles");
      mkdirSync(join(repo, "pi", "agent", "cadence"), { recursive: true });
      mkdirSync(join(repo, "env"));
      writeFileSync(join(repo, "env", "cadence.env"), "GROK_API_KEY=k\n");
      symlinkSync(join(repo, "pi"), join(dot, ".pi"));
      const dotFile = join(dot, ".pi", "agent", "cadence", ".env");
      symlinkSync(join(repo, "env", "cadence.env"), dotFile);
      const linked = server(dot, ...missing(dot));
      expect(linked.stderr).toContain(`Cadence added CADENCE_PORT=17423`);
      expect(lstatSync(join(dot, ".pi")).isSymbolicLink()).toBe(true);
      expect(lstatSync(dotFile).isSymbolicLink()).toBe(true);
      expect(
        parseEnvFile(readFileSync(join(repo, "env", "cadence.env"), "utf8")),
      ).toMatchObject({ GROK_API_KEY: "k", CADENCE_PORT: "17423" });

      // A link to nothing names that, not a privacy rule.
      rmSync(join(repo, "env", "cadence.env"));
      const dangling = server(dot, ...missing(dot));
      expect(dangling.status).toBe(1);
      expect(dangling.stderr).toContain(
        `Cadence changed nothing: ${dotFile} is a link to a file that does not exist.\n`,
      );
      expect(existsSync(join(repo, "env", "cadence.env"))).toBe(false);
    },
  );

  it("/cadence names `cadence server install` while no service is registered", () => {
    const { o, home } = observation();
    expect(autostartHint(o)).toBe(
      "\nTo run the shared service and WebUI (default http://127.0.0.1:17423) at boot: cadence server install",
    );
    expect(autostartHint({ ...o, env: { CADENCE_LINGER: "0" } })).toMatch(
      / at login: cadence server install --no-linger$/,
    );
    expect(autostartHint({ ...o, platform: "darwin" })).toMatch(
      / at login: cadence server install$/,
    );
    expect(autostartHint({ ...o, systemd: join(home, "absent") })).toBe("");
    const unit = join(home, ".local", "share", "systemd", "user");
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, "cadence.service"), "# generated\n");
    expect(autostartHint(o)).toBe("");
    // Observation only: nothing else was created.
    expect(existsSync(join(home, "cadence"))).toBe(false);
  });

  // Symbolic links need extra privileges on Windows hosts.
  it.skipIf(process.platform === "win32")(
    "the startup card warns installed copies, not checkouts, on every supported platform",
    () => {
      const { o, home, checkout, global } = observation();
      // A checkout loaded with `pi -e` is explicit by design.
      expect(autostartNotice(o)).toBeUndefined();
      expect(autostartNotice({ ...o, root: global })).toBe(
        "Cadence服务：后台服务未安装，WebUI（默认 http://127.0.0.1:17423）不会运行。安装并开机自启：cadence server install",
      );
      // Pi's managed copy has no `cadence` bin on PATH.
      const scope = join(home, ".pi", "agent", "npm", "node_modules");
      mkdirSync(join(scope, "@abelxiaoxing"), { recursive: true });
      symlinkSync(checkout, join(scope, "@abelxiaoxing", "cadence"));
      expect(autostartNotice(o)).toMatch(
        /开机自启：node ".*[/\\]src[/\\]service-cli\.mjs" server install$/,
      );
      // A linger opt-out is never undone by the suggested command.
      expect(autostartNotice({ ...o, env: { CADENCE_LINGER: "0" } })).toMatch(
        /登录后自启：node ".*" server install --no-linger$/,
      );
      expect(
        autostartNotice({ ...o, env: { CADENCE_AUTOSTART: "0" } }),
      ).toBeUndefined();
      // Without systemd there is no user manager to register with.
      expect(
        autostartNotice({ ...o, systemd: join(home, "absent") }),
      ).toBeUndefined();
      const mac = { ...o, platform: "darwin" as const, root: global };
      expect(autostartNotice(mac)).toMatch(
        /登录后自启：cadence server install$/,
      );
      const agents = join(home, "Library", "LaunchAgents");
      mkdirSync(agents, { recursive: true });
      writeFileSync(join(agents, `${AGENT}.plist`), "<plist/>\n");
      expect(autostartNotice(mac)).toBeUndefined();
      const local = join(home, "Local");
      const windows = {
        ...o,
        platform: "win32" as const,
        root: global,
        env: { LOCALAPPDATA: local },
      };
      expect(autostartNotice(windows)).toMatch(
        /登录后自启：cadence server install$/,
      );
      mkdirSync(join(local, "cadence-server"), { recursive: true });
      writeFileSync(join(local, "cadence-server", "cadence.vbs"), "");
      expect(autostartNotice(windows)).toBeUndefined();
      expect(existsSync(join(home, "cadence"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "the startup card names a missing linger for an enabled Linux unit from path observations only",
    () => {
      const { o, home } = observation();
      const data = join(home, ".local", "share", "systemd", "user");
      const config = join(home, ".config", "systemd", "user");
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, "cadence.service"), "# generated\n");
      // Registered but disabled: the user's choice.
      expect(autostartNotice(o)).toBeUndefined();
      mkdirSync(join(config, "default.target.wants"), { recursive: true });
      symlinkSync(
        join(data, "cadence.service"),
        join(config, "default.target.wants", "cadence.service"),
      );
      expect(autostartNotice(o)).toContain("loginctl enable-linger");
      expect(
        autostartNotice({ ...o, env: { CADENCE_LINGER: "0" } }),
      ).toBeUndefined();
      mkdirSync(join(home, "linger"));
      writeFileSync(o.lingerFile, "");
      expect(autostartNotice(o)).toBeUndefined();
      rmSync(o.lingerFile);
      // `systemctl --user mask --runtime` links under XDG_RUNTIME_DIR.
      const runtime = join(home, "run-user");
      mkdirSync(join(runtime, "systemd", "user"), { recursive: true });
      symlinkSync(
        "/dev/null",
        join(runtime, "systemd", "user", "cadence.service"),
      );
      expect(
        autostartNotice({ ...o, env: { XDG_RUNTIME_DIR: runtime } }),
      ).toBeUndefined();
      expect(autostartNotice(o)).toContain("loginctl enable-linger");
      symlinkSync("/dev/null", join(config, "cadence.service"));
      expect(autostartNotice(o)).toBeUndefined();
      expect(existsSync(join(home, "cadence"))).toBe(false);
    },
  );
});

// These are isolated filesystem/manager-adapter tests, not a host root install.
describe.skipIf(process.platform !== "linux")(
  "system service without linger",
  () => {
    function system() {
      const f = fake();
      f.s.scope = "system";
      f.s.uid = 0;
      f.s.unitDirectory = join(f.home, "system-units");
      const manager = f.s.systemctl;
      f.s.systemctl = (args) => {
        const reply = manager(args);
        if (reply.status === 0 && args[0] === "start") f.state.running = true;
        if (reply.status === 0 && args[0] === "stop") f.state.running = false;
        return reply;
      };
      f.s.linger = () => {
        throw new Error("system service must not consult logind");
      };
      f.s.enableLinger = () => {
        throw new Error("system service must not change linger");
      };
      return { ...f, systemUnit: unitPath(f.s) };
    }
    it("requires explicit root authority; no definition/config/workspace creation or sudo", async () => {
      const f = system();
      f.s.uid = 1000;
      expect(await configureSystemService(f.s, "install")).toEqual({
        status: "root-required",
        scope: "system",
      });
      expect(await stopSystemService(f.s, true)).toEqual({
        status: "root-required",
        scope: "system",
      });
      expect(f.calls).toEqual([]);
      expect(existsSync(f.systemUnit)).toBe(false);
      expect(existsSync(join(f.home, "cadence"))).toBe(false);
    });
    it("writes User=root, multi-user.target and the exact HOME; never accesses linger", async () => {
      const f = system();
      const observe = f.s.ownerStatus;
      f.s.ownerStatus = async (workspace) => {
        if (workspace !== null && !existsSync(workspace))
          throw new Error("no directory exists to observe yet");
        return observe(workspace);
      };
      expect(await configureSystemService(f.s, "install")).toMatchObject({
        status: "started",
        scope: "system",
        unit: f.systemUnit,
      });
      const text = readFileSync(f.systemUnit, "utf8");
      expect(text).toContain("User=root\n");
      expect(text).toContain("WantedBy=multi-user.target\n");
      expect(text).toContain(`Environment="HOME=${f.home}"`);
      expect(text).toContain('"workbench" "stop" "--server-config"');
      expect(text).not.toContain("systemctl --user");
      expect(f.lingerAttempts).toEqual([]);
      expect(systemServiceStatus(f.s)).toMatchObject({
        status: "active",
        enabled: "enabled",
        scope: "system",
      });
      expect(systemServiceStatus(f.s)).not.toHaveProperty("linger");
    });
    it("refuses every uncertain Stop before systemctl stop, rewrite or uninstall", async () => {
      const f = system();
      await configureSystemService(f.s, "install");
      const original = readFileSync(f.systemUnit, "utf8");
      for (const reply of [
        "unconfirmed",
        "quarantined",
        "unavailable",
        "stopping",
      ]) {
        f.stop.reply = reply;
        f.s.node = "/new/node";
        f.calls.length = 0;
        expect((await configureSystemService(f.s, "restart")).status).not.toBe(
          "started",
        );
        expect((await stopSystemService(f.s, true)).status).not.toBe("removed");
        expect(f.calls).not.toContain("stop cadence.service");
        expect(f.calls).not.toContain("daemon-reload");
        expect(readFileSync(f.systemUnit, "utf8")).toBe(original);
      }
    });
    it("orderly stop precedes the manager; restart retains disable and uninstall preserves data", async () => {
      const f = system();
      await configureSystemService(f.s, "install");
      f.state.enabled = "disabled";
      f.calls.length = 0;
      expect((await configureSystemService(f.s, "restart")).status).toBe(
        "started",
      );
      expect(f.calls.indexOf("stop-owner null")).toBeLessThan(
        f.calls.indexOf("stop cadence.service"),
      );
      expect(f.calls).not.toContain("enable cadence.service");
      const sentinel = join(f.home, "cadence", "consumer.txt");
      mkdirSync(dirname(sentinel), { recursive: true }); // Existing consumer data, not a generated workspace.
      writeFileSync(sentinel, "keep");
      expect((await stopSystemService(f.s, true)).status).toBe("removed");
      expect(existsSync(f.systemUnit)).toBe(false);
      expect(readFileSync(sentinel, "utf8")).toBe("keep");
      expect(existsSync(join(f.home, ".pi", "agent", "auth.json"))).toBe(true);
    });
    it("preserves masks, foreign units, edited definitions and an old user registration", async () => {
      const f = system();
      mkdirSync(dirname(f.systemUnit), { recursive: true });
      symlinkSync("/dev/null", f.systemUnit);
      f.state.enabled = "masked";
      expect((await configureSystemService(f.s, "install")).status).toBe(
        "masked",
      );
      expect(lstatSync(f.systemUnit).isSymbolicLink()).toBe(true);
      const foreign = system();
      mkdirSync(dirname(foreign.systemUnit), { recursive: true });
      writeFileSync(foreign.systemUnit, "foreign");
      expect((await configureSystemService(foreign.s, "install")).status).toBe(
        "foreign",
      );
      const old = system();
      mkdirSync(dirname(old.unit), { recursive: true });
      writeFileSync(old.unit, "legacy user registration");
      expect((await configureSystemService(old.s, "install")).status).toBe(
        "scope-conflict",
      );
      expect(old.calls).toEqual([]);
      const changed = system();
      await configureSystemService(changed.s, "install");
      changed.s.stopOwner = async () => {
        writeFileSync(changed.systemUnit, "edited by operator");
        return "stopped";
      };
      expect((await configureSystemService(changed.s, "restart")).status).toBe(
        "foreign",
      );
      expect(readFileSync(changed.systemUnit, "utf8")).toBe(
        "edited by operator",
      );
    });
    it("named services have distinct units/configuration/tokens, without replacing prior ports", async () => {
      const f = system();
      f.s.unit = serviceUnit("api");
      const a = ensureServerConfig(f.home, { name: "api", port: 17424 });
      const b = ensureServerConfig(f.home, { name: "worker", port: 17425 });
      expect(a.config.token).toBeNull();
      expect(b.config.token).toBeNull();
      expect(a.config.port).toBe(17424);
      expect(b.config.port).toBe(17425);
      expect(a.path).not.toBe(b.path);
      expect(existsSync(serverConfigPath(f.home))).toBe(false);
      expect((await configureSystemService(f.s, "install")).status).toBe(
        "started",
      );
      expect(unitPath(f.s)).toBe(
        join(f.s.unitDirectory as string, "cadence-api.service"),
      );
      expect(readFileSync(unitPath(f.s), "utf8")).toContain(
        `"--server-config" "${a.path}"`,
      );
      const bytes = readFileSync(a.path);
      expect(() =>
        ensureServerConfig(f.home, { name: "api", port: 17426 }),
      ).toThrow("corrupt-selected");
      expect(readFileSync(a.path)).toEqual(bytes);
      for (const name of [
        "../escape",
        "",
        "a.service",
        "%i",
        "two words",
        "a".repeat(49),
      ])
        expect(() => serviceUnit(name)).toThrow();
    });
    it("never adopts a detached owner or treats a different state-home as a stopped one", async () => {
      const f = system();
      mkdirSync(join(f.home, "cadence"));
      f.s.ownerStatus = async () => "alive";
      expect((await configureSystemService(f.s, "install")).status).toBe(
        "project-running",
      );
      expect(existsSync(f.systemUnit)).toBe(false);
      expect(existsSync(join(f.home, "cadence"))).toBe(true);
      const changed = system();
      await configureSystemService(changed.s, "install");
      const before = readFileSync(changed.systemUnit);
      changed.s.env.XDG_STATE_HOME = join(changed.home, "another-state");
      changed.calls.length = 0;
      expect((await configureSystemService(changed.s, "restart")).status).toBe(
        "environment-changed",
      );
      expect((await stopSystemService(changed.s, true)).status).toBe(
        "environment-changed",
      );
      expect(changed.calls.some((call) => call.startsWith("stop-owner"))).toBe(
        false,
      );
      expect(readFileSync(changed.systemUnit)).toEqual(before);
    });
    it.each(["install", "restart", "stop", "uninstall"] as const)(
      "%s never stops or adopts a detached owner behind an inactive old unit",
      async (action) => {
        const f = system();
        await configureSystemService(f.s, "install");
        const original = readFileSync(f.systemUnit);
        f.state.active = false; // Unit stopped, then project open started an owner.
        f.state.running = true;
        f.calls.length = 0;
        const result =
          action === "install" || action === "restart"
            ? await configureSystemService(f.s, action)
            : await stopSystemService(f.s, action === "uninstall");
        expect(result.status).toBe("project-running");
        expect(f.state.running).toBe(true);
        expect(f.state.active).toBe(false);
        expect(f.calls.some((call) => call.startsWith("stop-owner"))).toBe(
          false,
        );
        expect(f.calls).not.toContain("stop cadence.service");
        expect(f.calls).not.toContain("start cadence.service");
        expect(f.calls).not.toContain("daemon-reload");
        expect(readFileSync(f.systemUnit)).toEqual(original);
      },
    );
    it("a reinstall with a different target does not stop the old directory's detached owner", async () => {
      const f = system();
      await configureSystemService(f.s, "install");
      const original = readFileSync(f.systemUnit),
        target = join(f.home, "new-project");
      mkdirSync(target);
      f.state.active = false;
      f.state.running = true;
      f.s.ownerStatus = async (workspace) =>
        workspace === target ? "absent" : "alive";
      f.calls.length = 0;
      expect(
        (await configureSystemService(f.s, "install", target)).status,
      ).toBe("project-running");
      expect(f.state.running).toBe(true);
      expect(f.calls.some((call) => call.startsWith("stop-owner"))).toBe(false);
      expect(readFileSync(f.systemUnit)).toEqual(original);
    });
    it.each(["quarantined", "unavailable", "stopping"])(
      "an inactive unit does not prove its old owner's %s state is stopped",
      async (status) => {
        const f = system();
        await configureSystemService(f.s, "install");
        const original = readFileSync(f.systemUnit);
        f.state.active = false;
        f.s.ownerStatus = async () => status;
        f.calls.length = 0;
        expect((await configureSystemService(f.s, "restart")).status).toBe(
          "unavailable",
        );
        expect((await stopSystemService(f.s, true)).status).toBe("unavailable");
        expect(f.calls.some((call) => call.startsWith("stop-owner"))).toBe(
          false,
        );
        expect(f.calls).not.toContain("daemon-reload");
        expect(readFileSync(f.systemUnit)).toEqual(original);
      },
    );
    it("an inactive unit with a stopped owner can restart without sending Stop to a detached replacement", async () => {
      const f = system();
      await configureSystemService(f.s, "install");
      f.state.active = false;
      f.state.running = false;
      f.s.ownerStatus = async () => "stopped";
      f.s.stopOwner = async () => {
        throw new Error("inactive owner must not be stopped again");
      };
      expect((await configureSystemService(f.s, "restart")).status).toBe(
        "started",
      );
      f.state.active = false;
      f.state.running = false;
      expect((await stopSystemService(f.s, true)).status).toBe("removed");
    });
    it("root native discovery suggests system install but never loginctl or a user bus", () => {
      const f = system();
      const o = {
        platform: "linux" as const,
        env: { CADENCE_LINGER: "0" },
        home: f.home,
        root: f.s.root,
        systemd: f.home,
        lingerFile: "/absent",
        uid: 0,
        systemUnitDirectory: f.s.unitDirectory,
      };
      expect(autostartHint(o)).toContain("server install --system");
      expect(autostartHint(o)).toContain("at boot");
      expect(autostartNotice(o)).toContain("server install --system");
      mkdirSync(dirname(f.systemUnit), { recursive: true });
      writeFileSync(f.systemUnit, "registered");
      expect(autostartNotice(o)).toBeUndefined();
    });
  },
);
