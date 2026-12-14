// @module-tag slow
/** Real Git replay, checkpoints and landing; stand in only for model turns. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { EngineerTurn } from "../src/route-session.ts";
import { repository } from "./helpers/delivery-engine.ts";

type Fixture = ReturnType<ReturnType<typeof repository>["delivery"]>;
const put = (root: string, path: string, text: string) =>
  writeFileSync(join(root, path), text + "\n");
function workers(
  f: Fixture,
  act: (ctx: {
    id: string;
    root: string;
    turn: EngineerTurn;
    send: (test?: string) => Promise<unknown>;
  }) => Promise<void>,
  crash?: string,
) {
  const { runner } = f.engine;
  const launches: string[] = [];
  runner.worker = async (
    live,
    root,
    id,
    _prompt,
    _readonly,
    _version,
    _roots,
    kind,
    _label,
    submit,
    initial,
  ) => {
    const step = runner.step(live, id, kind, randomUUID());
    launches.push(id);
    const result = {
      outcome: "completed" as const,
      closed: true,
      exitCode: 0,
      signal: null,
      durationMs: 1,
      text: "",
      truncated: false,
      output: "",
    };
    if (id === crash) {
      crash = undefined;
      const failed = { ...result, outcome: "failed" as const, exitCode: 1 };
      runner.finishStep(live, step, failed);
      return { step, result: failed, cleanCrash: true, report: null };
    }
    const report = { status: "completed" as const, summary: "done" };
    await act({
      root,
      id,
      turn: initial!,
      send: (test) =>
        submit!(
          JSON.stringify(
            test
              ? { status: "baseline", tests: [test], summary: "red" }
              : report,
          ),
          [],
        ),
    });
    runner.finishStep(live, step, result, undefined, report);
    return { step, result, report };
  };
  return launches;
}
const regression = `import {readFileSync} from 'node:fs';if(!readFileSync('a.txt','utf8').includes('implemented'))process.exit(1)`;
it.each([false, true])(
  "only conflict-local edits count after replay, then compatibility fixes are allowed (crash %s)",
  async (crash) => {
    const r = repository();
    const f = r.delivery("replay", {
      scope: [],
      checks: [
        {
          name: "compatible",
          command: "! grep advanced a.txt || grep compatible b.txt",
        },
      ],
    });
    Object.assign(f.proposal.plan, {
      acceptanceKind: "behavior",
      testFile: ["node", "{file}"],
    });
    const launches = workers(
      f,
      async ({ root, turn, send }) => {
        if (!f.live.landing.merging) {
          put(root, "a.test.mjs", regression);
          expect(await send("a.test.mjs")).toMatchObject({
            protected: expect.arrayContaining(["a.test.mjs"]),
          });
          put(root, "a.txt", "implemented");
          put(root, "b.txt", "second");
          put(r.root, "a.txt", "advanced");
          r.git("commit", "-qam", "advance");
          expect(await send()).toBeNull();
          return;
        }
        expect(turn.writes).toEqual(["a.txt"]);
        expect(turn.protected).toContain("a.test.mjs");
        put(root, "a.txt", "advanced and implemented");
        put(root, "b.txt", "outside");
        expect(await send()).toMatchObject({
          prompt: expect.stringContaining("outside the assignment: b.txt"),
        });
        put(root, "b.txt", "second");
        const feedback = await send();
        expect(feedback).toMatchObject({
          prompt: expect.stringContaining("Repository checks failed"),
        });
        expect(feedback).not.toHaveProperty("writes");
        expect(f.live.landing.merging).toBeUndefined();
        put(root, "b.txt", "compatible");
        expect(await send()).toBeNull();
      },
      crash ? "engineer" : undefined,
    );
    await f.engine.implement(f.live, f.proposal);
    expect(launches.length).toBe(crash ? 3 : 2);
    expect(f.live.run.mergedCommit).toBe(r.git("rev-parse", "HEAD"));
    expect(r.git("show", "HEAD:b.txt")).toBe("compatible");
  },
);

it.each(["first", "land", "auto", "failed verification"])(
  "never hands a frozen conflict to an editor: %s",
  async (mode) => {
    const r = repository();
    const name = "a.test.mjs";
    const original = "// top\n// 2\n// 3\n// 4\n// 5";
    put(r.root, name, original);
    r.git("add", name);
    r.git("commit", "-qm", "old test");
    const f = r.delivery("frozen", {
      scope: [],
      checks: [
        {
          name: "check",
          command:
            mode === "failed verification" ? "false" : "grep implemented a.txt",
        },
      ],
    });
    Object.assign(f.proposal.plan, {
      acceptanceKind: "behavior",
      testFile: ["node", "{file}"],
    });
    let target = "";
    const move = () => {
      put(
        r.root,
        name,
        mode === "auto"
          ? original.replace("top", "new upstream")
          : original + "\n// different",
      );
      r.git("commit", "-qam", "advance");
      target = r.git("rev-parse", "HEAD");
    };
    if (mode === "land") f.hooks.verified = move;
    const launched = workers(f, async ({ root, send }) => {
      put(root, name, original + "\n" + regression);
      await send(name);
      put(root, "a.txt", "implemented");
      if (mode !== "land") move();
      await send();
    });
    const run = f.engine.implement(f.live, f.proposal);
    if (mode === "failed verification") {
      await expect(run).rejects.toThrow();
      expect(f.view.acceptance).toBeNull();
      expect(f.live.verification.accepted).toBeUndefined();
    } else {
      await run;
      expect(f.view.integration.status).toBe("branch");
      expect(f.view.integration.reason).toContain(name);
      expect(f.view.acceptance?.candidate).toBe(
        r.git("rev-parse", f.view.taskBranch),
      );
      expect(f.verified).toHaveLength(1);
    }
    expect(launched).toEqual(["engineer"]);
    expect(f.live.run.mergedCommit).toBeNull();
    expect(r.git("rev-parse", "HEAD")).toBe(target);
  },
);

it("an implementation crash does not spend the later replay repair", async () => {
  const r = repository();
  const f = r.delivery("replay", {
    checks: [
      {
        name: "compat",
        command: "! grep advanced b.txt || grep compatible a.txt",
      },
    ],
  });
  f.hooks.verified = () => {
    delete f.hooks.verified;
    put(r.root, "b.txt", "advanced");
    r.git("commit", "-qam", "advance");
  };
  const launches = workers(
    f,
    async ({ root, send }) => {
      put(root, "a.txt", f.verified.length ? "compatible" : "before");
      expect(await send()).toBeNull();
    },
    "engineer",
  );
  await f.engine.implement(f.live, f.proposal);
  expect(launches).toHaveLength(3);
  expect(f.live.run.mergedCommit).toBe(r.git("rev-parse", "HEAD"));
});

it("a dependent inherits frozen bytes, catches shell changes and survives a local clean crash", async () => {
  const r = repository();
  const f = r.delivery("dag", {
    checks: [
      {
        name: "both",
        command: "grep implemented a.txt && grep implemented b.txt",
      },
    ],
  });
  Object.assign(f.proposal.plan, {
    acceptanceKind: "behavior",
    testFile: ["node", "{file}"],
  });
  await f.create();
  f.live.routing.planned = {
    action: "plan",
    reason: "",
    tasks: ["a", "b"].map((id, i) => ({
      id,
      title: id,
      instructions: id,
      writes: [id + ".txt", "tests"],
      after: i ? ["a"] : [],
    })),
  };
  const file = "tests/base.test.mjs";
  const launches = workers(
    f,
    async ({ root, id, turn, send }) => {
      const first = id === "a";
      mkdirSync(join(root, "tests"), { recursive: true });
      const test = first ? file : "tests/b.test.mjs";
      if (!first) {
        expect(turn.protected).toContain(file);
        expect(f.live.run.revision).toBe(0);
        const frozen = readFileSync(join(root, file), "utf8");
        put(root, file, "// changed");
        expect(await send(file)).toMatchObject({
          prompt: expect.stringContaining("Frozen input changed"),
        });
        writeFileSync(join(root, file), frozen);
      }
      put(
        root,
        test,
        first ? regression : regression.replace("a.txt", "b.txt"),
      );
      expect(await send(test)).toMatchObject({
        protected: expect.arrayContaining([file, test]),
      });
      put(root, first ? "a.txt" : "b.txt", "implemented");
      expect(await send()).toBeNull();
    },
    "b",
  );
  await f.engine.planner.assignments(f.live, f.cwd, f.proposal);
  expect(launches).toHaveLength(3);
  expect(f.view.acceptance?.testFileCount).toBe(2);
});

it("binds frozen inputs to the actual fork even while an integrated sibling is still cleaning up", async () => {
  const r = repository();
  const f = r.delivery("forks", {
    checks: [{ name: "joint", command: "grep implemented c.txt" }],
  });
  // A file of expected lines is a regression test for each corresponding text file.
  Object.assign(f.proposal.plan, {
    acceptanceKind: "behavior",
    testFile: ["grep", "-f", "{file}", "{stem}.txt"],
  });
  await f.create();
  f.live.routing.planned = {
    action: "plan",
    reason: "",
    tasks: ["a", "b", "c"].map((id) => ({
      id,
      title: id,
      instructions: id,
      writes: [`${id}.txt`, `${id}.test`],
      after: id === "c" ? ["b"] : [],
    })),
  };
  const delivery = f.live.delivery!;
  const cleanup = delivery.removeChild.bind(delivery);
  const signal = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const integrated = signal(),
    forked = signal(),
    green = signal(),
    restarted = signal();
  delivery.removeChild = async (path, ...args) => {
    if (path === delivery.childPath("a")) {
      integrated.resolve();
      await forked.promise;
    }
    return cleanup(path, ...args);
  };
  const launches = workers(
    f,
    async ({ root, id, turn, send }) => {
      if (id === "b") {
        restarted.resolve();
        await integrated.promise;
      }
      if (id === "c") forked.resolve();
      for (const other of ["a", "b"]) {
        const path = `${other}.test`;
        expect(existsSync(join(root, path))).toBe(id === "c");
        expect(turn.protected.includes(path)).toBe(id === "c");
      }
      const file = `${id}.test`;
      put(root, file, "implemented");
      expect(await send(file)).toMatchObject({
        protected: expect.arrayContaining([file]),
      });
      put(root, `${id}.txt`, "implemented");
      expect(await send()).toBeNull();
    },
    "b",
  );
  const { runner } = f.engine;
  const check = runner.check.bind(runner),
    worker = runner.worker;
  // Crash B after A's green receipt was issued but before A validates it.
  runner.check = async (...args) => {
    const result = await check(...args);
    if (args[1] === delivery.childPath("a") && args[3] === "Test: a.test") {
      green.resolve();
      await restarted.promise;
    }
    return result;
  };
  runner.worker = async (...args) => {
    if (args[2] === "b") await green.promise;
    return worker(...args);
  };
  await f.engine.planner.assignments(f.live, f.cwd, f.proposal);
  expect(launches.filter((id) => id === "b")).toHaveLength(2);
  expect(f.view.acceptance?.testFileCount).toBe(3);
});
