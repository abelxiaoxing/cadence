import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  createCoordinatorTools,
  WRITER_PIN,
} from "../src/coordinator-tools.ts";

// Explicit IPC seam: no SDK, owner or real process channel.
afterEach(() => vi.restoreAllMocks());
function fixture(writerDelivery) {
  const listeners = new Map();
  vi.spyOn(process, "on").mockImplementation((event, listener) => {
    listeners.set(event, listener);
    return process;
  });
  const send = vi.fn((_request, callback) => callback());
  const removeListener = vi.fn((event, listener) => {
    expect(listeners.get(event)).toBe(listener);
    listeners.delete(event);
  });
  vi.stubGlobal("process", { ...process, send, removeListener });
  const kit = createCoordinatorTools(writerDelivery);
  const tool = kit.tools.find((t) => t.name === "cadence_status");
  return {
    tools: kit.tools,
    send,
    removeListener,
    close: () => kit.close(),
    call: (signal) => tool.execute("id", {}, signal),
    reply: (
      value = { id: send.mock.calls.at(-1)[0].id, ok: true, text: "observed" },
    ) => listeners.get("message")(value),
    disconnect: () => listeners.get("disconnect")(),
  };
}
afterEach(() => vi.unstubAllGlobals());

it("a generation-less writer waits for the owner's pin before sending the actual call", async () => {
  let writer = {
    source: randomUUID(),
    run: randomUUID(),
    command: randomUUID(),
    user: "aabbccdd",
  };
  const f = fixture(() => ({ pinned: true, writer }));
  const status = async (pinReply) => {
    const start = f.send.mock.calls.length;
    const result = f.call();
    await Promise.resolve();
    if (pinReply !== undefined) {
      const calls = f.send.mock.calls.slice(start).map(([r]) => r);
      expect(calls).toEqual([
        expect.objectContaining({ name: WRITER_PIN, writer }),
      ]);
      f.reply({ id: calls[0].id, ok: true, text: JSON.stringify(pinReply) });
      await Promise.resolve();
    }
    expect(f.send.mock.calls.at(-1)[0]).toMatchObject({
      name: "cadence_status",
      args: {},
      writer,
    });
    f.reply();
    expect((await result).content[0].text).toBe("observed");
  };
  await status(false); // Declined: retry the handoff on the same message's next tool.
  await status(true);
  await status(); // The owner has the descriptor; no further offer on this message.
  writer = { ...writer, command: randomUUID(), user: "00112233" };
  await status(true);
  await f.close();
});

it("normalizes browser status placeholders without guessing incomplete IDs or losing cursor recovery", async () => {
  const f = fixture();
  const status = f.tools.find((t) => t.name === "cadence_status");
  const runId = randomUUID();
  const base = {
    proposal: false,
    runId: "",
    stepId: "",
    offset: 0,
    digest: "",
  };
  try {
    for (const [input, expected] of [
      [base, {}],
      [{ ...base, proposal: true }, { proposal: true }],
      [
        { ...base, runId, stepId: "s" },
        { runId, stepId: "s" },
      ],
    ]) {
      expect(status.prepareArguments(input)).toEqual(expected);
      expect(status.prepareArguments(expected)).toEqual(expected);
      const p = status.execute("id", input);
      await Promise.resolve();
      expect(f.send.mock.calls.at(-1)[0].args).toEqual(expected);
      f.reply();
      await p;
    }
    for (const args of [
      null,
      [],
      0,
      { run_id: "" },
      { proposal: 1 },
      { offset: "0" },
      { runId: randomUUID(), stepId: "" },
      { proposal: true, stepId: "s" },
    ])
      expect(() => status.prepareArguments(args)).toThrow();
    expect(() => status.prepareArguments({ runId })).toThrow(/stepId/);
    expect(() => status.prepareArguments({ ...base, runId })).toThrow(
      /unchanged/,
    );
    const bad = status.execute("id", { ...base, proposal: true, offset: 4 });
    await Promise.resolve();
    f.reply({
      id: f.send.mock.calls.at(-1)[0].id,
      ok: true,
      text: JSON.stringify({ refused: "invalid", notice: "digest: wrong" }),
    });
    await expect(bad).rejects.toThrow(/digest: wrong/);
    const retry = status.execute("id", { ...base, proposal: true, offset: 4 });
    await Promise.resolve();
    f.reply({
      id: f.send.mock.calls.at(-1)[0].id,
      ok: true,
      text: '{"restarted":true}',
    });
    expect((await retry).content[0].text).toContain("restarted");
  } finally {
    await f.close();
  }
});

it("serialized calls have no cumulative quota", async () => {
  const f = fixture();
  for (let i = 0; i < 24; i++) {
    const result = f.call();
    await Promise.resolve();
    f.reply();
    expect((await result).content[0].text).toBe("observed");
  }
  expect(f.send).toHaveBeenCalledTimes(24);
});

it("queued cancellation refuses dispatch without abandoning an already sent call", async () => {
  const f = fixture();
  const abort = new AbortController();
  const first = f.call(abort.signal);
  await Promise.resolve();
  const queued = f.call(abort.signal);
  const refused = expect(queued).rejects.toThrow("Coordinator canceled");
  let settled = false;
  first.finally(() => {
    settled = true;
  });
  abort.abort();
  await Promise.resolve();
  expect(settled).toBe(false);
  f.reply();
  await first;
  await refused;
  expect(f.send).toHaveBeenCalledTimes(1);
  await expect(f.call(abort.signal)).rejects.toThrow("Coordinator canceled");
});

it("owned close joins sent work, refuses queued sends and then releases listeners", async () => {
  const f = fixture();
  const first = f.call();
  await Promise.resolve();
  const queued = f.call();
  const refused = expect(queued).rejects.toThrow("Coordinator closed");
  let settled = false;
  const closing = f.close().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  await expect(f.call()).rejects.toThrow("Coordinator closed");
  f.reply();
  await first;
  await refused;
  await closing;
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.removeListener).toHaveBeenCalledTimes(2);
});

it.each(["throw", "callback"])(
  "%s send failures release that request and expose only the fixed transport error",
  async (cause) => {
    const f = fixture();
    const fault = new Error("synthetic private transport diagnostic");
    f.send.mockImplementationOnce((_request, callback) => {
      if (cause === "throw") throw fault;
      callback(fault);
    });
    await expect(f.call()).rejects.toThrow("Coordinator request unavailable");
    const next = f.call();
    await Promise.resolve();
    f.reply();
    expect((await next).content[0].text).toBe("observed");
    await f.close();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.removeListener).toHaveBeenCalledTimes(2);
  },
);

it.each(["disconnect", "malformed reply"])(
  "%s closes pending and queued calls without further sends",
  async (cause) => {
    const f = fixture();
    const first = f.call();
    await Promise.resolve();
    const queued = f.call();
    const refused = [first, queued].map((call) =>
      expect(call).rejects.toThrow("Coordinator disconnected"),
    );
    if (cause === "disconnect") f.disconnect();
    else f.reply(null);
    await Promise.all(refused);
    await expect(f.call()).rejects.toThrow("Coordinator disconnected");
    expect(f.send).toHaveBeenCalledTimes(1);
  },
);

it("private auth replies can never satisfy or leak into a coordinator tool with the same ID", async () => {
  const f = fixture();
  const pending = f.call();
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await Promise.resolve();
  f.reply({
    kind: "auth",
    id: f.send.mock.calls[0][0].id,
    ok: true,
    auth: { ok: true, apiKey: "private-canary" },
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  f.reply();
  expect((await pending).content[0].text).toBe("observed");
  await f.close();
});

it("advertises a design batch only for material decisions and separates card labels from their details", async () => {
  const f = fixture();
  try {
    const design = f.tools.find((tool) => tool.name === "cadence_design");
    expect(design.description).toMatch(
      /one batch.*outcome or scope of approval/i,
    );
    expect(design.description).toMatch(/skip this tool if there are none/i);
    expect(design.description).toMatch(
      /request a plan, never authorize execution/i,
    );
    const plan = f.tools.find((tool) => tool.name === "cadence_plan");
    expect(plan.parameters.properties.design.description).toMatch(
      /conditions belong in outcomes/i,
    );
    const outcomes = plan.parameters.properties.outcomes;
    expect(outcomes.description).toMatch(/binding|bind implementation/i);
    expect(outcomes.items.properties.forQuestions.description).toMatch(
      /every answer.*exact selected or custom text/i,
    );
    const question = design.parameters.properties.questions.items.properties;
    expect(question.question.description).toMatch(
      /short question.*one decision.*user's language/i,
    );
    const option = question.options.items.properties;
    expect(option.label.description).toMatch(
      /short label.*outcome.*not implementation steps/i,
    );
    expect(option.cost.description).toMatch(/gives up/i);
    expect(question.recommended.description).toMatch(/option ID/i);
    expect(question.reason.description).toMatch(/why the recommended option/i);
    expect(question.acceptance.description).toMatch(/acceptance item/i);
    expect(question.when.description).toMatch(
      /earlier question ID.*option IDs/i,
    );
  } finally {
    await f.close();
  }
});

it("a repeated design must reach the owner to invalidate a staged replacement before deduplication", async () => {
  const f = fixture();
  const design = f.tools.find((t) => t.name === "cadence_design");
  const first = expect(design.execute("1", { questions: [] })).rejects.toThrow(
    "questions: missing",
  );
  const same = expect(design.execute("2", { questions: [] })).rejects.toThrow(
    "Unchanged invalid design",
  );
  await Promise.resolve();
  f.reply({
    id: 1,
    ok: true,
    text: JSON.stringify({ refused: "invalid", notice: "questions: missing" }),
  });
  await first;
  await Promise.resolve();
  expect(f.send).toHaveBeenCalledTimes(2);
  f.reply({
    id: 2,
    ok: true,
    text: JSON.stringify({
      refused: "invalid",
      notice: "Unchanged invalid design. questions: missing",
    }),
  });
  await same;
  const changed = design.execute("3", { questions: [{ id: "color" }] });
  await Promise.resolve();
  f.reply();
  await changed;
  await f.close();
});
it("only a successful design reply carries its owner-issued publication identity into Pi", async () => {
  const f = fixture();
  const designId = randomUUID();
  for (const [name, reply, details] of [
    ["cadence_design", { designId }, { designId }],
    ["cadence_design", { refused: "forbidden", designId }, undefined],
    ["cadence_design", { notice: designId }, undefined],
    ["cadence_status", { designId }, undefined],
    ["cadence_plan", { designId }, undefined],
  ]) {
    const pending = f.tools
      .find((tool) => tool.name === name)
      .execute(
        "call",
        name === "cadence_status" ? {} : { designId: randomUUID() },
      );
    await Promise.resolve();
    f.reply({
      id: f.send.mock.calls.at(-1)[0].id,
      ok: true,
      text: JSON.stringify(reply),
    });
    expect((await pending).details).toEqual(details);
  }
  await f.close();
});
it("the browser SDK knowledge tool rejects wrong types before SDK coercion", async () => {
  const f = fixture();
  try {
    const tool = f.tools.find((t) => t.name === "cadence_knowledge");
    expect(
      tool.prepareArguments({
        checkout: [],
        path: "package.json",
        match: " verify ",
        section: "",
        investigation: "",
      }),
    ).toEqual({ path: "package.json", match: " verify " });
    // The historical call repeatedly included every optional field.
    expect(
      tool.prepareArguments({
        checkout: ["node_modules", "web/node_modules"],
        path: "",
        section: "",
        match: "",
        investigation: "",
      }),
    ).toEqual({ checkout: ["node_modules", "web/node_modules"] });
    expect(() => tool.prepareArguments({ checkout: "node_modules" })).toThrow(
      "checkout",
    );
    // Optional null/undefined placeholders are ignored instead of rejected.
    expect(
      tool.prepareArguments({
        checkout: null,
        path: "package.json",
        section: null,
        match: undefined,
        investigation: null,
      }),
    ).toEqual({ path: "package.json" });
    expect(() =>
      tool.prepareArguments({
        checkout: null,
        path: null,
        section: null,
        match: null,
        investigation: null,
      }),
    ).toThrow("no lookup selected");
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("invokes process.send bound to process so Node 24 native IPC never throws unbound receiver TypeError", async () => {
  const listeners = new Map();
  vi.spyOn(process, "on").mockImplementation((event, listener) => {
    listeners.set(event, listener);
    return process;
  });
  let receivedThis;
  let capturedRequest;
  const strictProcess = {
    ...process,
    connected: true,
    send(request, callback) {
      receivedThis = this;
      if (this !== strictProcess || !this.connected)
        throw new TypeError(
          "Cannot read properties of undefined (reading 'connected')",
        );
      capturedRequest = request;
      callback(null);
      return true;
    },
    removeListener: vi.fn((event, _listener) => {
      listeners.delete(event);
    }),
  };
  vi.stubGlobal("process", strictProcess);
  const kit = createCoordinatorTools();
  try {
    const status = kit.tools.find((t) => t.name === "cadence_status");
    const pending = status.execute("call-1", {});
    await Promise.resolve();
    expect(receivedThis).toBe(strictProcess);
    expect(capturedRequest.name).toBe("cadence_status");
    listeners.get("message")({
      id: capturedRequest.id,
      ok: true,
      text: "ok",
    });
    expect((await pending).content[0].text).toBe("ok");
  } finally {
    await kit.close();
  }
});
