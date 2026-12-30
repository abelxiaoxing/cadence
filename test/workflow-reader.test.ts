import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccessMaterial } from "../src/service/auth.ts";
import { canonicalJson } from "../src/service/contracts/core.ts";
import {
  decodeWorkflowProposal,
  decodeWorkflowRun,
  WORKFLOW_LIMITS,
  type WorkflowProposal,
  type WorkflowRun,
} from "../src/service/contracts/workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { GatewayConversations } from "../src/service/gateway-conversations.ts";
import { hash, PrivateFiles } from "../src/service/private-files.ts";
import { readHostConfig } from "../src/service/runtime.ts";
import {
  boundChangedFiles,
  readAcceptedWorkflow,
  WorkflowReader,
} from "../src/service/workflows/reader.ts";
import { WorkflowStore } from "../src/service/workflows/store.ts";
import { RECORD_BYTES } from "../src/service/workflows/types.ts";

vi.mock("../src/service/runtime.ts", () => ({ readHostConfig: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

function setupDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cadence-wf-reader-")));
  const stateHome = join(dir, "state");
  const workspace = join(dir, "repo");
  const agentDir = join(dir, "agent");
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  expect(spawnSync("git", ["init", "-q"], { cwd: workspace }).status).toBe(0);
  writeFileSync(join(agentDir, "auth.json"), "{}");
  return {
    dir,
    stateHome,
    workspace,
    agentDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeProposal(
  proposalId: string,
  epoch: string,
  sessionId: string,
  cwd: string,
): WorkflowProposal {
  return decodeWorkflowProposal({
    id: proposalId,
    epoch,
    digest: "a".repeat(64),
    observation: "b".repeat(64),
    model: {
      conversation: { id: sessionId, cwd },
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    },
    plan: {
      goal: "Fix history cold-read with secret-token-123",
      design: "Extract pure readonly WorkflowReader.",
      decisions: "Reuse PrivateFiles and redaction.",
      acceptance: "Stopped owner serves workflow history.",
      assumptions: "",
      investigations: [],
      areas: [],
      documents: [],
      policy: { installs: false },
      checks: [{ name: "verify", command: "bun run verify", tier: "heavy" }],
      setup: [],
      baselineChecks: [],
      delivery: "working-copy",
    },
    cwd,
    checkoutRoot: cwd,
    display: {
      model: "openai/gpt-5 (high)",
      branch: "refs/heads/main",
      runtime: "Pi runtime",
    },
  });
}

describe("WorkflowReader and stopped-owner cold workflow reads", () => {
  it("recovers 2.5.17 paused worker counters from its own result without rewriting old records or guessing a cause", () => {
    const f = setupDir();
    try {
      const files = new PrivateFiles(f.stateHome, false);
      const root = join(f.stateHome, "workflows-v1");
      const id = randomUUID(),
        stepId = "implement-1";
      const path = join(root, "runs", id, "state.json");
      const state = canonicalJson({
        id,
        epoch: randomUUID(),
        goal: "fixture",
        status: "paused",
        phase: "finished",
        stage: "Implement",
        notice: "Paused",
        mergedCommit: null,
        humanReviewed: false,
        steps: [
          {
            id: stepId,
            kind: "implementation",
            status: "failed",
            childRunId: randomUUID(),
            text: "Worker failed",
            exitCode: 1,
            truncated: false,
          },
        ],
      });
      const observed = {
        stage: "prompt",
        class: "sdk-failure",
        sdkEvents: 0,
        preflight: "UNKNOWN",
        requestPrepared: false,
        actualResponseStatus: "UNKNOWN",
        retryAttempts: 0,
        modelOutputBytes: 0,
      };
      files.create(path, state);
      const resultPath = join(root, "runs", id, `results/${hash(stepId)}.json`);
      const result = canonicalJson({
        stepId,
        result: {
          output: JSON.stringify({
            ...observed,
            outcome: "failed",
            cleanupSettled: true,
            error: "do not expose",
          }),
        },
      });
      files.create(resultPath, result);
      const reader = new WorkflowReader({
        root,
        files,
        secrets: () => [],
        assertCurrent: () => {},
      });
      const view = reader.view(id);
      if (view.kind !== "workflow" || view.response.type !== "run")
        throw Error("Missing paused run");
      const run = decodeWorkflowRun(view.response.run);
      expect(run.status).toBe("paused");
      expect(run.steps[0].workerFailure).toEqual(observed);
      expect(readFileSync(path, "utf8")).toBe(state);
      expect(readFileSync(resultPath, "utf8")).toBe(result);
    } finally {
      f.cleanup();
    }
  });
  it("cold-reads settled runs, steps, details, transcripts, agreements and redacts secrets", () => {
    const f = setupDir();
    try {
      const files = new PrivateFiles(f.stateHome, false);
      const root = join(f.stateHome, "workflows-v1");
      const epoch = randomUUID();
      const sessionId = randomUUID();
      const proposalId = randomUUID();
      const runId = randomUUID();
      const childRunId = randomUUID();

      const proposal = makeProposal(proposalId, epoch, sessionId, f.workspace);
      files.create(
        join(root, "proposals", `${proposalId}.json`),
        canonicalJson(proposal),
      );
      files.create(
        join(root, "runs", runId, "accepted.json"),
        canonicalJson({
          epoch,
          request: {
            action: "execute",
            proposalId,
            digest: proposal.digest,
            grant: randomUUID(),
          },
        }),
      );
      files.create(
        join(root, "runs", runId, "state.json"),
        canonicalJson({
          id: runId,
          epoch,
          goal: proposal.plan.goal,
          stage: "Deliver",
          status: "completed",
          phase: "finished",
          mergedCommit: "1".repeat(40),
          humanReviewed: false,
          notice: "Changed files: src/a.ts (secret-token-123)",
          changedFiles: ["src/a.ts", "test/a.test.ts"],
          execution: {
            cwd: f.workspace,
            checkoutRoot: f.workspace,
            version: proposal.model,
            model: {
              sourceSelectionId: randomUUID(),
              provider: "openai",
              model: "gpt-5",
              api: "openai-responses",
              thinking: "high",
            },
          },
          steps: [
            {
              id: "engineer-1",
              childRunId,
              kind: "implementation",
              status: "completed",
              text: "Done with secret-token-123",
              exitCode: 0,
              truncated: false,
            },
          ],
        }),
      );
      files.create(
        join(root, "runs", runId, `results/${hash("engineer-1")}.json`),
        canonicalJson({
          stepId: "engineer-1",
          result: {
            text: "Full detail secret-token-123",
            output: "Full output secret-token-123",
            truncated: false,
          },
        }),
      );
      files.create(
        join(root, "runs", runId, `transcripts/${childRunId}.json`),
        canonicalJson({
          id: childRunId,
          epoch,
          status: "completed",
          notice: "",
          omitted: { thinking: false, media: false, other: false },
          items: [
            {
              id: "m1",
              role: "assistant",
              text: "Implemented without leaking secret-token-123",
              name: "",
              args: "",
              error: false,
            },
          ],
        }),
      );

      const reader = new WorkflowReader({
        root,
        files,
        secrets: () => ["secret-token-123"],
        assertCurrent: () => {},
      });

      const viewed = reader.view(runId);
      expect(viewed.kind).toBe("workflow");
      if (viewed.kind === "workflow" && viewed.response.type === "run") {
        expect(viewed.response.run.status).toBe("completed");
        expect(viewed.response.run.changedFiles).toEqual([
          "src/a.ts",
          "test/a.test.ts",
        ]);
        expect(viewed.response.run.goal).not.toContain("secret-token-123");
        expect(viewed.response.run.notice).not.toContain("secret-token-123");
        expect(viewed.response.run.steps[0].text).not.toContain(
          "secret-token-123",
        );
      }

      const detail = reader.detail(runId, "engineer-1");
      expect(detail.kind).toBe("file");
      if (detail.kind === "file")
        expect(detail.text).not.toContain("secret-token-123");

      const transcript = reader.transcript(runId, "engineer-1");
      expect(transcript.kind).toBe("workflow-transcript");
      if (transcript.kind === "workflow-transcript")
        expect(transcript.turn?.items[0].text).not.toContain(
          "secret-token-123",
        );

      const agreement = reader.agreement(runId);
      expect(agreement.kind).toBe("file");
      if (agreement.kind === "file") {
        expect(agreement.text).toContain(
          "Extract pure readonly WorkflowReader.",
        );
        expect(agreement.text).not.toContain("secret-token-123");
      }

      const hist = reader.history(null);
      expect(hist.kind).toBe("workflow-history");
      if (hist.kind === "workflow-history") {
        expect(hist.entries.map((e) => e.id)).toContain(runId);
      }
      reader.closeHistory();
    } finally {
      f.cleanup();
    }
  });

  it("projects non-terminal disk runs and early-crash accepted-only runs as unknown with conversation attribution", () => {
    const f = setupDir();
    try {
      const files = new PrivateFiles(f.stateHome, false);
      const root = join(f.stateHome, "workflows-v1");
      const epoch = randomUUID();
      const sessionId = randomUUID();
      const proposalId = randomUUID();
      const crashedId = randomUUID();
      const runningId = randomUUID();
      const proposal = makeProposal(proposalId, epoch, sessionId, f.workspace);

      files.create(
        join(root, "proposals", `${proposalId}.json`),
        canonicalJson(proposal),
      );
      files.create(
        join(root, "runs", crashedId, "accepted.json"),
        canonicalJson({
          epoch,
          request: {
            action: "execute",
            proposalId,
            digest: proposal.digest,
            grant: randomUUID(),
          },
        }),
      );
      files.create(
        join(root, "runs", runningId, "state.json"),
        canonicalJson({
          id: runningId,
          epoch,
          goal: "Still running on disk",
          status: "running",
          phase: "implementing",
          mergedCommit: null,
          humanReviewed: false,
          notice: "",
          steps: [],
        }),
      );

      const accepted = readAcceptedWorkflow(files, root, crashedId);
      expect(accepted?.kind).toBe("delivery");
      expect(accepted?.conversationId).toBe(sessionId);
      expect(accepted?.execution?.version.conversation?.id).toBe(sessionId);

      const reader = new WorkflowReader({
        root,
        files,
        secrets: () => [],
        assertCurrent: () => {},
      });
      const crashedView = reader.view(crashedId);
      expect(crashedView.kind).toBe("workflow");
      if (
        crashedView.kind === "workflow" &&
        crashedView.response.type === "run"
      ) {
        expect(crashedView.response.run.status).toBe("unknown");
        expect(crashedView.response.run.goal).toBe(proposal.plan.goal);
        expect(
          crashedView.response.run.execution?.version.conversation?.id,
        ).toBe(sessionId);
      }

      const runningView = reader.view(runningId);
      if (
        runningView.kind === "workflow" &&
        runningView.response.type === "run"
      ) {
        expect(runningView.response.run.status).toBe("unknown");
      }
      expect(
        files.read(join(root, "runs", crashedId, "state.json")),
      ).toBeUndefined();
    } finally {
      f.cleanup();
    }
  });

  it("GatewayConversations serves workflow cold reads when project owner is stopped", () => {
    const f = setupDir();
    try {
      const c = new ServiceCoordination(f.workspace, f.stateHome);
      AccessMaterial.initialize(c.files, c.directory);
      for (const name of ["registration.json", "host-config.json"] as const)
        c.files.create(c.path(name), "{}");
      const epoch = randomUUID();
      vi.spyOn(ServiceCoordination.prototype, "inspect").mockReturnValue({
        status: "stopped",
        epoch,
      });
      vi.mocked(readHostConfig).mockReturnValue({
        agentDir: f.agentDir,
        tokenSource: "generated",
        tokenFile: null,
      } as ReturnType<typeof readHostConfig>);

      const sessionId = randomUUID();
      const proposalId = randomUUID();
      const runId = randomUUID();
      const proposal = makeProposal(proposalId, epoch, sessionId, c.store.root);
      const wfRoot = join(c.directory, "workflows-v1");
      c.files.create(
        join(wfRoot, "proposals", `${proposalId}.json`),
        canonicalJson(proposal),
      );
      c.files.create(
        join(wfRoot, "runs", runId, "accepted.json"),
        canonicalJson({
          epoch,
          request: {
            action: "execute",
            proposalId,
            digest: proposal.digest,
            grant: randomUUID(),
          },
        }),
      );
      c.files.create(
        join(wfRoot, "runs", runId, "state.json"),
        canonicalJson({
          id: runId,
          epoch,
          goal: proposal.plan.goal,
          stage: "Deliver",
          status: "completed",
          phase: "finished",
          mergedCommit: "2".repeat(40),
          humanReviewed: false,
          notice: "",
          changedFiles: ["src/reader.ts"],
          execution: {
            cwd: c.store.root,
            checkoutRoot: c.store.root,
            version: proposal.model,
            model: null,
          },
          steps: [],
        }),
      );

      const cold = new GatewayConversations(f.stateHome, f.agentDir);
      const project = {
        id: hash(c.store.root),
        path: c.store.root,
        cwd: c.store.root,
        epoch,
      };
      const result = cold.read(project, { kind: "workflow", id: runId });
      expect(result).toBeDefined();
      expect(result?.kind).toBe("workflow");
      if (result?.kind === "workflow" && result.response.type === "run") {
        expect(result.response.run.status).toBe("completed");
        expect(result.response.run.changedFiles).toEqual(["src/reader.ts"]);
      }

      const agr = cold.read(project, { kind: "workflow-agreement", id: runId });
      expect(agr?.kind).toBe("file");
      cold.close();
    } finally {
      f.cleanup();
    }
  });

  it("bounds changedFiles by entry count and UTF-8 bytes, preserves changedFilesTotal, and drops summary in fitRecordBytes before failing settlement", () => {
    const f = setupDir();
    try {
      // 1. Over entry count cap (1025 short paths).
      const manyShort = Array.from(
        { length: 1025 },
        (_, i) => `src/f${String(i).padStart(4, "0")}.ts`,
      );
      const cappedShort = boundChangedFiles(manyShort);
      expect(cappedShort.changedFiles).toHaveLength(
        WORKFLOW_LIMITS.changedFiles,
      );
      expect(cappedShort.changedFilesTotal).toBe(1025);
      expect(cappedShort.changedFiles[0]).toBe("src/f0000.ts");

      // 2. 1024 long valid paths whose raw JSON would exceed RECORD_BYTES (~420KB).
      const segment = "a".repeat(65);
      const manyLong = Array.from(
        { length: 1024 },
        (_, i) =>
          `${segment}/${segment}/${segment}/${segment}/${segment}/${segment}/file-${String(i).padStart(4, "0")}.ts`,
      );
      expect(
        Buffer.byteLength(JSON.stringify(manyLong), "utf8"),
      ).toBeGreaterThan(RECORD_BYTES);
      const cappedLong = boundChangedFiles(manyLong);
      expect(
        Buffer.byteLength(JSON.stringify(cappedLong.changedFiles), "utf8"),
      ).toBeLessThanOrEqual(WORKFLOW_LIMITS.changedFilesBytes);
      expect(cappedLong.changedFilesTotal).toBe(1024);

      const epoch = randomUUID();
      const runId = randomUUID();
      const decoded = decodeWorkflowRun({
        id: runId,
        epoch,
        goal: "Large change summary",
        stage: "Deliver",
        status: "completed",
        phase: "finished",
        mergedCommit: "3".repeat(40),
        humanReviewed: false,
        notice: "",
        steps: [],
        ...cappedLong,
      });
      expect(decoded.changedFiles).toEqual(cappedLong.changedFiles);
      expect(decoded.changedFilesTotal).toBe(1024);

      // 3. fitRecordBytes drops changedFiles (preserving changedFilesTotal) if still over RECORD_BYTES.
      const run: WorkflowRun = {
        ...decoded,
        // Pack enough scope paths to leave little headroom after step clipping.
        scope: Array.from(
          { length: 940 },
          (_, i) =>
            `${"b".repeat(80)}/${"c".repeat(80)}/${"d".repeat(80)}/${"e".repeat(80)}/${"f".repeat(80)}/s-${i}.ts`,
        ),
        changedFiles: cappedLong.changedFiles,
        changedFilesTotal: 1024,
      };
      expect(() => canonicalJson(run, RECORD_BYTES)).toThrow();
      const fit = (
        WorkflowStore.prototype as unknown as {
          fitRecordBytes(r: WorkflowRun, secrets?: readonly string[]): void;
        }
      ).fitRecordBytes;
      fit(run, []);
      expect(run.changedFiles).toEqual([]);
      expect(run.changedFilesTotal).toBe(1024);
      expect(() => canonicalJson(run, RECORD_BYTES)).not.toThrow();

      // 4. Terminal non-completed fitRecordBytes drops oversize scope without throwing;
      //    completed runs never silently drop scope.
      const hugeScope = Array.from(
        { length: 420 },
        (_, i) =>
          `${"x".repeat(250)}/${"y".repeat(250)}/${"z".repeat(250)}/${"w".repeat(240)}${String(i).padStart(4, "0")}.ts`,
      );
      const failedRun: WorkflowRun = {
        ...decoded,
        status: "failed",
        phase: "finished",
        scope: hugeScope,
        changedFiles: [],
        changedFilesTotal: 420,
      };
      expect(() => canonicalJson(failedRun, RECORD_BYTES)).toThrow();
      fit(failedRun, []);
      expect(failedRun.scope).toBeUndefined();
      expect(failedRun.notice).toContain("omitted on terminal non-completed");
      expect(() => canonicalJson(failedRun, RECORD_BYTES)).not.toThrow();

      // 5. Cold-read fallbackChangedFiles honors changedTotal from a bounded report.json.
      const reportRunId = randomUUID();
      const wfRoot = join(f.stateHome, "workflows-v1");
      const files = new PrivateFiles(f.stateHome);
      const runDir = join(wfRoot, "runs", reportRunId);
      files.create(
        join(runDir, "state.json"),
        JSON.stringify({
          id: reportRunId,
          epoch,
          goal: "Pre-Phase-1 settled run",
          stage: "Deliver",
          status: "completed",
          phase: "finished",
          mergedCommit: "4".repeat(40),
          humanReviewed: false,
          notice: "",
          steps: [],
        }),
        RECORD_BYTES,
      );
      files.create(
        join(runDir, "report.json"),
        JSON.stringify({
          runId: reportRunId,
          changed: ["a.ts", "b.ts"],
          changedTotal: 400,
          changedTruncated: true,
        }),
        RECORD_BYTES,
      );
      const reader = new WorkflowReader({
        root: wfRoot,
        files,
        secrets: () => [],
        assertCurrent() {},
      });
      const projected = reader.view(reportRunId);
      if (projected.kind !== "workflow" || projected.response.type !== "run")
        throw Error("projected");
      expect(projected.response.run.changedFiles).toEqual(["a.ts", "b.ts"]);
      expect(projected.response.run.changedFilesTotal).toBe(400);
    } finally {
      f.cleanup();
    }
  });
});
