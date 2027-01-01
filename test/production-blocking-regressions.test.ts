import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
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
import {
  designMessage,
  reviseDesign,
} from "../src/service/contracts/design.ts";
import { buildGoalContract } from "../src/service/contracts/epic.ts";
import {
  DESIGN_MESSAGE_BYTES,
  type WorkbenchCommand,
} from "../src/service/contracts/workbench.ts";
import {
  imageModelForSend,
  workflowContext,
  workflowProposalInput,
} from "../src/service/contracts/workflow.ts";
import { ConversationWorkflow } from "../src/service/conversation-workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { loadPiSdk } from "../src/service/pi-sdk.ts";
import {
  deriveDeliveryRunId,
  PrivateFiles,
} from "../src/service/private-files.ts";
import { createInitialEpicLedgerV2 } from "../src/service/workflows/epic-store.ts";
import {
  buildVerifierPrompt,
  runIndependentVerifier,
} from "../src/service/workflows/independent-verifier.ts";
import {
  buildWaveContext,
  buildWaveProposal,
} from "../src/service/workflows/rolling-wave.ts";
import { Workflows } from "../src/service/workflows.ts";
import {
  engineerProviders,
  IMAGE_REQUEST_TIMEOUT_MS,
  isRetryableImageError,
  sanitizeImageErrorMessage,
} from "../src/worker-providers.ts";
import type { ImageModelSelector } from "../src/worker-public.ts";
import { repository } from "./helpers/delivery-engine.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const IMAGE_MODEL: ImageModelSelector = {
  provider: "codex",
  model: "gpt-image-2.6-sunburst",
  api: "openai-images",
};
const DIRECTIVE = "[cadence-image codex/gpt-image-2.6-sunburst openai-images]";

function makeLongChineseAssetSpec(): string {
  const intro = [
    "# 游戏角色与场景美术资源批量生产规格",
    "",
    "## 全局规范",
    "本次任务使用 working-copy 模式直接在仓库内生成并校验 12 项核心美术资源，每一项都必须严格对应下表中的 assetId、cadenceKey、分辨率与存放路径，不得遗漏末尾条目。",
    "",
    "## 12 项资产明细清单",
  ];
  const items: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const num = String(i).padStart(2, "0");
    items.push(
      `### 第 ${num} 项：assetId="asset-${num}" / cadenceKey="cadence-key-${num}"\n` +
        `- 输出路径：assets/generated/scene-${num}/hero-${num}.png（同时保留缩略图预览 assets/generated/scene-${num}/preview-${num}.png）。\n` +
        `- 构图与光影约束：${"保持统一冷暖对比、清晰轮廓边缘、无多余水印或文字噪点，角色主体居中且留足安全裁切边距，背景材质细腻可复用。".repeat(7)}\n` +
        `- 校验标记：ITEM_${num}_TAIL_MARKER_VERIFIED。`,
    );
  }
  const footer = [
    "",
    "## 非目标",
    "- 不改动既有构建脚本或 CI 配置",
    "- 不自动推送任何 Git 分支",
    "",
    "## 验收标准",
    "- 全部 12 项资产文件按 assetId / cadenceKey 清单完整落地，尤其是第 12 项 asset-12 / cadence-key-12 与标记 ITEM_12_TAIL_MARKER_VERIFIED。",
  ];
  return [...intro, ...items, ...footer].join("\n");
}

function createEndToEndDeliveryFixture() {
  const home = mkdtempSync(join(tmpdir(), "cadence-prod-repro-"));
  tempDirs.push(home);
  const cwd = join(home, "repo");
  const stateHome = join(home, "state");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-b", "main");
  writeFileSync(join(cwd, "README.md"), "# Seed\n");
  git("add", "-A");
  git("commit", "-qm", "seed");

  const coordination = new ServiceCoordination(cwd, stateHome);
  coordination.files.directory(coordination.directory, true);
  const epoch = randomUUID();
  const owner = {
    state: "idle" as "idle" | "quarantined",
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      owner.state = "quarantined";
    },
    trackConversation(p: Promise<unknown>) {
      void p.catch(() => {});
    },
    trackConversationProcess(p: Promise<unknown>) {
      void p.catch(() => {});
    },
    trackCheck(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  };
  const gate = new CheckoutGate(owner as never);
  const preparedImages: (ImageModelSelector | undefined)[] = [];
  const workerRequests: { context: string; prompt: string }[] = [];
  const convId = randomUUID();
  const modelVersion = {
    epoch,
    accessGeneration: 1,
    configRev: 1,
    catalogId: randomUUID(),
    conversation: { id: convId, cwd },
  };
  const selectedModel = {
    sourceSelectionId: randomUUID(),
    provider: "codex",
    model: "gpt-5.4",
    api: "openai-responses" as const,
    thinking: "off" as const,
  };
  const workflows = new Workflows({
    coordination,
    owner: owner as never,
    gate,
    cwd,
    secrets: () => [],
    contexts: {
      capture: () => ({
        cwd,
        checkoutRoot: cwd,
        model: selectedModel,
        version: modelVersion,
      }),
      snapshot: () => ({ version: modelVersion, selected: selectedModel }),
    } as never,
    models: {
      agentDirectory: join(home, "agent"),
      workerSettings: () => fixtureRuntime(),
      assertCurrent() {},
      prepareTracked: (input: {
        imageModel?: ImageModelSelector;
        request: { context: string; prompt: string };
      }) => {
        preparedImages.push(input.imageModel);
        workerRequests.push({
          context: input.request.context,
          prompt: input.request.prompt,
        });
        return {
          result: Promise.resolve({
            status: "failed",
            error: { code: "auth-unavailable" },
          }),
          settled: Promise.resolve(),
        };
      },
    } as never,
    choice: {
      snapshot: () => ({ version: modelVersion, selected: selectedModel }),
    } as never,
  });

  const links = new Set<string>();
  const turns = new Map<string, string[]>();
  const leaves = new Map<string, string>();
  const parents = new Map<string, string | null>();
  const deliveries = new Map<
    string,
    { commandId: string; user: string; source: string; session: string }
  >();
  const controls = new Map<
    string,
    import("../src/service/conversations.ts").ConversationControl
  >();
  const live = new Set<string>();

  const conversations = {
    controlBound: (id: string) => links.has(id),
    controlKey: (id: string) => (links.has(id) ? "bound" : "absent"),
    bindControl: (id: string) => links.add(id),
    hasCommand: (id: string, turn: string) =>
      turns.get(id)?.includes(turn) ?? false,
    attempted: () => false,
    receipt: () => undefined,
    send(
      input: { commandId: string; conversationId: string; head: string | null },
      control:
        | import("../src/service/conversations.ts").ConversationControl
        | undefined,
    ) {
      turns.set(input.conversationId, [
        ...(turns.get(input.conversationId) ?? []),
        input.commandId,
      ]);
      const user = input.commandId.slice(0, 8);
      parents.set(user, input.head);
      leaves.set(input.conversationId, user);
      deliveries.set(input.commandId, {
        commandId: input.commandId,
        user,
        session: input.conversationId,
        source: randomUUID(),
      });
      control?.accept();
      if (control) {
        controls.set(input.commandId, control);
        live.add(input.commandId);
      }
      return { kind: "accepted", commandId: input.commandId };
    },
    latestRun: (id: string) => {
      const commandId = turns.get(id)?.at(-1);
      return commandId ? { commandId, settled: !live.has(commandId) } : null;
    },
  };

  const cw = new ConversationWorkflow({
    coordination: {
      directory: coordination.directory,
      files: new PrivateFiles(coordination.files.namespace),
    },
    owner,
    choice: { snapshot: () => ({ version: modelVersion, selected: null }) },
    contexts: {
      snapshot: () => ({ version: modelVersion, selected: selectedModel }),
    },
    conversations: {
      ...conversations,
      records: {
        assertSupported() {},
        controlBound: conversations.controlBound,
        controlKey: conversations.controlKey,
        hasCommand: conversations.hasCommand,
        latestRun: conversations.latestRun,
        branchContains: (_id: string, leaf: string | null, entry: string) => {
          let cur = leaf;
          while (cur) {
            if (cur === entry) return true;
            cur = parents.get(cur) ?? null;
          }
          return false;
        },
        liveFor: (id: string) => {
          const commandId = turns.get(id)?.at(-1);
          return commandId && live.has(commandId) ? { commandId } : undefined;
        },
      },
    },
    workflows,
    cwd,
    files: {
      read: () => ({ kind: "file", path: "", text: "", limited: false }),
      dependencyEntry: () => null,
    },
    secrets: () => [],
  } as unknown as ConstructorParameters<typeof ConversationWorkflow>[0]);
  workflows.setOnAdmitted((event) => cw.linkAdmittedRun(event));
  workflows.setOnSettled((event) =>
    cw.releaseDeliveryLane(event.conversationId, event.runId),
  );

  const caller = {
    attachmentId: randomUUID(),
    authority: "browser" as const,
    accessGeneration: 1,
  };
  const send = (
    intent: Extract<WorkbenchCommand, { kind: "cadence-send" }>["intent"],
    text: string,
  ) => {
    const commandId = randomUUID();
    cw.send({
      kind: "cadence-send",
      commandId,
      conversationId: convId,
      head: leaves.get(convId) ?? null,
      text,
      model: modelVersion,
      revision: cw.records.state(convId).revision,
      intent,
    });
    return commandId;
  };
  const tool = async (turn: string, name: string, args: unknown) => {
    const value = (await controls
      .get(turn)!
      .onTool(name, args, new AbortController().signal, () =>
        deliveries.get(turn),
      )) as Record<string, unknown>;
    if (name === "cadence_design" && typeof value.designId === "string") {
      const entry = randomUUID().slice(0, 8);
      parents.set(entry, leaves.get(convId) ?? null);
      leaves.set(convId, entry);
    }
    return value;
  };
  const settle = async (turn: string) => {
    await controls.get(turn)?.settle();
    live.delete(turn);
  };
  const editDesign = (
    answers: { question: string; option: string }[],
    revokeImageGrant?: boolean,
  ) => {
    const cur = cw.records.state(convId);
    return cw.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId: convId,
        revision: cur.revision,
        designId: cur.design!.id,
        answers,
        head: leaves.get(convId) ?? null,
        ...(revokeImageGrant !== undefined ? { revokeImageGrant } : {}),
      },
      caller,
    );
  };

  return {
    cwd,
    convId,
    cw,
    workflows,
    preparedImages,
    workerRequests,
    send,
    tool,
    settle,
    editDesign,
  };
}

describe("Production blocking issues (2.5.18) minimal regressions", () => {
  it("Issue 2: imageModelForSend accepts leading whitespace, tabs, blank lines and BOM on the effective first line, while rejecting body lines and malformed directives", () => {
    for (const valid of [
      `   ${DIRECTIVE}\n生成 12 项资产`,
      `\t${DIRECTIVE}\n生成 12 项资产`,
      `\n\n  ${DIRECTIVE}\r\n生成 12 项资产`,
      `\uFEFF  \n\t${DIRECTIVE}   \n生成 12 项资产`,
      `/cadence   ${DIRECTIVE}\n生成 12 项资产`,
      `/cadence\n  ${DIRECTIVE}\n生成 12 项资产`,
      `  /cadence\r\n\t${DIRECTIVE} \r\n生成 12 项资产`,
      `   ${DIRECTIVE}   `,
    ]) {
      expect(imageModelForSend(valid), JSON.stringify(valid)).toEqual(
        IMAGE_MODEL,
      );
    }

    for (const nonDirective of [
      `正文第一行\n${DIRECTIVE}`,
      `/cadence 说明文档\n${DIRECTIVE}`,
      `> ${DIRECTIVE}`,
      `\`${DIRECTIVE}\``,
      "[CADENCE-IMAGE codex/gpt-image-2.6-sunburst openai-images]",
    ]) {
      expect(
        imageModelForSend(nonDirective),
        JSON.stringify(nonDirective),
      ).toBeUndefined();
    }

    for (const malformed of [
      `   ${DIRECTIVE} extra`,
      `\n\t[cadence-image codex/only-two]`,
      `\uFEFF [cadence-image]`,
      `/cadence\n   [cadence-image p/m api extra]\nDraw`,
    ]) {
      expect(
        imageModelForSend(malformed),
        JSON.stringify(malformed),
      ).toBeNull();
    }
  });

  it("Issue 1a: image grant survives cadence_design({ next: 'deliver' }) -> submit -> cadence_deliver and reaches Engineer provider catalog", async () => {
    const f = createEndToEndDeliveryFixture();
    try {
      const longSpec = makeLongChineseAssetSpec();
      // 1. User Send with leading whitespace + [cadence-image ...]
      const turn1 = f.send(
        "enter",
        `/cadence\n   ${DIRECTIVE}\n请使用 working-copy 执行 12 项资产任务`,
      );
      const published = await f.tool(turn1, "cadence_design", {
        next: "deliver",
        questions: [designQuestionsFixture[0]],
      });
      expect(published.designId).toBeTruthy();
      await f.settle(turn1);

      // Design draft carries image authorization and exposes it in designMessage.
      const draftAfterPublish = f.cw.records.state(f.convId).design!;
      expect(draftAfterPublish.next).toBe("deliver");
      expect(draftAfterPublish.imageGrant?.imageModel).toEqual(IMAGE_MODEL);
      f.editDesign([{ question: "surface", option: "everywhere" }]);
      const draftEdited = f.cw.records.state(f.convId).design!;
      const submittedMsg = designMessage(
        reviseDesign(draftEdited, draftEdited.answers, true),
        DESIGN_MESSAGE_BYTES,
      );
      expect(submittedMsg).toContain(
        "codex/gpt-image-2.6-sunburst (openai-images)",
      );

      // 2. User submits DesignCard -> Coordinator calls cadence_deliver
      const turn2 = f.send("design", submittedMsg);
      const started = await f.tool(turn2, "cadence_deliver", {
        goal: "使用 working-copy 生成 12 项美术资源",
        spec: longSpec,
        delivery: "working-copy",
        checks: ['node -e "process.exit(0)"'],
      });
      expect(started.runId).toBe(deriveDeliveryRunId(turn2));
      await f.workflows.join(String(started.runId));
      await f.settle(turn2);

      // Proposal sealed plan.imageModel AND Runner passed it to models.prepareTracked!
      const sealed = f.workflows.proposal(String(started.runId));
      expect(sealed.plan.imageModel).toEqual(IMAGE_MODEL);
      expect(f.preparedImages[0]).toEqual(IMAGE_MODEL);

      // Verify Pi ModelRuntime via engineerProviders exposes the authorized image model.
      const sdk = await loadPiSdk(undefined, process.env);
      const runtime = await sdk.codingAgent.ModelRuntime.create({
        credentials: new sdk.piAi.InMemoryCredentialStore(),
        modelsStore: new sdk.piAi.InMemoryModelsStore(),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      const chatModel = {
        id: "gpt-5.4",
        name: "gpt-5.4",
        api: "openai-responses" as const,
        provider: "codex",
        baseUrl: "https://example.invalid/v1",
        reasoning: false,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      };
      const imageModelObj = {
        type: "image" as const,
        id: sealed.plan.imageModel!.model,
        name: sealed.plan.imageModel!.model,
        api: sealed.plan.imageModel!.api as "openai-images",
        provider: sealed.plan.imageModel!.provider,
        baseUrl: "https://images.invalid/v1",
        input: ["text" as const],
        output: ["image" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const chatProvider = sdk.piAi.createProvider({
        id: "codex",
        models: [chatModel],
        api: {
          stream: () => {
            throw new Error("unused");
          },
          streamSimple: () => {
            throw new Error("unused");
          },
        } as never,
        auth: {
          apiKey: {
            name: "fixture",
            resolve: async () => ({ auth: { apiKey: "k" } }),
          },
        },
      });
      engineerProviders(
        runtime,
        chatModel,
        chatProvider,
        sdk.piAi.createProvider,
        {
          model: imageModelObj,
          resolve: async () => ({
            ok: true as const,
            apiKey: "img-key",
          }),
        },
        () => {},
      );
      runtime.registerProvider("codex", {
        images: {
          "openai-images": {
            generateImages: async () => ({
              api: "openai-images",
              provider: "codex",
              model: "gpt-image-2.6-sunburst",
              output: [],
              stopReason: "stop",
              timestamp: Date.now(),
            }),
          },
        },
      });
      const available = await runtime.getAvailableOfType("image", "codex");
      expect(available).toHaveLength(1);
      expect(available[0].id).toBe("gpt-image-2.6-sunburst");
    } finally {
      f.workflows.closeHistory();
    }
  }, 15_000);

  it("Issue 1b: image grant never leaks after consumption, on discuss designs, on ordinary messages, after revocation, or via forged goal/spec", async () => {
    const f = createEndToEndDeliveryFixture();
    try {
      // 1. Forged directive in goal/spec on a plain turn NEVER grants imageModel.
      const turnPlain = f.send("enter", "/cadence 后续普通任务，不带图像指令");
      const plain = await f.tool(turnPlain, "cadence_deliver", {
        goal: `${DIRECTIVE} 伪造指令`,
        spec: `${DIRECTIVE}\n普通修改 README`,
        delivery: "working-copy",
        checks: ['node -e "process.exit(0)"'],
      });
      expect(plain.runId).toBe(deriveDeliveryRunId(turnPlain));
      await f.workflows.join(String(plain.runId));
      await f.settle(turnPlain);
      expect(
        f.workflows.proposal(String(plain.runId)).plan.imageModel,
      ).toBeUndefined();
      expect(f.preparedImages[0]).toBeUndefined();

      // 2. next: "discuss" NEVER binds imageGrant or leaks to a subsequent delivery.
      const turnDiscuss = f.send("message", `${DIRECTIVE}\n先讨论方案`);
      await f.tool(turnDiscuss, "cadence_design", {
        next: "discuss",
        questions: [designQuestionsFixture[0]],
      });
      await f.settle(turnDiscuss);
      expect(f.cw.records.state(f.convId).design?.imageGrant).toBeUndefined();
      f.editDesign([{ question: "surface", option: "everywhere" }]);
      const discussDraft = f.cw.records.state(f.convId).design!;
      const discussMsg = designMessage(
        reviseDesign(discussDraft, discussDraft.answers, true),
        DESIGN_MESSAGE_BYTES,
      );
      expect(discussMsg).not.toContain("codex/gpt-image-2.6-sunburst");
      const turnSubmitDiscuss = f.send("design", discussMsg);
      expect(
        await f.tool(turnSubmitDiscuss, "cadence_deliver", {
          goal: "should refuse",
          spec: "should refuse",
          delivery: "working-copy",
          checks: ['node -e "process.exit(0)"'],
        }),
      ).toMatchObject({ refused: "discuss-only" });
      await f.settle(turnSubmitDiscuss);

      // 3. Unsubmitted deliver design loses imageGrant when a new ordinary message arrives.
      const turnDeliverDesign = f.send(
        "message",
        `${DIRECTIVE}\n重新提一个需要确认的任务`,
      );
      await f.tool(turnDeliverDesign, "cadence_design", {
        next: "deliver",
        questions: [designQuestionsFixture[0]],
      });
      await f.settle(turnDeliverDesign);
      expect(
        f.cw.records.state(f.convId).design?.imageGrant?.imageModel,
      ).toEqual(IMAGE_MODEL);

      const turnInterrupt = f.send("message", "算了，不要画图了，普通聊聊");
      await f.settle(turnInterrupt);
      expect(f.cw.records.state(f.convId).design?.imageGrant).toBeUndefined();

      f.editDesign([{ question: "surface", option: "everywhere" }]);
      const expiredDraft = f.cw.records.state(f.convId).design!;
      const expiredMsg = designMessage(
        reviseDesign(expiredDraft, expiredDraft.answers, true),
        DESIGN_MESSAGE_BYTES,
      );
      expect(expiredMsg).not.toContain("codex/gpt-image-2.6-sunburst");
      const turnAfterExpired = f.send("design", expiredMsg);
      const afterExpired = await f.tool(turnAfterExpired, "cadence_deliver", {
        goal: "确认后但无图像授权",
        spec: "普通改动",
        delivery: "working-copy",
        checks: ['node -e "process.exit(0)"'],
      });
      await f.workflows.join(String(afterExpired.runId));
      await f.settle(turnAfterExpired);
      expect(
        f.workflows.proposal(String(afterExpired.runId)).plan.imageModel,
      ).toBeUndefined();
      expect(f.preparedImages[1]).toBeUndefined();
    } finally {
      f.workflows.closeHistory();
    }
  }, 15_000);

  it("Issue 3a: 14 KiB Chinese spec with 12 items reaches single-wave Engineer, buildWaveContext, buildWaveRoutePrompt, and Independent Verifier intact", async () => {
    const longSpec = makeLongChineseAssetSpec();
    const specBytes = Buffer.byteLength(longSpec, "utf8");
    expect(specBytes).toBeGreaterThan(12000);
    expect(specBytes).toBeLessThan(32768);

    // 1. workflowProposalInput / workflowContext preserve tail items (no silent 4096 clip)
    const built = workflowProposalInput({
      goal: "批量生产 12 项游戏美术资源",
      spec: longSpec,
      delivery: "working-copy",
      checks: ['node -e "process.exit(0)"'],
    });
    expect("goal" in built).toBe(true);
    if (!("goal" in built)) throw new Error("expected full plan");
    expect(built.contract?.spec).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(built.contract?.spec).toContain("cadence-key-12");
    expect(built.design).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(workflowContext(built)).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(workflowContext(built)).toContain("cadence-key-12");

    // 2. buildWaveContext preserves tail items
    const baseCommit = "a".repeat(40);
    const ledger = createInitialEpicLedgerV2({
      runId: randomUUID(),
      contract: built.contract!,
      agreementDigest: "b".repeat(64),
      targetBranch: "working-copy",
      baseCommit,
      orchestrationMode: "single-wave",
      activeExecutionId: randomUUID(),
    });
    const waveCtx = buildWaveContext(ledger, 0, baseCommit, built.contract!);
    expect(waveCtx).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(waveCtx).toContain("cadence-key-12");

    const waveProposal = buildWaveProposal(
      {
        id: randomUUID(),
        epoch: randomUUID(),
        digest: "c".repeat(64),
        observation: "d".repeat(64),
        model: {
          epoch: randomUUID(),
          accessGeneration: 1,
          configRev: 1,
          catalogId: randomUUID(),
        },
        plan: built,
        cwd: "/repo",
      },
      ledger,
      0,
      baseCommit,
      built.contract!,
    );
    expect(waveProposal.plan.design).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(workflowContext(waveProposal.plan)).toContain(
      "ITEM_12_TAIL_MARKER_VERIFIED",
    );

    // 3. buildWaveRoutePrompt preserves tail items
    const routePrompt = buildWaveRoutePrompt({
      plan: built,
      reserved: [],
      head: baseCommit,
      branch: "refs/heads/main",
      contract: built.contract!,
      epic: ledger,
    });
    expect(routePrompt).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(routePrompt).toContain("cadence-key-12");

    // 4. buildVerifierPrompt preserves tail items even alongside large diff + checkLogs
    const verifierPrompt = buildVerifierPrompt({
      waveIndex: 0,
      attempt: 1,
      contract: built.contract!,
      activeMilestoneIds: [built.contract!.milestones[0].id],
      totalWaves: 1,
      goal: built.goal,
      tasks: [],
      diffStat: "12 files changed",
      diffBody: `+asset-12\n${"x".repeat(12000)}`,
      checkLogs: `PASS\n${"y".repeat(7000)}`,
      checkedCommands: ["check-1"],
    });
    expect(Buffer.byteLength(verifierPrompt, "utf8")).toBeLessThanOrEqual(
      32768,
    );
    expect(verifierPrompt).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
    expect(verifierPrompt).toContain("cadence-key-12");

    // 5. Single-wave Engineer launch receives full 14 KiB spec (context + prompt)
    const f = createEndToEndDeliveryFixture();
    try {
      const turn = f.send("enter", "/cadence 执行 12 项资产清单");
      const started = await f.tool(turn, "cadence_deliver", {
        goal: "批量生产 12 项游戏美术资源",
        spec: longSpec,
        delivery: "working-copy",
        checks: ['node -e "process.exit(0)"'],
      });
      await f.workflows.join(String(started.runId));
      await f.settle(turn);
      expect(f.workerRequests.length).toBeGreaterThanOrEqual(1);
      const combined = `${f.workerRequests[0].context}\n${f.workerRequests[0].prompt}`;
      expect(combined).toContain("ITEM_12_TAIL_MARKER_VERIFIED");
      expect(combined).toContain("cadence-key-12");
    } finally {
      f.workflows.closeHistory();
    }
  }, 15_000);

  it("Issue 3b: near-32 KiB Chinese spec provides explicit truncation notice and readable fullSpecPath to Independent Verifier without silent loss", async () => {
    const longSpec = makeLongChineseAssetSpec();
    const repo = repository("main");
    tempDirs.push(repo.home);
    const d = repo.delivery("验证接近 32 KiB 上限的中文规格");
    await d.create();
    const contract31k = buildGoalContract({
      goal: "验证接近 32 KiB 上限的中文规格",
      spec:
        `${longSpec}\n\n` +
        "补充全局约束说明：".repeat(520) +
        "\n- 末尾极限校验项：FINAL_32K_TAIL_MARKER",
      delivery: "local-merge",
      targetBranch: "refs/heads/main",
      strict: true,
      stripMilestones: true,
    });
    expect(Buffer.byteLength(contract31k.spec, "utf8")).toBeGreaterThan(28000);
    expect(Buffer.byteLength(contract31k.spec, "utf8")).toBeLessThanOrEqual(
      32768,
    );
    d.proposal.plan.contract = contract31k;
    d.live.activeAgreement = {
      revision: 1,
      agreementDigest: d.proposal.digest,
      contractDigest: contract31k.contractDigest,
      proposal: d.proposal,
      contract: contract31k,
    };
    const seenVerifierPrompts: string[] = [];
    d.engine.runner.worker = async (
      _live,
      _cwd,
      id,
      prompt,
      _readonly,
      _version,
      _roots,
      kind,
    ) => {
      seenVerifierPrompts.push(prompt);
      const step = d.engine.runner.step(d.live, id, kind, randomUUID());
      const verdictJson = JSON.stringify({
        verdict: "approved",
        summary: "all verified",
        findings: [],
      });
      const res = {
        outcome: "completed" as const,
        closed: true,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        text: verdictJson,
        output: "",
        truncated: false,
      };
      d.engine.runner.finishStep(d.live, step, res);
      return { result: res, step, report: null };
    };
    await runIndependentVerifier({
      store: d.engine.store,
      runner: d.engine.runner,
      live: d.live,
      cwd: d.cwd,
      proposal: d.proposal,
      attempt: 1,
    });
    expect(seenVerifierPrompts).toHaveLength(1);
    const vp = seenVerifierPrompts[0];
    expect(Buffer.byteLength(vp, "utf8")).toBeLessThanOrEqual(32768);
    if (!vp.includes("FINAL_32K_TAIL_MARKER")) {
      expect(vp).toMatch(/truncated/iu);
      const pathMatch = /at:\s*([^\n\]"]+)/u.exec(vp);
      expect(pathMatch?.[1]).toBeTruthy();
      expect(readFileSync(pathMatch![1].trim(), "utf8")).toContain(
        "FINAL_32K_TAIL_MARKER",
      );
    }
  }, 15_000);

  it("Review 1: buildWaveProposal never overflows 32 KiB workflowContext under extreme decisions/assumptions/outcomes + large waveAcceptance, and preserves fullSpecPath on tight wave budgets", () => {
    const baseCommit = "a".repeat(40);
    const waveMilestoneAcceptance =
      "Complete wave 0 deliverables with full regression coverage. ".repeat(32);
    const largeSpec = makeLongChineseAssetSpec();

    // Case A: ~30.1 KiB valid plan (16 KiB decisions + 12 KiB assumptions + 2 KiB goal, short acceptance)
    // combined with a ~2 KiB wave milestone acceptance (previously threw ContractError("oversize")
    // because Math.max(1024, WORKFLOW_LIMITS.context - overhead) forced designBudget=1024).
    const edgePlan = workflowProposalInput({
      goal: `Edge goal ${"g".repeat(1900)}`,
      design: "Short initial design summary.",
      decisions: `D:${"d".repeat(16000)}`,
      assumptions: `A:${"a".repeat(12000)}`,
      acceptance: "Short initial acceptance.",
      delivery: "local-merge",
      checks: [{ name: "ok", command: 'node -e "process.exit(0)"' }],
    });
    if (!("goal" in edgePlan)) throw new Error("expected full plan");
    expect(
      Buffer.byteLength(workflowContext(edgePlan), "utf8"),
    ).toBeGreaterThan(30000);
    expect(
      Buffer.byteLength(workflowContext(edgePlan), "utf8"),
    ).toBeLessThanOrEqual(32768);

    const edgeContract = buildGoalContract({
      goal: edgePlan.goal,
      spec: largeSpec,
      delivery: "local-merge",
      targetBranch: "refs/heads/main",
      milestones: [
        {
          id: "m1",
          title: "Wave 0 heavy milestone",
          acceptance: waveMilestoneAcceptance,
        },
        {
          id: "m2",
          title: "Wave 1 follow-up",
          acceptance: "Finish remaining integration.",
        },
      ],
      strict: false,
      stripMilestones: false,
    });
    edgePlan.contract = edgeContract;

    const edgeLedger = createInitialEpicLedgerV2({
      runId: randomUUID(),
      contract: edgeContract,
      agreementDigest: "b".repeat(64),
      targetBranch: "refs/heads/main",
      baseCommit,
      orchestrationMode: "rolling-epic",
      activeExecutionId: randomUUID(),
    });
    const fakeFullSpecPath =
      "/var/tmp/cadence-tmp-v1/run-12345678/cadence-contract-spec-abcdef123456.md";
    const baseProposal = {
      id: randomUUID(),
      epoch: randomUUID(),
      digest: "c".repeat(64),
      observation: "d".repeat(64),
      model: {
        epoch: randomUUID(),
        accessGeneration: 1,
        configRev: 1,
        catalogId: randomUUID(),
      },
      plan: edgePlan,
      cwd: "/repo",
    };

    const originalDecisions = edgePlan.decisions;
    const originalAssumptions = edgePlan.assumptions;
    const originalAcceptance = edgePlan.acceptance;

    const waveProposal = buildWaveProposal(
      baseProposal,
      edgeLedger,
      0,
      baseCommit,
      edgeContract,
      undefined,
      { fullSpecPath: fakeFullSpecPath },
    );
    const ctxText = workflowContext(waveProposal.plan);
    expect(Buffer.byteLength(ctxText, "utf8")).toBeLessThanOrEqual(32768);
    expect(
      Buffer.byteLength(waveProposal.plan.design, "utf8"),
    ).toBeGreaterThanOrEqual(1500);
    expect(waveProposal.plan.design).toContain(fakeFullSpecPath);
    expect(waveProposal.plan.decisions).toContain(
      "[Decisions truncated in wave view",
    );
    // Original immutable proposal must never be mutated.
    expect(edgePlan.decisions).toBe(originalDecisions);
    expect(edgePlan.assumptions).toBe(originalAssumptions);
    expect(edgePlan.acceptance).toBe(originalAcceptance);

    // Case A2: Legacy multi-milestone wave combining two 2 KiB milestones (~4 KiB waveAcceptance)
    // onto the same ~30.1 KiB valid plan still stays within 32 KiB.
    const multiMilestoneContract = buildGoalContract({
      goal: edgePlan.goal,
      spec: largeSpec,
      delivery: "local-merge",
      targetBranch: "refs/heads/main",
      milestones: [
        {
          id: "m1",
          title: "Wave 0 milestone A",
          acceptance: waveMilestoneAcceptance,
        },
        {
          id: "m2",
          title: "Wave 0 milestone B",
          acceptance: waveMilestoneAcceptance,
        },
      ],
      strict: false,
      stripMilestones: false,
    });
    const multiMilestoneWave = buildWaveProposal(
      {
        ...baseProposal,
        plan: { ...edgePlan, contract: multiMilestoneContract },
      },
      {
        schema: "cadence-epic/1",
        epicId: randomUUID(),
        runId: randomUUID(),
        contract: multiMilestoneContract,
        contractDigest: multiMilestoneContract.contractDigest,
        targetBranch: "refs/heads/main",
        status: "active",
        currentWave: 0,
        waves: [
          {
            index: 0,
            milestoneIds: ["m1", "m2"],
            status: "planning",
            baseCommit,
            checkpointCommit: null,
            checkpointRef: null,
            tasks: [],
            retries: 0,
          },
        ],
        activeBreaker: null,
        updatedAt: Date.now(),
      },
      0,
      baseCommit,
      multiMilestoneContract,
      undefined,
      { fullSpecPath: fakeFullSpecPath },
    );
    expect(
      Buffer.byteLength(workflowContext(multiMilestoneWave.plan), "utf8"),
    ).toBeLessThanOrEqual(32768);
    expect(multiMilestoneWave.plan.design).toContain(fakeFullSpecPath);

    // Case B: Sealed imageModel + near-32 KiB plan + 2 KiB waveAcceptance keeps imagePermission intact.
    const imagePlan = {
      ...edgePlan,
      assumptions: `A:${"a".repeat(11500)}`,
      agreementVersion: 1 as const,
      imageModel: IMAGE_MODEL,
    };
    expect(
      Buffer.byteLength(workflowContext(imagePlan), "utf8"),
    ).toBeLessThanOrEqual(32768);
    const imageWave = buildWaveProposal(
      { ...baseProposal, plan: imagePlan },
      edgeLedger,
      0,
      baseCommit,
      edgeContract,
      undefined,
      { fullSpecPath: fakeFullSpecPath },
    );
    const imageCtx = workflowContext(imageWave.plan);
    expect(Buffer.byteLength(imageCtx, "utf8")).toBeLessThanOrEqual(32768);
    expect(imageCtx).toContain(DIRECTIVE);

    // Case C: Zero decisions/assumptions, fixed goal + outcomes consume ~32.4 KiB, plus 4 KiB waveAcceptance.
    const outcomes = Array.from({ length: 12 }, (_, i) => ({
      result: `Outcome ${i + 1}: ${"r".repeat(1900)}`,
      conditions: [`Condition ${i + 1}: ${"c".repeat(600)}`],
    }));
    const tightPlan = workflowProposalInput({
      goal: `Tight goal ${"g".repeat(1800)}`,
      design: "d",
      decisions: "",
      assumptions: "",
      acceptance: "a",
      outcomes,
      delivery: "local-merge",
      checks: [{ name: "ok", command: 'node -e "process.exit(0)"' }],
    });
    if (!("goal" in tightPlan)) throw new Error("expected full plan");
    expect(
      Buffer.byteLength(workflowContext(tightPlan), "utf8"),
    ).toBeGreaterThan(32000);
    tightPlan.contract = edgeContract;
    const tightWave = buildWaveProposal(
      { ...baseProposal, plan: tightPlan },
      edgeLedger,
      0,
      baseCommit,
      edgeContract,
    );
    const tightCtx = workflowContext(tightWave.plan);
    expect(Buffer.byteLength(tightCtx, "utf8")).toBeLessThanOrEqual(32768);
    expect(tightWave.plan.design.length).toBeGreaterThan(0);
    expect(tightWave.plan.acceptance.length).toBeGreaterThan(0);

    // Case D: buildWaveContext preserves fullSpecPath even when maxBytes barely exceeds omitted notice
    // or when specBudget falls between 128 and noticeBytes + 32.
    const longPath =
      "C:\\Users\\developer\\AppData\\Local\\cadence-assistant-v1\\project-hash\\cadence-tmp-v1\\workspace-12345678\\cadence-contract-spec-abcdef123456.md";
    for (const budget of [350, 600, 1200, 2048]) {
      const ctx = buildWaveContext(
        edgeLedger,
        0,
        baseCommit,
        edgeContract,
        undefined,
        { maxBytes: budget, fullSpecPath: longPath },
      );
      expect(Buffer.byteLength(ctx, "utf8")).toBeLessThanOrEqual(budget);
      expect(ctx).toContain(longPath);
    }
  });

  it("Image worker-providers: extends default timeout to 10m, retries transient 429/503 within one ticket, and preserves sanitized provider errors", async () => {
    expect(IMAGE_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(600_000);
    expect(
      isRetryableImageError("OpenAI Images API returned 429: rate limit", 500),
    ).toBe(true);
    expect(
      isRetryableImageError("OpenAI Images API returned 503: overloaded", 1200),
    ).toBe(true);
    expect(
      isRetryableImageError(
        "OpenAI Images API returned 400: content policy",
        500,
      ),
    ).toBe(false);
    expect(isRetryableImageError("fetch failed", 2000)).toBe(true);
    expect(isRetryableImageError("fetch failed", 60000)).toBe(false);
    expect(
      sanitizeImageErrorMessage(
        "OpenAI Images API returned 400: secret-key-999 https://gateway.invalid/img?sig=topsecret#frag",
        ["secret-key-999"],
      ),
    ).not.toMatch(/secret-key-999|topsecret|frag/);

    const sdk = await loadPiSdk(undefined, process.env);
    const makeRuntime = async (
      handler: (
        attempt: number,
        opts: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>,
    ) => {
      const runtime = await sdk.codingAgent.ModelRuntime.create({
        credentials: new sdk.piAi.InMemoryCredentialStore(),
        modelsStore: new sdk.piAi.InMemoryModelsStore(),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      const chatModel = {
        id: "gpt-5.4",
        name: "gpt-5.4",
        api: "openai-responses" as const,
        provider: "codex",
        baseUrl: "https://example.invalid/v1",
        reasoning: false,
        input: ["text" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      };
      const imageModelObj = {
        type: "image" as const,
        id: "gpt-image-2.6-sunburst",
        name: "gpt-image-2.6-sunburst",
        api: "openai-images" as const,
        provider: "codex",
        baseUrl: "https://images.invalid/v1",
        input: ["text" as const],
        output: ["image" as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const chatProvider = sdk.piAi.createProvider({
        id: "codex",
        models: [chatModel],
        api: {
          stream: () => {
            throw new Error("unused");
          },
          streamSimple: () => {
            throw new Error("unused");
          },
        } as never,
        auth: {
          apiKey: {
            name: "fixture",
            resolve: async () => ({ auth: { apiKey: "chat-key" } }),
          },
        },
      });
      let authResolves = 0;
      const providers = engineerProviders(
        runtime,
        chatModel,
        chatProvider,
        sdk.piAi.createProvider,
        {
          model: imageModelObj,
          resolve: async () => {
            authResolves++;
            return { ok: true as const, apiKey: "img-secret-xyz" };
          },
        },
        () => {},
        { secrets: () => ["img-secret-xyz"], retryBackoffMs: [1, 1] },
      );
      let attempts = 0;
      const seenOptions: Record<string, unknown>[] = [];
      runtime.registerProvider("codex", {
        images: {
          "openai-images": {
            generateImages: async (_model, _ctx, opts) => {
              attempts++;
              seenOptions.push((opts ?? {}) as Record<string, unknown>);
              return (await handler(
                attempts,
                (opts ?? {}) as Record<string, unknown>,
              )) as never;
            },
          },
        },
      });
      const protectedTool = providers.protect(
        {
          name: "generate_once_test",
          label: "test",
          description: "test",
          parameters: {} as never,
          execute: async () => {
            const res = await runtime.generateImages(
              imageModelObj,
              { input: [{ type: "text", text: "draw" }] },
              { maxRetries: 0 },
            );
            return { content: [], details: res };
          },
        },
        () => "ticket-1",
      );
      return {
        run: () =>
          protectedTool.execute(
            "call-1",
            {} as never,
            undefined,
            undefined,
            {} as never,
          ),
        getStats: () => ({ attempts, authResolves, seenOptions }),
      };
    };

    // Case 1: Transient 429 then 503 then success on attempt 3 (reuses single auth ticket)
    const transient = await makeRuntime(async (attempt) => {
      if (attempt === 1)
        return {
          api: "openai-images",
          provider: "codex",
          model: "gpt-image-2.6-sunburst",
          output: [],
          stopReason: "error",
          errorMessage: "OpenAI Images API returned 429: rate limit exceeded",
          timestamp: Date.now(),
        };
      if (attempt === 2)
        return {
          api: "openai-images",
          provider: "codex",
          model: "gpt-image-2.6-sunburst",
          output: [],
          stopReason: "error",
          errorMessage: "OpenAI Images API returned 503: service unavailable",
          timestamp: Date.now(),
        };
      return {
        api: "openai-images",
        provider: "codex",
        model: "gpt-image-2.6-sunburst",
        output: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
        stopReason: "stop",
        timestamp: Date.now(),
      };
    });
    const transientOut = (await transient.run()).details as {
      stopReason: string;
      output: unknown[];
    };
    expect(transientOut.stopReason).toBe("stop");
    expect(transientOut.output).toHaveLength(1);
    expect(transient.getStats().attempts).toBe(3);
    expect(transient.getStats().authResolves).toBe(1);
    for (const opts of transient.getStats().seenOptions) {
      expect(opts.apiKey).toBe("img-secret-xyz");
      expect(opts.maxRetries).toBe(0);
      expect(opts.timeoutMs).toBe(IMAGE_REQUEST_TIMEOUT_MS);
    }

    // Case 2: Non-retryable 400 does NOT retry and preserves sanitized HTTP error detail
    const nonRetry = await makeRuntime(async () => ({
      api: "openai-images",
      provider: "codex",
      model: "gpt-image-2.6-sunburst",
      output: [],
      stopReason: "error",
      errorMessage:
        "OpenAI Images API returned 400: safety rejected img-secret-xyz https://gw.invalid/p?sig=secret",
      timestamp: Date.now(),
    }));
    const nonRetryOut = (await nonRetry.run()).details as {
      stopReason: string;
      errorMessage: string;
    };
    expect(nonRetryOut.stopReason).toBe("error");
    expect(nonRetry.getStats().attempts).toBe(1);
    expect(nonRetryOut.errorMessage).toContain("auxiliary-model-unavailable:");
    expect(nonRetryOut.errorMessage).toContain(
      "OpenAI Images API returned 400",
    );
    expect(nonRetryOut.errorMessage).not.toMatch(/img-secret-xyz|sig=secret/);
  }, 15_000);
});
