import { randomUUID } from "node:crypto";
import { normalizeContext, validateToolArguments } from "@earendil-works/pi-ai";
import { stream as anthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { stream as google } from "@earendil-works/pi-ai/api/google-generative-ai";
import { stream as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { afterEach, expect, it, vi } from "vitest";
import { CoordinatorGuard } from "../src/coordinator-status.ts";
import {
  createCoordinatorTools,
  deliverParameters,
  WRITER_PIN,
} from "../src/coordinator-tools.ts";
import { newDesign } from "../src/service/contracts/design.ts";
import { workflowPlanInput } from "../src/service/contracts/workflow.ts";
import { designQuestionsFixture } from "./helpers/design-questions.ts";
import { plan } from "./helpers/workflow-plan.ts";

// Explicit IPC seam: no SDK, owner or real process channel.
afterEach(() => vi.restoreAllMocks());
function fixture(writerDelivery, guard, options) {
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
  const kit = createCoordinatorTools(writerDelivery, guard, options);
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
  const step = f.tools.find((t) => t.name === "cadence_step");
  const runId = randomUUID();
  try {
    for (const [input, expected] of [
      [{}, {}],
      [{ runId: "" }, {}],
      [{ runId: null }, {}],
      [{ runId: false }, {}],
      [{ runId: 0 }, {}],
      [{ runId }, { runId }],
    ]) {
      expect(status.prepareArguments(input)).toEqual(expected);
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
      { proposal: true },
      { runId: "not-a-uuid" },
      { runId, stepId: "s" },
      { runId, continuation: true },
      { design: true },
      { stepId: "orphan" },
    ])
      expect(() => status.prepareArguments(args)).toThrow();
    expect(() => status.prepareArguments({ stepId: "orphan" })).toThrow(
      /unchanged.*cadence_step/i,
    );

    // Single-purpose cadence_step with 1-based page & optional transcript, no offset/digest.
    for (const [input, expected] of [
      [
        { runId, stepId: "s" },
        { runId, stepId: "s" },
      ],
      [
        { runId, stepId: "s", page: 0, transcript: false },
        { runId, stepId: "s" },
      ],
      [
        { runId, stepId: "s", page: null, transcript: "" },
        { runId, stepId: "s" },
      ],
      [
        { runId, stepId: "s", page: 2 },
        { runId, stepId: "s", page: 2 },
      ],
      [
        { runId, stepId: "s", transcript: true, page: 1 },
        { runId, stepId: "s", transcript: true, page: 1 },
      ],
    ]) {
      expect(step.prepareArguments(input)).toEqual(expected);
      const p = step.execute("step-call", input);
      await Promise.resolve();
      expect(f.send.mock.calls.at(-1)[0]).toMatchObject({
        name: "cadence_step",
        args: expected,
      });
      f.reply();
      await p;
    }
    for (const [bad, field] of [
      [{ runId }, "stepId"],
      [{ stepId: "s" }, "runId"],
      [{ runId, stepId: "s", offset: 0 }, "offset"],
      [{ runId, stepId: "s", digest: "a".repeat(64) }, "digest"],
      [{ runId, stepId: "s", page: -1 }, "page"],
      [{ runId, stepId: "s", page: "2" }, "page"],
      [{ runId, stepId: "s", transcript: "true" }, "transcript"],
    ])
      expect(() => step.prepareArguments(bad)).toThrow(field);
  } finally {
    await f.close();
  }
});

function parse(tool, args) {
  return validateToolArguments(tool, {
    name: tool.name,
    id: "test",
    type: "toolCall",
    arguments: tool.prepareArguments ? tool.prepareArguments(args) : args,
  });
}

it("accepts full-field plans without converting invalid raw execution inputs", async () => {
  const f = fixture();
  const tool = f.tools.find((t) => t.name === "cadence_deliver");
  try {
    // Non-continuable conversation prunes continueFrom (6 core fields).
    expect(Object.keys(tool.parameters.properties)).toEqual([
      "goal",
      "spec",
      "checks",
      "delivery",
      "installs",
      "limits",
    ]);
    expect(tool.parameters.properties).not.toHaveProperty("continueFrom");

    // Continuable conversation exposes continueFrom (7 core fields).
    const continuableSchema = deliverParameters({ continuable: true });
    expect(Object.keys(continuableSchema.properties)).toEqual([
      "goal",
      "spec",
      "checks",
      "delivery",
      "installs",
      "limits",
      "continueFrom",
    ]);

    const slim = {
      goal: "Add slim protocol",
      spec: "## Milestones\n- [m1] Protocol — works\n## Acceptance\nTests pass.",
      checks: ["bun test"],
    };
    const read = (extra) =>
      workflowPlanInput(parse(tool, { ...slim, ...extra }));

    // Empty placeholders, stringified arrays, and double-escaped JSON are absorbed.
    const absorbed = read({
      checks: '["bun test"]',
      delivery: "",
      installs: null,
      limits: "",
      continueFrom: false,
    });
    expect(absorbed.delivery).toBe("local-merge");
    expect(absorbed.policy).toEqual({ installs: false });
    expect(absorbed.checks).toEqual([
      { name: "bun-test", command: "bun test", tier: "fast" },
    ]);
    expect(absorbed.contract?.goal).toBe(slim.goal);

    // Structured check object without name derives name cleanly.
    const extended = read({
      checks: [
        {
          command: "bun run verify",
          tier: "integration",
          scope: "integration-only",
          exclusive: true,
          resourceLock: "db-1",
          outputAssertions: { mustMatch: ["passed"] },
        },
      ],
      limits: '{"maxWaves": 3, "maxParallel": 2}',
    });
    expect(extended.checks[0]).toMatchObject({
      name: "bun-run-verify",
      command: "bun run verify",
      tier: "integration",
      scope: "integration-only",
      exclusive: true,
      resourceLock: "db-1",
      outputAssertions: { mustMatch: ["passed"] },
    });
    expect(extended.limits?.maxWaves).toBe(3);

    // Security boundaries and real semantic errors are strictly rejected.
    const invalid = { ...slim, checks: [{ name: "c", command: true }] };
    expect(() => parse(tool, invalid)).toThrow(
      /^Invalid coordinator input: checks\[0\].command/,
    );
    expect(() => parse(tool, invalid)).toThrow(
      /unchanged.*checks\[0\].command/i,
    );
    for (const value of [0, 1, "true", "false"]) {
      expect(() => parse(tool, { ...slim, installs: value })).toThrow(
        "installs",
      );
      expect(() =>
        parse(tool, { ...slim, policy: { installs: value } }),
      ).toThrow("policy.installs");
    }
    for (const [path, extra] of [
      ["delivery", { delivery: "git-push" }],
      ["checks", { checks: 123 }],
      ["checks", { checks: { command: "node -v" } }],
      [
        "checks[0].timeoutMs",
        { checks: [{ command: "node -v", timeoutMs: 1000.9 }] },
      ],
      ["checks[0].tier", { checks: [{ command: "node -v", tier: "medium" }] }],
      [
        "checks[0].scope",
        { checks: [{ command: "node -v", scope: "global" }] },
      ],
      ["limits.maxWaves", { limits: { maxWaves: "4" } }],
      ["testFile", { testFile: null }],
      ["testFiles", { testFiles: null }],
      ["runnerInputs", { runnerInputs: null }],
      ["tasks", { tasks: [] }],
    ])
      expect(() => parse(tool, { ...slim, ...extra })).toThrow(path);

    // Legacy 18-field callers still pass cleanly through preparePlanArguments.
    const legacy = {
      ...plan(),
      policy: { installs: null },
      parallel: false,
      checks: [
        { name: "check", command: "node -v", timeoutMs: null, tier: null },
      ],
      build: null,
      links: null,
      outcomes: [],
      acceptanceKind: null,
    };
    const parsedLegacy = workflowPlanInput(parse(tool, legacy));
    expect(parsedLegacy.goal).toBe(legacy.goal);
    expect(parsedLegacy).not.toHaveProperty("links");
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("only asks questions even for full-field providers and rejects obsolete tool inputs", async () => {
  const f = fixture();
  const tool = f.tools.find((t) => t.name === "cadence_design");
  try {
    const questions = designQuestionsFixture.map((q) => ({
      ...q,
      when: q.when ?? null,
    }));
    const ask = (args) => newDesign(randomUUID(), parse(tool, args));
    expect(ask({ questions }).questions).toEqual(designQuestionsFixture);
    for (const agreement of [null, { ...plan(), outcomes: [] }])
      expect(() => ask({ questions, agreement })).toThrow(
        /agreement:.*cadence_deliver/,
      );
    for (const outcome of [null, {}])
      expect(() =>
        ask({
          questions: questions.map((q) => ({
            ...q,
            options: q.options.map((o) => ({ ...o, outcome })),
          })),
        }),
      ).toThrow(/options\[0\].outcome:.*cadence_deliver/);
    expect(Object.keys(tool.parameters.properties)).toEqual([
      "next",
      "questions",
    ]);
    expect(
      tool.parameters.properties.questions.items.properties.options.items
        .properties,
    ).not.toHaveProperty("outcome");
  } finally {
    await f.close();
  }
});

it("uses Pi preferred strict declarations only where supported (real adapters, no network)", async () => {
  const f = fixture();
  const tools = f.tools.map(
    ({ name, description, parameters, constrainedSampling }) => ({
      name,
      description,
      parameters,
      constrainedSampling,
    }),
  );
  await f.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const context = normalizeContext({
    tools,
    messages: [{ role: "user", content: "test", timestamp: 1 }],
  });
  async function payload(stream, api, compat) {
    let seen;
    const model = {
      id: "gemini-3-pro-preview",
      name: "test",
      baseUrl: "https://example.invalid",
      api,
      provider: "fixture",
      input: ["text"],
      output: ["text"],
      reasoning: false,
      maxTokens: 4096,
      contextWindow: 64000,
      compat,
    };
    const end = await stream(model, context, {
      apiKey: "offline-fixture",
      client: {},
      onPayload(p) {
        seen = p;
        throw Error("offline");
      },
    }).result();
    expect(seen, end.errorMessage).toBeDefined();
    return seen;
  }
  for (const supportsStrictMode of [undefined, false, true]) {
    const p = await payload(
      responses,
      "openai-responses",
      supportsStrictMode === undefined ? undefined : { supportsStrictMode },
    );
    expect(p.tools).toHaveLength(7);
    for (const tool of p.tools) {
      const singleRequired = tool.name === "cadence_knowledge";
      expect(tool.strict, tool.name).toBe(
        supportsStrictMode ? singleRequired : undefined,
      );
      if (tool.name === "cadence_status") {
        expect(tool.parameters.required ?? []).not.toContain("runId");
      }
      if (tool.name === "cadence_step") {
        expect(tool.parameters.required ?? []).not.toContain("page");
        expect(tool.parameters.required ?? []).not.toContain("transcript");
      }
      if (tool.name === "cadence_deliver") {
        expect(tool.parameters.required ?? []).not.toContain("checks");
        expect(tool.parameters.required ?? []).not.toContain("delivery");
      }
    }
  }
  for (const supportsStrictTools of [false, true]) {
    const p = await payload(anthropic, "anthropic-messages", {
      supportsStrictTools,
    });
    expect(p.tools).toHaveLength(7);
    for (const tool of p.tools)
      expect(!!tool.strict, tool.name).toBe(
        supportsStrictTools && tool.name === "cadence_knowledge",
      );
  }
  const g = await payload(google, "google-generative-ai");
  expect(g.config.toolConfig.functionCallingConfig.mode).toBe("VALIDATED");
  for (const t of g.config.tools[0].functionDeclarations)
    expect(t.parametersJsonSchema.additionalProperties === false, t.name).toBe(
      t.name === "cadence_knowledge",
    );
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
  const f = fixture(undefined, new CoordinatorGuard({ continuable: true }));
  try {
    const design = f.tools.find((tool) => tool.name === "cadence_design");
    expect(design.description).toMatch(/one batch.*product or design choices/i);
    expect(design.description).toMatch(
      /skip this tool if.*no material ambiguities/i,
    );
    expect(design.description).toMatch(/next:\s*"discuss"/i);
    const deliver = f.tools.find((tool) => tool.name === "cadence_deliver");
    expect(deliver.description).toMatch(/without polling cadence_status/i);
    expect(deliver.parameters.properties).toHaveProperty("continueFrom");

    // Every top-level parameter of every coordinator tool carries a clear description.
    for (const tool of f.tools) {
      for (const [key, prop] of Object.entries(tool.parameters.properties)) {
        expect(
          typeof prop.description === "string" &&
            prop.description.trim().length > 5,
          `${tool.name}.${key} missing description`,
        ).toBe(true);
      }
    }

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
    ["cadence_deliver", { designId }, undefined],
  ]) {
    const pending = f.tools
      .find((tool) => tool.name === name)
      .execute(
        "call",
        name === "cadence_status"
          ? {}
          : name === "cadence_deliver"
            ? { goal: "g", spec: "s" }
            : { designId: randomUUID() },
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
    expect(Object.keys(tool.parameters.properties)).toEqual(["investigation"]);
    const id = randomUUID();
    expect(tool.prepareArguments({ investigation: id })).toEqual({
      investigation: id,
    });
    for (const [args, pattern] of [
      [{ path: "package.json" }, /read\/grep\/find\/ls/i],
      [{ path: "AGENTS.md", section: "Core" }, /read\/grep\/find\/ls/i],
      [{ path: "src/index.ts", match: "foo" }, /read\/grep\/find\/ls/i],
      [{ checkout: ["node_modules"] }, /injected in coordinator context/i],
      [{ investigation: "" }, /investigation/i],
      [{ investigation: "not-a-uuid" }, /investigation/i],
      [{}, /investigation/i],
    ])
      expect(() => tool.prepareArguments(args)).toThrow(pattern);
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
