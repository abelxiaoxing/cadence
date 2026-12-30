import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { buildGoalContract } from "../src/service/contracts/epic.ts";
import { hash } from "../src/service/private-files.ts";
import { declaredAssets } from "../src/service/workflows/asset-declarations.ts";
import {
  formatVerifierRepairFeedback,
  runIndependentVerifier,
} from "../src/service/workflows/independent-verifier.ts";
import {
  assertVisualLanding,
  checkVisualEvidence,
} from "../src/service/workflows/visual-evidence.ts";
import { projectToolImages } from "../src/tool-image-budget.ts";
import { createWorkerToolkit } from "../src/worker-toolkit.ts";
import { VisualReview, visualRefusal } from "../src/worker-visual.ts";
import { bindWorkerWorkspace } from "../src/worker-workspace.ts";
import { repository } from "./helpers/delivery-engine.ts";
import { pngBytes } from "./helpers/images.ts";
import { fixtureRuntime } from "./helpers/worker-runtime.ts";

const data =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const bytes = Buffer.from(data, "base64");
const baseUrl = "http://127.0.0.1:8123/v1";
const model = {
  api: "openai-responses",
  baseUrl,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const path = "screen.png";
const marker = `[visual-local:${path}]`;
const acceptance = (a) =>
  buildGoalContract({
    goal: "Check responsive layout",
    spec: `## Milestones\n- [m1] First — ${a}\n- [m2] Next — [preserve-asset:model.blend]`,
    delivery: "local-merge",
    strict: true,
  });
const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

it("binds only exact acceptance paths to their own milestone, not prose, credentials or other waves", () => {
  const contract = acceptance(`Inspect ${marker} and ${marker}`);
  expect(declaredAssets(contract, ["m1"])).toEqual({
    visual: [path],
    assets: [path],
  });
  expect(declaredAssets(contract, ["m2"])).toEqual({
    visual: [],
    assets: ["model.blend"],
  });
  expect(
    declaredAssets(acceptance("The game uses screenshots"), ["m1"]).assets,
  ).toEqual([]);
  for (const name of [
    "../screen.png",
    "/etc/screen.png",
    "a\\b.png",
    ".git/screen.png",
    ".pi/frame.png",
    "file:///screen.png",
    "a.svg",
    "node_modules/a.png",
    "a*.png",
  ]) {
    expect(() =>
      declaredAssets(acceptance(`[visual-local:${name}]`)),
    ).toThrow();
  }
  expect(() =>
    declaredAssets(acceptance("[preserve-asset:credentials.json]")),
  ).toThrow();
});

it("refuses unavailable image input, unsupported transport, proxies and nonzero prices before any request", () => {
  const runtime = fixtureRuntime();
  expect(visualRefusal(model, runtime, false)).toBeUndefined();
  for (const different of [
    { input: ["text"] },
    { api: "unknown" },
    { cost: undefined },
    { cost: { ...model.cost, output: 1 } },
    { cost: { ...model.cost, tiers: [{ ...model.cost, cacheWrite: 1 }] } },
    { baseUrl: "http://127.0.0.1@outside.invalid" },
    { baseUrl: "https://localhost.invalid" },
    { inputLimits: { images: { maxPerRequest: 0 } } },
  ])
    expect(visualRefusal({ ...model, ...different }, runtime, false)).toMatch(
      /^visual-/u,
    );
  expect(visualRefusal(model, runtime, true)).toContain("direct");
  expect(
    visualRefusal(model, fixtureRuntime({ defaultTools: ["ls"] }), false),
  ).toContain("disabled");
  runtime.settings.images.blockImages = true;
  expect(visualRefusal(model, runtime, false)).toContain("disabled");
});

function responses(messages) {
  return JSON.stringify({
    input: messages.map((m) => ({
      type: "function_call_output",
      call_id: m.toolCallId.split("|", 1)[0],
      output: m.content.map((block) =>
        block.type === "image"
          ? {
              type: "input_image",
              image_url: `data:${block.mimeType};base64,${block.data}`,
            }
          : { type: "input_text", text: block.text },
      ),
    })),
  });
}

function review(
  paths = [path],
  resize = async () => ({ data, mimeType: "image/png", width: 1, height: 1 }),
) {
  const cwd = mkdtempSync(join(tmpdir(), "visual-review-"));
  for (const name of paths) writeFileSync(join(cwd, name), bytes);
  const visual = new VisualReview(cwd, paths, baseUrl, resize, true);
  const kit = createWorkerToolkit({
    purpose: "verify",
    visual,
    runtime: fixtureRuntime(),
    workspace: bindWorkerWorkspace(cwd),
    secrets: [],
    fail: vi.fn(),
  });
  const defs = kit.definitions();
  cleanup.push(async () => {
    await kit.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const read = async (name, id = name) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    isError: false,
    timestamp: 1,
    ...(await defs.find((t) => t.name === "read").execute(id, { path: name })),
  });
  const send = vi.fn(async () => new Response("ok"));
  const request = async (
    messages,
    reason = "toolUse",
    body = responses(messages),
  ) => {
    const transport = visual.transport(messages, send);
    await transport(baseUrl, { body });
    visual.assistantEnd(reason);
  };
  const submit = async (tag = "visual:observation", files = paths) => {
    const result = await defs
      .find((t) => t.name === "cadence_verdict")
      .execute("submit", {
        verdict: "approved",
        summary: "No issue",
        findings: files.map((name) => ({
          severity: "minor",
          path: name,
          detail: "The button crosses the panel edge",
          acceptanceRef: tag,
        })),
      });
    return checkVisualEvidence(cwd, paths, result.details);
  };
  return { cwd, kit, read, visual, request, submit, send };
}

it("binds projected pixels to a successful response and the unchanged checkout, not a read, retry, fabricated hash or suggestion", async () => {
  const { cwd, kit, read, visual, request, submit, send } = review();
  expect(kit.active()).toEqual([
    "read",
    "grep",
    "find",
    "ls",
    "cadence_verdict",
  ]);
  const omitted = await read(path);
  expect((await submit()).verdict).toBe("escalate");
  await request([omitted], "toolUse", "{}");
  expect((await submit()).verdict).toBe("escalate");
  // The omitted result is now historical. A new read can be retried within
  // its own pending batch, not resurrected from a previous successful turn.
  const message = await read(path);
  await request([message], "error");
  expect((await submit()).verdict).toBe("escalate");
  await expect(
    visual.transport([message], send)("https://outside.invalid"),
  ).rejects.toThrow("destination");
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][1].redirect).toBe("error");
  await request([message]);
  expect(
    (await submit(`visual:observation:sha256:${hash(bytes)}`)).verdict,
  ).toBe("escalate");
  expect((await submit("visual:suggestion")).verdict).toBe("escalate");
  const verdict = await submit();
  expect(verdict.verdict).toBe("approved");
  expect(verdict.findings[0].acceptanceRef).toBe(
    `visual:observation:sha256:${hash(bytes)}`,
  );
  const rejected = await submit("visual:issue");
  expect(rejected.verdict).toBe("changes_requested");
  const feedback = formatVerifierRepairFeedback({ ...rejected, attempt: 1 });
  expect(feedback).toContain("button crosses");
  expect(feedback).not.toContain(data);
  const live = {
    abort: new AbortController(),
    proposal: { plan: { contract: acceptance(marker) } },
    waveDetail: { verifierVerdict: verdict },
  };
  await assertVisualLanding(live, cwd);
  writeFileSync(join(cwd, path), "new version");
  expect((await submit()).verdict).toBe("escalate");
  await expect(assertVisualLanding(live, cwd)).rejects.toMatchObject({
    code: "stale",
  });
});

it("never credits a third omitted image, even with identical pixels; accepts a separate successful batch", async () => {
  const paths = [path, "b.png", "c.png"];
  const { read, request, submit } = review(paths);
  const messages = await Promise.all(paths.map((name) => read(name)));
  await request(await projectToolImages(messages, {}, vi.fn()));
  expect((await submit()).verdict).toBe("escalate");
  await request([await read(path)]);
  expect((await submit()).verdict).toBe("approved");
});

it("ignores lookalike text, tool arguments, other calls and historical pixels even with reused IDs", async () => {
  const { read, request, submit } = review();
  const uri = `data:image/png;base64,${data}`;
  const output = { type: "input_image", image_url: uri };
  const history = {
    type: "function_call_output",
    call_id: "call",
    output: [output],
  };
  for (const payload of [
    { messages: [{ role: "user", content: uri }] },
    {
      messages: [
        { role: "assistant", content: [{ type: "tool_use", input: { data } }] },
      ],
    },
    { input: [{ ...history, call_id: "other" }] },
    {
      input: [
        history,
        { type: "function_call", call_id: "call" },
        { ...history, output: "omitted" },
      ],
    },
    { input: [{ ...history, output: [{ type: "input_text", text: uri }] }] },
  ]) {
    await request(
      [await read(path, "call|item")],
      "toolUse",
      JSON.stringify(payload),
    );
    expect((await submit()).verdict).toBe("escalate");
  }
  await request([await read(path, "call|item")]);
  expect((await submit()).verdict).toBe("approved");
});

it("refuses credentialed or non-HTTP destinations and never carries an old response into a new attempt", async () => {
  const { visual, read, submit, send } = review();
  const messages = [await read(path)];
  const stale = visual.transport(messages, send);
  for (const url of [
    "http://name:password@127.0.0.1:8123/",
    "blob:http://127.0.0.1:8123/object",
    "http://127.0.0.1:8124/",
  ])
    await expect(stale(url)).rejects.toThrow("destination");
  expect(send).not.toHaveBeenCalled();
  const current = visual.transport(messages, send);
  await stale(baseUrl, { body: responses(messages) });
  await current(baseUrl, { body: "{}" });
  visual.assistantEnd("toolUse");
  expect((await submit()).verdict).toBe("escalate");
});

it("binds identical previews to their own result, not a missing neighbor or a colliding call ID", async () => {
  const other = "next.png";
  const { read, request, submit } = review([path, other]);
  const first = await read(path);
  const second = await read(other);
  await request(
    [first, second],
    "toolUse",
    responses([first, { ...second, content: [] }]),
  );
  await request([await read(path)]);
  expect((await submit()).verdict).toBe("escalate");
  const duplicates = await Promise.all([
    read(path, "same"),
    read(other, "same"),
  ]);
  await request(duplicates);
  await request([await read(path)]);
  expect((await submit()).verdict).toBe("escalate");
  await request([await read(other)]);
  expect((await submit()).verdict).toBe("approved");
});

it("uses the latest delivered bytes for repeated reads and checks every suggestion digest regardless of order", async () => {
  const { cwd, read, request, submit } = review();
  const first = await read(path, "before");
  const next = pngBytes();
  writeFileSync(join(cwd, path), next);
  await request([first, await read(path, "after")]);
  const approved = await submit();
  expect(approved.verdict).toBe("approved");
  expect(approved.findings[0].acceptanceRef).toBe(
    `visual:observation:sha256:${hash(next)}`,
  );
  const suggestion = {
    ...approved.findings[0],
    acceptanceRef: `visual:suggestion:sha256:${hash(bytes)}`,
  };
  approved.findings.unshift(suggestion);
  expect((await checkVisualEvidence(cwd, [path], approved)).verdict).toBe(
    "escalate",
  );
  suggestion.acceptanceRef = `visual:suggestion:sha256:${hash(next)}`;
  expect((await checkVisualEvidence(cwd, [path], approved)).verdict).toBe(
    "approved",
  );
});

it("accepts only current tool attachments in Anthropic Messages and grouped Chat Completions", async () => {
  const { read, request, submit } = review([path, "second.png"]);
  const source = { type: "base64", media_type: "image/png", data };
  const anthropic = {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "first",
        content: [{ type: "image", source }],
      },
    ],
  };
  await request(
    [await read(path, "first")],
    "toolUse",
    JSON.stringify({ messages: [anthropic] }),
  );
  const tool = {
    role: "tool",
    tool_call_id: "second",
    content: "Second tool result",
  };
  const attachment = {
    type: "image_url",
    image_url: { url: `data:image/png;base64,${data}` },
  };
  const images = {
    role: "user",
    content: [
      { type: "text", text: "Attached image(s) from tool result:" },
      attachment,
    ],
  };
  await request(
    [await read("second.png", "second")],
    "toolUse",
    JSON.stringify({ messages: [tool, images, tool] }),
  );
  expect((await submit()).verdict).toBe("escalate");
  await request(
    [await read("second.png", "second")],
    "toolUse",
    JSON.stringify({ messages: [tool, images] }),
  );
  expect((await submit()).verdict).toBe("approved");
  await request(
    [await read(path, "first"), await read("second.png", "second")],
    "toolUse",
    JSON.stringify({
      messages: [{ ...tool, tool_call_id: "first" }, tool, images],
    }),
  );
  await request([await read(path)]);
  expect((await submit()).verdict).toBe("escalate");
});

it("rejects an unwitnessed approval in the existing Wave review step and uses owner check IDs, not model text", async () => {
  const repo = repository();
  const d = repo.delivery("Verify a screenshot");
  cleanup.push(() => {
    d.live.delivery.finish();
    rmSync(repo.home, { recursive: true, force: true });
  });
  await d.create();
  const { live, proposal, cwd } = d;
  const { runner, store } = d.engine;
  const contract = acceptance(marker);
  live.epic = {
    contract,
    currentWave: 0,
    waves: [{ milestoneIds: ["m1"], baseCommit: d.base, tasks: [] }],
  };
  live.run.steps.push({
    id: "owner-test",
    status: "completed",
    kind: "check",
    text: "ok",
  });
  const worker = vi
    .spyOn(runner, "worker")
    .mockImplementation(async (...args) => {
      expect(args[4]).toBe(true);
      expect(args[7]).toBe("review");
      expect(args[11]).toEqual([path]);
      expect(args[3]).toContain("visual:observation");
      const step = runner.step(live, "review", "review");
      const result = {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        text: JSON.stringify({
          verdict: "approved",
          summary: "Claimed",
          findings: [],
          checkedCommands: ["invented"],
        }),
      };
      return { result, step };
    });
  const { verdict, step } = await runIndependentVerifier({
    store,
    runner,
    live,
    cwd,
    proposal,
    attempt: 1,
  });
  expect(worker).toHaveBeenCalledTimes(1);
  expect(step.status).toBe("rejected");
  expect(verdict.verdict).toBe("escalate");
  expect(verdict.checkedCommands).toEqual(["owner-test"]);
  expect(verdict.findings[0]).toMatchObject({
    path,
    severity: "blocker",
    acceptanceRef: "visual:unverified",
  });
});

it("rejects unsafe and damaged evidence and never includes decoder details in the report", async () => {
  const { read, cwd, submit } = review([path], async () => {
    throw new Error("private decoder bytes");
  });
  const file = join(cwd, path);
  await expect(read(path)).rejects.toThrow(
    /^Visual evidence unavailable or unsafe/,
  );
  writeFileSync(file, "not an image");
  await expect(read(path)).rejects.toThrow("unavailable");
  writeFileSync(file, bytes);
  linkSync(file, join(cwd, "hardlink"));
  await expect(read(path)).rejects.toThrow("unavailable");
  rmSync(file);
  await expect(read(path)).rejects.toThrow("unavailable");
  const result = await submit();
  expect(result.verdict).toBe("escalate");
  expect(JSON.stringify(result)).not.toContain("private decoder bytes");
});
