import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import {
  type ModelCatalog,
  publicError,
  type Reply,
} from "../../src/service-contract.ts";
import {
  assertSendModel,
  captureSend,
  dispatchSend,
  draftKey,
  installSendModel,
  restoreModelPlan,
  sendCommand,
  sendFailureMessage,
  uploadMessage,
  withSendModel,
} from "../../web/src/client/conversation-send";
import { transport } from "./fixtures";

const model = {
  epoch: randomUUID(),
  accessGeneration: 1,
  configRev: 1,
  catalogId: randomUUID(),
};
afterEach(() => vi.unstubAllGlobals());
it("startup/model waits keep the exact original message, head, mode revision and command identity", () => {
  const input = {
    id: randomUUID(),
    head: randomUUID(),
    text: "original goal",
    revision: 7,
    intent: "message" as const,
  };
  const waiting = captureSend(input);
  input.head = randomUUID();
  input.text = "later draft";
  input.revision = 8;
  const command = sendCommand(waiting, model);
  expect(command).toMatchObject({
    kind: "cadence-send",
    head: waiting.command.head,
    text: "original goal",
    revision: 7,
    intent: "message",
    model,
  });
  expect(Object.isFrozen(waiting.command)).toBe(true);
  expect(sendCommand(waiting, { ...model, configRev: 2 })).toMatchObject({
    commandId: command.commandId,
    head: waiting.command.head,
    revision: 7,
    text: "original goal",
  });
});
it("ordinary Send stays ordinary, exit-ordinary binds exitRevision and model, and pure exit needs neither", () => {
  const base = { id: randomUUID(), head: null, text: "hello", revision: 0 };
  expect(
    sendCommand(captureSend({ ...base, intent: "ordinary" }), model),
  ).toMatchObject({ kind: "send", text: "hello" });
  expect(
    sendCommand(
      captureSend({ ...base, revision: 4, intent: "exit-ordinary" }),
      model,
    ),
  ).toMatchObject({ kind: "send", text: "hello", exitRevision: 4, model });
  expect(() =>
    sendCommand(captureSend({ ...base, revision: 4, intent: "exit-ordinary" })),
  ).toThrow();
  expect(
    sendCommand(captureSend({ ...base, text: "exit cadence", intent: "exit" })),
  ).toMatchObject({ kind: "cadence-exit", revision: 0 });
  expect(() =>
    sendCommand(captureSend({ ...base, intent: "enter" })),
  ).toThrow();
  const long = "字".repeat(1 << 20);
  expect(captureSend({ ...base, intent: "ordinary", text: long }).text).toBe(
    long,
  );
  expect(() =>
    captureSend({ ...base, intent: "message", text: `${long}🙂` }),
  ).toThrow("oversize");
});
it("one maximum-length Cadence input uses bounded frames and never continues a departed view", async () => {
  const text = "🙂".repeat(1 << 20);
  const intent = captureSend({
    id: randomUUID(),
    head: null,
    text,
    revision: 7,
    intent: "message",
  });
  const command = sendCommand(intent, model);
  if (command.kind !== "cadence-send") throw Error("send");
  let seen = 0;
  const send = vi.fn(
    async (c: Parameters<ServiceClient["workbenchCommand"]>[0]) => {
      if (c.kind !== "text-upload") throw Error("dispatch");
      expect(c.offset).toBe(seen);
      expect(c.data).toBe(text.slice(seen, seen + c.data.length));
      expect(Buffer.byteLength(JSON.stringify(c))).toBeLessThan(1024 * 1024);
      seen += c.data.length;
      return {
        kind: "ok" as const,
        value: { kind: c.kind, offset: seen, commandId: c.commandId },
      };
    },
  );
  const staged = await uploadMessage(
    { workbenchCommand: send },
    command,
    () => true,
  );
  expect(staged).toMatchObject({
    kind: "cadence-send",
    text: "",
    revision: 7,
    commandId: command.commandId,
    textRef: { bytes: 4 << 20 },
  });
  expect(seen).toBe(text.length);
  seen = 0;
  send.mockClear();
  await expect(
    uploadMessage({ workbenchCommand: send }, command, () => seen === 0),
  ).rejects.toThrow("stale");
  expect(send).toHaveBeenCalledOnce();
});

it("draft lookup keeps existing namespaces and never copies, clears or resurrects an intentionally empty draft", () => {
  const values = new Map<string, string>();
  const writes = vi.fn();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: writes,
    removeItem: writes,
  });
  const id = randomUUID(),
    old = `cadence:draft:old:${id}`,
    primary = `cadence:draft:directory:${id}`;
  values.set(`${old}:pending`, randomUUID());
  expect(draftKey("directory", id, "old")).toBe(old);
  expect(
    draftKey("checkout:/root", id, "unknown", "old", "other-directory"),
  ).toBe(old);
  values.set(primary, "");
  expect(draftKey("directory", id, "old")).toBe(primary);
  expect(writes).not.toHaveBeenCalled();
});

it("a pending Send pins cwd and the shown model; an explicit picker continuation cannot change its other fields", () => {
  const location = { id: randomUUID(), cwd: "/checkout/a" };
  const choice = {
    provider: "p",
    model: "a",
    api: "openai-completions" as const,
    thinking: "off" as const,
  };
  const pending = captureSend({
    id: location.id,
    head: randomUUID(),
    text: "original",
    revision: 3,
    intent: "message",
    location,
    model: choice,
  });
  location.cwd = "/checkout/b";
  choice.model = "b";
  expect(pending.location?.cwd).toBe("/checkout/a");
  expect(() => assertSendModel(pending, choice)).toThrow("stale");
  expect(() =>
    sendCommand(pending, { ...model, conversation: location }),
  ).toThrow("stale");
  const selected = withSendModel(pending, choice);
  expect(selected.command).toBe(pending.command);
  expect(selected.location).toBe(pending.location);
  expect(() => assertSendModel(selected, choice)).not.toThrow();
  const exit = captureSend({
    id: location.id,
    head: null,
    text: "exit cadence",
    revision: 3,
    intent: "exit",
    location,
  });
  expect(sendCommand(exit)).toMatchObject({ kind: "cadence-exit", location });
});

it.each(["lost", "uncertain", "none", "wrong ID", "wrong kind", "accepted"])(
  "final Send: %s settles only on the expected receipt or reliable effect:none",
  async (outcome) => {
    const intent = captureSend({
      id: randomUUID(),
      head: randomUUID(),
      text: "kept draft",
      revision: 8,
      intent: "message",
    });
    const command = sendCommand(intent, model);
    const call = vi.fn(async () => {
      if (outcome === "lost") throw new Error("reply lost");
      if (outcome === "wrong kind")
        return {
          kind: "ok",
          value: {
            kind: "image-upload",
            commandId: command.commandId,
            imageId: randomUUID(),
            offset: 4,
          },
        };
      if (outcome === "accepted" || outcome === "wrong ID")
        return {
          kind: "ok",
          value: {
            kind: "accepted",
            commandId:
              outcome === "wrong ID" ? randomUUID() : command.commandId,
          },
        };
      return {
        kind: "error",
        error: publicError(
          "unavailable",
          outcome === "none" ? "none" : "uncertain",
        ),
      };
    });
    const client = new ServiceClient(transport({ workbenchCommand: call }));
    const pending = vi.fn();
    const reply = await dispatchSend(client, command, pending);
    expect(call.mock.calls).toHaveLength(1);
    expect(call).toHaveBeenCalledWith(command);
    expect(pending.mock.calls).toEqual(
      outcome === "none" || outcome === "accepted"
        ? [[command.commandId], [""]]
        : [[command.commandId]],
    );
    expect(intent.text).toBe("kept draft");
    expect(intent.command).toMatchObject({
      commandId: command.commandId,
      head: command.head,
      revision: 8,
    });
    expect(reply.kind).toBe(outcome === "accepted" ? "ok" : "error");
    if (reply.kind === "error") {
      expect(sendFailureMessage(reply.error.effect)).toBe(
        outcome === "none" ? "Message not sent." : "Send status unconfirmed.",
      );
      expect(sendFailureMessage(reply.error.effect)).not.toContain("16 KiB");
    }
  },
);

function preselected() {
  const choice = {
    provider: "fixture",
    model: "chosen",
    api: "openai-completions",
    thinking: "high",
  } as const;
  const location = { id: "conversation", cwd: "/project" };
  const intent = captureSend({
    id: location.id,
    location,
    text: "original",
    head: null,
    revision: 1,
    intent: "ordinary",
    model: choice,
    installModel: true,
  });
  const catalog: ModelCatalog = {
    version: { ...model, conversation: location },
    selected: null,
    remembered: null,
    status: "complete",
    withheld: 0,
    entries: [
      {
        ...choice,
        thinking: [{ level: "high", selectable: true }],
        eligibility: "candidate",
      },
    ],
  };
  const selected = { ...choice, sourceSelectionId: "fresh-source" };
  const client = {
    chooseModel: vi.fn(async () => ({
      kind: "ok" as const,
      value: { version: catalog.version, selected },
    })),
    models: vi.fn(
      async (): Promise<Reply<ModelCatalog>> => ({
        kind: "ok" as const,
        value: { ...catalog, selected },
      }),
    ),
  };
  return { choice, location, intent, catalog, selected, client };
}
it("Send installs only its captured preselection against a fresh live catalog, without changing message identity", async () => {
  const f = preselected();
  const result = await installSendModel(
    f.client,
    f.intent,
    f.catalog,
    () => true,
  );
  expect(f.client.chooseModel).toHaveBeenCalledExactlyOnceWith(
    { expected: f.catalog.version, choice: f.choice },
    f.location,
  );
  expect(f.client.models).toHaveBeenCalledExactlyOnceWith(
    undefined,
    f.location,
  );
  expect(result.selected).toEqual(f.selected);
  expect(sendCommand(f.intent, result.version)).toMatchObject({
    text: "original",
    commandId: f.intent.command.commandId,
    conversationId: f.location.id,
  });
  expect(f.intent.installModel).toBe(true);
});
it("an unavailable preselection refuses without substitution, startup replay or a model write", async () => {
  const f = preselected();
  await expect(
    installSendModel(
      f.client,
      f.intent,
      { ...f.catalog, entries: [] },
      () => true,
    ),
  ).rejects.toThrow("unsupported-context");
  expect(f.client.chooseModel).not.toHaveBeenCalled();
  expect(f.client.models).not.toHaveBeenCalled();
});
it("a choice lost or made obsolete while installing never continues a message", async () => {
  const f = preselected();
  let current = true;
  f.client.chooseModel.mockImplementationOnce(async () => {
    current = false;
    return {
      kind: "ok",
      value: { version: f.catalog.version, selected: f.selected },
    };
  });
  await expect(
    installSendModel(f.client, f.intent, f.catalog, () => current),
  ).rejects.toThrow("stale");
  expect(f.client.models).not.toHaveBeenCalled();
  const client = {
    ...f.client,
    chooseModel: vi.fn(async () => ({
      kind: "error" as const,
      error: publicError("unavailable", "uncertain"),
    })),
  };
  await expect(
    installSendModel(client, f.intent, f.catalog, () => true),
  ).rejects.toThrow("unavailable");
  expect(client.chooseModel).toHaveBeenCalledTimes(1);
  expect(f.intent.text).toBe("original");
});
it("a confirmed choice still cannot substitute a different observed model", async () => {
  const f = preselected();
  f.client.models.mockResolvedValueOnce({
    kind: "ok",
    value: {
      ...f.catalog,
      selected: { ...f.selected, model: "another-model" },
    },
  });
  await expect(
    installSendModel(f.client, f.intent, f.catalog, () => true),
  ).rejects.toThrow("stale");
});
it("an already installed exact preselection needs no mutation, and remembered models never acquire preselection authority", async () => {
  const f = preselected();
  const catalog = { ...f.catalog, selected: f.selected };
  expect(await installSendModel(f.client, f.intent, catalog, () => true)).toBe(
    catalog,
  );
  expect(
    await installSendModel(
      f.client,
      { ...f.intent, installModel: false },
      f.catalog,
      () => true,
    ),
  ).toBe(f.catalog);
  expect(f.client.chooseModel).not.toHaveBeenCalled();
});

it("a new owner or choice revision after installation cannot rebind the waiting Send", async () => {
  for (const version of [
    { ...model, epoch: "replacement" },
    { ...model, configRev: 2 },
  ]) {
    const f = preselected();
    f.client.models.mockResolvedValueOnce({
      kind: "ok",
      value: {
        ...f.catalog,
        selected: f.selected,
        version: { ...version, conversation: f.location },
      },
    });
    await expect(
      installSendModel(f.client, f.intent, f.catalog, () => true),
    ).rejects.toThrow("stale");
  }
});
it("restoreModelPlan keeps an offered choice, aligns a stale level, and picks the picker when the model is gone", () => {
  const location = { id: randomUUID(), cwd: "/project" };
  const catalog: ModelCatalog = {
    version: { ...model, conversation: location },
    selected: null,
    remembered: null,
    status: "complete",
    withheld: 0,
    entries: [
      {
        provider: "fixture",
        model: "kept",
        api: "openai-completions",
        thinking: [
          { level: "off", selectable: true },
          { level: "low", selectable: true },
          { level: "high", selectable: true },
        ],
        eligibility: "candidate",
      },
      {
        provider: "fixture",
        model: "narrowed",
        api: "anthropic-messages",
        thinking: [
          { level: "off", selectable: true },
          { level: "low", selectable: true },
          { level: "xhigh", selectable: false },
        ],
        eligibility: "candidate",
      },
    ],
  };
  const offered = {
    provider: "fixture",
    model: "kept",
    api: "openai-completions" as const,
    thinking: "low" as const,
  };
  // An offered choice passes through unchanged.
  expect(restoreModelPlan(catalog, offered)).toEqual({
    kind: "send",
    choice: offered,
  });
  // A stale level aligns to the nearest selectable level; a tie resolves lower.
  expect(restoreModelPlan(catalog, { ...offered, thinking: "medium" })).toEqual(
    { kind: "send", choice: { ...offered, thinking: "low" } },
  );
  expect(restoreModelPlan(catalog, { ...offered, thinking: "xhigh" })).toEqual({
    kind: "send",
    choice: { ...offered, thinking: "high" },
  });
  // Hidden levels are never chosen, so xhigh falls to the nearest offered one.
  expect(
    restoreModelPlan(catalog, {
      provider: "fixture",
      model: "narrowed",
      api: "anthropic-messages",
      thinking: "xhigh",
    }),
  ).toEqual({
    kind: "send",
    choice: {
      provider: "fixture",
      model: "narrowed",
      api: "anthropic-messages",
      thinking: "low",
    },
  });
  // A model absent from the catalog yields the picker plan.
  expect(restoreModelPlan(catalog, { ...offered, model: "gone" })).toEqual({
    kind: "picker",
  });
  // A model with no selectable level also yields the picker plan.
  const muted: ModelCatalog = {
    ...catalog,
    entries: [
      {
        provider: "fixture",
        model: "muted",
        api: "openai-completions",
        thinking: [{ level: "off", selectable: false }],
        eligibility: "candidate",
      },
    ],
  };
  expect(
    restoreModelPlan(muted, { ...offered, model: "muted", thinking: "off" }),
  ).toEqual({ kind: "picker" });
});
