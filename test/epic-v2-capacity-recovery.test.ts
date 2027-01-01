/** Phase 1 regression coverage for cadence-epic/2 execution foundation:
 * T01 (cross-platform milestoneId hashing & monotonic attemptNo),
 * T02 (frozen orchestrationMode & continueFrom refusal),
 * T05 (mutateEpic CAS & zero store.save bypass),
 * T06 (recentCommands 32-entry idempotency & stale executionId cancel),
 * T12 (strict no-swallow persistence),
 * T13 (64-wave strict Markdown, bounded epic.json/state.json/prompts),
 * T14 (unbounded spentBudgetUsd without controlRevision churn),
 * T19 (contiguous prefix recovery & post-move landing witness reconciliation),
 * T20 (rollback refuses to overwrite external commits),
 * T21 & T30 (v2 flat WIP backups, paused retention, rollback reopen),
 * T24 (all-waves-landed crash settles completed, never zombie paused),
 * T25 (stopped-owner readonly workflow-wave/revisions/amendment/agreement),
 * T26 (admission preflight + compact accepted.json + paginated agreement),
 * T27 (default maxWaves=28/64 auto-auth + explicit cap enforcement),
 * T29 (immutable seal key uniqueness across same OID + scope-independent resume),
 * T33 (monotonic checkpoint nextSeq & cleanup-failed retention). */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWaveRoutePrompt } from "../src/route-session.ts";
import { CheckoutGate } from "../src/service/checkout-gate.ts";
import { canonicalJson } from "../src/service/contracts/core.ts";
import {
  buildGoalContract,
  createPauseState,
  EPIC_MAX_WAVES,
  EPIC_SCHEMA_V2,
  type EpicLedgerV2,
  epicCheckpointRef,
  hashMilestoneKey,
  isEpicLedgerV2,
  parseSpecMarkdown,
  projectEpicLedger,
  SpecParseError,
} from "../src/service/contracts/epic.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import {
  WORKFLOW_LIMITS,
  type WorkflowPlan,
  workflowPlanInput,
} from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { hash, PrivateFiles } from "../src/service/private-files.ts";
import { RepositoryCoordination } from "../src/service/repository-coordination.ts";
import {
  deliveryObservation,
  WorkflowDelivery,
} from "../src/service/workflow-delivery.ts";
import {
  deliveryTarget,
  WorkflowRefusal,
  workflowObservation,
} from "../src/service/workflow-git.ts";
import { wipBackupRef } from "../src/service/workflow-landing.ts";
import { sourceAgreement } from "../src/service/workflow-seed.ts";
import {
  createInitialEpicLedgerV2,
  ensureWaveDetail,
  findCommandReceipt,
  mutateEpic,
  pinWaveCheckpoint,
  readEpicLedger,
  readSealedCandidate,
  readWaveDetail,
  recordCommandReceipt,
  rollbackWave,
  saveEpicLedger,
  saveWaveDetail,
  validateRollbackTarget,
  waveDetailPath,
  writeSealedCandidate,
} from "../src/service/workflows/epic-store.ts";
import { buildVerifierPrompt } from "../src/service/workflows/independent-verifier.ts";
import {
  ACCEPTED_SCHEMA_V2,
  readAcceptedWorkflow,
  WorkflowReader,
} from "../src/service/workflows/reader.ts";
import {
  buildWaveContext,
  isMultiWaveEpic,
} from "../src/service/workflows/rolling-wave.ts";
import { RECORD_BYTES } from "../src/service/workflows/types.ts";
import { Workflows } from "../src/service/workflows.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const GIT_IDENTITY = [
  "-c",
  "user.name=Epic v2 Test",
  "-c",
  "user.email=epicv2@example.invalid",
  "-c",
  "core.hooksPath=/dev/null",
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createRepoFixture() {
  const home = mkdtempSync(join(tmpdir(), "cadence-epic-v2-"));
  tempDirs.push(home);
  const root = join(home, "repo");
  const stateHome = join(home, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", [...GIT_IDENTITY, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Epic v2 Test");
  git("config", "user.email", "epicv2@example.invalid");
  writeFileSync(join(root, "README.md"), "# Seed\n");
  mkdirSync(join(root, ".cadence"), { recursive: true });
  writeFileSync(
    join(root, ".cadence", "config.json"),
    JSON.stringify({
      checks: [{ name: "readme-ok", command: "test -f README.md" }],
    }),
  );
  git("add", "-A");
  git("commit", "-qm", "seed");
  const baseCommit = git("rev-parse", "HEAD");
  const coordination = new ServiceCoordination(root, stateHome);
  const lease = coordination.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: "http://127.0.0.1:31490",
    policyIdentity: "c".repeat(64),
  });
  const epoch = lease.registration.epoch;
  const version: ChoiceVersion = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
    conversation: { id: randomUUID(), cwd: root },
  };
  const execution = {
    cwd: root,
    checkoutRoot: root,
    model: {
      provider: "openai",
      model: "gpt-test",
      api: "openai-completions" as const,
      thinking: "medium" as const,
      sourceSelectionId: randomUUID(),
    },
    version,
  };
  const owner = {
    lease,
    state: "idle" as const,
    quarantine() {},
    trackConversation() {},
    trackConversationProcess() {},
  };
  const gate = new CheckoutGate(
    owner as unknown as ConstructorParameters<typeof CheckoutGate>[0],
  );
  const makeWorkflows = () =>
    new Workflows({
      cwd: root,
      coordination,
      gate,
      owner: owner as unknown as ConstructorParameters<
        typeof Workflows
      >[0]["owner"],
      contexts: {
        capture: () => execution,
      } as unknown as ConstructorParameters<typeof Workflows>[0]["contexts"],
      models: {
        workerSettings: () => fixtureRuntime(),
        assertCurrent() {},
        retainSelection: (s: unknown) => s,
      } as unknown as ConstructorParameters<typeof Workflows>[0]["models"],
      choice: {
        current: () => ({ defaultModel: null, favoriteModels: [] }),
      } as unknown as ConstructorParameters<typeof Workflows>[0]["choice"],
      secrets: () => [],
    });
  const workflows = makeWorkflows();
  return {
    home,
    root,
    stateHome,
    git,
    baseCommit,
    coordination,
    lease,
    epoch,
    version,
    execution,
    workflows,
    makeWorkflows,
    close() {
      try {
        lease.release();
      } catch {
        /* already released */
      }
    },
  };
}

function make64WaveMarkdown(count = 64, perWaveExtra = ""): string {
  const lines = [
    "# System Architecture",
    "Global invariants: strict TypeScript, zero network writes.",
    "",
    "```markdown",
    "## Milestones",
    "- [ignored] Inside fenced code block must NOT be parsed as a milestone",
    "```",
    "",
    "## Non-Goals",
    "- No implicit git push or remote publishing",
    "",
    "## Milestones",
  ];
  for (let i = 1; i <= count; i++) {
    lines.push(
      `- [w${String(i).padStart(2, "0")}] Wave ${i} deliverable — Implement feature ${i} with full unit test coverage${perWaveExtra}`,
    );
  }
  return lines.join("\n");
}

function interruptedLanding(
  f: {
    root: string;
    baseCommit: string;
    epoch: string;
    workflows: Workflows;
    git: (...args: string[]) => string;
  },
  prior: string | null,
  ownCommit: string,
  journal: Record<string, unknown> = {},
) {
  const runId = randomUUID();
  const branch = "refs/heads/main";
  const contract = buildGoalContract({
    goal: "Recover the landing without replay",
    spec: "## Milestones\n- [m1] First — first\n- [m2] Second — second",
    delivery: "local-merge",
    targetBranch: branch,
  });
  const ledger = createInitialEpicLedgerV2({
    runId,
    contract,
    agreementDigest: "a".repeat(64),
    targetBranch: branch,
    baseCommit: f.baseCommit,
    orchestrationMode: "rolling-epic",
    activeExecutionId: randomUUID(),
  });
  if (prior) {
    const ref = epicCheckpointRef(ledger.epicId, 0);
    f.git("update-ref", ref, prior);
    Object.assign(ledger.waves[0], {
      status: "done",
      attemptNo: 1,
      checkpointCommit: prior,
      checkpointRef: ref,
    });
    ledger.currentWave = 1;
  }
  const wave = ledger.waves[ledger.currentWave];
  wave.status = "integrating";
  wave.attemptNo = 2;
  wave.baseCommit = prior ?? f.baseCommit;
  const { store } = f.workflows;
  saveEpicLedger(store, ledger);
  store.write(store.path(runId, "state.json"), {
    id: runId,
    epoch: f.epoch,
    goal: contract.goal,
    status: "running",
    phase: "integrating",
    steps: [],
    notice: "",
    mergedCommit: prior,
    humanReviewed: false,
  });
  store.write(store.path(runId, "landing.json"), {
    runId,
    epicId: ledger.epicId,
    executionId: ledger.activeExecutionId,
    waveIndex: wave.index,
    milestoneId: wave.milestoneId,
    attemptNo: wave.attemptNo,
    branch,
    before: wave.baseCommit,
    after: ownCommit,
    ownCommit,
    groupTip: ownCommit,
    worktree: f.root,
    status: "confirmed",
    ...journal,
  });
  return { runId, ref: epicCheckpointRef(ledger.epicId, wave.index), ledger };
}

describe("Phase 1 cadence-epic/2 foundation & regression guards", () => {
  it("T13 & T27: parses 64-wave Markdown strictly without truncation, auto-defaults maxWaves to 28/64, and honors explicit smaller caps", () => {
    // 28 waves omitting maxWaves -> effective maxWaves = 28
    const plan28 = workflowPlanInput({
      goal: "Build 28-wave game",
      spec: make64WaveMarkdown(28),
      checks: ["test -f README.md"],
    });
    expect(plan28.contract?.milestones).toHaveLength(28);
    expect(plan28.contract?.limits.maxWaves).toBe(28);
    expect(plan28.spec).toBeUndefined();
    expect(plan28.contract?.spec).toContain("Global invariants");
    expect(plan28.contract?.spec).not.toContain("[w01]");

    // 64 waves with ONLY maxParallel supplied -> maxWaves MUST NOT prematurely clamp to 8!
    const plan64 = workflowPlanInput({
      goal: "Build 64-wave game",
      spec: make64WaveMarkdown(64),
      checks: ["test -f README.md"],
      limits: { maxParallel: 2 },
    });
    expect(plan64.contract?.milestones).toHaveLength(64);
    expect(plan64.contract?.limits.maxWaves).toBe(64);
    expect(plan64.contract?.limits.maxParallel).toBe(2);
    expect(plan64.contract?.milestones.some((m) => m.id === "ignored")).toBe(
      false,
    );

    // Explicit smaller maxWaves is strictly preserved!
    const planCapped = workflowPlanInput({
      goal: "Capped epic",
      spec: make64WaveMarkdown(28),
      checks: ["test -f README.md"],
      limits: { maxWaves: 5 },
    });
    expect(planCapped.contract?.limits.maxWaves).toBe(5);

    // Strict mode rejects >64 milestones, duplicate explicit IDs, and unattributed prose.
    expect(() =>
      parseSpecMarkdown(make64WaveMarkdown(EPIC_MAX_WAVES + 1), {
        strict: true,
      }),
    ).toThrow(SpecParseError);
    expect(() =>
      parseSpecMarkdown(
        "## Milestones\n- [dup] First — a\n- [dup] Second — b\n",
        { strict: true },
      ),
    ).toThrow(/duplicate milestone ID/i);
    expect(() =>
      parseSpecMarkdown(
        "## Milestones\nStray prose before first milestone\n- [m1] First — a\n",
        { strict: true },
      ),
    ).toThrow(/unattributed prose/i);
  });

  it("T13 & T26: 64-wave ledger, state projection, prompts, compact accepted.json, and paginated workflow-agreement stay strictly bounded", async () => {
    const f = createRepoFixture();
    try {
      const longExtra = " · verify invariants: " + "x".repeat(900);
      const runId = randomUUID();
      const spec64 = make64WaveMarkdown(64, longExtra);

      // Stub execute to inspect admission artifacts without running workers.
      const builtPlan = workflowPlanInput({
        goal: "Full 64-wave RPG delivery",
        spec: spec64,
        checks: ["test -f README.md"],
      });
      const planBytes = Buffer.byteLength(canonicalJson(builtPlan), "utf8");
      expect(planBytes).toBeLessThan(WORKFLOW_LIMITS.bytes);

      const contract = builtPlan.contract!;
      const ledger = createInitialEpicLedgerV2({
        runId,
        contract,
        agreementDigest: "a".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      const epicBytes = Buffer.byteLength(canonicalJson(ledger), "utf8");
      expect(epicBytes).toBeLessThan(64 * 1024);

      const proj = projectEpicLedger(ledger, { contract });
      const projBytes = Buffer.byteLength(canonicalJson(proj), "utf8");
      expect(projBytes).toBeLessThan(64 * 1024);

      // Prompts stay bounded & include active wave acceptance without dumping all 64 milestones.
      const ctx = buildWaveContext(ledger, 31, f.baseCommit, contract);
      expect(Buffer.byteLength(ctx, "utf8")).toBeLessThanOrEqual(16384);
      expect(ctx).toContain("[w32]");

      const routePrompt = buildWaveRoutePrompt({
        plan: builtPlan,
        reserved: [],
        head: f.baseCommit,
        branch: "refs/heads/main",
        contract,
        epic: ledger,
      });
      expect(Buffer.byteLength(routePrompt, "utf8")).toBeLessThan(16384);
      expect(routePrompt).toContain("w01");
      expect(routePrompt).not.toContain("w64");

      const verifierPrompt = buildVerifierPrompt({
        waveIndex: 31,
        attempt: 1,
        contract,
        activeMilestoneIds: ["w32"],
        totalWaves: 64,
        goal: contract.goal,
        tasks: [],
        diffStat: "1 file changed",
        diffBody: "+hello",
        checkLogs: "ok",
        checkedCommands: ["readme-ok"],
      });
      expect(verifierPrompt).toContain("w32");
      expect(verifierPrompt).not.toContain("w64");

      // Test compact accepted.json + paginated workflow-agreement on a large 64-wave proposal!
      const hugeExtra = " · criteria: " + "y".repeat(1900);
      const hugeSpec = `${make64WaveMarkdown(64, hugeExtra)}`;
      const hugeRunId = randomUUID();
      f.workflows.runner.worker = async () => {
        throw new Error("should not execute");
      };
      const ack = f.workflows.command(hugeRunId, f.epoch, {
        action: "deliver",
        model: f.version,
        plan: {
          goal: "Paginated 64-wave agreement test",
          spec: hugeSpec,
        } as unknown as WorkflowPlan,
      });
      expect(ack.kind).toBe("workflow");

      // Verify compact accepted.json (< 8 KiB) instead of duplicating 130+ KiB plan!
      const acceptedRaw = readFileSync(
        f.workflows.store.path(hugeRunId, "accepted.json"),
        "utf8",
      );
      expect(Buffer.byteLength(acceptedRaw, "utf8")).toBeLessThan(8192);
      const acceptedParsed = JSON.parse(acceptedRaw) as { schema?: string };
      expect(acceptedParsed.schema).toBe(ACCEPTED_SCHEMA_V2);
      const acceptedProj = readAcceptedWorkflow(
        f.workflows.store.files,
        f.workflows.store.root,
        hugeRunId,
      );
      expect(acceptedProj?.proposalId).toBe(hugeRunId);
      expect(acceptedProj?.requestDigest).toMatch(/^[a-f0-9]{64}$/u);

      // Verify workflow-agreement supports explicit pagination AND lossless reads (w01..w64)!
      const page1 = f.workflows.agreement(hugeRunId, 1, 1);
      expect(page1.kind).toBe("file");
      if (page1.kind === "file") {
        expect(page1.page).toBe(1);
        expect(page1.totalPages).toBeGreaterThanOrEqual(1);
        let full = page1.text;
        for (let p = 2; p <= (page1.totalPages ?? 1); p++) {
          const next = f.workflows.agreement(hugeRunId, 1, p);
          expect(next.kind).toBe("file");
          if (next.kind === "file") full += next.text;
        }
        expect(full).toContain("[w01]");
        expect(full).toContain("[w64]");
      }

      // Cancel cleanly and await settlement so fixture closes without lingering work.
      f.workflows.command(randomUUID(), f.epoch, {
        action: "cancel",
        runId: hugeRunId,
      });
      await f.workflows.join(hugeRunId);
    } finally {
      f.close();
    }
  });

  it("T01: hashes milestoneId safely for cross-platform wave files (Shop vs shop, CON/NUL) and verifies internal milestoneId on read", () => {
    const f = createRepoFixture();
    try {
      const runId = randomUUID();
      const ids = ["Shop", "shop", "CON", "NUL", "AUX", "COM1"];
      const keys = new Set(ids.map((id) => hashMilestoneKey(id)));
      expect(keys.size).toBe(ids.length);

      for (const id of ids) {
        const detail = ensureWaveDetail(f.workflows.store, runId, id);
        detail.latestAttemptNo = 2;
        saveWaveDetail(f.workflows.store, runId, detail);
        const path = waveDetailPath(f.workflows.store, runId, id);
        expect(path).not.toContain(`/${id}.json`);
        const loaded = readWaveDetail(f.workflows.store, runId, id);
        expect(loaded?.milestoneId).toBe(id);
        expect(loaded?.latestAttemptNo).toBe(2);
      }

      // Tampering internal milestoneId inside hashed file is rejected as corrupt-selected!
      const shopPath = waveDetailPath(f.workflows.store, runId, "Shop");
      const raw = JSON.parse(readFileSync(shopPath, "utf8")) as Record<
        string,
        unknown
      >;
      raw.milestoneId = "shop";
      f.workflows.store.persist(shopPath, raw);
      expect(() => readWaveDetail(f.workflows.store, runId, "Shop")).toThrow(
        "corrupt-selected",
      );
    } finally {
      f.close();
    }
  });

  it("T02, T05, T06, T14: enforces mutateEpic CAS, recentCommands 32-entry idempotency, unbounded spentBudgetUsd, orchestrationMode freeze, and continueFrom refusal", () => {
    const f = createRepoFixture();
    try {
      const runId = randomUUID();
      const contract = buildGoalContract({
        goal: "CAS and idempotency test",
        spec: "## Milestones\n- [m1] One — a\n- [m2] Two — b",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
        strict: true,
        stripMilestones: true,
      });
      const initial = createInitialEpicLedgerV2({
        runId,
        contract,
        agreementDigest: "b".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      saveEpicLedger(f.workflows.store, initial);

      // Frozen orchestrationMode stays rolling-epic even if waves later shrinks to 1.
      const shrunk: EpicLedgerV2 = {
        ...initial,
        waves: [initial.waves[0]],
      };
      expect(
        isMultiWaveEpic(
          { delivery: "local-merge" } as unknown as WorkflowPlan,
          shrunk,
        ),
      ).toBe(true);

      // mutateEpic bumps controlRevision and rejects stale expectedControlRevision!
      const rev1 = mutateEpic(
        f.workflows.store,
        runId,
        { expectedControlRevision: 0, bumpControlRevision: true },
        (draft) => {
          draft.breakpoints = ["m2"];
        },
      );
      expect(rev1.controlRevision).toBe(1);
      expect(rev1.breakpoints).toEqual(["m2"]);
      expect(() =>
        mutateEpic(
          f.workflows.store,
          runId,
          { expectedControlRevision: 0, bumpControlRevision: true },
          (draft) => {
            draft.breakpoints = [];
          },
        ),
      ).toThrow("stale");

      // T14: spentBudgetUsd accumulates beyond 100,000 without bumping controlRevision!
      const bigSpend = mutateEpic(
        f.workflows.store,
        runId,
        { bumpControlRevision: false },
        (draft) => {
          draft.spentBudgetUsd = 150_000.25;
        },
      );
      expect(bigSpend.spentBudgetUsd).toBe(150_000.25);
      expect(bigSpend.controlRevision).toBe(1);

      // T06: recentCommands window caps at 32, returns exact receipt, rejects digest mismatch.
      const cmdId = randomUUID();
      const reqDigest = hash("pause-cmd");
      const withReceipts = mutateEpic(
        f.workflows.store,
        runId,
        { bumpControlRevision: false },
        (draft) => {
          for (let i = 0; i < 35; i++) {
            recordCommandReceipt(draft, {
              commandId: i === 34 ? cmdId : randomUUID(),
              requestDigest: i === 34 ? reqDigest : hash(`cmd-${i}`),
              action: "breakpoints",
              appliedControlRevision: i + 1,
              appliedContractRevision: 1,
              committedAt: Date.now(),
            });
          }
        },
      );
      expect(withReceipts.recentCommands).toHaveLength(32);
      expect(
        findCommandReceipt(withReceipts, cmdId, reqDigest)?.commandId,
      ).toBe(cmdId);
      expect(() =>
        findCommandReceipt(withReceipts, cmdId, hash("different-body")),
      ).toThrow("conflict");

      // T02: continueFrom refuses rolling-epic v2 runs!
      const acceptedPath = f.workflows.store.path(runId, "accepted.json");
      const propPath = join(
        f.workflows.store.root,
        "proposals",
        `${runId}.json`,
      );
      const slimPlan = workflowPlanInput({
        goal: contract.goal,
        spec: "## Milestones\n- [m1] One — a\n- [m2] Two — b",
        checks: ["test -f README.md"],
      });
      const source = workflowObservation(f.root, slimPlan);
      const { head: _h, ...target } = deliveryTarget(f.root, source);
      const fakeProp = {
        id: runId,
        epoch: f.epoch,
        model: f.version,
        plan: { ...slimPlan, contract },
        delivery: { target },
        cwd: f.root,
        checkoutRoot: f.root,
        observation: "d".repeat(64),
        display: { runtime: "test", model: "test", branch: "refs/heads/main" },
        digest: "e".repeat(64),
      };
      f.workflows.store.write(propPath, fakeProp);
      f.workflows.store.write(acceptedPath, {
        schema: ACCEPTED_SCHEMA_V2,
        epoch: f.epoch,
        kind: "delivery",
        requestDigest: "f".repeat(64),
        proposalId: runId,
        digest: fakeProp.digest,
      });
      expect(() => sourceAgreement(f.workflows.store, runId)).toThrow();
    } finally {
      f.close();
    }
  });

  it("T19 & T24: crash recovery enforces strict contiguous prefix, reconciles post-move landing witness, and settles all-done Epics as completed (not paused)", () => {
    const f = createRepoFixture();
    try {
      // Create wave0 and wave1 commits on main.
      writeFileSync(join(f.root, "w0.txt"), "w0\n");
      f.git("add", "w0.txt");
      f.git("commit", "-qm", "wave 0");
      const w0Commit = f.git("rev-parse", "HEAD");
      writeFileSync(join(f.root, "w1.txt"), "w1\n");
      f.git("add", "w1.txt");
      f.git("commit", "-qm", "wave 1");
      const w1Commit = f.git("rev-parse", "HEAD");

      const contract = buildGoalContract({
        goal: "Crash recovery test",
        spec: "## Milestones\n- [m1] W0 — w0\n- [m2] W1 — w1",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
        strict: true,
        stripMilestones: true,
      });

      // Case A (T19 + T24): Wave 0 checkpoint pinned; Wave 1 landed on main with
      // landing.json(status: "intent", milestoneId: "m2", ownCommit: w1Commit) BEFORE
      // pinWaveCheckpoint ran -> recovery pins wave-1 AND settles run as COMPLETED!
      const runA = randomUUID();
      const ledgerA = createInitialEpicLedgerV2({
        runId: runA,
        contract,
        agreementDigest: "a".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      const ref0A = epicCheckpointRef(ledgerA.epicId, 0);
      f.git("update-ref", "--no-deref", ref0A, w0Commit);
      ledgerA.waves[0].status = "done";
      ledgerA.waves[0].checkpointCommit = w0Commit;
      ledgerA.waves[0].checkpointRef = ref0A;
      ledgerA.waves[1].status = "integrating";
      ledgerA.waves[1].attemptNo = 1;
      ledgerA.waves[1].baseCommit = w0Commit;
      ledgerA.currentWave = 1;
      saveEpicLedger(f.workflows.store, ledgerA);
      f.workflows.store.write(f.workflows.store.path(runA, "state.json"), {
        id: runA,
        epoch: f.epoch,
        goal: contract.goal,
        status: "running",
        phase: "integrating",
        steps: [],
        notice: "",
        mergedCommit: w0Commit,
        humanReviewed: false,
      });
      f.workflows.store.write(f.workflows.store.path(runA, "landing.json"), {
        branch: "refs/heads/main",
        before: w0Commit,
        after: w1Commit,
        ownCommit: w1Commit,
        groupTip: w1Commit,
        milestoneId: "m2",
        attemptNo: 1,
        worktree: f.root,
        status: "intent",
      });

      // Case B (T19 contiguous prefix): Wave 0 verified, Wave 1 NOT verified, Wave 2 has ref ->
      // recovery MUST stop at Wave 0 (never jump to Wave 2!).
      const contract3 = buildGoalContract({
        goal: "Contiguous prefix test",
        spec: "## Milestones\n- [m1] W0 — w0\n- [m2] W1 — w1\n- [m3] W2 — w2",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
        strict: true,
        stripMilestones: true,
      });
      const runB = randomUUID();
      const ledgerB = createInitialEpicLedgerV2({
        runId: runB,
        contract: contract3,
        agreementDigest: "b".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      const ref0B = epicCheckpointRef(ledgerB.epicId, 0);
      const ref2B = epicCheckpointRef(ledgerB.epicId, 2);
      f.git("update-ref", "--no-deref", ref0B, w0Commit);
      f.git("update-ref", "--no-deref", ref2B, w1Commit);
      ledgerB.waves[0].status = "done";
      ledgerB.waves[0].checkpointCommit = w0Commit;
      ledgerB.waves[0].checkpointRef = ref0B;
      ledgerB.waves[1].status = "executing"; // gap!
      ledgerB.waves[2].status = "done";
      ledgerB.waves[2].checkpointCommit = w1Commit;
      ledgerB.waves[2].checkpointRef = ref2B;
      saveEpicLedger(f.workflows.store, ledgerB);
      f.workflows.store.write(f.workflows.store.path(runB, "state.json"), {
        id: runB,
        epoch: f.epoch,
        goal: contract3.goal,
        status: "running",
        phase: "implementing",
        steps: [],
        notice: "",
        mergedCommit: w0Commit,
        humanReviewed: false,
      });

      // Restart Workflows -> runs store.recover().
      const restarted = f.makeWorkflows();
      const viewA = restarted.view(runA);
      expect(viewA.kind).toBe("workflow");
      if (viewA.kind === "workflow" && viewA.response.type === "run") {
        expect(viewA.response.run.status).toBe("completed");
        expect(viewA.response.run.mergedCommit).toBe(w1Commit);
      }
      const recoveredA = readEpicLedger(restarted.store, runA)!;
      expect(isEpicLedgerV2(recoveredA)).toBe(true);
      expect(recoveredA.status).toBe("completed");
      expect(f.git("rev-parse", epicCheckpointRef(ledgerA.epicId, 1))).toBe(
        w1Commit,
      );

      const recoveredB = readEpicLedger(restarted.store, runB)!;
      expect(isEpicLedgerV2(recoveredB)).toBe(true);
      if (isEpicLedgerV2(recoveredB)) {
        expect(recoveredB.status).toBe("paused");
        expect(recoveredB.currentWave).toBe(1);
        expect(recoveredB.waves[0].status).toBe("done");
        expect(recoveredB.waves[1].status).toBe("pending");
        expect(recoveredB.waves[2].status).toBe("pending");
        expect(recoveredB.activePause?.completedWaves).toEqual([0]);
      }
    } finally {
      f.close();
    }
  });

  it("recovers a confirmed first wave at its own group commit and a final wave pinned just before the crash", () => {
    const f = createRepoFixture();
    try {
      f.git("commit", "--allow-empty", "-qm", "first");
      const first = f.git("rev-parse", "HEAD");
      f.git("commit", "--allow-empty", "-qm", "second");
      const second = f.git("rev-parse", "HEAD");
      const leader = interruptedLanding(f, null, first, {
        after: second,
        groupTip: second,
      });
      const final = interruptedLanding(f, first, second);
      f.git("update-ref", final.ref, second);
      writeFileSync(join(f.root, "README.md"), "work in progress\n");
      const backup = {
        ref: wipBackupRef(leader.runId, randomUUID()),
        oid: f.git("stash", "create"),
      };
      f.git("update-ref", backup.ref, backup.oid);
      const carried = interruptedLanding(f, first, second, {
        backup,
        wipPending: false,
      });
      const stale = interruptedLanding(f, first, second, {
        waveIndex: 0,
        milestoneId: "m1",
        attemptNo: 1,
        before: f.baseCommit,
        after: first,
        ownCommit: first,
        groupTip: first,
      });
      f.git("commit", "--allow-empty", "-qm", "unrelated later commit");
      const head = f.git("rev-parse", "HEAD");
      const restarted = f.makeWorkflows();
      expect(readEpicLedger(restarted.store, leader.runId)).toMatchObject({
        status: "paused",
        currentWave: 1,
        activePause: { completedWaves: [0] },
      });
      expect(f.git("rev-parse", leader.ref)).toBe(first);
      for (const { runId, ref } of [final, carried]) {
        expect(readEpicLedger(restarted.store, runId)).toMatchObject({
          status: "completed",
          currentWave: 2,
          activeExecutionId: null,
        });
        expect(f.git("rev-parse", ref)).toBe(second);
        expect(restarted.view(runId)).toMatchObject({
          response: { run: { status: "completed", mergedCommit: second } },
        });
      }
      expect(readEpicLedger(restarted.store, stale.runId)).toMatchObject({
        status: "paused",
        currentWave: 1,
        activePause: { completedWaves: [0] },
      });
      expect(() => f.git("rev-parse", "--verify", stale.ref)).toThrow();
      expect(f.git("rev-parse", "HEAD")).toBe(head);
      expect(f.git("rev-parse", backup.ref)).toBe(backup.oid);
      expect(readFileSync(join(f.root, "README.md"), "utf8")).toBe(
        "work in progress\n",
      );
    } finally {
      f.close();
    }
  });

  it("never pins an ambiguous, stale, unlanded or out-of-prefix witness or overwrites a foreign checkpoint", () => {
    const f = createRepoFixture();
    try {
      f.git("commit", "--allow-empty", "-qm", "first");
      const first = f.git("rev-parse", "HEAD");
      f.git("commit", "--allow-empty", "-qm", "second");
      const second = f.git("rev-parse", "HEAD");
      const offBranch = f.git(
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        second,
        "-m",
        "not landed",
      );
      const backup = { ref: wipBackupRef(randomUUID()), oid: first };
      const unsafe = [
        { runId: randomUUID() },
        { executionId: randomUUID() },
        { attemptNo: 1 },
        { branch: "refs/heads/another" },
        { before: f.baseCommit },
        { groupTip: offBranch },
        { status: "carrying", backup },
        { status: "confirmed", backup, wipPending: true },
        { status: "intent", backup },
        { status: "intent", milestoneId: "m1" },
      ].map((journal) => interruptedLanding(f, first, second, journal));
      unsafe.push(interruptedLanding(f, first, offBranch, { before: second }));
      const gap = interruptedLanding(f, first, second, { status: "intent" });
      f.git("update-ref", "-d", gap.ledger.waves[0].checkpointRef!, first);
      unsafe.push(gap);
      const foreign = interruptedLanding(f, first, second, {
        status: "intent",
      });
      f.git("update-ref", foreign.ref, f.baseCommit);
      const restarted = f.makeWorkflows();
      for (const { runId, ref } of unsafe) {
        expect(() => f.git("rev-parse", "--verify", ref)).toThrow();
        expect(
          readEpicLedger(restarted.store, runId)?.waves[1].checkpointCommit,
        ).toBeNull();
      }
      expect(f.git("rev-parse", foreign.ref)).toBe(f.baseCommit);
      expect(
        readEpicLedger(restarted.store, foreign.runId)?.waves[1]
          .checkpointCommit,
      ).toBeNull();
      expect(f.git("rev-parse", "HEAD")).toBe(second);
    } finally {
      f.close();
    }
  });

  it("refuses to roll back over user work between waves, with or without a target checkout", async () => {
    const f = createRepoFixture();
    try {
      f.git("commit", "--allow-empty", "-qm", "first wave");
      const first = f.git("rev-parse", "HEAD");
      writeFileSync(join(f.root, "mine.txt"), "user work\n");
      f.git("add", "mine.txt");
      f.git("commit", "-qm", "user work between waves");
      const user = f.git("rev-parse", "HEAD");
      f.git("commit", "--allow-empty", "-qm", "second wave");
      const second = f.git("rev-parse", "HEAD");
      const { runId, ref, ledger } = interruptedLanding(f, first, second, {
        before: user,
      });
      const restarted = f.makeWorkflows();
      const before = readEpicLedger(restarted.store, runId);
      expect(before?.status).toBe("completed");
      for (const checkedOut of [true, false]) {
        if (!checkedOut) f.git("switch", "-c", "other");
        const statePath = restarted.store.path(runId, "state.json");
        const state = readFileSync(statePath);
        expect(() =>
          restarted.command(randomUUID(), f.epoch, {
            action: "rollback-wave",
            runId,
            waveIndex: 0,
          }),
        ).toThrow("conflict");
        expect(restarted.store.active.has(runId)).toBe(false);
        expect(readFileSync(statePath)).toEqual(state);
        await expect(rollbackWave(restarted.store, runId, 0)).rejects.toThrow(
          "conflict",
        );
        expect(f.git("rev-parse", "refs/heads/main")).toBe(second);
        expect(f.git("rev-parse", ref)).toBe(second);
        expect(f.git("rev-parse", ledger.waves[0].checkpointRef!)).toBe(first);
        expect(readFileSync(join(f.root, "mine.txt"), "utf8")).toBe(
          "user work\n",
        );
        expect(readEpicLedger(restarted.store, runId)).toEqual(before);
      }
    } finally {
      f.close();
    }
  });

  it.each([true, false])(
    "prepares all exact wave deletions before moving a checked-out (%s) target and can retry a refused transaction",
    async (checkedOut) => {
      const f = createRepoFixture();
      try {
        const branch = "refs/heads/main",
          runId = randomUUID();
        const contract = buildGoalContract({
          goal: "test checkpoint transaction",
          spec: "## Milestones\n- [m1] First — first file\n- [m2] Second — second file\n- [m3] Third — third file",
          delivery: "local-merge",
          targetBranch: branch,
          strict: true,
          stripMilestones: true,
        });
        const ledger = createInitialEpicLedgerV2({
          runId,
          contract,
          agreementDigest: "a".repeat(64),
          targetBranch: branch,
          baseCommit: f.baseCommit,
          orchestrationMode: "rolling-epic",
          activeExecutionId: randomUUID(),
        });
        for (const wave of ledger.waves) {
          f.git("commit", "--allow-empty", "-qm", wave.milestoneId);
          wave.status = "done";
          wave.checkpointCommit = f.git("rev-parse", "HEAD");
          wave.checkpointRef = await pinWaveCheckpoint(
            f.root,
            ledger.epicId,
            wave.index,
            wave.checkpointCommit,
          );
        }
        ledger.status = "completed";
        ledger.currentWave = 3;
        ledger.activeExecutionId = null;
        const original = saveEpicLedger(f.workflows.store, ledger);
        f.workflows.store.write(f.workflows.store.path(runId, "state.json"), {
          id: runId,
          epoch: f.epoch,
          goal: contract.goal,
          status: "completed",
          phase: "finished",
          steps: [],
          notice: "",
          mergedCommit: ledger.waves[2].checkpointCommit,
          humanReviewed: false,
        });
        if (!checkedOut) f.git("switch", "-c", "other");
        const lock = join(
          f.root,
          ".git",
          ledger.waves[2].checkpointRef + ".lock",
        );
        writeFileSync(lock, "another writer", { flag: "wx" });
        await expect(rollbackWave(f.workflows.store, runId, 0)).rejects.toThrow(
          "conflict",
        );
        expect(f.git("rev-parse", branch)).toBe(
          ledger.waves[2].checkpointCommit,
        );
        for (const wave of ledger.waves)
          expect(f.git("rev-parse", wave.checkpointRef!)).toBe(
            wave.checkpointCommit,
          );
        expect(readFileSync(lock, "utf8")).toBe("another writer");
        expect(readEpicLedger(f.workflows.store, runId)).toEqual(original);
        rmSync(lock);
        const rolled = await rollbackWave(f.workflows.store, runId, 0);
        expect(rolled.status).toBe("paused");
        expect(f.git("rev-parse", branch)).toBe(
          ledger.waves[0].checkpointCommit,
        );
        expect(
          f.git(
            "for-each-ref",
            "--format=%(refname)",
            `refs/cadence/epics/${ledger.epicId}/`,
          ),
        ).toBe(ledger.waves[0].checkpointRef);
      } finally {
        f.close();
      }
    },
  );

  it("T20: rollbackWave refuses to erase external commits on target branch beyond the Epic's latest checkpoint", async () => {
    const f = createRepoFixture();
    try {
      writeFileSync(join(f.root, "w0.txt"), "w0\n");
      f.git("add", "w0.txt");
      f.git("commit", "-qm", "wave 0");
      const w0Commit = f.git("rev-parse", "HEAD");
      writeFileSync(join(f.root, "w1.txt"), "w1\n");
      f.git("add", "w1.txt");
      f.git("commit", "-qm", "wave 1");
      const w1Commit = f.git("rev-parse", "HEAD");
      // External user commit on top of main AFTER Wave 1 landed!
      writeFileSync(join(f.root, "user-commit.txt"), "precious user work\n");
      f.git("add", "user-commit.txt");
      f.git("commit", "-qm", "user commit after epic");
      const userHead = f.git("rev-parse", "HEAD");

      const runId = randomUUID();
      const contract = buildGoalContract({
        goal: "Rollback safety test",
        spec: "## Milestones\n- [m1] W0 — w0\n- [m2] W1 — w1",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
        strict: true,
        stripMilestones: true,
      });
      const ledger = createInitialEpicLedgerV2({
        runId,
        contract,
        agreementDigest: "a".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      const ref0 = await pinWaveCheckpoint(f.root, ledger.epicId, 0, w0Commit);
      const ref1 = await pinWaveCheckpoint(f.root, ledger.epicId, 1, w1Commit);
      ledger.waves[0].status = "done";
      ledger.waves[0].checkpointCommit = w0Commit;
      ledger.waves[0].checkpointRef = ref0;
      ledger.waves[1].status = "done";
      ledger.waves[1].checkpointCommit = w1Commit;
      ledger.waves[1].checkpointRef = ref1;
      ledger.status = "completed";
      ledger.activeExecutionId = null;
      saveEpicLedger(f.workflows.store, ledger);

      await expect(rollbackWave(f.workflows.store, runId, 0)).rejects.toThrow(
        "conflict",
      );
      expect(f.git("rev-parse", "HEAD")).toBe(userHead);
      expect(existsSync(join(f.root, "user-commit.txt"))).toBe(true);
    } finally {
      f.close();
    }
  });

  it("T21 & T30: v2 flat WIP backups coexist without collision, never expire while paused or reopened after rollback, and expire cleanly only once terminal", async () => {
    const f = createRepoFixture();
    try {
      const DAY = 24 * 60 * 60 * 1000;
      writeFileSync(join(f.root, "w0.txt"), "w0\n");
      f.git("add", "w0.txt");
      f.git("commit", "-qm", "wave 0");
      const w0Commit = f.git("rev-parse", "HEAD");
      writeFileSync(join(f.root, "w1.txt"), "w1\n");
      f.git("add", "w1.txt");
      f.git("commit", "-qm", "wave 1");
      const w1Commit = f.git("rev-parse", "HEAD");

      const contract = buildGoalContract({
        goal: "WIP backup lifecycle test",
        spec: "## Milestones\n- [m1] W0 — w0\n- [m2] W1 — w1",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
        strict: true,
        stripMilestones: true,
      });

      const runId = randomUUID();
      const backup1 = randomUUID();
      const backup2 = randomUUID();
      const ref1 = wipBackupRef(runId, backup1);
      const ref2 = wipBackupRef(runId, backup2);
      expect(ref1).not.toBe(ref2);
      f.git("update-ref", ref1, w0Commit);
      f.git("update-ref", ref2, w1Commit);

      const ledger = createInitialEpicLedgerV2({
        runId,
        contract,
        agreementDigest: "a".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      const cp0 = await pinWaveCheckpoint(f.root, ledger.epicId, 0, w0Commit);
      const cp1 = await pinWaveCheckpoint(f.root, ledger.epicId, 1, w1Commit);
      ledger.waves[0].status = "done";
      ledger.waves[0].checkpointCommit = w0Commit;
      ledger.waves[0].checkpointRef = cp0;
      ledger.waves[1].status = "done";
      ledger.waves[1].checkpointCommit = w1Commit;
      ledger.waves[1].checkpointRef = cp1;
      ledger.status = "paused";
      ledger.activeExecutionId = null;
      ledger.activePause = createPauseState({
        id: "pause-test",
        kind: "user-pause",
        reason: "pause-after-wave",
        waveMilestoneId: "m2",
        waveIndex: 1,
        summary: "User paused",
        completedWaves: [0],
      });
      saveEpicLedger(f.workflows.store, ledger);
      f.workflows.store.write(f.workflows.store.path(runId, "state.json"), {
        id: runId,
        epoch: f.epoch,
        goal: contract.goal,
        status: "paused",
        phase: "finished",
        steps: [],
        notice: "",
        mergedCommit: w0Commit,
        humanReviewed: false,
      });

      // Write TWO old (>40d) backups for this run.
      for (const [bid, ref, oid] of [
        [backup1, ref1, w0Commit],
        [backup2, ref2, w1Commit],
      ] as const) {
        f.workflows.store.persist(f.workflows.store.backupRecord(runId, bid), {
          ref,
          oid,
          repository: f.root,
          worktree: f.root,
          at: Date.now() - 45 * DAY,
          status: "confirmed",
        });
      }

      // While paused, expireBackups MUST NOT delete either backup!
      f.workflows.store.expireBackups();
      expect(f.git("rev-parse", "--verify", ref1)).toBe(w0Commit);
      expect(f.git("rev-parse", "--verify", ref2)).toBe(w1Commit);

      // Mark run completed with old settledAt -> THEN rollback to Wave 0 ->
      // rollback MUST clear settledAt and reopen run to paused so backups stay protected!
      mutateEpic(f.workflows.store, runId, {}, (draft) => {
        draft.status = "completed";
        draft.activePause = null;
      });
      for (const [bid, ref, oid] of [
        [backup1, ref1, w0Commit],
        [backup2, ref2, w1Commit],
      ] as const) {
        f.workflows.store.persist(f.workflows.store.backupRecord(runId, bid), {
          ref,
          oid,
          repository: f.root,
          worktree: f.root,
          at: Date.now() - 45 * DAY,
          settledAt: Date.now() - 35 * DAY,
          status: "confirmed",
        });
      }
      await rollbackWave(f.workflows.store, runId, 0);
      f.workflows.store.expireBackups();
      expect(f.git("rev-parse", "--verify", ref1)).toBe(w0Commit);
      expect(f.git("rev-parse", "--verify", ref2)).toBe(w1Commit);

      // Once truly terminal AND >30d past settledAt, both exact-OID backups expire cleanly!
      mutateEpic(f.workflows.store, runId, {}, (draft) => {
        draft.status = "canceled";
        draft.activePause = null;
      });
      for (const [bid, ref, oid] of [
        [backup1, ref1, w0Commit],
        [backup2, ref2, w1Commit],
      ] as const) {
        f.workflows.store.persist(f.workflows.store.backupRecord(runId, bid), {
          ref,
          oid,
          repository: f.root,
          worktree: f.root,
          at: Date.now() - 45 * DAY,
          settledAt: Date.now() - 35 * DAY,
          status: "confirmed",
        });
      }
      f.workflows.store.expireBackups();
      expect(() => f.git("rev-parse", "--verify", ref1)).toThrow();
      expect(() => f.git("rev-parse", "--verify", ref2)).toThrow();
      expect(existsSync(f.workflows.store.backupRecord(runId, backup1))).toBe(
        false,
      );
      expect(existsSync(f.workflows.store.backupRecord(runId, backup2))).toBe(
        false,
      );
    } finally {
      f.close();
    }
  });

  it("T29: immutable seal keys distinguish repeated attempts of the SAME Git OID without collision or state.json scope dependency", () => {
    const f = createRepoFixture();
    try {
      const runId = randomUUID();
      writeFileSync(join(f.root, "seal.txt"), "sealed\n");
      f.git("add", "seal.txt");
      f.git("commit", "-qm", "sealed commit");
      const sealedOid = f.git("rev-parse", "HEAD");
      const ref1 = `refs/cadence/runs/${runId}/checkpoints/1`;
      const ref2 = `refs/cadence/runs/${runId}/checkpoints/2`;

      const seal1 = writeSealedCandidate(f.workflows.store, runId, {
        milestoneId: "m1",
        attemptNo: 1,
        checkpointSeq: 1,
        checkpointRef: ref1,
        oid: sealedOid,
        base: f.baseCommit,
        agreementRevision: 1,
        agreementDigest: "a".repeat(64),
        contractDigest: "b".repeat(64),
        scope: ["seal.txt"],
      });
      const seal2 = writeSealedCandidate(f.workflows.store, runId, {
        milestoneId: "m1",
        attemptNo: 2,
        checkpointSeq: 2,
        checkpointRef: ref2,
        oid: sealedOid,
        base: f.baseCommit,
        agreementRevision: 2,
        agreementDigest: "c".repeat(64),
        contractDigest: "d".repeat(64),
        scope: ["seal.txt", "extra.txt"],
      });
      expect(seal1.file).not.toBe(seal2.file);
      expect(
        readSealedCandidate(f.workflows.store, runId, seal1.pointer)
          .agreementRevision,
      ).toBe(1);
      expect(
        readSealedCandidate(f.workflows.store, runId, seal2.pointer).scope,
      ).toEqual(["seal.txt", "extra.txt"]);
    } finally {
      f.close();
    }
  });

  it("T33: WorkflowDelivery uses monotonic checkpoint nextSeq, retains cleanup-failed entries, and skips retainRef", async () => {
    const f = createRepoFixture();
    try {
      const runId = randomUUID();
      const source = workflowObservation(f.root, {
        delivery: "local-merge",
      } as unknown as WorkflowPlan);
      const target = deliveryTarget(f.root, source);
      const obs = deliveryObservation(
        { target },
        f.workflows.store.worktreeRoot,
        runId,
        "Monotonic checkpoints",
      );
      const recorded: { nextSeq?: number; checkpoints: readonly unknown[] }[] =
        [];
      const delivery = new WorkflowDelivery(
        obs,
        new RepositoryCoordination(
          f.coordination,
          f.root,
          f.epoch,
          runId,
          () => f.lease.assert(),
          () => {},
        ),
        () => {},
        {
          recordCheckpoints: (entries, nextSeq) => {
            recorded.push({
              nextSeq,
              checkpoints: structuredClone(entries),
            });
          },
        },
      );
      const gitRun = async (args: string[]) => {
        f.git(...args);
      };
      const cp1 = await delivery.pinCheckpoint(
        f.baseCommit,
        "dev",
        gitRun,
        f.root,
      );
      const cp2 = await delivery.pinCheckpoint(
        f.baseCommit,
        "delivery",
        gitRun,
        f.root,
      );
      expect(cp1.seq).toBe(1);
      expect(cp2.seq).toBe(2);

      // Simulate exact-OID deletion failure on cp1 while retaining cp2 as active seal.
      await delivery.resetWaveCheckpoints({
        retainRef: cp2.ref,
        deleteCheckpointRefs: async () => [], // fail deletion of cp1
      });
      const afterReset = delivery.confirmedCheckpoints();
      expect(afterReset.find((c) => c.ref === cp1.ref)?.status).toBe(
        "cleanup-failed",
      );
      expect(afterReset.find((c) => c.ref === cp2.ref)?.status).toBe(
        "confirmed",
      );

      // Next checkpoint MUST get seq 3 (NEVER reuse seq 1 or 2!).
      const cp3 = await delivery.pinCheckpoint(
        f.baseCommit,
        "dev",
        gitRun,
        f.root,
      );
      expect(cp3.seq).toBe(3);
      expect(recorded.at(-1)?.nextSeq).toBe(4);
    } finally {
      f.close();
    }
  });

  it("T25: stopped-owner pure readonly WorkflowReader serves workflow-wave, workflow-revisions, workflow-amendment, and prefers authoritative epic.json over stale state.json", () => {
    const f = createRepoFixture();
    try {
      const runId = randomUUID();
      const contract = buildGoalContract({
        goal: "Readonly v2 projection test",
        spec: "## Milestones\n- [m1] First — file1\n- [m2] Second — file2",
        delivery: "local-merge",
        targetBranch: "refs/heads/main",
        strict: true,
        stripMilestones: true,
      });
      const ledger = createInitialEpicLedgerV2({
        runId,
        contract,
        agreementDigest: "a".repeat(64),
        targetBranch: "refs/heads/main",
        baseCommit: f.baseCommit,
        orchestrationMode: "rolling-epic",
        activeExecutionId: randomUUID(),
      });
      // Adjust to paused state with a missing pendingDraft file to test readonly diagnostic.
      const pausedLedger: EpicLedgerV2 = {
        ...ledger,
        status: "paused",
        activeExecutionId: null,
        controlRevision: 3,
        pendingDraft: {
          draftDigest: "d".repeat(64),
          file: `pending-${"d".repeat(64)}.json`,
          baseRevision: 1,
          baseAgreementDigest: "a".repeat(64),
          summary: "Pending draft",
          riskLevel: "standard",
          createdAt: Date.now(),
        },
      };
      saveEpicLedger(f.workflows.store, pausedLedger);
      const detail = ensureWaveDetail(f.workflows.store, runId, "m1");
      detail.latestAttemptNo = 1;
      saveWaveDetail(f.workflows.store, runId, detail);
      // Deliberately write stale state.json without the v2 epic projection.
      f.workflows.store.write(f.workflows.store.path(runId, "state.json"), {
        id: runId,
        epoch: f.epoch,
        goal: contract.goal,
        status: "paused",
        phase: "finished",
        steps: [],
        notice: "",
        mergedCommit: null,
        humanReviewed: false,
      });

      const coldReader = new WorkflowReader({
        root: f.workflows.store.root,
        files: new PrivateFiles(f.workflows.store.root),
        secrets: () => [],
        assertCurrent() {},
      });

      // Authoritative epic.json wins over stale state.json!
      const view = coldReader.view(runId);
      expect(view.kind).toBe("workflow");
      if (view.kind === "workflow" && view.response.type === "run") {
        expect(view.response.run.epic?.schema).toBe(EPIC_SCHEMA_V2);
        expect(view.response.run.epic?.controlRevision).toBe(3);
      }

      // workflow-wave returns detail without disk mutation.
      const waveRes = coldReader.wave(runId, "m1");
      expect(waveRes.kind).toBe("workflow-wave");
      if (waveRes.kind === "workflow-wave") {
        expect(waveRes.wave.milestoneId).toBe("m1");
        expect(waveRes.wave.detail?.latestAttemptNo).toBe(1);
      }

      // workflow-revisions returns paginated revision list.
      const revRes = coldReader.revisions(runId, 1, 10);
      expect(revRes.kind).toBe("workflow-revisions");
      if (revRes.kind === "workflow-revisions") {
        expect(revRes.revisions.currentRevision).toBe(1);
        expect(revRes.revisions.revisions).toHaveLength(1);
      }

      // workflow-amendment reports missing draft cleanly via diagnostic without repairing disk!
      const amendRes = coldReader.amendment(runId);
      expect(amendRes.kind).toBe("workflow-amendment");
      if (amendRes.kind === "workflow-amendment") {
        expect(amendRes.amendment.pending?.draftDigest).toBe("d".repeat(64));
        expect(amendRes.amendment.diagnostic).toContain("missing");
      }
      // Verify epic.json was NOT modified by cold reads!
      expect(readEpicLedger(f.workflows.store, runId)?.schema).toBe(
        EPIC_SCHEMA_V2,
      );
    } finally {
      f.close();
    }
  });

  it("refuses rollback-wave for canceled, failed, and unknown runs/epics across both shared preflight and command admission", async () => {
    const f = createRepoFixture();
    try {
      const baseHead = f.git("rev-parse", "HEAD");
      writeFileSync(join(f.root, "w1.txt"), "wave1\n");
      f.git("add", "w1.txt");
      f.git("commit", "-m", "wave 1 commit");
      const wave1Head = f.git("rev-parse", "HEAD");

      const seedRunAndLedger = async (
        runStatus: "canceled" | "failed" | "unknown" | "paused" | "completed",
        ledgerStatus: "canceled" | "failed" | "paused" | "completed",
      ) => {
        const runId = randomUUID();
        const contract = buildGoalContract({
          goal: `Terminal rollback guard (${runStatus}/${ledgerStatus})`,
          spec: "## Milestones\n- [m1] First — first\n- [m2] Second — second",
          delivery: "local-merge",
          targetBranch: "refs/heads/main",
          strict: true,
          stripMilestones: true,
        });
        const ledger = createInitialEpicLedgerV2({
          runId,
          contract,
          agreementDigest: "a".repeat(64),
          targetBranch: "refs/heads/main",
          baseCommit: baseHead,
          orchestrationMode: "rolling-epic",
          activeExecutionId: randomUUID(),
        });
        const ref0 = epicCheckpointRef(ledger.epicId, 0);
        ledger.waves[0].status = "done";
        ledger.waves[0].checkpointCommit = baseHead;
        ledger.waves[0].checkpointRef = ref0;
        if (ledgerStatus === "completed") {
          await pinWaveCheckpoint(f.root, ledger.epicId, 0, baseHead);
          const ref1 = await pinWaveCheckpoint(
            f.root,
            ledger.epicId,
            1,
            wave1Head,
          );
          ledger.waves[1].status = "done";
          ledger.waves[1].checkpointCommit = wave1Head;
          ledger.waves[1].checkpointRef = ref1;
          ledger.currentWave = 2;
        } else {
          ledger.currentWave = 1;
        }
        ledger.status = ledgerStatus;
        ledger.activeExecutionId = null;
        // Overloaded saveEpicLedger preserves EpicLedgerV2 return type without cast.
        const saved = saveEpicLedger(f.workflows.store, ledger);
        f.workflows.store.write(f.workflows.store.path(runId, "state.json"), {
          id: runId,
          epoch: f.epoch,
          goal: contract.goal,
          status: runStatus,
          phase: "finished",
          steps: [],
          notice: "",
          mergedCommit: ledgerStatus === "completed" ? wave1Head : baseHead,
          humanReviewed: false,
        });
        return { runId, saved, baseHead };
      };

      // Shared pre-flight refuses canceled & failed ledgers while admitting paused & completed.
      const canceled = await seedRunAndLedger("canceled", "canceled");
      expect(() =>
        validateRollbackTarget(f.workflows.store, canceled.runId, 0, {
          expectedControlRevision: canceled.saved.controlRevision,
        }),
      ).toThrow(WorkflowRefusal);
      expect(() =>
        f.workflows.command(randomUUID(), f.epoch, {
          action: "rollback-wave",
          runId: canceled.runId,
          waveIndex: 0,
          controlRevision: canceled.saved.controlRevision,
        }),
      ).toThrow(WorkflowRefusal);
      expect(readEpicLedger(f.workflows.store, canceled.runId)?.status).toBe(
        "canceled",
      );

      const failed = await seedRunAndLedger("failed", "failed");
      expect(() =>
        validateRollbackTarget(f.workflows.store, failed.runId, 0, {
          expectedControlRevision: failed.saved.controlRevision,
        }),
      ).toThrow(WorkflowRefusal);
      expect(() =>
        f.workflows.command(randomUUID(), f.epoch, {
          action: "rollback-wave",
          runId: failed.runId,
          waveIndex: 0,
          controlRevision: failed.saved.controlRevision,
        }),
      ).toThrow(WorkflowRefusal);

      // Split-brain state.json (canceled/unknown) with paused epic.json is also refused.
      for (const stateStatus of ["canceled", "unknown"] as const) {
        const split = await seedRunAndLedger(stateStatus, "paused");
        expect(() =>
          f.workflows.command(randomUUID(), f.epoch, {
            action: "rollback-wave",
            runId: split.runId,
            waveIndex: 0,
            controlRevision: split.saved.controlRevision,
          }),
        ).toThrow(WorkflowRefusal);
      }

      // Paused & completed ledgers remain eligible for rollback preflight.
      for (const okStatus of ["paused", "completed"] as const) {
        const eligible = await seedRunAndLedger(okStatus, okStatus);
        const validation = validateRollbackTarget(
          f.workflows.store,
          eligible.runId,
          0,
          { expectedControlRevision: eligible.saved.controlRevision },
        );
        expect(validation.checkpointCommit).toBe(eligible.baseHead);
        expect(validation.ledger.status).toBe(okStatus);
      }
    } finally {
      f.close();
    }
  });
});
