// @module-tag slow
/** Real two-run local-merge worktree continuation: blocked run records changed
 * files, continuation seeds a fresh worktree with editable tests and code,
 * replays onto moved main, and lands cleanly without mutating the source run. */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import {
  continuationCandidate,
  type WorkflowRequest,
} from "../src/service/contracts/workflow.ts";
import { recordBaseline } from "../src/service/workflow-acceptance.ts";
import type { Report } from "../src/service/workflows/engineer.ts";
import {
  UnacceptedWorkflowCommand,
  Workflows,
} from "../src/service/workflows.ts";
import { deliveryFixture } from "./helpers/delivery-fixture.ts";
import { windowsSystemEnvironment } from "./helpers/windows-environment.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

afterEach(() => vi.restoreAllMocks());

function makeWorkflows() {
  const f = deliveryFixture();
  f.git("config", "user.name", "Fixture");
  f.git("config", "core.autocrlf", "false");
  f.git("config", "user.email", "fixture@example.invalid");
  const lease = f.c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: "http://127.0.0.1:31417",
    policyIdentity: "a".repeat(64),
  });
  const epoch = lease.registration.epoch;
  const version = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
  };
  const execution = {
    cwd: f.root,
    checkoutRoot: f.root,
    version,
    model: {
      sourceSelectionId: randomUUID(),
      provider: "fixture",
      model: "fixture",
      api: "openai-completions",
      thinking: "off",
    },
  };
  const originals: Promise<unknown>[] = [];
  const owner = {
    lease,
    state: "idle",
    quarantine() {
      this.state = "quarantined";
    },
    trackCheck(p: Promise<unknown>) {
      originals.push(p);
    },
    trackConversation(p: Promise<unknown>) {
      originals.push(p);
    },
  };
  const workflows = new Workflows({
    cwd: f.root,
    coordination: f.c,
    checkEnvironment: {
      PATH: process.env.PATH!,
      ...windowsSystemEnvironment(),
    },
    gate: new CheckoutGate(owner as never),
    owner,
    contexts: { capture: () => execution },
    models: {
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
    },
    choice: { snapshot: () => ({ version }) },
    secrets: () => [],
  } as unknown as ConstructorParameters<typeof Workflows>[0]);
  const propose = (
    definition: Extract<WorkflowRequest, { action: "deliver" }>["plan"],
  ) => {
    const id = randomUUID();
    const spy = vi
      .spyOn(workflows, "execute")
      .mockResolvedValue({ status: "settled" } as never);
    try {
      const admitted = workflows.command(id, epoch, {
        action: "deliver",
        plan: definition,
        model: version,
      });
      if (admitted.kind !== "workflow" || admitted.response.type !== "run")
        throw new Error("expected run");
      workflows.store.active.delete(id);
      return workflows.proposal(id);
    } finally {
      spy.mockRestore();
    }
  };
  const runPlan = async (
    definition: Parameters<typeof propose>[0],
    onWorker: (
      cwd: string,
      prompt: string,
      send: (report: Report) => Promise<unknown>,
      protectedPaths: readonly string[],
      runId: string,
    ) => Promise<Report>,
  ) => {
    workflows.runner.worker = async (
      live,
      cwd,
      id,
      prompt,
      ro,
      _model,
      _roots,
      kind,
      _label,
      check,
      initial,
    ) => {
      const step = workflows.runner.step(live, id, kind, randomUUID());
      if (ro && kind === "review") {
        const result = {
          outcome: "completed" as const,
          closed: true,
          exitCode: 0,
          signal: null,
          text: JSON.stringify({
            verdict: "approved",
            summary: "ok",
            findings: [],
          }),
          output: "",
          durationMs: 1,
          truncated: false,
        };
        workflows.runner.finishStep(live, step, result);
        return { step, result, report: null };
      }
      const finalReport = await onWorker(
        cwd,
        prompt,
        (report) => check!(JSON.stringify(report), []),
        initial!.protected ?? [],
        live.run.id,
      );
      const result = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        text: "",
        output: "",
        durationMs: 1,
        truncated: false,
      };
      workflows.runner.finishStep(live, step, result, undefined, finalReport);
      return { step, result, report: finalReport };
    };
    const runId = randomUUID();
    workflows.command(runId, epoch, {
      action: "deliver",
      plan: definition,
      model: version,
    });
    const proposal = workflows.proposal(runId);
    await workflows.join(runId);
    const viewed = workflows.view(runId);
    if (viewed.kind !== "workflow" || viewed.response.type !== "run")
      throw new Error("expected run");
    return { proposal, run: viewed.response.run };
  };
  return {
    ...f,
    workflows,
    epoch,
    version,
    runPlan,
    propose,
    close: async () => {
      await Promise.all(originals);
      lease.release();
    },
  };
}

const path = "tests/test_spawn.cjs";
const oldText = '"(3, 0, -2)"';
const newText = '"(3.0, 0.0, -2.0)"';
const script = `const fs = require("node:fs");
if (!fs.existsSync("product.txt")) { console.error("missing entity"); process.exit(1); }
require("node:assert").strictEqual(fs.readFileSync("product.txt","utf8").trim(),${oldText});\n`;
const definition = {
  ...plan(),
  acceptanceKind: "behavior" as const,
  setup: [
    {
      placement: "candidate" as const,
      name: "prepare",
      command: `node -e "require('fs').writeFileSync(require('path').join(process.env.TMPDIR,'once'),'ok',{flag:'wx'})"`,
    },
  ],
  checks: [{ name: "spawn", command: `node ${path}`, tier: "fast" as const }],
};
const completed = {
  status: "completed" as const,
  summary: "Reviewed implementation and tests",
};
async function blocked(f: ReturnType<typeof makeWorkflows>) {
  const first = await f.runPlan(definition, async (cwd, _prompt, send) => {
    mkdirSync(join(cwd, "tests"));
    mkdirSync(join(cwd, "fixtures"));
    writeFileSync(join(cwd, "fixtures/world.json"), "{}\n");
    writeFileSync(join(cwd, path), script);
    chmodSync(join(cwd, path), 0o755);
    writeFileSync(join(cwd, "product.txt"), "(3.0, 0.0, -2.0)\n");
    const report = {
      status: "blocked" as const,
      summary: "Vector3 literal is wrong",
    };
    await send(report);
    return report;
  });
  expect(first.run.status, first.run.notice).toBe("failed");
  expect(first.run.delivery?.workspace?.state).toBe("retained");
  expect(first.run.notice).toContain("Changed files so far:");
  expect(first.run.notice).toContain("product.txt");
  expect(first.run.notice).toContain(path);
  expect(first.run.retained).toMatchObject({
    files: 3,
    changes: { added: 3, changed: 0, deleted: 0 },
  });
  const report = f.workflows.store.path(first.run.id, "report.md");
  expect(readFileSync(report, "utf8").split("## Changed files")[1]).toContain(
    "product.txt",
  );
  expect(
    JSON.parse(
      readFileSync(
        f.workflows.store.path(first.run.id, "changes.json"),
        "utf8",
      ),
    ),
  ).toEqual({
    added: ["fixtures/world.json", "product.txt", path],
    deleted: [],
    changed: [],
  });
  expect(f.head(f.root)).toBe(f.base);
  return first.run;
}
describe("after a settled implementation blocker", () => {
  let f: ReturnType<typeof makeWorkflows>;
  let first: Awaited<ReturnType<typeof blocked>>;
  beforeEach(async () => {
    f = makeWorkflows();
    first = await blocked(f);
  });
  afterEach(async () => {
    await f.close();
  });
  it("restores a blocked local-merge run, allows test repairs, absorbs moved main, and lands cleanly", async () => {
    const source = first.delivery!.worktreeRoot;
    writeFileSync(join(f.root, "unrelated.txt"), "moved\n");
    f.git("add", "unrelated.txt");
    f.git("commit", "-qm", "unrelated main advance");
    const request = { continueFrom: first.id };
    const { run, proposal } = await f.runPlan(
      request,
      async (cwd, prompt, send, protectedPaths) => {
        expect(prompt).toContain(first.id);
        expect(protectedPaths).not.toContain(path);
        expect(protectedPaths).not.toContain("fixtures/world.json");
        expect(readFileSync(join(cwd, "fixtures/world.json"), "utf8")).toBe(
          "{}\n",
        );
        expect(readFileSync(join(cwd, "product.txt"), "utf8").trim()).toBe(
          "(3.0, 0.0, -2.0)",
        );
        const file = join(cwd, path);
        expect(readFileSync(file, "utf8")).toBe(script);
        if (process.platform !== "win32")
          expect(statSync(file).mode & 0o111).not.toBe(0);
        writeFileSync(file, script.replace(oldText, newText));
        writeFileSync(join(cwd, "notes.md"), "Godot 4.8\n");
        const report = { ...completed, tests: [path] };
        expect(await send(report)).toBeNull();
        return report;
      },
    );
    expect(run.status, run.notice).toBe("completed");
    const record = (id: string, name: string) =>
      JSON.parse(readFileSync(f.workflows.store.path(id, name), "utf8"));
    const old = record(first.id, "acceptance-baseline.json");
    const revised = record(run.id, "acceptance-baseline.json");
    expect(revised.tests).toEqual([path]);
    expect(revised.digest).not.toBe(old.digest);
    expect(record(run.id, "continuation.json")).toMatchObject({
      runId: first.id,
      baseline: old.digest,
      approved: proposal.digest,
      restoredBaseline: recordBaseline(
        proposal.digest,
        old.runner,
        old.tests,
        {},
      ).digest,
    });
    expect(run.mergedCommit).toBe(f.head(f.root));
    expect(run.steps.filter((s) => s.id.startsWith("setup:"))).toHaveLength(1);
    expect(readFileSync(join(f.root, "unrelated.txt"), "utf8").trim()).toBe(
      "moved",
    );
    expect(readFileSync(join(f.root, path), "utf8")).toContain(newText);
    expect(readFileSync(join(source, path), "utf8")).toBe(script);
    expect(() => f.propose({ ...definition, continueFrom: run.id })).toThrow();
  });

  it("rejects weakened terms, substituted test bytes and runner drift", () => {
    const request = { ...definition, continueFrom: first.id };
    for (const change of [
      { acceptanceKind: "command" as const },
      { checks: [{ name: "other", command: "node -v" }] },
      { acceptance: "different" },
      { setup: [] },
      { policy: { installs: true } },
    ])
      expect(() => f.propose({ ...request, ...change })).toThrow();
    const source = first.delivery!.worktreeRoot;
    writeFileSync(join(source, path), "tampered");
    expect(() => f.propose(request)).toThrow();
    writeFileSync(join(source, path), script);
    writeFileSync(join(source, "vitest.config.ts"), "export default {}");
    expect(() => f.propose(request)).toThrow();
  });

  it("keeps checks and tests through a canceled continuation, with no automatic restart", async () => {
    const extra = { name: "more", command: "node -v", tier: "heavy" as const };
    const next = await f.runPlan(
      { continueFrom: first.id, checks: [extra] },
      async (cwd, _prompt, _send, _paths, id) => {
        writeFileSync(join(cwd, "review.md"), "kept");
        f.workflows.command(randomUUID(), f.epoch, {
          action: "cancel",
          runId: id,
        });
        return { status: "blocked", summary: "stopping" };
      },
    );
    expect(next.run.status, next.run.notice).toBe("canceled");
    expect(
      next.run.steps.filter((s) => s.kind === "implementation"),
    ).toHaveLength(1);
    expect(f.workflows.activeRuns().runs).toHaveLength(0);
    expect(f.head(f.root)).toBe(f.base);
    const again = f.propose({ continueFrom: next.run.id });
    expect(again.plan.checks).toEqual([...definition.checks, extra]);
    expect(again.continuation?.files).toContain("review.md");
    expect(again.continuation?.files).toContain(path);
    expect(again.continuation?.agreement).toBe(next.proposal.digest);
    expect(() =>
      f.propose({ ...definition, continueFrom: next.run.id }),
    ).toThrow();
  });

  it("refuses drift during setup before restoring any work or admitting an Engineer", async () => {
    const source = first.delivery!.worktreeRoot;
    const finish = f.workflows.runner.finishStep.bind(f.workflows.runner);
    vi.spyOn(f.workflows.runner, "finishStep").mockImplementation(
      (live, step, ...args) => {
        finish(live, step, ...args);
        if (step.id.startsWith("setup:"))
          writeFileSync(join(source, "product.txt"), "drift");
      },
    );
    const failed = await f.runPlan({ continueFrom: first.id }, async () => {
      throw Error("unexpected engineer");
    });
    expect(failed.run.status).toBe("failed");
    expect(failed.run.notice).toContain("stale");
    expect(failed.run.steps.some((s) => s.kind === "implementation")).toBe(
      false,
    );
    expect(
      existsSync(join(failed.run.delivery!.worktreeRoot, "product.txt")),
    ).toBe(false);
    expect(failed.run.retained).toBeUndefined();
  });
});
it("records the actual replay parent and excludes other deliveries from a retained seed", async () => {
  const f = makeWorkflows();
  try {
    const result = await f.runPlan(definition, async (cwd, _prompt, send) => {
      mkdirSync(join(cwd, "tests"));
      writeFileSync(join(cwd, path), script);
      writeFileSync(join(cwd, "product.txt"), "(3.0, 0.0, -2.0)\n");
      writeFileSync(join(f.root, "other.txt"), "not ours");
      f.git("add", "other.txt");
      f.git("commit", "-qm", "another delivery");
      expect(await send({ ...completed, tests: [path] })).toMatchObject({
        prompt: expect.stringContaining("Repository checks failed"),
      });
      const report = {
        status: "blocked" as const,
        summary: "bad literal",
      };
      await send(report);
      return report;
    });
    expect(result.run.status).toBe("failed");
    expect(
      result.run.delivery?.workspace?.candidateBase,
      result.run.notice,
    ).toBe(f.head(f.root));
    const p = f.propose({ continueFrom: result.run.id });
    expect(p.continuation?.base).toBe(f.head(f.root));
    expect(p.continuation?.files).toEqual(["product.txt", path]);
  } finally {
    await f.close();
  }
});

it("preserves command-only runner pins even when a blocked worker leaves its gate edited", async () => {
  const f = makeWorkflows();
  try {
    const gate = "scripts/gate.cjs";
    mkdirSync(join(f.root, "scripts"));
    writeFileSync(join(f.root, gate), "process.exit(1)\n");
    f.git("add", gate);
    f.git("commit", "-qm", "runner");
    const first = await f.runPlan(
      {
        ...plan(),
        acceptanceKind: "command",
        checks: [{ name: "gate", command: "node scripts/gate.cjs" }],
      },
      async (cwd, _prompt, send, protectedPaths) => {
        expect(protectedPaths).toContain(gate);
        writeFileSync(join(cwd, gate), "process.exit(0)\n");
        const report = {
          status: "blocked" as const,
          summary: "runner changed",
        };
        await send(report);
        return report;
      },
    );
    expect(first.run.status).toBe("failed");
    expect(continuationCandidate(first.run)).toBe(false);
    expect(() => f.propose({ continueFrom: first.run.id })).toThrow(
      expect.objectContaining({ detail: expect.stringContaining("runner") }),
    );
  } finally {
    await f.close();
  }
});

it.each(["command", "preserve"] as const)(
  "restores ordinary test and fixture changes for %s",
  async (acceptanceKind) => {
    const f = makeWorkflows();
    try {
      const check = { name: "gate", command: "node -v" };
      const d = {
        ...plan(),
        acceptanceKind,
        checks: [check],
        baselineChecks:
          acceptanceKind === "preserve" ? [{ ...check, name: "before" }] : [],
      };
      const helper = "tests/helper.test.js";
      const fixture = "fixtures/world.json";
      const { run } = await f.runPlan(d, async (cwd, _prompt, send) => {
        mkdirSync(join(cwd, "tests"));
        mkdirSync(join(cwd, "fixtures"));
        writeFileSync(join(cwd, helper), "// helper");
        writeFileSync(join(cwd, fixture), "{}");
        const report = { status: "blocked" as const, summary: "blocked" };
        await send(report);
        return report;
      });
      expect(continuationCandidate(run), run.notice).toBe(true);
      const { run: next } = await f.runPlan(
        { continueFrom: run.id },
        async (cwd, _prompt, send) => {
          expect(readFileSync(join(cwd, helper), "utf8")).toBe("// helper");
          expect(readFileSync(join(cwd, fixture), "utf8")).toBe("{}");
          expect(await send(completed)).toBeNull();
          return completed;
        },
      );
      expect(next.status, next.notice).toBe("completed");
    } finally {
      await f.close();
    }
  },
);
const commandPlan = {
  ...plan(),
  acceptanceKind: "command" as const,
  checks: [{ name: "gate", command: "node -v" }],
};

it("checks added gates against both retained paths and package script identities before publishing", async () => {
  const f = makeWorkflows();
  try {
    const scripts = {
      check: "node -v",
      safe: "node -v",
      nested: "npm run check",
    };
    writeFileSync(join(f.root, "package.json"), JSON.stringify({ scripts }));
    f.git("add", "package.json");
    f.git("commit", "-qm", "project scripts");
    const { run } = await f.runPlan(commandPlan, async (cwd, _prompt, send) => {
      mkdirSync(join(cwd, "scripts"));
      writeFileSync(join(cwd, "scripts/verify.cjs"), "process.exit(0)");
      writeFileSync(
        join(cwd, "package.json"),
        JSON.stringify({ scripts: { ...scripts, check: "node --version" } }),
      );
      const report = { status: "blocked" as const, summary: "blocked" };
      await send(report);
      return report;
    });
    const withCheck = (command: string) =>
      f.propose({ continueFrom: run.id, checks: [{ name: "extra", command }] });
    expect(withCheck("npm run safe").continuation?.files).toContain(
      "package.json",
    );
    for (const command of ["node scripts/verify.cjs", "npm run nested"])
      expect(() => withCheck(command)).toThrow(
        expect.objectContaining({ detail: expect.stringContaining("runner") }),
      );
  } finally {
    await f.close();
  }
});

it.each([
  { source: "retained worktree", before: "{}", after: "{broken json" },
  { source: "recorded parent", before: "null", after: "{}" },
])(
  "rejects an invalid $source package manifest before publishing an added gate",
  async ({ before, after }) => {
    const f = makeWorkflows();
    try {
      writeFileSync(join(f.root, "package.json"), before);
      f.git("add", "package.json");
      f.git("commit", "-qm", "original manifest");
      const { run } = await f.runPlan(
        commandPlan,
        async (cwd, _prompt, send) => {
          writeFileSync(join(cwd, "package.json"), after);
          const report = { status: "blocked" as const, summary: "unfinished" };
          await send(report);
          return report;
        },
      );
      expect(continuationCandidate(run), run.notice).toBe(true);
      const request = {
        continueFrom: run.id,
        checks: [{ name: "extra", command: "npm run check" }],
      };
      expect(() => f.propose(request)).toThrow(
        expect.objectContaining({
          code: "invalid",
          detail: "continueFrom: Invalid manifest: package.json",
        }),
      );
      const id = randomUUID();
      expect(() =>
        f.workflows.command(
          id,
          f.epoch,
          { action: "deliver", plan: request, model: f.version },
          { definite: true },
        ),
      ).toThrow(UnacceptedWorkflowCommand);
      expect(
        existsSync(join(f.workflows.store.root, "proposals", id + ".json")),
      ).toBe(false);
      expect(f.propose({ continueFrom: run.id }).continuation?.files).toEqual([
        "package.json",
      ]);
    } finally {
      await f.close();
    }
  },
);

it.each([
  ["directory to file", "file/directory replacement"],
  ["file to directory", "file/directory replacement"],
  ["oversized file", "seed byte limit"],
  ["oversized path list", "preserved path list exceeds"],
  ["invalid runner manifest", "Invalid manifest: package.json"],
])(
  "keeps the blocker and explains why continuation is unavailable: %s",
  async (scenario, reason) => {
    const f = makeWorkflows();
    try {
      if (scenario === "directory to file") {
        mkdirSync(join(f.root, "dir"));
        writeFileSync(join(f.root, "dir/old.txt"), "old");
        f.git("add", "dir");
        f.git("commit", "-qm", "original directory");
      }
      const definition =
        scenario === "invalid runner manifest"
          ? {
              ...commandPlan,
              checks: [{ name: "gate", command: "npm run check" }],
            }
          : commandPlan;
      const { run } = await f.runPlan(
        definition,
        async (cwd, _prompt, send) => {
          const file = join(cwd, "a.txt");
          switch (scenario) {
            case "directory to file":
              unlinkSync(join(cwd, "dir/old.txt"));
              rmdirSync(join(cwd, "dir"));
              writeFileSync(join(cwd, "dir"), "new");
              break;
            case "file to directory":
              unlinkSync(file);
              mkdirSync(file);
              writeFileSync(join(file, "new.txt"), "new");
              break;
            case "oversized file":
              truncateSync(file, 64 * 1024 * 1024 + 1);
              break;
            case "oversized path list":
              for (let i = 0; i < 512; i++)
                writeFileSync(join(cwd, `${"p".repeat(62)}-${i}`), "");
              break;
            case "invalid runner manifest":
              writeFileSync(join(cwd, "package.json"), "{private-canary");
              break;
          }
          const report = { status: "blocked" as const, summary: "unfinished" };
          await send(report);
          return report;
        },
      );
      expect(run.status).toBe("failed");
      expect(run.notice).toContain("Engineer blocked: unfinished");
      expect(run.notice).toContain("Continuation unavailable.");
      expect(run.notice).toContain(reason);
      expect(run.notice).not.toContain("private-canary");
      expect(run.retained).toBeUndefined();
      expect(continuationCandidate(run)).toBe(false);
      expect(run.delivery?.workspace?.state).toBe("retained");
      expect(existsSync(f.workflows.store.path(run.id, "changes.json"))).toBe(
        true,
      );
    } finally {
      await f.close();
    }
  },
);

it("allows code, test and helper edits with warm test repairs in one Engineer session", async () => {
  const f = makeWorkflows();
  try {
    mkdirSync(join(f.root, ".cadence"), { recursive: true });
    writeFileSync(
      join(f.root, ".cadence/config.json"),
      JSON.stringify({ testFile: ["node", "{file}"] }),
    );
    f.git("add", ".cadence/config.json");
    f.git("commit", "-qm", "declare per-file test runner");
    const featurePlan = {
      ...plan(),
      checks: [
        {
          name: "heavy-only-gate",
          tier: "heavy" as const,
          command:
            "node -e \"const fs=require('fs');if(fs.readFileSync('product.js','utf8').trim()!=='module.exports = 42;')process.exit(1)\"",
        },
      ],
    };
    let engineerCalls = 0;
    const { run } = await f.runPlan(featurePlan, async (cwd, _prompt, send) => {
      engineerCalls++;
      mkdirSync(join(cwd, "test/helpers"), { recursive: true });
      mkdirSync(join(cwd, "test/fixtures"), { recursive: true });
      writeFileSync(join(cwd, "test/helpers/val.js"), "module.exports = 42;\n");
      writeFileSync(join(cwd, "test/fixtures/expected.json"), "42\n");
      writeFileSync(join(cwd, "product.js"), "module.exports = 41;\n");
      // First attempt has a test bug (expects 99) AND lists a helper by mistake.
      writeFileSync(
        join(cwd, "test/feature.test.js"),
        'const v = require("../product.js"); if (v !== 99) process.exit(1);\n',
      );
      const badHelper = await send({
        status: "completed",
        summary: "first",
        tests: ["test/helpers/val.js"],
      });
      expect(badHelper).toMatchObject({
        prompt: expect.stringContaining("exclude helpers"),
      });

      // A failed candidate must leave both test and code editable.
      const feedback = (await send({
        status: "completed",
        summary: "second",
        tests: ["test/feature.test.js"],
      })) as { prompt?: string; protected?: string[] } | null;
      expect(feedback?.prompt).toContain("Owner feedback");
      expect(feedback?.protected).not.toContain("test/feature.test.js");

      writeFileSync(join(cwd, "product.js"), "module.exports = 42;\n");
      writeFileSync(
        join(cwd, "test/feature.test.js"),
        'const v = require("../product.js"); const h = require("./helpers/val.js"); if (v !== h) process.exit(1);\n',
      );
      const finalReport = {
        status: "completed" as const,
        summary: "fixed both test and code",
        tests: ["test/feature.test.js"],
      };
      expect(await send(finalReport)).toBeNull();
      return finalReport;
    });
    expect(run.status, run.notice).toBe("completed");
    expect(engineerCalls).toBe(1);
    expect(run.verification?.testFileCount).toBe(1);
    expect(readFileSync(join(f.root, "product.js"), "utf8")).toBe(
      "module.exports = 42;\n",
    );
  } finally {
    await f.close();
  }
}, 15000);

it("restores tests, helpers and code together for a new Engineer", async () => {
  const f = makeWorkflows();
  try {
    mkdirSync(join(f.root, ".cadence"), { recursive: true });
    writeFileSync(
      join(f.root, ".cadence/config.json"),
      JSON.stringify({ testFile: ["node", "{file}"] }),
    );
    f.git("add", ".cadence/config.json");
    f.git("commit", "-qm", "declare per-file test runner");
    const featurePlan = {
      ...plan(),
      checks: [
        {
          name: "heavy-only-gate",
          tier: "heavy" as const,
          command:
            "node -e \"const fs=require('fs');if(fs.readFileSync('product.js','utf8').trim()!=='module.exports = 42;')process.exit(1)\"",
        },
      ],
    };
    const { run: blocked } = await f.runPlan(
      featurePlan,
      async (cwd, _prompt, send) => {
        mkdirSync(join(cwd, "test/helpers"), { recursive: true });
        writeFileSync(
          join(cwd, "test/helpers/val.js"),
          "module.exports = 42;\n",
        );
        writeFileSync(join(cwd, "product.js"), "module.exports = 0;\n");
        writeFileSync(
          join(cwd, "test/feature.test.js"),
          'const v = require("../product.js"); if (v !== 42) process.exit(1);\n',
        );
        const report = { status: "blocked" as const, summary: "pause" };
        await send(report);
        return report;
      },
    );
    expect(continuationCandidate(blocked), blocked.notice).toBe(true);
    const { run: resumed } = await f.runPlan(
      { continueFrom: blocked.id },
      async (cwd, _prompt, send) => {
        expect(readFileSync(join(cwd, "test/helpers/val.js"), "utf8")).toBe(
          "module.exports = 42;\n",
        );
        writeFileSync(join(cwd, "product.js"), "module.exports = 42;\n");
        const report = {
          status: "completed" as const,
          summary: "resumed and fixed",
          tests: ["test/feature.test.js"],
        };
        expect(await send(report)).toBeNull();
        return report;
      },
    );
    expect(resumed.status, resumed.notice).toBe("completed");
    expect(resumed.verification?.testFileCount).toBe(1);
  } finally {
    await f.close();
  }
}, 15000);
