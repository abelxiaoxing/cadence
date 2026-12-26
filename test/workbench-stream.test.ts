import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { WorkbenchStreamHub } from "../src/service/workbench-stream.ts";
import { ServiceClient } from "../src/service-client.ts";
import { HttpServiceTransport } from "../src/service-http-client.ts";
import {
  decodeSocketInput,
  decodeSocketOutput,
  type SocketOutput,
} from "../src/service-wire.ts";
import { type Fixture, httpFixture } from "./helpers/service-http-fixture.ts";

const fixtures: Fixture[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.server.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("workbench WebSocket wire protocol & stream hub", () => {
  it("validates watch, pong, workbench-dirty, and conversation-live frames strictly", () => {
    const convId = randomUUID();
    // Real Pi session entry IDs are 8-hex-char / short strings, not UUID v4.
    const leaf = "7f3a9c12";
    const epoch = randomUUID();
    const cmdId = randomUUID();

    expect(
      decodeSocketInput({ kind: "watch", conversationId: convId, leaf }),
    ).toEqual({ kind: "watch", conversationId: convId, leaf });
    expect(
      decodeSocketInput({ kind: "watch", conversationId: null, leaf: null }),
    ).toEqual({ kind: "watch", conversationId: null, leaf: null });
    expect(() =>
      decodeSocketInput({
        kind: "watch",
        conversationId: null,
        leaf: null,
        extra: 1,
      }),
    ).toThrow();

    expect(decodeSocketOutput({ kind: "pong", epoch, watch: true })).toEqual({
      kind: "pong",
      epoch,
      watch: true,
    });
    expect(
      decodeSocketOutput({
        kind: "workbench-dirty",
        epoch,
        topics: ["conversations", "conversation"],
        conversationId: convId,
      }),
    ).toEqual({
      kind: "workbench-dirty",
      epoch,
      topics: ["conversations", "conversation"],
      conversationId: convId,
    });
    expect(() =>
      decodeSocketOutput({
        kind: "workbench-dirty",
        epoch,
        topics: ["unknown-topic"],
      }),
    ).toThrow();

    const live = decodeSocketOutput({
      kind: "conversation-live",
      epoch,
      conversationId: convId,
      commandId: cmdId,
      leaf,
      ordinal: 0,
      start: 1,
      header: {
        capture: { commandId: cmdId, sequence: 9 },
        id: cmdId,
        status: "running",
        notice: "",
        omitted: { thinking: false, media: false, other: false },
        steps: 2,
        stable: 1,
        entry: null,
        parent: null,
        at: 1000,
      },
      steps: [
        {
          id: "step-1",
          renderId: "capture:step-1",
          role: "assistant",
          text: "hello",
          clipped: false,
          name: "",
          target: "",
          error: false,
          parts: 0,
          state: "streaming",
        },
      ],
    });
    if (live.kind !== "conversation-live") throw Error("missing live frame");
    expect(live.header.capture).toEqual({ commandId: cmdId, sequence: 9 });
    expect(() =>
      decodeSocketOutput({ ...live, commandId: randomUUID() }),
    ).toThrow();
    expect(() => decodeSocketOutput({ ...live, start: 0 })).toThrow();
    expect(() => decodeSocketOutput({ ...live, start: 2 })).toThrow();
    expect(() =>
      decodeSocketOutput({ ...live, steps: [...live.steps, ...live.steps] }),
    ).toThrow();
    expect(() =>
      decodeSocketOutput({
        ...live,
        header: {
          ...live.header,
          capture: { commandId: cmdId, sequence: -1 },
        },
      }),
    ).toThrow();
  });

  it("answers ping with pong on scope=null, delivers live/dirty frames, and keeps HTTP attachment alive when workbench WS closes", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "cadence-wb-stream-"));
    dirs.push(sessionDir);
    let currentEpoch = "";
    const hub = new WorkbenchStreamHub(
      () => currentEpoch,
      () => sessionDir,
    );
    const f = await httpFixture();
    f.adapters.workbenchStream = hub;
    f.projection.workspace = async () => ({
      workspaceId: f.workspaceId,
      storeId: f.storeId,
      epoch: f.epoch,
      committedSeq: "1",
      rootLabel: "stream fixture",
      models: [],
      context: f.snap(f.scope).context,
    });
    fixtures.push(f);
    currentEpoch = f.epoch;

    const transport = new HttpServiceTransport({
      origin: f.origin,
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            Cookie: f.cookie,
            Origin: f.origin,
          },
        }),
      socket: (url) =>
        new WebSocket(url, {
          headers: { cookie: f.cookie, origin: f.origin },
        }),
    });
    const client = new ServiceClient(transport);
    const session1 = await client.session();
    expect(session1.kind).toBe("ok");

    const received: SocketOutput[] = [];
    const statuses: string[] = [];
    const handle = transport.openWorkbenchStream(
      (msg) => received.push(msg),
      (s) => statuses.push(s),
    );
    expect(handle).not.toBeNull();
    const convId = randomUUID();
    // Verify real non-UUID Pi entry leaf IDs work over watch & conversation-live.
    const piLeaf = "7f3a9c12";
    handle?.watch(convId, piLeaf);

    await expect
      .poll(() => received.some((m) => m.kind === "pong"), { interval: 10 })
      .toBe(true);
    const pong = received.find((m) => m.kind === "pong");
    expect(pong).toMatchObject({ kind: "pong", epoch: f.epoch, watch: true });
    expect(hub.sessionWatchActive()).toBe(true);

    // Owner coalesced conversation-live frame with Pi short leaf reaches watcher.
    const cmdId = randomUUID();
    hub.scheduleLive(
      convId,
      () => ({
        kind: "conversation-live",
        epoch: f.epoch,
        conversationId: convId,
        commandId: cmdId,
        leaf: piLeaf,
        ordinal: 1,
        start: 1,
        header: {
          id: cmdId,
          status: "running",
          notice: "",
          omitted: { thinking: false, media: false, other: false },
          steps: 2,
          stable: 1,
          entry: null,
          parent: piLeaf,
          at: 1000,
        },
        steps: [
          {
            id: "step-1",
            renderId: "capture:step-1",
            role: "assistant",
            text: "streamed reply",
            clipped: false,
            name: "",
            target: "",
            error: false,
            parts: 0,
            state: "streaming",
          },
        ],
      }),
      { immediate: true },
    );
    await expect
      .poll(
        () =>
          received.some(
            (m) =>
              m.kind === "conversation-live" &&
              m.leaf === piLeaf &&
              m.steps[0]?.text === "streamed reply",
          ),
        { interval: 10 },
      )
      .toBe(true);

    // Owner dirty notification reaches watcher immediately.
    hub.emitDirty(["conversation-active", "conversation"], convId);
    await expect
      .poll(
        () =>
          received.some(
            (m) =>
              m.kind === "workbench-dirty" &&
              m.topics.includes("conversation-active"),
          ),
        { interval: 10 },
      )
      .toBe(true);

    // Terminal writing to sessionDir triggers debounced fs.watch dirty signal.
    const beforeFs = received.length;
    writeFileSync(join(sessionDir, "terminal.jsonl"), "{}\n");
    await expect
      .poll(
        () =>
          received
            .slice(beforeFs)
            .some(
              (m) =>
                m.kind === "workbench-dirty" &&
                m.topics.includes("conversations"),
            ),
        { interval: 10 },
      )
      .toBe(true);

    // Closing the workbench-only WS MUST NOT detach the HTTP attachment or
    // stop the attachment from reconnecting a fresh WS.
    handle?.close();
    await expect
      .poll(() => hub.sessionWatchActive(), { interval: 10 })
      .toBe(false);

    const wsAfterClose = await client.workspace();
    expect(wsAfterClose.kind).toBe("ok");

    const reconnected: SocketOutput[] = [];
    const handle2 = transport.openWorkbenchStream(
      (msg) => reconnected.push(msg),
      () => {},
    );
    await expect
      .poll(() => reconnected.some((m) => m.kind === "pong"), { interval: 10 })
      .toBe(true);
    handle2?.close();

    // Mixing `watch` and task `subscribe` on one socket closes the viewer cleanly.
    const rawAttachment = randomUUID();
    const sRes = await fetch(`${f.origin}/api/v1/session`, {
      headers: {
        cookie: f.cookie,
        origin: f.origin,
        "x-cadence-attachment": rawAttachment,
      },
    });
    expect(sRes.status).toBe(200);
    const mixed = new WebSocket(
      `${f.origin.replace(/^http/, "ws")}/api/v1/events?attachment=${rawAttachment}`,
      { headers: { cookie: f.cookie, origin: f.origin } },
    );
    const closed = new Promise<void>((resolve) =>
      mixed.once("close", () => resolve()),
    );
    await new Promise<void>((resolve) => mixed.once("open", () => resolve()));
    mixed.send(
      JSON.stringify({ kind: "watch", conversationId: convId, leaf: piLeaf }),
    );
    mixed.send(JSON.stringify({ kind: "subscribe", scope: f.scope }));
    await closed;
    hub.close();
  });

  it("scheduleLive flushes leading-edge chunks immediately after idle gaps and coalesces rapid bursts", async () => {
    const convId = randomUUID();
    const epoch = randomUUID();
    const cmdId = randomUUID();
    const hub = new WorkbenchStreamHub(
      () => epoch,
      () => "",
    );
    const received: SocketOutput[] = [];
    const sub = hub.subscribe({ conversationId: convId, leaf: null }, (event) =>
      received.push(event),
    );
    const makeFrame = (text: string) => ({
      kind: "conversation-live" as const,
      epoch,
      conversationId: convId,
      commandId: cmdId,
      leaf: null,
      ordinal: 0,
      start: 0,
      header: {
        id: cmdId,
        status: "running" as const,
        notice: "",
        omitted: { thinking: false, media: false, other: false },
        steps: 1,
        stable: 0,
        entry: null,
        parent: null,
        at: 1000,
      },
      steps: [
        {
          id: "step-1",
          renderId: "capture:step-1",
          role: "assistant" as const,
          text,
          clipped: false,
          name: "",
          target: "",
          error: false,
          parts: 0,
          state: "streaming" as const,
        },
      ],
    });

    // First token publishes synchronously on the leading edge (0ms delay).
    hub.scheduleLive(convId, () => makeFrame("H"));
    expect(received).toHaveLength(1);
    expect(
      received[0].kind === "conversation-live" && received[0].steps[0].text,
    ).toBe("H");

    // Rapid follow-up chunks within the 40ms window coalesce to a single trailing flush.
    hub.scheduleLive(convId, () => makeFrame("He"));
    hub.scheduleLive(convId, () => makeFrame("Hel"));
    hub.scheduleLive(convId, () => makeFrame("Hello"));
    expect(received).toHaveLength(1);

    await expect.poll(() => received.length, { interval: 10 }).toBe(2);
    expect(
      received[1].kind === "conversation-live" && received[1].steps[0].text,
    ).toBe("Hello");

    sub.unsubscribe();
    hub.close();
  });
});
