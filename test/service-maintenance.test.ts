import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AutostartSystem,
  buildUnit,
  serviceConfigPath,
  unitEnvironment,
  unitPath,
  write,
} from "../src/service/autostart.ts";
import { stopService } from "../src/service/cli.ts";
import type { MaintenanceJob } from "../src/service/contracts/gateway.ts";
import { maintenanceWorkDigest } from "../src/service/gateway.ts";
import { GatewayStore } from "../src/service/gateway-store.ts";
import type { PackageCommand } from "../src/service/installation.ts";
import { selfMark } from "../src/service/liveness.ts";
import {
  buildLauncher,
  launcherDirectory,
  launcherPath,
  maintenanceLogPath,
  RUN_VALUE,
} from "../src/service/login-run.ts";
import {
  cgroupPath,
  claimMaintenanceLock,
  insideUnit,
  installedVersion,
  jobOutcome,
  jobRunning,
  jobRunningAsync,
  launchJob,
  MaintenanceRecord,
  maintenanceLockActive,
  release,
  releaseMaintenanceLock,
  restartInstalled,
  serviceUnitInfo,
  supervisingUnit,
  upgradeService,
  waitForProcessExit,
  writeMaintenanceLock,
} from "../src/service/maintenance.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), "cadence-maintenance-"));
  roots.push(root);
  return root;
}

it("binds maintenance consent to the gateway, owner and work identities even when the count stays the same", () => {
  const first = ["/project/a", "owner-a", "workflow", "work-a"] as const;
  const second = ["/project/b", "owner-b", "turn", "work-b"] as const;
  const digest = maintenanceWorkDigest("gateway-a", [first, second]);
  expect(maintenanceWorkDigest("gateway-a", [second, first])).toBe(digest);
  expect(maintenanceWorkDigest("gateway-b", [first, second])).not.toBe(digest);
  expect(
    maintenanceWorkDigest("gateway-a", [
      first,
      ["/project/b", "owner-b", "turn", "work-c"],
    ]),
  ).not.toBe(digest);
  expect(
    maintenanceWorkDigest("gateway-a", [
      first,
      ["/project/b", "owner-c", "turn", "work-b"],
    ]),
  ).not.toBe(digest);
});

it("joins only a guarded Stop the gateway accepted and never falls back to an unguarded Stop", async () => {
  const epoch = randomUUID();
  const requests: unknown[] = [];
  let refuse = true;
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (part) => {
      raw += part;
    });
    request.on("end", () => {
      requests.push(JSON.parse(raw));
      response.statusCode = refuse ? 409 : 200;
      response.end(
        JSON.stringify(
          refuse
            ? { kind: "error", error: { code: "stale" } }
            : { kind: "ok", value: { status: "accepted", epoch } },
        ),
      );
    });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("missing fixture port");
    const target = {
      localAccess: () => ({
        endpoint: `http://127.0.0.1:${address.port}`,
        epoch,
        capability: "test-only",
      }),
      inspect: () => ({ status: "stopped", epoch }),
    };
    const digest = maintenanceWorkDigest(epoch, []);
    expect(await stopService(target, digest)).toEqual({
      status: "stop-ack-lost",
      epoch,
    });
    expect(requests).toEqual([{ confirmedWork: digest }]);
    refuse = false;
    expect(await stopService(target, digest)).toEqual({
      status: "stopped",
      epoch,
    });
    expect(requests).toEqual([
      { confirmedWork: digest },
      { confirmedWork: digest },
    ]);
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});
const USER_CGROUP =
  "/user.slice/user-1000.slice/user@1000.service/app.slice/cadence.service";

/** An npm global layout with one installed copy at `version`. */
function system(
  options: {
    version?: string;
    cgroup?: string;
    controlGroup?: string;
    invocation?: string;
    unit?: string;
  } = {},
) {
  const home = temporary();
  const global = join(home, "prefix", "lib", "node_modules");
  const root = join(global, "@abelxiaoxing", "cadence");
  mkdirSync(join(root, "src"), { recursive: true });
  const setVersion = (version: string) =>
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "@abelxiaoxing/cadence", version }),
    );
  setVersion(options.version ?? "1.0.0");
  const calls: string[] = [];
  const s: AutostartSystem = {
    platform: "linux",
    env: { PATH: "/usr/bin", XDG_DATA_HOME: join(home, "data") },
    home,
    node: "/usr/bin/node",
    root,
    unit: options.unit ?? "cadence.service",
    scope: "user",
    uid: 1000,
    cgroup: () =>
      options.cgroup === undefined ? undefined : `0::${options.cgroup}\n`,
    systemctl(args) {
      calls.push(args.join(" "));
      if (args.includes("--property=ControlGroup"))
        return { status: 0, stdout: `${options.controlGroup ?? ""}\n` };
      if (args.includes("--property=InvocationID"))
        return { status: 0, stdout: `${options.invocation ?? ""}\n` };
      return { status: 0, stdout: "" };
    },
    linger: () => undefined,
    enableLinger: () => false,
    launchctl: () => ({ status: 1, stdout: "" }),
    reg: () => ({ status: 1, stdout: "" }),
    launch: () => false,
    stopOwner: async () => "stopped",
    ownerStatus: async () => "absent",
  };
  return { s, home, global, root, calls, setVersion };
}
function generate(s: AutostartSystem, workspace: string | null) {
  write(
    unitPath(s),
    buildUnit({
      node: s.node,
      cli: join(s.root, "src", "service-cli.mjs"),
      workspace,
      serverConfig: join(s.home, "server.env"),
      agentDir: join(s.home, "agent"),
      sdk: [],
      environment: [["PATH", "/usr/bin"]],
    }),
  );
}

describe("in-service detection", () => {
  it("reads the systemd hierarchy on cgroup v2 and hybrid hosts", () => {
    expect(cgroupPath(`0::${USER_CGROUP}\n`)).toBe(USER_CGROUP);
    expect(
      cgroupPath(
        "12:pids:/elsewhere\n1:name=systemd:/system.slice/cadence.service\n0::/\n",
      ),
    ).toBe("/system.slice/cadence.service");
    expect(cgroupPath(undefined)).toBeUndefined();
    expect(cgroupPath("garbage\n")).toBeUndefined();
  });
  it("covers the unit's own cgroup and its children, never a sibling or an inactive unit", () => {
    const inside = (cgroup: string | undefined, controlGroup: string) =>
      insideUnit(system({ cgroup, controlGroup }).s);
    expect(inside(USER_CGROUP, USER_CGROUP)).toBe(true);
    expect(inside(`${USER_CGROUP}/worker`, USER_CGROUP)).toBe(true);
    expect(inside(`${USER_CGROUP}-other`, USER_CGROUP)).toBe(false);
    expect(
      inside("/user.slice/user-1000.slice/session-2.scope", USER_CGROUP),
    ).toBe(false);
    // An inactive unit has no cgroup, so nothing runs inside it.
    expect(inside(USER_CGROUP, "")).toBe(false);
    expect(inside(undefined, USER_CGROUP)).toBe(false);
    const other = system({ cgroup: USER_CGROUP, controlGroup: USER_CGROUP });
    other.s.platform = "darwin";
    expect(insideUnit(other.s)).toBe(false);
    expect(other.calls).toEqual([]);
  });
  it("proves the running workbench instance with systemd's InvocationID", () => {
    const invocation = "0123456789abcdef0123456789abcdef";
    const named = `${USER_CGROUP.replace("cadence.service", "cadence-lab.service")}`;
    const probe = (
      cgroup: string,
      env: NodeJS.ProcessEnv,
      workspace: string | null = null,
    ) => {
      const f = system({ cgroup, invocation });
      const selections: unknown[] = [];
      const found = supervisingUnit(env, (selection) => {
        selections.push(selection);
        const s = {
          ...f.s,
          scope: selection.scope ?? f.s.scope,
          unitDirectory: join(f.home, "system-units"),
          unit: selection.name
            ? `cadence-${selection.name}.service`
            : "cadence.service",
        };
        if (selection.scope) generate(s, workspace);
        return s;
      });
      return { found, selections };
    };
    const user = probe(named, { INVOCATION_ID: invocation });
    expect(user.found?.unit).toBe("cadence-lab.service");
    expect(user.selections.at(-1)).toEqual({ scope: "user", name: "lab" });
    expect(
      probe("/system.slice/cadence.service", {
        INVOCATION_ID: invocation,
      }).selections.at(-1),
    ).toEqual({ scope: "system", name: undefined });
    // Another instance of the unit, no systemd, a project unit, a foreign unit.
    expect(
      probe(named, { INVOCATION_ID: "f".repeat(32) }).found,
    ).toBeUndefined();
    expect(probe(named, {}).found).toBeUndefined();
    expect(
      probe(named, { INVOCATION_ID: invocation }, "/srv/project").found,
    ).toBeUndefined();
    expect(
      probe(USER_CGROUP.replace("cadence.service", "other.service"), {
        INVOCATION_ID: invocation,
      }).selections,
    ).toHaveLength(1);
  });
});

describe("WebUI job record", () => {
  const job = (id: string): MaintenanceJob => ({
    id,
    action: "restart",
    from: "1.0.0",
    to: null,
    state: "running",
    reason: null,
    version: null,
    at: 1,
    endedAt: null,
  });
  it.each([
    '"PATH=unterminated',
    '"PATH=bad\\q"',
    '"PATH=bad\\nline"',
    '"missing"',
    "null",
  ])(
    "refuses invalid Environment=%s and durably settles the launch",
    (value) => {
      const { s, home } = system();
      generate(s, null);
      const path = unitPath(s);
      const content = `${readFileSync(path, "utf8")}Environment=${value}\n`;
      writeFileSync(path, content);
      expect(() => unitEnvironment(content)).toThrow(
        expect.objectContaining({ code: "invalid" }),
      );
      const store = new GatewayStore(serviceConfigPath(s), join(home, "state"));
      const request = job(randomUUID());
      expect(() =>
        new MaintenanceRecord(store).launch(s, request, "a".repeat(64)),
      ).toThrow(expect.objectContaining({ code: "invalid" }));
      expect(new MaintenanceRecord(store).read()).toMatchObject({
        id: request.id,
        state: "failed",
        reason: "refused",
        version: request.from,
        endedAt: expect.any(Number),
      });
    },
  );
  it("settles a launch refused before spawn when the unit disappeared", () => {
    const { s, home } = system();
    const store = new GatewayStore(serviceConfigPath(s), join(home, "state"));
    const record = new MaintenanceRecord(store);
    const request = job(randomUUID());
    expect(() => record.launch(s, request, "b".repeat(64))).toThrow(
      "unavailable",
    );
    expect(record.read()).toMatchObject({
      id: request.id,
      state: "failed",
      reason: "refused",
    });
  });
  it("settles only the running job it names", () => {
    const root = temporary();
    const record = new MaintenanceRecord(
      new GatewayStore(join(root, "server.env"), join(root, "state")),
    );
    expect(record.read()).toBeNull();
    const first = job("11111111-1111-4111-8111-111111111111");
    record.write(first);
    record.finish(
      "22222222-2222-4222-8222-222222222222",
      "ready",
      null,
      "1.0.0",
    );
    expect(record.read()).toEqual(first);
    record.finish(first.id, "failed", "not-ready", "1.0.0");
    expect(record.read()).toMatchObject({
      state: "failed",
      reason: "not-ready",
      version: "1.0.0",
    });
    // A settled job is final; a later report cannot rewrite it.
    record.finish(first.id, "ready", null, "1.0.0");
    expect(record.read()?.state).toBe("failed");
  });
});

it("does not treat a failed restart process as ready merely because it printed a ready object", async () => {
  const f = system();
  writeFileSync(
    join(f.root, "src", "service-cli.mjs"),
    'console.log(JSON.stringify({ status: "started", service: "alive" })); process.exitCode = 9;',
  );
  expect(await restartInstalled(f.s)).toBe(false);
});

describe("upgrade", () => {
  interface Npmish {
    view?: unknown;
    viewStdout?: string;
    viewStatus?: number | null;
    cache?: number;
    install?: (version: string) => number;
  }
  const invalidAnswers = [
    [],
    ["2.0.27", "2.0.28"],
    [
      { version: "2.0.27", deprecated: false },
      { version: "2.0.28", deprecated: false },
    ],
    [["2.0.28"]],
    [[{ version: "2.0.28", deprecated: "Withdrawn" }]],
    null,
    false,
    2,
    {},
    { version: "2.0.28" },
    { deprecated: "Withdrawn" },
    { version: "2.0.28", deprecated: false, extra: true },
    ...[
      "",
      "latest",
      "2",
      "2.0",
      "^2.0.28",
      "v2.0.28",
      "02.0.28",
      "2.0.28+build",
      "2.0.28\n",
      "1000000000.0.0",
      `2.0.28-${"a".repeat(65)}`,
      null,
      2,
    ].flatMap((version) => [version, { version, deprecated: false }]),
  ];
  const badJson = ["", "not json", '["2.0.28"'];
  function npm(
    f: ReturnType<typeof system>,
    o: Npmish,
    log: string[],
  ): PackageCommand {
    return async (args) => {
      log.push(`npm ${args.join(" ")}`);
      if (args[0] === "root") return { status: 0, stdout: `${f.global}\n` };
      if (args[0] === "view")
        return {
          status: o.viewStatus === undefined ? 0 : o.viewStatus,
          stdout:
            o.viewStdout ??
            JSON.stringify(o.view === undefined ? "2.0.0" : o.view),
        };
      if (args[0] === "cache") return { status: o.cache ?? 0, stdout: "" };
      const version = (args.at(-1) ?? "").split("@").at(-1) ?? "";
      const status = o.install ? o.install(version) : 0;
      if (status === 0) f.setVersion(version);
      return { status, stdout: "" };
    };
  }
  async function run(
    o: Npmish & {
      to?: string;
      stop?: string;
      ready?: boolean[];
      version?: string;
    } = {},
  ) {
    const f = system({ version: o.version });
    const log: string[] = [];
    const ready = [...(o.ready ?? [true])];
    const result = await upgradeService(f.s, o.to, {
      commands: {
        npm: npm(f, o, log),
        bun: async () => ({ status: 1, stdout: "" }),
      },
      stop: async () => {
        log.push("stop");
        return { status: o.stop ?? "stopped" };
      },
      restart: async () => {
        log.push(`restart ${installedVersion(f.root)}`);
        return ready.shift() ?? false;
      },
    });
    return { result, log, f };
  }
  it("refuses a copy that npm does not own before any registry contact or stop", async () => {
    const f = system();
    const log: string[] = [];
    const result = await upgradeService(f.s, undefined, {
      commands: {
        bun: async () => ({ status: 1, stdout: "" }),
        npm: async (args) => {
          log.push(args.join(" "));
          return { status: 0, stdout: `${join(f.home, "elsewhere")}\n` };
        },
      },
      stop: async () => {
        throw new Error("never stops");
      },
      restart: async () => {
        throw new Error("never restarts");
      },
    });
    expect(result).toEqual({ status: "unsupported-install" });
    expect(log).toEqual(["root --global"]);
  });
  it.each([
    { view: "2.0.0" },
    { view: { version: "2.0.0", deprecated: false } },
    { view: ["2.0.0"] },
    { view: [{ version: "2.0.0", deprecated: false }] },
  ])(
    "fetches before stopping, installs the exact version and reports the new copy ($view)",
    async ({ view }) => {
      const { result, log, f } = await run({ view });
      expect(result).toEqual({
        status: "upgraded",
        from: "1.0.0",
        to: "2.0.0",
        version: "2.0.0",
      });
      expect(log).toEqual([
        "npm root --global",
        `npm view --global --prefix ${join(f.home, "prefix")} @abelxiaoxing/cadence@latest version deprecated --json`,
        `npm cache add --global --prefix ${join(f.home, "prefix")} @abelxiaoxing/cadence@2.0.0`,
        `npm cache add --global --prefix ${join(f.home, "prefix")} @abelxiaoxing/cadence@1.0.0`,
        "npm root --global",
        "stop",
        `npm install --global --prefix ${join(f.home, "prefix")} --no-audit --no-fund @abelxiaoxing/cadence@2.0.0`,
        "restart 2.0.0",
      ]);
    },
  );
  it.each(["bare", "single-result array"])(
    "names an exact requested version, and changes nothing for the current or a deprecated one (%s)",
    async (format) => {
      const view = (value: unknown) => (format === "bare" ? value : [value]);
      const exact = await run({ to: "1.5.0", view: view("1.5.0") });
      expect(exact.log[1]).toBe(
        `npm view --global --prefix ${join(exact.f.home, "prefix")} @abelxiaoxing/cadence@1.5.0 version deprecated --json`,
      );
      const current = await run({ view: view("1.0.0") });
      expect(current.result).toMatchObject({
        status: "current",
        version: "1.0.0",
      });
      expect(current.log).toHaveLength(2);
      for (const message of ["Withdrawn", ""]) {
        const deprecated = await run({
          view: view({ version: "2.0.0", deprecated: message }),
        });
        expect(deprecated.result).toMatchObject({
          status: "deprecated",
          to: "2.0.0",
        });
        expect(deprecated.log).toHaveLength(2);
      }
    },
  );
  it("refuses invalid query results before Stop, install or restart", async () => {
    const answers: Npmish[] = [
      ...invalidAnswers.flatMap((view) => [{ view }, { view: [view] }]),
      ...badJson.map((viewStdout) => ({ viewStdout })),
      ...[1, null].map((viewStatus) => ({
        view: ["2.0.0"],
        viewStatus,
      })),
    ];
    for (const answer of answers) {
      const { result, log, f } = await run(answer);
      expect(result, JSON.stringify(answer)).toEqual({
        status: "failed",
        reason: "fetch-failed",
        from: "1.0.0",
      });
      expect(log).toEqual([
        "npm root --global",
        `npm view --global --prefix ${join(f.home, "prefix")} @abelxiaoxing/cadence@latest version deprecated --json`,
      ]);
      expect(installedVersion(f.root)).toBe("1.0.0");
    }
  });
  it("an unreachable registry or a failed download leaves the service running", async () => {
    for (const o of [{ viewStatus: 1 }, { cache: 1 }]) {
      const { result, log } = await run(o);
      expect(result).toMatchObject({
        status: "failed",
        reason: "fetch-failed",
      });
      expect(log).not.toContain("stop");
    }
  });
  it("installs nothing when the running service does not confirm its Stop", async () => {
    const { result, log } = await run({ stop: "unconfirmed" });
    expect(result).toMatchObject({
      status: "unconfirmed",
      reason: "stop-unconfirmed",
    });
    expect(log.some((line) => line.startsWith("npm install"))).toBe(false);
  });
  it("replaces a release that does not become ready with the previous version", async () => {
    const back = await run({ ready: [false, true] });
    expect(back.result).toEqual({
      status: "rolled-back",
      reason: "not-ready",
      from: "1.0.0",
      to: "2.0.0",
      version: "1.0.0",
    });
    expect(back.log.slice(-4)).toEqual([
      "restart 2.0.0",
      "stop",
      `npm install --global --prefix ${join(back.f.home, "prefix")} --no-audit --no-fund @abelxiaoxing/cadence@1.0.0`,
      "restart 1.0.0",
    ]);
    const neither = await run({ ready: [false, false] });
    expect(neither.result).toMatchObject({
      status: "failed",
      reason: "not-ready",
    });
  });
  it("restores the previous version after a failed install", async () => {
    const { result, log } = await run({
      install: (version) => (version === "1.0.0" ? 0 : 1),
    });
    expect(result).toMatchObject({
      status: "failed",
      reason: "install-failed",
      version: "1.0.0",
    });
    expect(log.at(-1)).toBe("restart 1.0.0");
  });
  it.each(["bare", "single-result array"])(
    "reads npm's single-field and strict object answers (%s)",
    async (format) => {
      const answer =
        (value: unknown): PackageCommand =>
        async () => ({
          status: 0,
          stdout: JSON.stringify(format === "bare" ? value : [value]),
        });
      for (const version of ["2.0.28", "0.0.0", "2.0.28-rc.1"]) {
        expect(await release("latest", answer(version))).toEqual({
          version,
          deprecated: false,
        });
        expect(
          await release(
            version,
            answer({ version, deprecated: "Withdrawn; use 2.0.12" }),
          ),
        ).toEqual({ version, deprecated: true });
      }
      for (const [value, deprecated] of [
        ["", true],
        [null, false],
        [false, false],
        [true, false],
        [0, false],
        [1, false],
        [[], false],
        [{}, false],
      ] as const) {
        expect(
          await release(
            "2.0.13",
            answer({ version: "2.0.13", deprecated: value }),
          ),
          JSON.stringify(value),
        ).toEqual({ version: "2.0.13", deprecated });
      }
    },
  );
  it("refuses invalid npm answers, even in a single-result array", async () => {
    for (const value of invalidAnswers) {
      for (const view of [value, [value]]) {
        const stdout = JSON.stringify(view);
        expect(
          await release("2", async () => ({ status: 0, stdout })),
          stdout,
        ).toBeUndefined();
      }
    }
    for (const stdout of badJson) {
      expect(
        await release("latest", async () => ({ status: 0, stdout })),
        stdout,
      ).toBeUndefined();
    }
  });
  it("refuses nonzero and null npm statuses even with a valid answer", async () => {
    for (const status of [1, null]) {
      for (const value of ["2.0.28", { version: "2.0.28", deprecated: "" }]) {
        for (const view of [value, [value]]) {
          expect(
            await release("latest", async () => ({
              status,
              stdout: JSON.stringify(view),
            })),
          ).toBeUndefined();
        }
      }
    }
  });
});

it("records a CLI result as the WebUI outcome", () => {
  expect(
    jobOutcome("restart", { status: "started", service: "alive" }),
  ).toEqual({
    state: "ready",
    reason: null,
  });
  expect(
    jobOutcome("restart", { status: "started", service: "quarantined" }),
  ).toEqual({ state: "failed", reason: "not-ready" });
  expect(jobOutcome("restart", { status: "unconfirmed" })).toEqual({
    state: "failed",
    reason: "stop-unconfirmed",
  });
  expect(jobOutcome("restart", { status: "foreign" })).toEqual({
    state: "failed",
    reason: "refused",
  });
  expect(jobOutcome("upgrade", { status: "current" })).toEqual({
    state: "ready",
    reason: null,
  });
  expect(jobOutcome("upgrade", { status: "rolled-back" })).toEqual({
    state: "rolled-back",
    reason: "not-ready",
  });
  expect(
    jobOutcome("upgrade", { status: "failed", reason: "install-failed" }),
  ).toEqual({ state: "failed", reason: "install-failed" });
  expect(jobOutcome("upgrade", { status: "not-writable" })).toEqual({
    state: "failed",
    reason: "refused",
  });
});

describe("Windows maintenance", () => {
  const utf16 = (text: string) =>
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

  function windowsFixture() {
    const home = temporary();
    const localAppData = join(home, "AppData", "Local");
    const root = join(home, "pkg", "@abelxiaoxing", "cadence");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "@abelxiaoxing/cadence", version: "2.5.9" }),
    );
    const s: AutostartSystem = {
      platform: "win32",
      env: { PATH: process.env.PATH, LOCALAPPDATA: localAppData },
      home,
      node: process.execPath,
      root,
      unit: "cadence.service",
      scope: "user",
      uid: undefined,
      cgroup: () => undefined,
      systemctl: () => ({ status: 1, stdout: "" }),
      linger: () => undefined,
      enableLinger: () => false,
      launchctl: () => ({ status: 1, stdout: "" }),
      reg: () => ({ status: 1, stdout: "" }),
      launch: () => false,
      stopOwner: async () => "stopped",
      ownerStatus: async () => "absent",
    };
    const writeLauncher = (
      workspace: string | null = null,
      cli = join(root, "src", "service-cli.mjs"),
      serverConfig = serviceConfigPath(s),
    ) => {
      const path = launcherPath(s);
      write(
        path,
        utf16(
          buildLauncher({
            node: s.node,
            cli,
            workspace,
            serverConfig,
            environment: [],
            workingDirectory: dirname(path),
          }),
        ),
      );
      return path;
    };
    const store = new GatewayStore(serviceConfigPath(s), localAppData);
    return { s, home, localAppData, root, store, writeLauncher };
  }

  it("identifies only a matching Windows workbench launcher and reports windows-run unit metadata", () => {
    const f = windowsFixture();
    const context = {
      serverConfig: serviceConfigPath(f.s),
      stateHome: f.localAppData,
    };
    expect(supervisingUnit({}, () => f.s, context)).toBeUndefined();

    f.writeLauncher(null);
    const managed = supervisingUnit({}, () => f.s, context);
    expect(managed).toBeDefined();
    expect(serviceUnitInfo(managed as AutostartSystem)).toEqual({
      name: RUN_VALUE,
      scope: "user",
      manager: "windows-run",
    });
    expect(serviceUnitInfo(system().s)).toEqual({
      name: "cadence.service",
      scope: "user",
      manager: "systemd",
    });

    // Reject a different config, state home, CLI copy, or single-project launcher.
    expect(
      supervisingUnit({}, () => f.s, {
        ...context,
        serverConfig: join(f.home, "other.env"),
      }),
    ).toBeUndefined();
    expect(
      supervisingUnit({}, () => f.s, {
        ...context,
        stateHome: join(f.home, "other-state"),
      }),
    ).toBeUndefined();
    f.writeLauncher(null, join(f.home, "other-copy", "src", "service-cli.mjs"));
    expect(supervisingUnit({}, () => f.s, context)).toBeUndefined();
    f.writeLauncher(join(f.home, "project"));
    expect(supervisingUnit({}, () => f.s, context)).toBeUndefined();
  });

  it("tracks Windows maintenance jobs with a liveness-verified lock and expires dead holders", async () => {
    const f = windowsFixture();
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    expect(maintenanceLockActive(f.store)).toBe(false);
    expect(jobRunning(f.s, f.store)).toBe(false);
    expect(await jobRunningAsync(f.s, f.store)).toBe(false);

    writeMaintenanceLock(f.store, first, selfMark());
    expect(maintenanceLockActive(f.store)).toBe(true);
    expect(jobRunning(f.s, f.store)).toBe(true);
    expect(await jobRunningAsync(f.s, f.store)).toBe(true);
    // claimMaintenanceLock only updates a matching job and never steals another.
    claimMaintenanceLock(f.store, second);
    expect(maintenanceLockActive(f.store)).toBe(true);
    // Another job cannot release a lock it does not own.
    releaseMaintenanceLock(f.store, second);
    expect(maintenanceLockActive(f.store)).toBe(true);
    releaseMaintenanceLock(f.store, first);
    expect(maintenanceLockActive(f.store)).toBe(false);

    // A lock from an earlier boot is immediately treated as dead/interrupted.
    const deadMark = {
      ...selfMark(),
      boot: "earlier-boot-id",
    };
    writeMaintenanceLock(f.store, second, deadMark);
    expect(maintenanceLockActive(f.store)).toBe(false);
    expect(jobRunning(f.s, f.store)).toBe(false);
    expect(await jobRunningAsync(f.s, f.store)).toBe(false);
    await waitForProcessExit({ mark: deadMark }, 200);
  });

  it("runs restartInstalled on Windows without Linux-only flags and outside the package directory", async () => {
    const f = windowsFixture();
    f.writeLauncher(null);
    const observed = join(f.home, "restart-args.json");
    writeFileSync(
      join(f.root, "src", "service-cli.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
console.log(JSON.stringify({ status: "started", service: "alive" }));`,
    );
    expect(await restartInstalled(f.s)).toBe(true);
    const data = JSON.parse(readFileSync(observed, "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(data.argv).toEqual(["server", "restart"]);
    expect(data.cwd).toBe(launcherDirectory(f.s));
    expect(data.cwd).not.toBe(f.root);
  });

  it("launches a Windows maintenance job outside the package directory and writes maintenance.log", async () => {
    const f = windowsFixture();
    f.writeLauncher(null);
    const report = join(f.home, "job-report.json");
    writeFileSync(
      join(f.root, "src", "service-cli.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
console.log("maintenance-started");`,
    );
    const jobId = "33333333-3333-4333-8333-333333333333";
    const digest = "a".repeat(64);
    const job: MaintenanceJob = {
      id: jobId,
      action: "restart",
      from: "2.5.9",
      to: null,
      state: "running",
      reason: null,
      version: null,
      at: Date.now(),
      endedAt: null,
    };
    new MaintenanceRecord(f.store).write(job);
    expect(launchJob(f.s, job, digest, f.store)).toBe(true);
    const deadline = Date.now() + 10_000;
    while (!existsSync(report) && Date.now() < deadline)
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    expect(existsSync(report)).toBe(true);
    const data = JSON.parse(readFileSync(report, "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(data.argv).toEqual([
      "server",
      "restart",
      "--job",
      jobId,
      "--confirmed-work",
      digest,
    ]);
    expect(data.cwd).toBe(launcherDirectory(f.s));
    expect(data.cwd).not.toBe(f.root);
    // Wait briefly for log flush.
    while (
      (!existsSync(maintenanceLogPath(f.s)) ||
        !readFileSync(maintenanceLogPath(f.s), "utf8").includes(
          "maintenance-started",
        )) &&
      Date.now() < deadline
    )
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    expect(readFileSync(maintenanceLogPath(f.s), "utf8")).toContain(
      "maintenance-started",
    );
  });

  it("refuses a concurrent Windows maintenance launch while an active lock is held and preserves launcher env without injecting unset PI_CODING_AGENT_DIR", async () => {
    const f = windowsFixture();
    f.writeLauncher(null);
    const report = join(f.home, "env-report.json");
    writeFileSync(
      join(f.root, "src", "service-cli.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(report)}, JSON.stringify({ agentDir: process.env.PI_CODING_AGENT_DIR ?? null, offline: process.env.PI_OFFLINE ?? null }));`,
    );
    const activeId = "44444444-4444-4444-8444-444444444444";
    const blockedId = "55555555-5555-4555-8555-555555555555";
    const digest = "b".repeat(64);
    writeMaintenanceLock(f.store, activeId, selfMark());
    const blockedJob: MaintenanceJob = {
      id: blockedId,
      action: "restart",
      from: "2.5.9",
      to: null,
      state: "running",
      reason: null,
      version: null,
      at: Date.now(),
      endedAt: null,
    };
    expect(launchJob(f.s, blockedJob, digest, f.store)).toBe(false);
    expect(existsSync(report)).toBe(false);

    // Releasing the active lock allows launching; unset PI_CODING_AGENT_DIR
    // is not synthesized into the child environment.
    releaseMaintenanceLock(f.store, activeId);
    f.s.env.PI_OFFLINE = "1";
    new MaintenanceRecord(f.store).write(blockedJob);
    expect(launchJob(f.s, blockedJob, digest, f.store)).toBe(true);
    const deadline = Date.now() + 10_000;
    while (!existsSync(report) && Date.now() < deadline)
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({
      agentDir: null,
      offline: null,
    });
  });
});
