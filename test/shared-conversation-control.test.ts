import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeId } from "../src/service/contracts/core.ts";
import {
  decodeDesign,
  designMessage,
  newDesign,
  reviseDesign,
} from "../src/service/contracts/design.ts";
import type { ChoiceVersion } from "../src/service/contracts/models.ts";
import {
  decodeWorkbenchCommand,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import { ConversationWorkflow } from "../src/service/conversation-workflow.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { deriveDeliveryRunId } from "../src/service/private-files.ts";
import { Workbench } from "../src/service/workbench.ts";
import { Workflows } from "../src/service/workflows.ts";
import { createControlFixture } from "./helpers/conversation-control.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";
import { plan } from "./helpers/workflow-plan.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Phase 3: shared conversation control, revision lock & idempotency", () => {
  it("deriveDeliveryRunId produces a deterministic RFC 4122 UUID distinct from sendId", () => {
    const sendId = randomUUID();
    const first = deriveDeliveryRunId(sendId);
    const second = deriveDeliveryRunId(sendId);
    expect(first).toBe(second);
    expect(first).not.toBe(sendId);
    expect(decodeId(first)).toBe(first);
    expect(deriveDeliveryRunId(randomUUID())).not.toBe(first);
    expect(() => deriveDeliveryRunId("not-a-uuid")).toThrow();
  });

  it("DesignDraft preserves next ('deliver' | 'discuss') and anchor across decode and revise", () => {
    const discuss = newDesign(
      randomUUID(),
      { questions: designQuestionsFixture, next: "discuss" },
      undefined,
      1000,
    );
    expect(discuss.next).toBe("discuss");
    const anchored = decodeDesign({
      ...discuss,
      anchor: { session: randomUUID(), entry: "abc12345" },
    });
    expect(anchored.next).toBe("discuss");
    expect(anchored.anchor?.entry).toBe("abc12345");
    const revised = reviseDesign(anchored, anchored.answers, true);
    expect(revised.next).toBe("discuss");
    expect(revised.anchor).toEqual(anchored.anchor);
    expect(revised.submitted).toBe(true);
    expect(() =>
      newDesign(randomUUID(), {
        questions: designQuestionsFixture,
        next: "invalid",
      }),
    ).toThrow(/next/);
  });

  it("cadence-mode, cadence-design-publish, and cadence-design-edit enforce expectedRevision and prevent concurrent overwrites", () => {
    const f = createControlFixture();
    const conversationId = randomUUID();
    // 1. Enable Cadence mode at revision 0 -> revision 1.
    const enableCmd = decodeWorkbenchCommand({
      kind: "cadence-mode",
      commandId: randomUUID(),
      conversationId,
      enabled: true,
      expectedRevision: 0,
    });
    const enabled = decodeWorkbenchResult(
      f.cadence.setMode(
        enableCmd as Extract<typeof enableCmd, { kind: "cadence-mode" }>,
        f.caller,
      ),
    );
    expect(enabled.kind).toBe("cadence-mode");
    if (enabled.kind !== "cadence-mode") throw Error();
    expect(enabled.state.enabled).toBe(true);
    expect(enabled.state.revision).toBe(1);
    expect(f.links.has(conversationId)).toBe(true);

    // Stale enable at revision 0 refuses without overwriting.
    expect(() =>
      f.cadence.setMode(
        {
          kind: "cadence-mode",
          commandId: randomUUID(),
          conversationId,
          enabled: false,
          expectedRevision: 0,
        },
        f.caller,
      ),
    ).toThrow("stale");

    // 2. Publish Design at revision 1 -> revision 2.
    const draft = newDesign(
      randomUUID(),
      { questions: designQuestionsFixture, next: "deliver" },
      undefined,
      Date.now(),
    );
    const pubCmd = decodeWorkbenchCommand({
      kind: "cadence-design-publish",
      commandId: randomUUID(),
      conversationId,
      expectedRevision: 1,
      design: draft,
    });
    const published = decodeWorkbenchResult(
      f.cadence.publishDesign(
        pubCmd as Extract<typeof pubCmd, { kind: "cadence-design-publish" }>,
        f.caller,
      ),
    );
    expect(published.kind).toBe("cadence-design-published");
    if (published.kind !== "cadence-design-published") throw Error();
    expect(published.state.revision).toBe(2);
    expect(published.state.design?.id).toBe(draft.id);

    // 3. Race between WebUI and CLI submitting the same Design at revision 2:
    // First succeeds -> revision 3 (submitted: true); second at revision 2 gets stale.
    const submitCmd = decodeWorkbenchCommand({
      kind: "cadence-design-edit",
      commandId: randomUUID(),
      conversationId,
      revision: 2,
      designId: draft.id,
      answers: [],
      submit: true,
    });
    const firstSubmit = decodeWorkbenchResult(
      f.cadence.editDesign(
        submitCmd as Extract<typeof submitCmd, { kind: "cadence-design-edit" }>,
        f.caller,
      ),
    );
    expect(firstSubmit.kind).toBe("cadence-design-edited");
    if (firstSubmit.kind !== "cadence-design-edited") throw Error();
    expect(firstSubmit.state.revision).toBe(3);
    expect(firstSubmit.state.design?.submitted).toBe(true);

    // Concurrent submit with stale revision 2 refuses.
    expect(() =>
      f.cadence.editDesign(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId,
          revision: 2,
          designId: draft.id,
          answers: [],
          submit: true,
        },
        f.caller,
      ),
    ).toThrow("stale");

    // Double-submit even at current revision 3 refuses because already submitted.
    expect(() =>
      f.cadence.editDesign(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId,
          revision: 3,
          designId: draft.id,
          answers: [],
          submit: true,
        },
        f.caller,
      ),
    ).toThrow("stale");
  });

  it("research admission links runId without clearing Design; delivery only consumes matching designId+revision", () => {
    const f = createControlFixture();
    const conversationId = randomUUID();
    f.cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId,
        enabled: true,
        expectedRevision: 0,
      },
      f.caller,
    );
    const draft = newDesign(
      randomUUID(),
      { questions: designQuestionsFixture },
      undefined,
      Date.now(),
    );
    f.cadence.publishDesign(
      {
        kind: "cadence-design-publish",
        commandId: randomUUID(),
        conversationId,
        expectedRevision: 1,
        design: draft,
      },
      f.caller,
    );
    const submitted = f.cadence.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId,
        revision: 2,
        designId: draft.id,
        answers: [],
        submit: true,
      },
      f.caller,
    );
    if (submitted.kind !== "cadence-design-edited") throw Error();
    const submittedDesign = submitted.state.design!;

    const identity = {
      id: submittedDesign.id,
      revision: submittedDesign.revision,
    };
    const agreement = {
      ...plan(),
      outcomes: [
        {
          result: "Use the selection",
          conditions: [],
          choices: [
            "Where should glass appear? — Frames",
            "Which motion? — Quiet",
          ],
        },
      ],
    };
    const revision = submitted.state.revision;
    expect(() =>
      f.cadence.assertNativeDelivery(
        conversationId,
        agreement,
        revision,
        identity,
      ),
    ).not.toThrow();
    agreement.outcomes[0].choices[1] = "Which motion? — Strong";
    expect(() =>
      f.cadence.assertNativeDelivery(
        conversationId,
        agreement,
        revision,
        identity,
      ),
    ).toThrow("stale");

    // Research run admitted after Design submit MUST NOT clear design!
    const researchRunId = randomUUID();
    f.cadence.linkAdmittedRun({
      runId: researchRunId,
      kind: "research",
      conversationId,
    });
    const afterResearch = f.cadence.records.state(conversationId);
    expect(afterResearch.runs).toEqual([researchRunId]);
    expect(afterResearch.design?.id).toBe(submittedDesign.id);
    expect(afterResearch.design?.submitted).toBe(true);

    // Delivery referencing a mismatched designId/revision MUST NOT clear current design.
    const mismatchedDelivery = randomUUID();
    f.cadence.linkAdmittedRun({
      runId: mismatchedDelivery,
      kind: "delivery",
      conversationId,
      consumedDesign: { id: randomUUID(), revision: 1 },
    });
    const afterMismatch = f.cadence.records.state(conversationId);
    expect(afterMismatch.runs).toEqual([researchRunId, mismatchedDelivery]);
    expect(afterMismatch.design?.id).toBe(submittedDesign.id);

    // Delivery without consumedDesign MUST NOT consume any submitted design.
    const omittedConsume = randomUUID();
    f.cadence.linkAdmittedRun({
      runId: omittedConsume,
      kind: "delivery",
      conversationId,
    });
    const afterOmitted = f.cadence.records.state(conversationId);
    expect(afterOmitted.runs).toEqual([
      researchRunId,
      mismatchedDelivery,
      omittedConsume,
    ]);
    expect(afterOmitted.design?.id).toBe(submittedDesign.id);

    // Delivery matching exact designId + revision consumes the design.
    const matchedDelivery = randomUUID();
    f.cadence.linkAdmittedRun({
      runId: matchedDelivery,
      kind: "delivery",
      conversationId,
      consumedDesign: {
        id: submittedDesign.id,
        revision: submittedDesign.revision,
      },
    });
    const afterMatch = f.cadence.records.state(conversationId);
    expect(afterMatch.runs).toEqual([
      researchRunId,
      mismatchedDelivery,
      omittedConsume,
      matchedDelivery,
    ]);
    expect(afterMatch.design).toBeUndefined();
  });

  it("native Workbench delivery enforces shared mode/design control while preserving idempotent receipt lookup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadence-native-gate-"));
    const root = join(dir, "project");
    mkdirSync(root, { mode: 0o700 });
    const coordination = new ServiceCoordination(root, join(dir, "state"));
    coordination.files.directory(coordination.directory, true);
    const epoch = randomUUID(),
      sourceSelectionId = randomUUID();
    const version: ChoiceVersion = {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: randomUUID(),
    };
    const host = {
      state: "idle" as string,
      lease: { assert() {}, registration: { epoch } },
      quarantine() {
        host.state = "quarantined";
      },
      trackConversation() {},
    };
    const parked = (signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(Error("stale"));
        else
          signal.addEventListener("abort", () => reject(Error("stale")), {
            once: true,
          });
      });
    const workflows = new Workflows({
      coordination,
      contexts: {
        capture: (v: ChoiceVersion) => ({
          version: v,
          cwd: root,
          checkoutRoot: root,
          model: {
            sourceSelectionId,
            provider: "fixture",
            model: "fixed",
            api: "openai-completions",
            thinking: "off",
          },
        }),
      },
      owner: host,
      models: {
        workerSettings: () => fixtureRuntime(),
        assertCurrent() {},
        prepareTracked: (input: { signal: AbortSignal }) => ({
          result: parked(input.signal),
          settled: Promise.resolve(),
        }),
      },
      choice: {
        snapshot: () => ({
          version,
          selected: {
            sourceSelectionId,
            provider: "fixture",
            model: "fixed",
            api: "openai-completions",
            thinking: "off",
          },
        }),
      },
      gate: {
        acquire: (_checkout: string, _id: string, signal: AbortSignal) =>
          parked(signal),
      },
      cwd: root,
      secrets: () => [],
    } as unknown as ConstructorParameters<typeof Workflows>[0]);
    const links = new Set<string>();
    const caller = {
      authority: "local" as const,
      attachmentId: randomUUID(),
      accessGeneration: 1,
    };
    const cadence = new ConversationWorkflow({
      owner: host,
      coordination,
      workflows,
      conversations: {
        bindControl(id: string) {
          links.add(id);
        },
        records: {
          assertSupported() {},
          controlBound: (id: string) => links.has(id),
          controlKey: (id: string) => (links.has(id) ? "bound" : "absent"),
          hasCommand: () => true,
        },
      },
      secrets: () => [],
    } as unknown as ConstructorParameters<typeof ConversationWorkflow>[0]);
    workflows.setOnAdmitted((e) => cadence.linkAdmittedRun(e));
    const bench = Object.assign(Object.create(Workbench.prototype), {
      workflows,
      cadence,
      o: { owner: host },
    }) as Workbench;

    const makeDeliver = (
      conversationId: string,
      commandId = deriveDeliveryRunId(randomUUID()),
      extra: {
        expectedRevision?: number;
        consumedDesign?: { id: string; revision: number };
      } = {},
    ) => ({
      kind: "workflow" as const,
      epoch,
      commandId,
      ...extra,
      request: {
        action: "deliver" as const,
        plan: {
          ...plan(),
          delivery: "working-copy" as const,
          verificationMode: "verify-green" as const,
        },
        model: { ...version, conversation: { id: conversationId, cwd: root } },
      },
    });

    // 1. After WebUI disables Cadence, stale native delivery refuses with stale (effect:none).
    const exitedId = randomUUID();
    cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: exitedId,
        enabled: true,
        expectedRevision: 0,
      },
      caller,
    );
    cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: exitedId,
        enabled: false,
        expectedRevision: 1,
      },
      caller,
    );
    expect(() => bench.command(makeDeliver(exitedId), caller)).toThrow("stale");
    expect(cadence.records.state(exitedId).runs).toEqual([]);

    // 2. When another client submitted a discuss Design, stale native delivery refuses and preserves the Design.
    const discussId = randomUUID();
    cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: discussId,
        enabled: true,
        expectedRevision: 0,
      },
      caller,
    );
    const discussDesign = newDesign(randomUUID(), {
      next: "discuss",
      questions: designQuestionsFixture,
    });
    cadence.publishDesign(
      {
        kind: "cadence-design-publish",
        commandId: randomUUID(),
        conversationId: discussId,
        expectedRevision: 1,
        design: discussDesign,
      },
      caller,
    );
    cadence.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId: discussId,
        revision: 2,
        designId: discussDesign.id,
        answers: [],
        submit: true,
      },
      caller,
    );
    expect(() => bench.command(makeDeliver(discussId), caller)).toThrow(
      "stale",
    );
    expect(cadence.records.state(discussId).runs).toEqual([]);
    expect(cadence.records.state(discussId).design?.id).toBe(discussDesign.id);
    expect(cadence.records.state(discussId).design?.next).toBe("discuss");

    // 3. Valid native delivery with matching expectedRevision succeeds, and idempotent receipt
    // lookup still returns the admitted run even after Cadence is later disabled.
    const okId = randomUUID();
    cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: okId,
        enabled: true,
        expectedRevision: 0,
      },
      caller,
    );
    const runId = deriveDeliveryRunId(randomUUID());
    const deliverReq = makeDeliver(okId, runId, { expectedRevision: 1 });
    const admitted = await bench.command(deliverReq, caller);
    expect(admitted.kind).toBe("workflow");
    expect(cadence.records.state(okId).runs).toEqual([runId]);
    cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId: okId,
        enabled: false,
        expectedRevision: 2,
      },
      caller,
    );
    const replay = await bench.command(deliverReq, caller);
    expect(replay.kind).toBe("workflow");
    if (replay.kind === "workflow" && replay.response.type === "run")
      expect(replay.response.run.id).toBe(runId);
    workflows.command(randomUUID(), epoch, { action: "cancel", runId });
    await workflows.join(runId);
  });

  it("isolates anchored Design reads and edits by branch leaf/head, supports cadence-design-clear and dismissedDesign, defaults legacy unsubmitted next on submit, and uses next-aware oversized fallback", () => {
    // 1. designMessage oversized fallback distinguishes discuss vs deliver.
    const bigQuestions = Array.from({ length: 10 }, (_, i) => ({
      ...designQuestionsFixture[0],
      id: `q-${i}`,
      question: "题".repeat(200),
      acceptance: "验".repeat(200),
    }));
    const bigDiscuss = reviseDesign(
      newDesign(randomUUID(), { questions: bigQuestions, next: "discuss" }),
      bigQuestions.map((q) => ({ question: q.id, other: "答".repeat(300) })),
      true,
    );
    const discussMsg = designMessage(bigDiscuss, 16384);
    expect(discussMsg).toContain(
      "continue the discussion without starting implementation",
    );
    expect(discussMsg).not.toContain("publish the implementation plan");
    const bigDeliver = reviseDesign(
      newDesign(randomUUID(), { questions: bigQuestions, next: "deliver" }),
      bigQuestions.map((q) => ({ question: q.id, other: "答".repeat(300) })),
      true,
    );
    const deliverMsg = designMessage(bigDeliver, 16384);
    expect(deliverMsg).toContain("start delivery with cadence_deliver");
    expect(deliverMsg).not.toContain("publish the implementation plan");

    // 2. Branch-aware read projection + editDesign head check + cadence-design-clear + dismissedDesign.
    const branches = new Map<string, Set<string>>([
      ["leafA1", new Set(["root", "entryA", "leafA1"])],
      ["leafB1", new Set(["root", "entryB", "leafB1"])],
    ]);
    const f = createControlFixture({
      branchContains: (_id, leaf, entry) =>
        !!leaf && (leaf === entry || (branches.get(leaf)?.has(entry) ?? false)),
    });
    const conversationId = randomUUID();
    f.cadence.setMode(
      {
        kind: "cadence-mode",
        commandId: randomUUID(),
        conversationId,
        enabled: true,
        expectedRevision: 0,
      },
      f.caller,
    );
    const anchoredDraft = decodeDesign({
      ...newDesign(randomUUID(), {
        questions: designQuestionsFixture,
        next: "discuss",
      }),
      anchor: { session: conversationId, entry: "entryA" },
    });
    f.cadence.publishDesign(
      {
        kind: "cadence-design-publish",
        commandId: randomUUID(),
        conversationId,
        expectedRevision: 1,
        design: anchoredDraft,
      },
      f.caller,
    );

    // Branch A sees the design; sibling Branch B and null leaf do not.
    expect(f.cadence.records.state(conversationId, "leafA1").design?.id).toBe(
      anchoredDraft.id,
    );
    expect(
      f.cadence.records.state(conversationId, "leafB1").design,
    ).toBeUndefined();
    expect(
      f.cadence.records.state(conversationId, null).design,
    ).toBeUndefined();
    // Omitted leaf (CLI/owner raw read) still sees the stored design.
    expect(f.cadence.records.state(conversationId).design?.id).toBe(
      anchoredDraft.id,
    );

    // Editing from sibling branch or without head is refused with stale without mutating Branch A.
    expect(() =>
      f.cadence.editDesign(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId,
          revision: 2,
          designId: anchoredDraft.id,
          answers: [{ question: "surface", option: "everywhere" }],
          head: "leafB1",
        },
        f.caller,
      ),
    ).toThrow("stale");
    expect(() =>
      f.cadence.editDesign(
        {
          kind: "cadence-design-edit",
          commandId: randomUUID(),
          conversationId,
          revision: 2,
          designId: anchoredDraft.id,
          answers: [{ question: "surface", option: "everywhere" }],
        },
        f.caller,
      ),
    ).toThrow("stale");
    expect(f.cadence.records.state(conversationId).design?.answers).toEqual([]);

    // Editing and submitting from Branch A succeeds.
    const submitted = f.cadence.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId,
        revision: 2,
        designId: anchoredDraft.id,
        answers: [],
        head: "leafA1",
        submit: true,
      },
      f.caller,
    );
    if (submitted.kind !== "cadence-design-edited") throw Error();
    const submittedDesign = submitted.state.design!;
    expect(submittedDesign.submitted).toBe(true);
    expect(submittedDesign.next).toBe("discuss");

    // cadence-design-clear with wrong revision or designId refuses; exact match clears.
    expect(() =>
      f.cadence.clearDesign(
        {
          kind: "cadence-design-clear",
          commandId: randomUUID(),
          conversationId,
          expectedRevision: 2,
          designId: submittedDesign.id,
          designRevision: submittedDesign.revision,
        },
        f.caller,
      ),
    ).toThrow("stale");
    const clearCmd = decodeWorkbenchCommand({
      kind: "cadence-design-clear",
      commandId: randomUUID(),
      conversationId,
      expectedRevision: 3,
      designId: submittedDesign.id,
      designRevision: submittedDesign.revision,
    });
    const cleared = decodeWorkbenchResult(
      f.cadence.clearDesign(
        clearCmd as Extract<typeof clearCmd, { kind: "cadence-design-clear" }>,
        f.caller,
      ),
    );
    expect(cleared.kind).toBe("cadence-design-cleared");
    if (cleared.kind !== "cadence-design-cleared") throw Error();
    expect(cleared.state.design).toBeUndefined();
    expect(cleared.state.revision).toBe(4);

    // Publish another discuss design, submit it, and verify linkAdmittedRun(dismissedDesign) clears it.
    const discuss2 = newDesign(randomUUID(), {
      questions: designQuestionsFixture,
      next: "discuss",
    });
    f.cadence.publishDesign(
      {
        kind: "cadence-design-publish",
        commandId: randomUUID(),
        conversationId,
        expectedRevision: 4,
        design: discuss2,
      },
      f.caller,
    );
    const sub2 = f.cadence.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId,
        revision: 5,
        designId: discuss2.id,
        answers: [],
        submit: true,
      },
      f.caller,
    );
    if (sub2.kind !== "cadence-design-edited") throw Error();
    const sub2Design = sub2.state.design!;
    f.cadence.linkAdmittedRun({
      runId: randomUUID(),
      kind: "delivery",
      conversationId,
      dismissedDesign: { id: sub2Design.id, revision: sub2Design.revision },
    });
    expect(f.cadence.records.state(conversationId).design).toBeUndefined();

    // 3. Legacy unsubmitted design without `next` gets next: "deliver" on explicit submit.
    const legacyUnsubmitted = decodeDesign({
      id: randomUUID(),
      revision: 1,
      questions: designQuestionsFixture,
      answers: [],
      submitted: false,
    });
    expect(legacyUnsubmitted.next).toBeUndefined();
    const revBeforeLegacy = f.cadence.records.state(conversationId).revision;
    f.cadence.publishDesign(
      {
        kind: "cadence-design-publish",
        commandId: randomUUID(),
        conversationId,
        expectedRevision: revBeforeLegacy,
        design: legacyUnsubmitted,
      },
      f.caller,
    );
    const subLegacy = f.cadence.editDesign(
      {
        kind: "cadence-design-edit",
        commandId: randomUUID(),
        conversationId,
        revision: revBeforeLegacy + 1,
        designId: legacyUnsubmitted.id,
        answers: [],
        submit: true,
      },
      f.caller,
    );
    if (subLegacy.kind !== "cadence-design-edited") throw Error();
    expect(subLegacy.state.design?.submitted).toBe(true);
    expect(subLegacy.state.design?.next).toBe("deliver");
    // Cannot clear a deliver design via cadence-design-clear.
    expect(() =>
      f.cadence.clearDesign(
        {
          kind: "cadence-design-clear",
          commandId: randomUUID(),
          conversationId,
          expectedRevision: subLegacy.state.revision,
          designId: subLegacy.state.design!.id,
          designRevision: subLegacy.state.design!.revision,
        },
        f.caller,
      ),
    ).toThrow("stale");
  });
});
