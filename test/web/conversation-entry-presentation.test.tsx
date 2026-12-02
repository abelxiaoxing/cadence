// Controlled workspace renders and the real Send handler. No DOM, owner,
// browser storage, installation or approval. Geometry belongs to the browser.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatSummary } from "../../src/service/contracts/workbench.ts";
import type { WorkflowProposal } from "../../src/service/contracts/workflow.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import type { LoadedTurn } from "../../web/src/client/conversation-reader";
import { recordedTurn } from "../../web/src/client/turn-source";
import type { ChatComposerProps } from "../../web/src/components/workspace/ChatComposer";
import {
  ConversationFeedback,
  OrdinarySendFeedback,
} from "../../web/src/components/workspace/ChatWelcome";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { currentToasts } from "../../web/src/layout/toasts";
import { pngBytes } from "../helpers/images.ts";
import { transport } from "./fixtures";

type Cell = { value: unknown; cleanup?: () => void };
const f = vi.hoisted(() => ({
  cursor: -1,
  cells: [] as Cell[],
  track: false,
  commitHooks: false,
  edit: undefined as (() => void) | undefined,
  showLatest: undefined as (() => void) | undefined,
  commands: [] as string[],
  head: null as string | null,
  revision: 0,
  hidden: false,
  leaf: null as string | null,
  pinned: false,
  turns: [] as LoadedTurn[],
  choose: vi.fn<(leaf: string | null, first?: number) => void>(),
  proposal: null as WorkflowProposal | null,
  composer: undefined as ChatComposerProps | undefined,
  keyDown: undefined as ((event: unknown) => void) | undefined,
  summary: null as ChatSummary | null | undefined,
  contextLoaded: true,
  modeLoaded: true,
  modeError: "",
  cadence: false,
  error: "",
  no: () => {},
}));
// Commit send reconciliation, branch actions and both feedback components.
// Unrelated readers and browser layout remain under fixture control.
function withEffects<T>(fn: () => T) {
  f.commitHooks = true;
  try {
    return fn();
  } finally {
    f.commitHooks = false;
  }
}
vi.mock(
  "../../web/src/components/workspace/chat/use-chat-send",
  async (load) => {
    const real =
      await load<
        typeof import("../../web/src/components/workspace/chat/use-chat-send")
      >();
    return {
      ...real,
      useChatSend: (args: Parameters<typeof real.useChatSend>[0]) =>
        withEffects(() => real.useChatSend(args)),
    };
  },
);
vi.mock(
  "../../web/src/components/workspace/chat/use-chat-branching",
  async (load) => {
    const real =
      await load<
        typeof import("../../web/src/components/workspace/chat/use-chat-branching")
      >();
    return {
      ...real,
      useChatBranching: (args: Parameters<typeof real.useChatBranching>[0]) =>
        withEffects(() => real.useChatBranching(args)),
    };
  },
);
const mounts = new Map<string, Cell[]>();
const seen = new Set<string>();
const commits: (() => void)[] = [];
function retireUnmounted() {
  for (const [key, cells] of mounts) {
    if (seen.has(key)) continue;
    for (const c of cells) c.cleanup?.();
    mounts.delete(key);
  }
}
vi.mock("react/jsx-dev-runtime", async (load) => {
  const real = await load<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof real.jsxDEV = (type, props, key, ...rest) => {
    const element = real.jsxDEV(type, props, key, ...rest);
    if (
      type === "button" &&
      React.isValidElement<{
        "aria-label"?: string;
        children?: React.ReactNode;
        onClick?: () => void;
      }>(element)
    ) {
      if (element.props["aria-label"] === "Edit and resend")
        f.edit = element.props.onClick;
      if (element.props.children === "Show the latest")
        f.showLatest = element.props.onClick;
    }
    if (
      !f.track ||
      (type !== OrdinarySendFeedback && type !== ConversationFeedback)
    )
      return element;
    return real.jsxDEV(
      () => {
        const slot = `${type.name}:${key}`;
        seen.add(slot);
        const parent = f.cells;
        f.cells = mounts.get(slot) ?? [];
        mounts.set(slot, f.cells);
        f.cursor = 0;
        f.commitHooks = true;
        try {
          return type === OrdinarySendFeedback
            ? OrdinarySendFeedback(
                props as React.ComponentProps<typeof OrdinarySendFeedback>,
              )
            : ConversationFeedback(
                props as React.ComponentProps<typeof ConversationFeedback>,
              );
        } finally {
          f.commitHooks = false;
          f.cursor = -1;
          f.cells = parent;
        }
      },
      {},
      key,
      ...rest,
    );
  };
  return { ...real, jsxDEV };
});
function frame(render: () => string) {
  seen.clear();
  f.track = true;
  try {
    const html = render();
    retireUnmounted();
    for (const commit of commits.splice(0)) commit();
    return html;
  } finally {
    f.track = false;
  }
}
vi.mock("react", async (load) => {
  const actual = await load<typeof import("react")>();
  const cell = (init: () => unknown): Cell =>
    (f.cells[f.cursor++] ??= { value: init() });
  return {
    ...actual,
    useEffect(effect: React.EffectCallback, deps?: readonly unknown[]) {
      actual.useEffect(effect, deps);
      if (!f.commitHooks) return;
      const c = cell(() => null);
      const last = c.value as readonly unknown[] | null;
      if (deps && last && deps.every((d, i) => Object.is(d, last[i]))) return;
      c.value = deps;
      commits.push(() => {
        c.cleanup?.();
        c.cleanup = effect() || undefined;
      });
    },
    useState(initial: unknown) {
      const state = actual.useState(f.cursor < 0 ? initial : undefined);
      if (f.cursor < 0) return state;
      const c = cell(() =>
        typeof initial === "function" ? initial() : initial,
      );
      return [
        c.value,
        (next: unknown) => {
          c.value = typeof next === "function" ? next(c.value) : next;
        },
      ];
    },
    useRef(initial: unknown) {
      const ref = actual.useRef(initial);
      return f.cursor < 0 ? ref : cell(() => ({ current: initial })).value;
    },
  };
});
vi.mock("../../web/src/components/workspace/ChatComposer", async (load) => {
  const actual =
    await load<
      typeof import("../../web/src/components/workspace/ChatComposer")
    >();
  return {
    ...actual,
    ChatComposer(props: ChatComposerProps) {
      f.composer = props;
      const form = actual.ChatComposer(props);
      const field = React.Children.toArray(form.props.children).find(
        (el) => React.isValidElement(el) && el.type === "textarea",
      );
      if (!React.isValidElement<{ onKeyDown(event: unknown): void }>(field))
        throw Error("missing textarea");
      f.keyDown = field.props.onKeyDown;
      return form;
    },
  };
});
vi.mock("../../web/src/client/use-conversation", () => ({
  useConversation: () => ({
    summary: f.summary,
    leaf: f.leaf,
    pinned: f.pinned,
    turns: f.turns,
    commands: f.commands,
    pending: [],
    undelivered: [],
    runs: [],
    count: f.turns.length,
    error: f.error,
    refresh: f.no,
    choose: f.choose,
  }),
}));
vi.mock("../../web/src/client/use-workbench", async (load) => ({
  ...(await load<typeof import("../../web/src/client/use-workbench")>()),
  useWorkbench: (_: unknown, r: { kind: string } | null) => ({
    refresh: f.no,
    error:
      r?.kind === "cadence-conversation" && f.modeError
        ? f.modeError
        : undefined,
    value:
      r?.kind === "conversation-context"
        ? f.contextLoaded
          ? {
              kind: r.kind,
              context: {
                id: "chat",
                cwd: "/fixture",
                revision: 0,
                model: null,
              },
            }
          : undefined
        : f.modeLoaded && !f.modeError
          ? {
              kind: "cadence-conversation",
              state: {
                id: "chat",
                enabled: f.cadence,
                revision: f.revision,
                head: f.head,
                runs: [],
                proposal: f.proposal,
              },
            }
          : undefined,
  }),
}));
beforeEach(() => {
  const tab = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => void tab.set(key, value),
    removeItem: (key: string) => void tab.delete(key),
  });
});
afterEach(() => {
  f.cursor = -1;
  f.cells = [];
  seen.clear();
  retireUnmounted();
  commits.length = 0;
  f.leaf = f.head = null;
  f.revision = 0;
  f.commands = [];
  f.edit = f.showLatest = undefined;
  f.pinned = f.hidden = false;
  f.turns = [];
  f.choose.mockReset();
  f.proposal = null;
  f.summary = null;
  f.contextLoaded = true;
  f.modeLoaded = true;
  f.modeError = "";
  f.cadence = false;
  f.error = "";
  vi.unstubAllGlobals();
});

const choice = {
  provider: "fixture",
  model: "fixed",
  api: "openai-completions",
  thinking: "low",
} as const;
const preview = {
  status: "complete" as const,
  entries: [
    {
      ...choice,
      images: true,
      eligibility: "candidate" as const,
      thinking: [{ level: choice.thinking, selectable: true }],
    },
  ],
  remembered: null,
  withheld: 0,
};

function workspace(wire = transport()) {
  const client = new ServiceClient(wire);
  const command = vi.spyOn(client, "workbenchCommand");
  const epoch = crypto.randomUUID();
  vi.spyOn(client, "models").mockResolvedValue({
    kind: "ok",
    value: {
      version: {
        epoch,
        accessGeneration: 1,
        configRev: 1,
        catalogId: crypto.randomUUID(),
        conversation: { id: "chat", cwd: "/fixture" },
      },
      selected: { ...choice, sourceSelectionId: "source" },
      ...preview,
    },
  });
  function Probe({
    actionsReady,
    freshNew,
    mobile = false,
  }: {
    actionsReady: boolean;
    freshNew: boolean;
    mobile?: boolean;
  }) {
    f.cursor = 0;
    try {
      return ChatWorkspace({
        client,
        id: "chat",
        workspaceId: "workspace",
        initialCwd: "/fixture",
        freshNew,
        mobile,
        hidden: f.hidden,
        workingFolder: "/fixture/cadence",
        onOpenFolder: f.no,
        enabled: true,
        actionsReady,
        viewer: {
          epoch,
          attached: (value) => epoch === value,
          current: () => true,
        },
        modelAvailability: { status: "ready", epoch, attachmentVersion: 1 },
        previewModels: async () => preview,
        onModelChanged: f.no,
        onChanged: f.no,
        onReferenceUsed: f.no,
      });
    } finally {
      f.cursor = -1;
    }
  }
  const draw = (
    actionsReady = true,
    locale: "en" | "zh" = "en",
    freshNew = false,
    mobile = false,
  ) => {
    const html = frame(() =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <Probe
            actionsReady={actionsReady}
            freshNew={freshNew}
            mobile={mobile}
          />
        </LocaleProvider>,
      ),
    );
    if (!f.composer) throw Error("composer missing");
    return { html, input: f.composer };
  };
  return { draw, command, epoch };
}

it("only an observed new session renders the minimal welcome without redundant headings or starters", () => {
  const w = workspace();
  f.summary = undefined;
  expect(w.draw().html).not.toContain("chat-welcome");
  f.summary = null;
  f.error = "unavailable";
  expect(w.draw().html).not.toContain("chat-welcome");
  f.error = "";
  const { html } = w.draw();
  expect(html).toContain('data-entry="new"');
  expect(html).toContain("chat-welcome");
  expect(html.match(/<textarea\b/g)).toHaveLength(1);
  expect(html).not.toContain("entry-starters");
  expect(html).not.toContain("What would you like to work on?");
  expect(w.command).not.toHaveBeenCalled();
});
it.each([
  "accepted",
  "refused",
  "uncertain",
  "wrong ID",
  "wrong kind",
] as const)(
  "%s first Send: pending is not admission; only confirmation moves the composer",
  async (outcome) => {
    let settle!: (value: unknown) => void;
    const w = workspace(
      transport({
        workbenchCommand: async (cmd) =>
          cmd.kind === "image-upload"
            ? {
                kind: "ok",
                value: {
                  kind: cmd.kind,
                  commandId: cmd.commandId,
                  imageId: cmd.imageId,
                  offset: cmd.data.length,
                },
              }
            : new Promise((resolve) => {
                settle = resolve;
              }),
      }),
    );
    const image = new File([pngBytes()], "draft.png", { type: "image/png" });
    const initial = w.draw().input;
    initial.onDraft("first draft");
    initial.onAddImages([image]);
    initial.model.onPreviewChoice?.(choice);
    const before = w.draw().input;
    expect(before.model.draftModel).toEqual(choice);
    const expectSending = () => {
      const { input, html } = w.draw();
      expect(input).toMatchObject({
        draft: "first draft",
        images: [image],
        locked: true,
        imagesLocked: true,
        canSend: false,
      });
      expect(html).toContain('data-entry="new"');
      expect(html).toContain(
        '<span class="visually-hidden" role="status">Sending…</span>',
      );
      expect(
        html.replace(
          '<span class="visually-hidden" role="status">Sending…</span>',
          "",
        ),
      ).not.toContain(">Sending…<");
      expectQuiet(html, "");
      expect(html).not.toContain("The last Send is not yet confirmed");
      expect(html).toContain('<div class="chat-messages"></div>');
    };
    before.onSend();
    before.onSend();
    expectSending(); // Before the model read and upload complete.
    await vi.waitFor(() =>
      expect(w.command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
        "image-upload",
        "send",
      ]),
    );
    const { commandId } = w.command.mock.calls[1][0];
    expectSending(); // The ID exists, but the request hasn't returned.
    settle(
      outcome === "wrong kind"
        ? {
            kind: "ok",
            value: {
              kind: "image-upload",
              commandId,
              imageId: crypto.randomUUID(),
              offset: 4,
            },
          }
        : outcome === "accepted" || outcome === "wrong ID"
          ? {
              kind: "ok",
              value: {
                kind: "accepted",
                commandId:
                  outcome === "accepted" ? commandId : crypto.randomUUID(),
              },
            }
          : {
              kind: "error",
              error: publicError(
                "stale",
                outcome === "refused" ? "none" : "uncertain",
              ),
            },
    );
    const accepted = outcome === "accepted",
      waiting = !accepted && outcome !== "refused";
    await vi.waitFor(() => {
      const next = w.draw();
      expect(next.html).toContain(
        accepted ? 'data-entry="received"' : 'data-entry="new"',
      );
      expect(next.input.draft).toBe(accepted ? "" : "first draft");
      expect(next.input.images).toEqual(accepted ? [] : [image]);
      expect(next.input.model.draftModel).toEqual(accepted ? null : choice);
      expect(next.input.locked).toBe(waiting);
      expect(next.input.inputRef).toBe(before.inputRef);
      expect(next.input.imagesLocked).toBe(waiting);
      expect(next.input.announcement).toBeUndefined();
      if (waiting) {
        expect(next.input.canSend).toBe(false);
        expect(next.html).toContain(
          'class="composer-status" role="status">The last Send is not yet confirmed.',
        );
        expect(next.html).toContain("Send outcome is unknown");
        expect(next.html).toContain(`<code>${commandId}</code>`);
        expect(next.html).toContain(">Observe current state</button>");
      } else {
        // A receipt is not a transcript row, even when it matches.
        expect(next.html).toContain('<div class="chat-messages"></div>');
        expect(next.html).not.toContain('class="composer-status"');
        if (accepted) {
          expect(next.html).not.toContain("first draft");
          expectQuiet(next.html, "Message received");
        } else {
          expect(next.input.canSend).toBe(true);
          expect(currentToasts().at(-1)?.text).toBe(
            "The message was not accepted (stale). Its draft is kept.",
          );
        }
      }
    });
    if (waiting)
      f.keyDown?.({ key: "Enter", nativeEvent: {}, preventDefault: f.no });
    expect(w.command).toHaveBeenCalledTimes(2);
  },
);

it("a matched exit receipt consumes the mode control, not a first message", async () => {
  f.cadence = true;
  const w = workspace(
    transport({
      workbenchCommand: async (cmd) => ({
        kind: "ok",
        value: { kind: "accepted", commandId: cmd.commandId },
      }),
    }),
  );
  w.draw().input.onDraft("exit cadence");
  const before = w.draw();
  expect(before.html).toContain('data-entry="new"');
  before.input.onSend();
  await vi.waitFor(() => expect(w.draw().input.draft).toBe(""));
  expect(w.command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
    "cadence-exit",
  ]);
  expect(w.draw().html).toContain('data-entry="new"');
});

it("explains the running reply's image lock and refuses pasted files without changing or sending the draft", () => {
  const w = workspace();
  f.summary = {
    id: "chat",
    title: "First reply",
    origin: "webui",
    leaf: null,
    updatedAt: 1,
    status: "running",
  };
  const photo = new File(["fixture"], "sample.png", { type: "image/png" });
  const { input, html } = w.draw();
  const reason = "Wait for the current reply to finish before adding images.";
  expect(html).toContain(
    `disabled="" aria-label="Add images" title="${reason}" aria-description="${reason}"`,
  );
  input.onAddImages([photo]);
  expect(currentToasts().at(-1)?.text).toBe(reason);
  expect(w.draw().input).toMatchObject({ draft: "", images: [] });
  f.summary.status = "completed";
  const settled = w.draw();
  expect(settled.html).not.toContain(reason);
  settled.input.onAddImages([photo]);
  expect(w.draw().input.images).toEqual([photo]);
  expect(w.command).not.toHaveBeenCalled();
});

it.each(["steer", "queue"])(
  "%s needs a fresh key after action context returns, even though Stop stayed available",
  async (mode) => {
    const w = workspace(
      transport({
        workbenchCommand: async (cmd) => ({
          kind: "ok",
          value: { kind: "accepted", commandId: cmd.commandId },
        }),
      }),
    );
    const live = { epoch: w.epoch, commandId: crypto.randomUUID() };
    f.summary = {
      id: "chat",
      title: "Live reply",
      origin: "webui",
      leaf: null,
      updatedAt: 1,
      status: "running",
      live,
    };
    const text = "some more context";
    const blocked = () => w.draw(false, "zh");
    const enter = (altKey: boolean) => {
      if (!f.keyDown) throw Error("missing Enter handler");
      const preventDefault = vi.fn();
      f.keyDown({ key: "Enter", altKey, nativeEvent: {}, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    };
    const empty = blocked();
    expect(empty.input.status).toBeUndefined();
    empty.input.onDraft(text);
    const reason = "暂时无法插队或排队：当前操作上下文不可用；请重新观察。";
    for (const alt of [false, true]) {
      const { input, html } = blocked();
      expect(input.canStop).toBe(true);
      expect(input.input?.enabled).toBe(false);
      expect(input.draft).toBe(text);
      expect(html).toContain(
        `class="composer-status" role="status">${reason}</p>`,
      );
      expect(html.match(/<textarea\b[^>]*>/)?.[0]).toContain(
        `aria-description="${reason}"`,
      );
      expect(html).not.toContain("composer-split");
      enter(alt);
      expect(w.command).not.toHaveBeenCalled();
    }
    const restored = w.draw(true, "zh");
    expect(restored.input.draft).toBe(text);
    expect(restored.input.canStop).toBe(true);
    expect(restored.html).toContain("composer-split");
    expect(restored.html).not.toContain(reason);
    expect(w.command).not.toHaveBeenCalled();
    enter(mode === "queue");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(w.draw().input.draft).toBe(""); // receipt commit
    const accepted = w.draw().html; // branch effect published its notice
    expectRegion(accepted, "ordinary-send-feedback", "");
    expectRegion(accepted, "conversation-feedback", "Message received", false);
    expect(w.command.mock.calls.map(([c]) => c)).toEqual([
      {
        kind: "conversation-input",
        commandId: expect.any(String),
        conversationId: "chat",
        turnId: live.commandId,
        epoch: w.epoch,
        mode,
        text,
      },
    ]);
  },
);

it("mode toggle defers entering and exiting Cadence until explicit Send, and /cadence syncs the button", async () => {
  const w = workspace(
    transport({
      workbenchCommand: async (cmd) =>
        cmd.kind === "image-upload"
          ? {
              kind: "ok",
              value: {
                kind: cmd.kind,
                commandId: cmd.commandId,
                imageId: cmd.imageId,
                offset: cmd.data.length,
              },
            }
          : {
              kind: "ok",
              value: { kind: "accepted", commandId: cmd.commandId },
            },
    }),
  );
  // 1. Ordinary mode: clicking toggle only arms next Send (no command).
  const initial = w.draw(true, "zh");
  expect(initial.html).toContain('class="mode-toggle off"');
  expect(initial.html).toContain('aria-pressed="false"');
  expect(initial.html).toContain(
    '<span class="mode-toggle-label">Cadence</span>',
  );
  expect(initial.html).toContain(
    '<span class="mode-switch" aria-hidden="true">',
  );
  expect(initial.html).not.toContain("mode-pending");
  initial.input.cadence.onClick();
  const armed = w.draw(true, "zh");
  expect(w.command).not.toHaveBeenCalled();
  expect(armed.html).toContain('class="mode-toggle on armed"');
  expect(armed.html).toContain('aria-pressed="true"');
  expect(armed.html).toContain('<span class="composer-hint"></span>');
  expect(armed.html).not.toContain("mode-pending");
  // Clicking again cancels cleanly without sending.
  armed.input.cadence.onClick();
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle off"');
  expect(w.command).not.toHaveBeenCalled();
  // Arm again, type message, and send -> cadence-send (intent: "enter").
  w.draw(true, "zh").input.cadence.onClick();
  w.draw(true, "zh").input.onDraft("规划登录重构");
  w.draw(true, "zh").input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(1));
  expect(w.command.mock.calls[0][0]).toMatchObject({
    kind: "cadence-send",
    intent: "enter",
    text: "规划登录重构",
    revision: 0,
  });

  // 2. Manual /cadence prefix updates button to ON, keeps draft intact on click, and enters on Send.
  w.command.mockClear();
  f.cadence = false;
  w.draw(true, "zh").input.onDraft("/cadence 手动进入目标");
  const prefixed = w.draw(true, "zh");
  expect(prefixed.html).toContain('class="mode-toggle on armed"');
  expect(prefixed.html).toContain('<span class="composer-hint"></span>');
  prefixed.input.cadence.onClick();
  expect(w.draw(true, "zh").input.draft).toBe("/cadence 手动进入目标");
  expect(currentToasts().at(-1)?.text).toContain("/cadence");
  expect(w.command).not.toHaveBeenCalled();
  w.draw(true, "zh").input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(1));
  expect(w.command.mock.calls[0][0]).toMatchObject({
    kind: "cadence-send",
    intent: "enter",
    text: "/cadence 手动进入目标",
  });

  // 3. Cadence active: clicking toggle sets pending exit (no command); Send exits atomically with ordinary message + image.
  w.command.mockClear();
  f.cadence = true;
  const active = w.draw(true, "zh");
  expect(active.html).toContain('class="mode-toggle on"');
  active.input.cadence.onClick();
  const leaving = w.draw(true, "zh");
  expect(w.command).not.toHaveBeenCalled();
  expect(leaving.html).toContain('class="mode-toggle off leaving"');
  expect(leaving.html).toContain('<span class="composer-hint"></span>');
  // Typing /cadence while pending exit overrides back to ON.
  leaving.input.onDraft("/cadence 继续保持");
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle on"');
  // Replacing with ordinary text + image restores leaving state and sends atomic exitRevision send.
  const photo = new File([pngBytes()], "note.png", { type: "image/png" });
  w.draw(true, "zh").input.onDraft("普通消息直接修改");
  w.draw(true, "zh").input.onAddImages([photo]);
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle off leaving"');
  w.draw(true, "zh").input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(2));
  expect(w.command.mock.calls.map(([c]) => c.kind)).toEqual([
    "image-upload",
    "send",
  ]);
  expect(w.command.mock.calls[1][0]).toMatchObject({
    kind: "send",
    text: "普通消息直接修改",
    exitRevision: 0,
  });

  // 4. Typing explicit exit cadence while Cadence is on (even with toggle off) sends cadence-exit without calling model.
  w.command.mockClear();
  w.draw(true, "zh").input.onDraft("退出 Cadence");
  const phraseLeaving = w.draw(true, "zh");
  expect(phraseLeaving.html).toContain('class="mode-toggle off leaving"');
  expect(phraseLeaving.html).toContain('<span class="composer-hint"></span>');
  phraseLeaving.input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(1));
  expect(w.command.mock.calls[0][0]).toMatchObject({
    kind: "cadence-exit",
    revision: 0,
  });
});

it("freshNew opens directly in the centered new-conversation layout without flashing reading notices, while keeping Send strictly gated and failing honestly on error", () => {
  const w = workspace();
  f.summary = undefined;
  f.contextLoaded = false;
  f.modeLoaded = false;
  // Non-fresh unobserved view stays unobserved without an immediate reading flash.
  const unobserved = w.draw(true, "zh", false);
  expect(unobserved.html).toContain('data-entry="unobserved"');
  expect(unobserved.html).not.toContain("chat-welcome");
  expect(unobserved.html).not.toContain("正在读取对话…");
  expect(unobserved.html).not.toContain("读取当前上下文后才能发送");
  expect(unobserved.input.canSend).toBe(false);
  // Explicit New conversation click (freshNew) enters the centered welcome view
  // immediately without flashing reading notices, an unavailable mode toggle,
  // or a redundant "New conversation" / "Ordinary" header bar.
  const fresh = w.draw(true, "zh", true);
  expect(fresh.html).toContain('data-entry="new"');
  expect(fresh.html).not.toContain('class="conversation-header"');
  expect(fresh.html).not.toContain("新对话");
  expect(fresh.html).not.toContain("普通对话");
  expect(fresh.html).toContain("chat-welcome");
  expect(fresh.html).not.toContain("entry-starters");
  expect(fresh.html).toContain('class="mode-toggle off"');
  expect(fresh.html).not.toContain("正在读取对话…");
  expect(fresh.html).not.toContain("读取当前上下文后才能发送");
  expect(fresh.input.canSend).toBe(false);
  fresh.input.onDraft("Too early");
  fresh.input.onSend();
  expect(w.command).not.toHaveBeenCalled();
  // Real read error retires freshNew immediately and surfaces the honest status.
  f.error = "unavailable";
  const failed = w.draw(true, "zh", true);
  expect(failed.html).not.toContain('data-entry="new"');
  expect(failed.html).not.toContain("chat-welcome");
  expect(failed.html).toContain("读取当前上下文后才能发送");
});

function expectRegion(
  html: string,
  name: "ordinary-send-feedback" | "conversation-feedback",
  text: string,
  srOnly = true,
) {
  const status = html.match(
    new RegExp(
      `<span\\b(?=[^>]*class="[^"]*\\b${name}\\b)[^>]*>(?:<span>[^<]*</span>|[^<]*)</span>`,
      "g",
    ),
  );
  expect(status).toHaveLength(1);
  const region = status?.[0] ?? "";
  expect(region).toContain('role="status"');
  expect(region).not.toMatch(/\s(?:hidden|aria-hidden)\b/);
  expect(region.includes("visually-hidden")).toBe(srOnly);
  expect(region.replace(/<[^>]*>/g, "")).toBe(text);
  return html.replace(region, "");
}

function expectQuiet(html: string, receipt: string, readable = true) {
  const outside = expectRegion(html, "ordinary-send-feedback", receipt);
  if (readable) expectRegion(outside, "conversation-feedback", "");
  else expect(outside).not.toContain("conversation-feedback");
  expect(outside).not.toMatch(
    /Message received|Conversation updated|composer-status|Send outcome (?:is unknown|not yet observed)|The last Send is not yet confirmed/,
  );
}

it("opens existing feedback silently; independent mode and proposal changes remain visible", () => {
  const historical = () =>
    frame(() =>
      renderToStaticMarkup(
        <>
          <OrdinarySendFeedback receipt="prior-send" />
          <ConversationFeedback
            receipt="prior-steer"
            branch={null}
            readable
            update={0}
          />
        </>,
      ),
    );
  expectQuiet(historical(), "");
  expectQuiet(historical(), ""); // including the initial effects

  const w = workspace();
  expectQuiet(w.draw().html, "");
  f.cadence = true;
  w.draw();
  expectRegion(
    w.draw().html,
    "conversation-feedback",
    "Conversation updated",
    false,
  );
  f.proposal = proposedPlan(w.epoch);
  w.draw();
  expectRegion(
    w.draw().html,
    "conversation-feedback",
    "Conversation updated 2 times",
    false,
  );
  expect(w.command).not.toHaveBeenCalled();
});

function proposedPlan(epoch: string): WorkflowProposal {
  return {
    id: crypto.randomUUID(),
    digest: "a".repeat(64),
    observation: "b".repeat(64),
    epoch,
    cwd: "/fixture",
    model: {
      epoch,
      accessGeneration: 1,
      configRev: 1,
      catalogId: crypto.randomUUID(),
    },
    plan: {
      goal: "A proposal",
      design: "Design",
      decisions: "Decisions",
      acceptance: "Acceptance",
      delivery: "working-copy",
      tasks: [],
      checks: [],
      setup: [],
      baselineChecks: [],
    },
  };
}

it.each(["own exit", "other head", "other revision"] as const)(
  "atomic exit (%s): only its own mode and proposal transition is quiet",
  async (outcome) => {
    const w = workspace(
      transport({
        workbenchCommand: async (cmd) => ({
          kind: "ok",
          value: { kind: "accepted", commandId: cmd.commandId },
        }),
      }),
    );
    f.cadence = true;
    f.revision = 8;
    f.proposal = proposedPlan(w.epoch);
    f.summary = {
      id: "chat",
      title: "Latest",
      origin: "webui",
      status: "completed",
      leaf: "latest",
      updatedAt: 1,
    };
    f.leaf = "latest";
    f.turns = [userTurn("original", "Earlier message")];
    const before = w.draw();
    expectQuiet(before.html, "");
    before.input.cadence.onClick();
    w.draw().input.onDraft("ordinary message");
    w.draw().input.onSend();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const [cmd] = w.command.mock.calls[0];
    expect(cmd).toMatchObject({
      kind: "send",
      exitRevision: 8,
      text: "ordinary message",
    });
    expectQuiet(w.draw().html, "Message received"); // HTTP first
    f.head = outcome === "other head" ? "independent" : cmd.commandId;
    f.revision += outcome === "other revision" ? 2 : 1;
    f.cadence = false;
    f.proposal = null;
    f.turns = [
      ...f.turns,
      { ...userTurn(cmd.commandId, "ordinary message"), ordinal: 1 },
    ];
    expectQuiet(w.draw().html, "Message received"); // before feedback effect publishes
    if (outcome === "own exit") {
      expectQuiet(w.draw().html, "Message received");
      f.cadence = true; // an independent mode change compares to the advanced baseline
      f.revision++;
      w.draw();
    }
    expectRegion(
      w.draw().html,
      "conversation-feedback",
      "Conversation updated",
      false,
    );
    expect(w.command).toHaveBeenCalledOnce();
  },
);

it("editing an old turn on latest retains visible progress, receipt, captured head and parked draft", async () => {
  let accept!: () => void;
  const w = workspace(
    transport({
      workbenchCommand: (cmd) =>
        new Promise((resolve) => {
          accept = () =>
            resolve({
              kind: "ok",
              value: { kind: "accepted", commandId: cmd.commandId },
            });
        }),
    }),
  );
  f.summary = {
    id: "chat",
    title: "Latest",
    origin: "webui",
    status: "completed",
    leaf: "latest",
    updatedAt: 1,
  };
  f.leaf = "latest";
  const old = userTurn("earlier", "Earlier message");
  f.turns = [
    { ...old, header: { ...old.header, parent: "prior-entry" } },
    { ...userTurn("later", "Later message"), ordinal: 1 },
  ];
  w.draw().input.onDraft("parked draft");
  w.draw();
  expect(f.edit).toBeDefined();
  f.edit?.();
  w.draw(); // commit the edit target
  const editing = w.draw();
  expect(editing.html).toContain("Rewriting a message");
  expect(editing.input.draft).toBe("Earlier message");
  editing.input.onDraft("rewrite");
  w.draw().input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledOnce());
  expect(w.command.mock.calls[0][0]).toMatchObject({
    kind: "send",
    text: "rewrite",
    head: "prior-entry",
  });
  const inFlight = w.draw();
  expect(inFlight.html).toContain(
    'class="composer-status" role="status">Sending…',
  );
  expect(inFlight.input.locked).toBe(true);
  accept();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const restored = w.draw();
  expect(restored.input.draft).toBe("parked draft");
  expect(restored.html).not.toContain("Rewriting a message");
  expect(restored.input.locked).toBe(false);
  expect(f.choose.mock.calls).toEqual([[null, undefined]]);
  const accepted = w.draw().html;
  expectRegion(accepted, "ordinary-send-feedback", "");
  expectRegion(accepted, "conversation-feedback", "Message received", false);
});

function userTurn(
  commandId: string,
  text: string,
  status: "running" | "completed" = "completed",
): LoadedTurn {
  return {
    ordinal: 0,
    ...recordedTurn({
      id: commandId,
      epoch: "fixture",
      status,
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      items: [
        {
          id: `${commandId}:user`,
          role: "user",
          text,
          name: "",
          args: "",
          error: false,
        },
      ],
    }),
  };
}

function pinHistory(oldTurn: LoadedTurn) {
  const history: ChatSummary = {
    id: "chat",
    title: "History",
    origin: "webui",
    status: "completed",
    leaf: "latest",
    updatedAt: 1,
  };
  f.summary = history;
  f.pinned = true;
  f.leaf = oldTurn.header.id;
  f.turns = [oldTurn];
  f.choose.mockImplementation((leaf) => {
    f.pinned = leaf !== null;
    // As in ConversationReader.choose, only the next head read sets leaf.
    f.summary = undefined;
    f.turns = [];
  });
  return history;
}

it.each(["observed pending", "already recorded", "hidden during follow"])(
  "recovered pinned rewrite (%s): its visible receipt belongs to the displayed conversation, not the leaf",
  (order) => {
    const w = workspace();
    const oldTurn = userTurn("older", "Before the rewrite");
    const history = pinHistory(oldTurn);
    const id = crypto.randomUUID();
    const text = "Rewritten message";
    const parked = "Return to this draft";
    const key = "cadence:draft:workspace:chat";
    sessionStorage.setItem(key, text);
    sessionStorage.setItem(`${key}:pending`, id);
    sessionStorage.setItem(`${key}:model-command`, id);
    sessionStorage.setItem(
      `${key}:anchor`,
      JSON.stringify({
        kind: "edit",
        entry: null,
        turnId: "older",
        from: 0,
        label: "Before the rewrite",
        media: false,
        stash: parked,
      }),
    );
    sessionStorage.setItem(
      `${key}:send-presentation`,
      JSON.stringify({
        commandId: id,
        source: "edit",
        view: "older",
        anchorTurn: "older",
        follow: true,
      }),
    );

    if (order !== "already recorded") {
      const pending = w.draw();
      expect(pending.input).toMatchObject({
        draft: text,
        locked: true,
        canSend: false,
      });
      expect(pending.html).toContain("Rewriting a message");
      expect(pending.html).toContain(`<code>${id}</code>`);
      expect(pending.html).toContain(">Observe current state</button>");
      expect(f.choose).not.toHaveBeenCalled();
    }
    f.commands = [id]; // The pinned head confirms the command, not the rewritten turn.
    const pinned = w.draw().html;
    const row = pinned.match(
      /<article class="msg msg-user">.*?<\/article>/s,
    )?.[0];
    expect(row).toContain("Before the rewrite");
    expect(row).not.toContain(text);
    expect(pinned).not.toMatch(/Message received|Conversation updated/);
    expect(f.choose.mock.calls).toEqual([[null, undefined]]);

    expect(f.summary).toBeUndefined();
    const gap = w.draw(); // Commit the unreadable frame before publishing latest.
    expect(gap.input).toMatchObject({ draft: parked, locked: false });
    expect(gap.html).not.toMatch(
      /conversation-feedback|Rewriting a message|Observe current state/,
    );
    expectRegion(gap.html, "ordinary-send-feedback", "");
    expect(gap.html).toContain('<div class="chat-messages"></div>');
    if (order === "hidden during follow") {
      f.hidden = true;
      expect(w.draw().html).not.toMatch(
        /ordinary-send-feedback|conversation-feedback/,
      );
      f.hidden = false;
    }

    f.leaf = "latest";
    f.summary = history;
    f.turns = [userTurn(id, text)];
    const latest = w.draw();
    expect(latest.input).toMatchObject({
      draft: parked,
      locked: false,
      canSend: true,
    });
    expect(
      latest.html.match(/<article class="msg msg-user">.*?<\/article>/s)?.[0],
    ).toContain(text);
    expectRegion(latest.html, "ordinary-send-feedback", "");
    expect(latest.html).not.toContain("Conversation updated");
    if (order !== "observed pending") expectQuiet(latest.html, "");
    for (let read = 0; read < 2; read++) {
      f.summary = { ...history };
      f.turns = [userTurn(id, text)];
      const html = w.draw().html;
      if (order === "observed pending") {
        expectRegion(html, "ordinary-send-feedback", "");
        const outside = expectRegion(
          html,
          "conversation-feedback",
          "Message received",
          false,
        );
        expect(outside).not.toMatch(/Message received|Conversation updated/);
      } else expectQuiet(html, "");
    }
    if (order === "observed pending") {
      // The receipt is consumed: a new branch read must not publish it again.
      f.choose("older");
      expect(w.draw().html).not.toContain("conversation-feedback");
      f.leaf = "older";
      f.summary = history;
      f.turns = [oldTurn];
      expectQuiet(w.draw().html, "");
      expectQuiet(w.draw().html, "");
    }
    f.hidden = true;
    expect(w.draw().html).not.toMatch(
      /ordinary-send-feedback|conversation-feedback/,
    );
    f.hidden = false;
    expectQuiet(w.draw().html, "");
    expectQuiet(w.draw().html, "");
    expect(f.choose.mock.calls.filter(([leaf]) => leaf === null)).toEqual([
      [null, undefined],
    ]);
    expect(w.command).not.toHaveBeenCalled();
  },
);

it.each([
  "HTTP first",
  "late uncertain",
  "late wrong ID",
  "late success",
  "unmatched",
  "manual navigation",
] as const)(
  "pinned Send (%s): follows the original ID once; only reading latest adds the message",
  async (order) => {
    const oldTurn = userTurn("older", "The pinned transcript");
    const history = pinHistory(oldTurn);
    let finish!: () => void;
    const w = workspace(
      transport({
        workbenchCommand: (cmd) =>
          new Promise((resolve) => {
            finish = () =>
              resolve(
                order === "late uncertain" || order === "unmatched"
                  ? {
                      kind: "error",
                      error: publicError("unavailable", "uncertain"),
                    }
                  : {
                      kind: "ok",
                      value: {
                        kind: "accepted",
                        commandId:
                          order === "late wrong ID"
                            ? crypto.randomUUID()
                            : cmd.commandId,
                      },
                    },
              );
          }),
      }),
    );
    const initial = w.draw();
    expectQuiet(initial.html, "");
    expect(initial.html).toContain(">Show the latest</button>");
    expect(initial.html).toContain("The pinned transcript");
    const text = "From the pinned branch";
    initial.input.onDraft(text);
    w.draw().input.onSend();
    await vi.waitFor(() => expect(w.command).toHaveBeenCalledOnce());
    const [cmd] = w.command.mock.calls[0];
    expect(cmd).toMatchObject({ kind: "send", head: "older", text });
    const pending = w.draw().html;
    expectQuiet(pending, "");
    expect(pending).toContain(
      '<span class="visually-hidden" role="status">Sending…</span>',
    );
    if (order === "manual navigation") {
      expect(f.showLatest).toBeDefined();
      f.showLatest?.();
      f.summary = history;
    }
    if (order !== "HTTP first") {
      f.commands = [
        order === "unmatched" ? crypto.randomUUID() : cmd.commandId,
      ];
      const ledger = w.draw().html; // reconcile only after rendering this frame
      if (order !== "manual navigation") {
        expectQuiet(ledger, "");
        expect(ledger).toContain("The pinned transcript");
        expect(
          ledger.match(/<article class="msg msg-user">.*?<\/article>/s)?.[0],
        ).not.toContain(text);
      }
      if (order !== "unmatched") {
        expect(f.choose.mock.calls).toEqual([[null, undefined]]);
        const confirmed = w.draw();
        expectQuiet(
          confirmed.html,
          "Message received",
          order === "manual navigation",
        );
        expect(confirmed.input.draft).toBe("");
      }
    }
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (order === "unmatched") {
      const unknown = w.draw();
      expect(unknown.input).toMatchObject({
        draft: text,
        locked: true,
        canSend: false,
      });
      expect(unknown.html).toContain(`<code>${cmd.commandId}</code>`);
      expect(unknown.html).toContain(">Observe current state</button>");
      expect(f.choose).not.toHaveBeenCalled();
      expect(w.command).toHaveBeenCalledOnce();
      return;
    }
    expect(f.choose.mock.calls).toEqual([[null, undefined]]);
    if (order === "manual navigation") {
      expect(w.command).toHaveBeenCalledOnce();
      return;
    }
    expect(f.summary).toBeUndefined();
    const gap = w.draw();
    expectQuiet(gap.html, "Message received", false);
    expect(gap.input.draft).toBe("");
    expect(gap.html).not.toContain(text);
    expect(gap.html).toContain('<div class="chat-messages"></div>');

    f.leaf = "latest";
    f.summary = {
      ...history,
      status: "running",
      live: { epoch: w.epoch, commandId: cmd.commandId },
    };
    f.turns = [userTurn(cmd.commandId, text, "running")];
    const latest = w.draw().html;
    expect(
      latest.match(/<article class="msg msg-user">.*?<\/article>/s)?.[0],
    ).toContain(text);
    expectQuiet(latest, "Message received");
    f.summary = { ...history }; // same turn settles; this is not a proposal update
    f.turns = [userTurn(cmd.commandId, text)];
    expectQuiet(w.draw().html, "Message received");
    expectQuiet(w.draw().html, "Message received"); // after the branch effects

    f.choose("older");
    expectQuiet(w.draw().html, "Message received", false);
    f.summary = history;
    f.leaf = "older";
    f.turns = [oldTurn];
    expectQuiet(w.draw().html, "Message received");
    f.hidden = true;
    expect(w.draw().html).not.toMatch(
      /ordinary-send-feedback|conversation-feedback/,
    );
    f.hidden = false;
    expectQuiet(w.draw().html, "");
    expectQuiet(w.draw().html, "");
    expect(w.command).toHaveBeenCalledOnce();
  },
);

it("omits the header on an empty new conversation while keeping feedback mounted, and drops redundant mode/origin notes on existing conversations", () => {
  const w = workspace();
  // Observed empty new conversation: no header bar, no "New conversation"/"Ordinary"
  // text, but ConversationFeedback stays mounted inside chat-messages-wrap.
  const emptyZh = w.draw(true, "zh");
  expect(emptyZh.html).toContain('data-entry="new"');
  expect(emptyZh.html).not.toContain('class="conversation-header"');
  expect(emptyZh.html).not.toContain("新对话");
  expectQuiet(emptyZh.html, "");
  expect(emptyZh.html).toContain('aria-label="普通对话"');
  expect(emptyZh.html).not.toContain(">普通对话<");

  // Existing WebUI and terminal conversations (ordinary and Cadence) keep only
  // the real title and functional controls, never mode/origin meta lines.
  for (const origin of ["webui", "terminal"] as const) {
    for (const cadence of [false, true]) {
      f.cadence = cadence;
      f.summary = {
        id: "chat",
        title: `Topic ${origin} ${cadence ? "cadence" : "ordinary"}`,
        origin,
        leaf: null,
        updatedAt: 1,
        status: "completed",
      };
      const zh = w.draw(true, "zh").html;
      expect(zh).toContain('class="conversation-header"');
      expect(zh).toContain(`<h2>${f.summary.title}</h2>`);
      expect(zh).not.toContain('class="conversation-branch"');
      expect(zh).not.toContain('class="conversation-meta"');
      expect(zh).not.toContain("Cadence 已开启");
      expect(zh).not.toContain("在 WebUI 中开始");
      expect(zh).not.toContain("在终端中开始");
      expect(zh).not.toContain(">普通对话<");
    }
  }

  // Genuine mode read failure still surfaces the abnormal unavailable notice.
  f.modeError = "unavailable";
  const degraded = w.draw(true, "zh").html;
  expect(degraded).toContain('class="conversation-branch"');
  expect(degraded).toContain(
    '<span class="conversation-meta">Cadence 状态未确认</span>',
  );
});

it("lingering pending mode reconciles with server state and can be cancelled during a running reply to unlock steer/queue", () => {
  const w = workspace();
  // Arm Cadence while idle, then observe a live reply started elsewhere.
  w.draw(true, "zh").input.cadence.onClick();
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle on armed"');

  const live = { epoch: w.epoch, commandId: crypto.randomUUID() };
  f.summary = {
    id: "chat",
    title: "Live reply",
    origin: "webui",
    leaf: null,
    updatedAt: 1,
    status: "running",
    live,
  };
  w.draw(true, "zh").input.onDraft("follow up");
  const blocked = w.draw(true, "zh");
  // Steer/queue stays blocked by the pending mode change, but the toggle stays clickable to cancel it.
  expect(blocked.input.input?.enabled).toBe(false);
  expect(blocked.input.cadence.disabled).toBe(false);
  expect(blocked.html).toContain('class="mode-toggle on armed"');

  // Clicking cancels pendingMode, immediately unlocks steer/queue, and disables new mode changes while running.
  blocked.input.cadence.onClick();
  const unlocked = w.draw(true, "zh");
  expect(unlocked.input.input?.enabled).toBe(true);
  expect(unlocked.input.cadence.disabled).toBe(true);
  expect(unlocked.html).toContain('class="mode-toggle off"');
  // Clicking again while running cannot arm a new mode change.
  unlocked.input.cadence.onClick();
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle off"');

  // When server mode already catches up to pendingMode, it reconciles cleanly to steady state.
  f.summary = null;
  f.cadence = false;
  w.draw(true, "zh").input.cadence.onClick();
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle on armed"');
  f.cadence = true;
  expect(w.draw(true, "zh").html).toContain('class="mode-toggle on"');
});

it("mobile new conversation surfaces a centered working-folder pill while desktop omits it", () => {
  const w = workspace();
  const desktop = w.draw(true, "zh", false, false).html;
  expect(desktop).not.toContain("mobile-welcome-folder");
  const mobile = w.draw(true, "zh", false, true).html;
  expect(mobile).toContain('class="mobile-welcome-folder"');
  expect(mobile).toContain("新会话将在这个目录中运行");
  expect(mobile).toContain("<span>cadence</span>");
});
