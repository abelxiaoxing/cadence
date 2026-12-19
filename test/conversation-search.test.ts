import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONVERSATION_SEARCH_QUERY_BYTES,
  decodeWorkbenchRead,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import { ConversationRecords } from "../src/service/conversation-records.ts";
import {
  ConversationSearchLimiter,
  searchConversations,
} from "../src/service/conversation-search.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { wireRequest } from "../src/service-wire.ts";
import { LIMITS, utf8Bytes } from "../src/worker-public.ts";
import { seedPiSessions } from "./helpers/retained-conversations.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function writeSession(
  dir: string,
  id: string,
  entries: Record<string, unknown>[],
) {
  const path = join(dir, `${id}.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id,
    timestamp: new Date().toISOString(),
    cwd: dir,
  };
  writeFileSync(
    path,
    `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
  return path;
}

describe("conversation-search contract and bypass streaming scanner", () => {
  it("enforces UTF-8 byte cap <= 200 so full CJK query + cursor ALWAYS stays GET (never flips to POST on cold projects)", () => {
    const cjk66 = "中".repeat(66); // 198 UTF-8 bytes
    expect(utf8Bytes(cjk66)).toBe(198);
    const request = decodeWorkbenchRead({
      kind: "conversation-search",
      query: cjk66,
      conversationId: randomUUID(),
      leaf: "a1b2c3d4",
      includeTools: true,
      after: { id: randomUUID(), updatedAt: 1735000000000 },
    });
    const wire = wireRequest("workbenchRead", request);
    expect(wire.method).toBe("GET");
    expect(utf8Bytes(wire.path)).toBeLessThan(LIMITS.headerBytes / 4);

    // 67 CJK chars = 201 UTF-8 bytes > 200: strictly rejected by decoder.
    const cjk67 = "中".repeat(67);
    expect(utf8Bytes(cjk67)).toBeGreaterThan(CONVERSATION_SEARCH_QUERY_BYTES);
    expect(() =>
      decodeWorkbenchRead({ kind: "conversation-search", query: cjk67 }),
    ).toThrow();
  });

  it("redacts secrets BEFORE matching (no search oracle), skips inline base64 images, and aligns branch ordinals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadence-search-"));
    dirs.push(dir);
    const id = randomUUID();
    const secret = "sk-live-SUPERSECRET999";
    const path = writeSession(dir, id, [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user", content: "First question with needle-alpha" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:01Z",
        message: {
          role: "assistant",
          content: [
            { type: "image", data: "needle-alpha-inside-base64-image" },
            { type: "text", text: `Leaked key ${secret} and visible text` },
            {
              type: "toolCall",
              id: "tc1",
              name: "bash",
              arguments: { command: "echo needle-tool" },
            },
          ],
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "a1",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user", content: "Second turn needle-alpha" },
      },
    ]);

    const sessions = [{ id, title: "Demo Chat", updatedAt: 2000, path }];

    // Searching for the secret literal returns ZERO hits (redacted before matching).
    const secretProbe = await searchConversations({
      sessions,
      query: "SUPERSECRET999",
      secrets: [secret],
      assertCurrent: () => {},
    });
    expect(secretProbe.hits).toEqual([]);

    // Inline base64 image block is skipped; ordinals align with turns (0 and 1).
    const alpha = await searchConversations({
      sessions,
      query: "needle-alpha",
      conversationId: id,
      leaf: "u2",
      secrets: [secret],
      assertCurrent: () => {},
    });
    expect(decodeWorkbenchResult(alpha)).toEqual(alpha);
    expect(alpha.hits.map((h) => [h.ordinal, h.turnId, h.role])).toEqual([
      [0, "u1", "user"],
      [1, "u2", "user"],
    ]);

    // Tool search respects includeTools toggle.
    const withTools = await searchConversations({
      sessions,
      query: "needle-tool",
      conversationId: id,
      includeTools: true,
      secrets: [],
      assertCurrent: () => {},
    });
    expect(withTools.hits).toHaveLength(1);
    expect(withTools.hits[0]).toMatchObject({
      ordinal: 0,
      role: "tool",
      toolName: "bash",
    });

    const withoutTools = await searchConversations({
      sessions,
      query: "needle-tool",
      conversationId: id,
      includeTools: false,
      secrets: [],
      assertCurrent: () => {},
    });
    expect(withoutTools.hits).toHaveLength(0);
  });

  it("paginates cross-conversation scans via composite (updatedAt, id) cursor and enforces concurrency cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadence-search-page-"));
    dirs.push(dir);
    const id1 = randomUUID();
    const id2 = randomUUID();
    const p1 = writeSession(dir, id1, [
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user", content: "shared-token newest" },
      },
    ]);
    const p2 = writeSession(dir, id2, [
      {
        type: "message",
        id: "m2",
        parentId: null,
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user", content: "shared-token older" },
      },
    ]);
    const sessions = [
      { id: id1, title: "Newest", updatedAt: 5000, path: p1 },
      { id: id2, title: "Older", updatedAt: 4000, path: p2 },
    ];
    const page1 = await searchConversations({
      sessions,
      query: "shared-token",
      secrets: [],
      assertCurrent: () => {},
      budgets: { maxFiles: 1 },
    });
    expect(page1.hits.map((h) => h.conversationId)).toEqual([id1]);
    expect(page1.truncated).toBe(true);
    expect(page1.next).toEqual({ id: id1, updatedAt: 5000 });

    const page2 = await searchConversations({
      sessions,
      query: "shared-token",
      after: page1.next,
      secrets: [],
      assertCurrent: () => {},
      budgets: { maxFiles: 1 },
    });
    expect(page2.hits.map((h) => h.conversationId)).toEqual([id2]);
    expect(page2.truncated).toBe(false);
    expect(page2.next).toBeNull();

    // Concurrency gate matches LIMITS.searchReaders = 2.
    const limiter = new ConversationSearchLimiter(2);
    let release1!: () => void;
    let release2!: () => void;
    const pA = limiter.run(
      undefined,
      () =>
        new Promise<void>((r) => {
          release1 = r;
        }),
    );
    const pB = limiter.run(
      undefined,
      () =>
        new Promise<void>((r) => {
          release2 = r;
        }),
    );
    await expect(
      limiter.run(undefined, async () => "overflow"),
    ).rejects.toMatchObject({ code: "capacity" });
    release1();
    release2();
    await Promise.all([pA, pB]);
  });

  it("streams multi-byte UTF-8 across the 64 KiB chunk boundary without corruption and skips redacted thinking blocks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadence-search-utf8-"));
    dirs.push(dir);
    const id = randomUUID();
    const header = JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: new Date().toISOString(),
      cwd: dir,
    });
    // Position a 3-byte Chinese needle so it straddles byte 65536 across chunks.
    const prefix = `{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-01T00:00:00Z","message":{"role":"user","content":"`;
    const needle = "跨边界中文搜索词";
    const padLen = Math.max(
      1,
      65536 - Buffer.byteLength(`${header}\n${prefix}`, "utf8") - 1,
    );
    const line1 = `${prefix}${"a".repeat(padLen)}${needle}"}}`;
    const line2 = JSON.stringify({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-01T00:00:01Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "hidden-redacted-thought",
            redacted: true,
          },
          { type: "thinking", thinking: "visible-thought-signal" },
        ],
      },
    });
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, `${header}\n${line1}\n${line2}\n`);

    const cjkHits = await searchConversations({
      sessions: [{ id, title: "utf8", updatedAt: 1000, path }],
      query: needle,
      secrets: [],
      assertCurrent: () => {},
    });
    expect(cjkHits.hits).toHaveLength(1);
    expect(cjkHits.hits[0].snippet).toContain(needle);

    // Redacted thinking blocks must never match.
    const redactedHits = await searchConversations({
      sessions: [{ id, title: "utf8", updatedAt: 1000, path }],
      query: "hidden-redacted-thought",
      secrets: [],
      assertCurrent: () => {},
    });
    expect(redactedHits.hits).toHaveLength(0);

    // Non-redacted thinking blocks still match.
    const visibleHits = await searchConversations({
      sessions: [{ id, title: "utf8", updatedAt: 1000, path }],
      query: "visible-thought-signal",
      secrets: [],
      assertCurrent: () => {},
    });
    expect(visibleHits.hits).toHaveLength(1);
    expect(visibleHits.hits[0].role).toBe("thinking");
  });

  it("filters retired and archived sessions consistently in ConversationRecords.searchableSessions", () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-search-filter-"));
    dirs.push(root);
    const cwd = join(root, "project");
    const stateHome = join(root, "state");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    for (const d of [cwd, stateHome, agentDir, sessionDir])
      mkdirSync(d, { mode: 0o700 });

    const [activeId, archivedId, retiredId] = seedPiSessions(
      sessionDir,
      cwd,
      3,
    ).ids;

    const coordination = new ServiceCoordination(cwd, stateHome);
    coordination.files.create(
      join(
        coordination.directory,
        "conversations-v1",
        "archive",
        `${archivedId}.json`,
      ),
      JSON.stringify({
        schema: "cadence-conversation-archive/1",
        id: archivedId,
        at: 1,
      }),
    );
    coordination.files.create(
      join(
        coordination.directory,
        "conversations-v1",
        "sessions",
        `${retiredId}.json`,
      ),
      "{}",
    );

    const records = new ConversationRecords({
      coordination,
      cwd,
      agentDir,
      sessionDir,
      secrets: () => [],
      assertCurrent: () => {},
    });

    // Cross-conversation search excludes both retired and archived sessions.
    expect(records.searchableSessions().map((s) => s.id)).toEqual([activeId]);
    // Single-conversation search allows searching inside an already-open archived chat.
    expect(records.searchableSessions(archivedId).map((s) => s.id)).toEqual([
      archivedId,
    ]);
    // Single-conversation search refuses retired conversations.
    let retiredError: unknown;
    try {
      records.searchableSessions(retiredId);
    } catch (error) {
      retiredError = error;
    }
    expect(retiredError).toMatchObject({ code: "retired-conversation" });
  });

  it("emits ChatStep.id-aligned stepId for toolCall, toolResult, and thinking blocks preserving raw content indices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadence-search-stepid-"));
    dirs.push(dir);
    const id = randomUUID();
    const path = writeSession(dir, id, [
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user", content: "Inspect step ids" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-01T00:00:01Z",
        message: {
          role: "assistant",
          content: [
            { type: "image", mimeType: "image/png", data: "AAAA" },
            { type: "thinking", thinking: "unique-think-marker" },
            {
              type: "toolCall",
              id: "call_bash_2",
              name: "bash",
              arguments: { command: "echo unique-call-marker" },
            },
            {
              type: "toolCall",
              name: "read",
              arguments: { path: "unique-noid-marker.ts" },
            },
          ],
        },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "a1",
        timestamp: "2026-12-01T00:00:02Z",
        message: {
          role: "toolResult",
          toolCallId: "call_bash_2",
          toolName: "bash",
          content: [{ type: "text", text: "unique-result-marker" }],
        },
      },
    ]);
    const sessions = [{ id, title: "Step IDs", updatedAt: 1000, path }];

    const think = await searchConversations({
      sessions,
      query: "unique-think-marker",
      secrets: [],
      assertCurrent: () => {},
    });
    expect(think.hits).toHaveLength(1);
    expect(think.hits[0]?.stepId).toBe("a1:1");

    const call = await searchConversations({
      sessions,
      query: "unique-call-marker",
      secrets: [],
      assertCurrent: () => {},
    });
    expect(call.hits).toHaveLength(1);
    expect(call.hits[0]?.stepId).toBe("call_bash_2");

    const noId = await searchConversations({
      sessions,
      query: "unique-noid-marker",
      secrets: [],
      assertCurrent: () => {},
    });
    expect(noId.hits).toHaveLength(1);
    expect(noId.hits[0]?.stepId).toBe("a1:3");

    const res = await searchConversations({
      sessions,
      query: "unique-result-marker",
      secrets: [],
      assertCurrent: () => {},
    });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]?.stepId).toBe("call_bash_2");
  });
});
