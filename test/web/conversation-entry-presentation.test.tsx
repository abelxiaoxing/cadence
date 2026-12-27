// Controlled workspace renders and the real Send handler. No DOM, owner,
// browser storage, installation or approval. Geometry belongs to the browser.
import { setImmediate as nextTurn } from "node:timers/promises";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type DesignDraft,
  designMessage,
  newDesign,
  reviseDesign,
} from "../../src/service/contracts/design.ts";
import {
  type ChatSummary,
  DESIGN_MESSAGE_BYTES,
} from "../../src/service/contracts/workbench.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { publicError } from "../../src/service-contract.ts";
import type { LoadedTurn } from "../../web/src/client/conversation-reader";
import { recordedTurn } from "../../web/src/client/turn-source";
import type { ChatComposerProps } from "../../web/src/components/workspace/ChatComposer";
import { OrdinarySendFeedback } from "../../web/src/components/workspace/ChatWelcome";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { currentToasts } from "../../web/src/layout/toasts";
import { designQuestionsFixture } from "../helpers/design-questions.ts";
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
  putBack: undefined as (() => void) | undefined,
  useRecommendations: undefined as (() => void) | undefined,
  retryDesign: undefined as (() => void) | undefined,
  cached: false,
  lightBlur: undefined as (() => void) | undefined,
  design: undefined as DesignDraft | undefined,
  submit: undefined as ((event: unknown) => void) | undefined,
  commands: [] as string[],
  head: null as string | null,
  revision: 0,
  hidden: false,
  leaf: null as string | null,
  pinned: false,
  turns: [] as LoadedTurn[],
  choose: vi.fn<(leaf: string | null, first?: number) => void>(),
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
// Commit send reconciliation, branch actions and the receipt region.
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
      if (element.props.children === "Retry sending choices")
        f.retryDesign = element.props.onClick;
      if (
        React.Children.toArray(element.props.children).includes(
          "Put back in the message box",
        )
      )
        f.putBack = element.props.onClick;
      // The explicit remaining-recommendations choice goes through owner save.
      if (
        React.Children.toArray(element.props.children).includes(
          "Use remaining recommendations",
        )
      )
        f.useRecommendations = element.props.onClick;
      if (React.Children.toArray(element.props.children).includes("Light"))
        f.lightBlur = element.props.onClick;
    }
    if (!f.track || type !== OrdinarySendFeedback) return element;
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
          return OrdinarySendFeedback(
            props as React.ComponentProps<typeof OrdinarySendFeedback>,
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
    useMemo<T>(factory: () => T, deps: readonly unknown[]) {
      const memo = actual.useMemo(factory, deps);
      if (f.cursor < 0) return memo;
      const c = cell(() => undefined);
      const prior = c.value as
        | { deps: readonly unknown[]; memo: T }
        | undefined;
      if (
        prior &&
        deps.length === prior.deps.length &&
        deps.every((d, i) => Object.is(d, prior.deps[i]))
      )
        return prior.memo;
      c.value = { deps, memo };
      return memo;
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
      f.submit = form.props.onSubmit;
      return form;
    },
  };
});
vi.mock("../../web/src/client/use-conversation", () => ({
  useConversation: () => ({
    summary: f.summary,
    cached: f.cached,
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
                design: f.design,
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
  f.edit =
    f.showLatest =
    f.putBack =
    f.useRecommendations =
    f.retryDesign =
    f.lightBlur =
      undefined;
  f.cached = false;
  f.design = undefined;
  f.submit = undefined;
  f.pinned = f.hidden = false;
  f.turns = [];
  f.choose.mockReset();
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

function workspace(wire = transport(), prepareHandoff = false) {
  const client = new ServiceClient(wire);
  const command = vi.spyOn(client, "workbenchCommand");
  const epoch = crypto.randomUUID();
  let generation = 0;
  const ticket = () => {
    const captured = generation;
    return {
      epoch,
      attached: (value: string) => epoch === value,
      current: () => generation === captured,
    };
  };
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
        viewer: ticket(),
        prepareForSend: prepareHandoff
          ? async () => {
              ++generation;
              return ticket();
            }
          : undefined,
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
/** This tab's own message standing in the transcript in the aligned ChatTurnView shell. */
const echoRows = (text: string) =>
  new RegExp(
    `<section class="chat-turn chat-turn-echo" aria-label="Conversation turn"><article class="msg msg-user msg-echo"><div class="msg-meta"><span class="msg-role">You</span>(?:<time class="msg-time"[^>]*>[^<]*</time>)?</div><div class="msg-body"><div class="msg-text single"><p class="chat-echo-text">${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</p></div></div></article><article class="msg msg-assistant"><div class="msg-body"><p class="msg-working" role="status"><span class="working-spin" aria-hidden="true"></span><span class="visually-hidden">Working…</span></p></div></article></section>`,
  );
/** Over a reply slot that only spins: no tag and no visible status word. */
const spinningRow =
  '<article class="msg msg-assistant"><div class="msg-body"><p class="msg-working" role="status"><span class="working-spin" aria-hidden="true"></span><span class="visually-hidden">Working…</span></p></div></article>';
/** The one way back for a draft kept behind its undelivered row. */
const imageReason = "Restore undelivered message first.";
/** What nothing delivered waits as: its reason, then the way back. */
const undeliveredRow = (text: string, status: "failed" | "unknown") =>
  `<article class="chat-attempt chat-undelivered"><p class="chat-attempt-text">${text}</p><p class="inspector-note"><span class="ep-state ${status}">${status}</span> ${status === "failed" ? "Not delivered." : ""}</p>`;

it("long text stages before images and one dispatch, without repeating the body on image chunks", async () => {
  const w = workspace(
    transport({
      workbenchCommand: async (cmd) => ({
        kind: "ok",
        value:
          cmd.kind === "text-upload"
            ? {
                kind: cmd.kind,
                commandId: cmd.commandId,
                offset: cmd.offset + cmd.data.length,
              }
            : cmd.kind === "image-upload"
              ? {
                  kind: cmd.kind,
                  commandId: cmd.commandId,
                  imageId: cmd.imageId,
                  offset: cmd.offset + cmd.data.length,
                }
              : { kind: "accepted", commandId: cmd.commandId },
      }),
    }),
  );
  const input = w.draw().input;
  const text = "字".repeat(65535) + "🙂final";
  input.onDraft(text);
  input.onAddImages([
    new File([pngBytes()], "test.png", { type: "image/png" }),
  ]);
  w.draw().input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(4));
  const commands = w.command.mock.calls.map(([c]) => c);
  expect(commands.map((c) => c.kind)).toEqual([
    "text-upload",
    "text-upload",
    "image-upload",
    "send",
  ]);
  const [first, second, image, send] = commands;
  if (
    first.kind !== "text-upload" ||
    second.kind !== "text-upload" ||
    image.kind !== "image-upload" ||
    send.kind !== "send"
  )
    throw Error("unexpected command");
  expect(first.data + second.data).toBe(text);
  expect(first.send).toEqual(image.send);
  expect(send).toMatchObject({
    ...first.send,
    text: "",
    images: [image.imageId],
  });
  expect(JSON.stringify(send)).not.toContain("字");
});

it("too many Unicode characters fail before upload; a lost upload never dispatches a Send", async () => {
  const w = workspace(
    transport({
      workbenchCommand: async () => {
        throw Error("lost");
      },
    }),
  );
  const text = "字".repeat(1048577);
  w.draw().input.onDraft(text);
  w.draw().input.onSend();
  expect(currentToasts().at(-1)?.text).toContain(
    "1048577 / 1048576 characters",
  );
  expect(w.draw().input.draft).toBe(text);
  expect(w.command).not.toHaveBeenCalled();
  w.draw().input.onDraft(text.slice(0, 70000));
  w.draw().input.onSend();
  await vi.waitFor(() =>
    expect(currentToasts().at(-1)?.text).toContain("Message upload failed"),
  );
  expect(w.command.mock.calls.map(([c]) => c.kind)).toEqual(["text-upload"]);
  expect(w.draw().html).toContain(">Put back in the message box</button>");
  f.putBack?.();
  expect(w.draw().input.draft).toBe(text.slice(0, 70000));
  expect(w.command).toHaveBeenCalledOnce();
});

it.each([
  "accepted",
  "refused",
  "uncertain",
  "wrong ID",
  "wrong kind",
] as const)(
  "%s first Send: the message stands in the transcript at once; only confirmation clears the draft",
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
      // The composer is empty and locked; the draft itself waits for the receipt.
      expect(input).toMatchObject({
        draft: "",
        images: [],
        locked: true,
        imagesLocked: true,
        canSend: false,
      });
      expect(html).toContain('data-entry="received"');
      expect(html).toMatch(echoRows("first draft"));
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
      expect(html).not.toContain("Send unconfirmed.");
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
      refused = outcome === "refused",
      waiting = !accepted && !refused;
    await vi.waitFor(() => {
      const next = w.draw();
      expect(next.html).toContain('data-entry="received"');
      expect(next.input.draft).toBe("");
      expect(next.input.images).toEqual([]);
      expect(next.input.model.draftModel).toEqual(accepted ? null : choice);
      expect(next.input.locked).toBe(waiting);
      expect(next.input.inputRef).toBe(before.inputRef);
      // Unlocked only once its receipt clears the draft: a refusal keeps the
      // draft behind its row, where no image can join it.
      expect(next.input.imagesLocked).toBe(!accepted);
      expect(next.input.announcement).toBeUndefined();
      if (accepted) {
        // Until the service's own row is read, the message stays where it stood.
        expect(next.html).toMatch(echoRows("first draft"));
        expectQuiet(next.html, "Message received");
      } else {
        // Nothing was delivered: the same row says so and offers the way back.
        expect(next.html).toContain(
          undeliveredRow("first draft", waiting ? "unknown" : "failed"),
        );
        expect(next.html).toContain(">Put back in the message box</button>");
        expect(next.html).not.toContain('class="msg msg-assistant"');
      }
      if (waiting) {
        expect(next.input.canSend).toBe(false);
        expect(next.html).toContain(
          'class="composer-status" role="status">Send unconfirmed.',
        );
        expect(next.html).toContain("Send status unconfirmed.");
        expect(next.html).toContain(`title="${commandId}"`);
        expect(next.html).toContain(">Refresh</button>");
      } else {
        expect(next.html).not.toContain('class="composer-status"');
        if (refused) {
          // The kept draft waits behind its row, not in the composer: the
          // empty composer offers nothing to send and locks its images.
          expect(next.input).toMatchObject({
            draft: "",
            images: [],
            locked: false,
            canSend: false,
            imagesLocked: true,
            imageLockReason: imageReason,
          });
          expect(next.html).toContain(
            `aria-label="Add images" title="${imageReason}" aria-description="${imageReason}"`,
          );
          expect(currentToasts().at(-1)?.text).toBe("Message not sent.");
        }
      }
    });
    if (refused) {
      // Enter, the form, the Send handler and a pasted image all reach the
      // same rule: nothing dispatches or attaches text the composer hides.
      const idle = w.draw().input;
      f.keyDown?.({ key: "Enter", nativeEvent: {}, preventDefault: f.no });
      f.submit?.({ preventDefault: f.no, nativeEvent: {} });
      idle.onSend();
      idle.onAddImages([
        new File([pngBytes()], "late.png", { type: "image/png" }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const inert = w.draw();
      expect(w.command).toHaveBeenCalledTimes(2);
      expect(inert.input).toMatchObject({
        draft: "",
        images: [],
        canSend: false,
      });
      expect(currentToasts().at(-1)?.text).toBe(imageReason);
      expect(
        inert.html.match(/class="chat-attempt chat-undelivered"/g),
      ).toHaveLength(1);
      expect(inert.html).not.toContain('class="msg msg-assistant"');
    }
    if (accepted) {
      // The service's own row takes over in the same frame: one message, once.
      f.turns = [userTurn(commandId, "first draft")];
      const read = w.draw();
      expect(read.html).not.toContain("chat-attempt");
      expect(read.html).toContain('<article class="msg msg-user">');
      expect(read.html).not.toContain('class="msg msg-assistant"');
      expect(read.input.draft).toBe("");
    } else {
      // A refusal put nothing anywhere: text and image come back together.
      expect(f.putBack).toBeDefined();
      f.putBack?.();
      const back = w.draw();
      expect(back.input).toMatchObject({
        draft: "first draft",
        images: [image],
        locked: waiting,
      });
      expect(back.html).not.toContain("chat-undelivered");
      expect(w.command).toHaveBeenCalledTimes(2);
    }
    if (waiting)
      f.keyDown?.({ key: "Enter", nativeEvent: {}, preventDefault: f.no });
    expect(w.command).toHaveBeenCalledTimes(2);
  },
);

it("typing after a refused Send replaces the hidden draft: only the new text is sent, and the row keeps the old one", async () => {
  let calls = 0;
  let refuse!: () => void;
  const w = workspace(
    transport({
      workbenchCommand: (cmd) =>
        ++calls > 1
          ? Promise.resolve({
              kind: "ok",
              value: { kind: "accepted", commandId: cmd.commandId },
            })
          : new Promise((resolve) => {
              refuse = () =>
                resolve({ kind: "error", error: publicError("stale", "none") });
            }),
    }),
  );
  w.draw().input.onDraft("first draft");
  w.draw().input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledOnce());
  refuse();
  await vi.waitFor(() =>
    expect(w.draw().html).toContain(undeliveredRow("first draft", "failed")),
  );
  expect(w.draw().input).toMatchObject({ draft: "", canSend: false });
  // Typing is a new draft: shown and sendable on its own, while the row
  // keeps the refused text with its way back.
  w.draw().input.onDraft("second draft");
  const typed = w.draw();
  expect(typed.input).toMatchObject({
    draft: "second draft",
    canSend: true,
    imagesLocked: false,
    imageLockReason: undefined,
  });
  expect(typed.html).toContain(undeliveredRow("first draft", "failed"));
  typed.input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(2));
  expect(w.command.mock.calls[1][0]).toMatchObject({
    kind: "send",
    text: "second draft",
  });
  const sent = w.draw();
  expect(sent.input.draft).toBe(""); // the second Send's receipt
  expect(sent.html).toContain(undeliveredRow("first draft", "failed"));
  expect(sent.html).toMatch(echoRows("second draft"));
  expect(f.putBack).toBeDefined();
});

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
  const reason = "Wait for reply to finish.";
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
      f.keyDown({
        key: "Enter",
        ctrlKey: !altKey,
        altKey,
        nativeEvent: {},
        preventDefault,
      });
      expect(preventDefault).toHaveBeenCalledOnce();
    };
    const empty = blocked();
    expect(empty.input.status).toBeUndefined();
    empty.input.onDraft(text);
    const reason = "暂不可用，请刷新。";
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
    expectRegion(accepted, "Message received");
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
  expect(initial.html).not.toContain("mode-chat");
  expect(initial.html).toContain('placeholder="你想做什么？"');
  expect(initial.html).not.toContain("mode-pending");
  initial.input.cadence.onClick();
  const armed = w.draw(true, "zh");
  expect(w.command).not.toHaveBeenCalled();
  expect(armed.html).toContain('class="mode-toggle on armed"');
  expect(armed.html).toContain('aria-pressed="true"');
  expect(armed.html).toContain('placeholder="描述你的目标…"');
  expect(armed.html).toContain("Ctrl+Enter 发送 · Enter 换行");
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
  expect(prefixed.html).toContain('aria-label="Cadence" aria-pressed="true"');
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
  expect(leaving.html).toContain('placeholder="你想做什么？"');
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
  expect(phraseLeaving.html).toContain(
    'aria-label="Cadence" aria-pressed="false"',
  );
  phraseLeaving.input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledTimes(1));
  expect(w.command.mock.calls[0][0]).toMatchObject({
    kind: "cadence-exit",
    revision: 0,
  });
});

it("a Cadence Send is as quiet as an ordinary one: the message stands at once and only the receipt is announced", async () => {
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
  f.cadence = true;
  f.summary = {
    id: "chat",
    title: "Cadence",
    origin: "webui",
    leaf: null,
    updatedAt: 1,
    status: "completed",
  };
  const text = "规划登录重构";
  w.draw().input.onDraft(text);
  w.draw().input.onSend();
  await vi.waitFor(() => expect(w.command).toHaveBeenCalledOnce());
  const [cmd] = w.command.mock.calls[0];
  expect(cmd).toMatchObject({ kind: "cadence-send", intent: "message", text });
  const sending = w.draw();
  // Preparing and sending are routine: announced, never written.
  expect(sending.html).toMatch(echoRows(text));
  expect(sending.html).toContain(
    '<span class="visually-hidden" role="status">Sending…</span>',
  );
  expect(sending.html).not.toContain('class="composer-status"');
  expect(sending.input).toMatchObject({ draft: "", locked: true });
  accept();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const received = w.draw();
  expectRegion(received.html, "Message received");
  expect(received.html).toMatch(echoRows(text)); // its own row is not read yet
  f.turns = [userTurn(cmd.commandId, text)];
  const read = w.draw();
  expect(read.html).not.toContain("chat-attempt");
  expect(
    read.html.match(/<article class="msg msg-user">.*?<\/article>/s)?.[0],
  ).toContain(text);
  expectRegion(read.html, "Message received");
});

it.each([
  ["accepted", "different"],
  ["accepted", "identical"],
  ["observed", "identical"],
  ["uncertain", "identical"],
  ["refused", "different"],
  ["refused", "identical"],
  ["blocked", "identical"],
  ["retry", "different"],
  ["changed", "different"],
] as const)(
  "a design-card Send (%s, %s draft) leaves the composer's own text and images untouched",
  async (outcome, wording) => {
    let sends = 0;
    let settle!: () => void;
    const refused =
      outcome === "refused" || outcome === "retry" || outcome === "changed";
    const accepted = (commandId: string) => ({
      kind: "ok" as const,
      value: { kind: "accepted" as const, commandId },
    });
    const w = workspace(
      transport({
        workbenchCommand: (cmd) =>
          cmd.kind === "cadence-design-edit" && f.design
            ? Promise.resolve({
                kind: "ok",
                value: {
                  kind: "cadence-design-edited",
                  commandId: cmd.commandId,
                  state: {
                    id: cmd.conversationId,
                    enabled: true,
                    revision: cmd.revision + 1,
                    head: null,
                    runs: [],
                    design: reviseDesign(f.design, cmd.answers, false),
                  },
                },
              })
            : cmd.kind === "image-upload"
              ? Promise.resolve({
                  kind: "ok",
                  value: {
                    kind: cmd.kind,
                    commandId: cmd.commandId,
                    imageId: cmd.imageId,
                    offset: cmd.data.length,
                  },
                })
              : ++sends > 1
                ? Promise.resolve(accepted(cmd.commandId))
                : new Promise((resolve) => {
                    settle = () =>
                      resolve(
                        outcome === "uncertain"
                          ? {
                              kind: "error",
                              error: publicError("unavailable", "uncertain"),
                            }
                          : refused
                            ? {
                                kind: "error",
                                error: publicError(
                                  outcome === "refused" ? "stale" : "capacity",
                                  "none",
                                ),
                              }
                            : accepted(cmd.commandId),
                      );
                  }),
      }),
      true, // Real preparation retires the viewer on which the final answer was saved.
    );
    f.cadence = true;
    f.summary = {
      id: "chat",
      title: "Cadence",
      origin: "webui",
      leaf: null,
      updatedAt: 1,
      status: "completed",
    };
    const original = newDesign(
      crypto.randomUUID(),
      {
        questions: designQuestionsFixture.map((q) =>
          q.id === "surface" ? { ...q, recommended: "everywhere" } : q,
        ),
      },
      undefined,
      1_500,
    );
    const design =
      wording === "different"
        ? reviseDesign(
            original,
            [
              { question: "surface", option: "everywhere" },
              { question: "motion", option: "strong" },
            ],
            false,
          )
        : original;
    f.design = design;
    const image = new File([pngBytes()], "draft.png", { type: "image/png" });
    const message = designMessage(
      reviseDesign(design, design.answers, true),
      DESIGN_MESSAGE_BYTES,
    );
    const text = wording === "identical" ? message : "unsent draft";
    const initial = w.draw().input;
    initial.onDraft(text);
    initial.onAddImages([image]);
    expect(w.draw().html).not.toContain("<dialog");
    const finish = wording === "different" ? f.lightBlur : f.useRecommendations;
    if (!finish) throw Error("missing design choice");
    finish();
    expect(w.command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-design-edit",
    ]);
    if (outcome === "blocked") {
      // A cached frame between saving and admission cannot grant Send. Once
      // observation recovers, the original receipt still needs a user click.
      f.cached = true;
      await nextTurn();
      w.draw();
      expect(w.draw().html).not.toContain("Retry sending choices");
      f.cached = false;
      expect(w.draw().html).toContain("Choices saved, but not sent.");
      expect(w.draw().html).toContain("Retry sending choices");
      expect(w.command).toHaveBeenCalledTimes(1);
      if (!f.retryDesign) throw Error("missing design retry");
      f.retryDesign();
      f.retryDesign();
    }
    await vi.waitFor(() => {
      w.draw();
      expect(w.command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
        "cadence-design-edit",
        "cadence-send",
      ]);
    });
    /** The composer, for the whole Send: the same draft and the same images,
     * shown; only the Send's own lock comes and goes. */
    const kept = (input: ChatComposerProps, locked: boolean) => {
      expect(input).toMatchObject({
        draft: text,
        images: [image],
        locked,
      });
      expect(input.imagesLocked).toBe(locked);
      expect(input.imageLockReason).toBe(locked ? "Sending…" : undefined);
    };
    // In flight: the design message stands at once over the reply slot that
    // only spins, while the composer still shows the unrelated draft.
    const sending = w.draw();
    expect(sending.html).toMatch(echoRows(message));
    expect(sending.html).not.toContain("chat-undelivered");
    kept(sending.input, true);
    const designSend = w.command.mock.calls[1][0];
    expect(designSend).toMatchObject({
      kind: "cadence-send",
      revision: f.revision + 1,
      intent: "design",
      text: message,
    });
    expect(sending.html).toContain("Starting implementation…");
    expect(sending.html).not.toContain('class="workflow-plan"');
    kept(w.draw().input, true); // dispatched, before the reply
    if (outcome === "observed") {
      // The reader can confirm the original command before HTTP returns.
      f.commands = [designSend.commandId];
      w.draw();
      kept(w.draw().input, false);
    }
    settle();
    if (outcome === "uncertain") {
      await vi.waitFor(() =>
        expect(w.draw().html).toContain(undeliveredRow(message, "unknown")),
      );
      expect(w.draw().html).not.toContain("Choices saved, but not sent.");
      expect(w.draw().html).not.toContain("Retry sending choices");
      expect(w.command).toHaveBeenCalledTimes(2);
      f.commands = [designSend.commandId]; // observe, never replay
    }
    await vi.waitFor(() => expect(w.draw().input.locked).toBe(false));
    const settled = w.draw();
    kept(settled.input, false);
    expect(settled.input.canSend).toBe(true);
    expect(w.command).toHaveBeenCalledTimes(2);
    if (refused) {
      expect(settled.html).toContain("Choices saved, but not sent.");
      expect(settled.html).toContain("Retry sending choices");
      if (!f.retryDesign) throw Error("missing design retry");
      const retry = f.retryDesign;
      if (outcome === "changed") {
        f.revision += 2;
        expect(w.draw().html).not.toContain("Retry sending choices");
        retry(); // Even an already captured callback must recheck its receipt.
        await nextTurn();
        expect(w.command).toHaveBeenCalledTimes(2);
        kept(w.draw().input, false);
        return;
      }
      if (outcome === "retry") {
        expect(settled.html).toContain(undeliveredRow(message, "failed"));
        retry();
        retry();
        const retrying = w.draw();
        kept(retrying.input, true);
        expect(retrying.html).toMatch(echoRows(message));
        expect(retrying.html).not.toContain("chat-undelivered");
        await vi.waitFor(() => kept(w.draw().input, false));
        expect(w.command).toHaveBeenCalledTimes(3);
        const retried = w.command.mock.calls[2][0];
        expect(retried).toMatchObject({
          kind: "cadence-send",
          intent: "design",
          revision: f.revision + 1,
          text: message,
        });
        expect(retried.commandId).not.toBe(designSend.commandId);
        expect(w.draw().html).not.toContain("Retry sending choices");
        return;
      }
      // Nothing was delivered: the design message waits as its own row, and
      // its way back appends only that text to the draft still in the box.
      expect(settled.html).toContain(undeliveredRow(message, "failed"));
      expect(settled.html).not.toContain('class="msg msg-assistant"');
      if (!f.putBack) throw Error("missing Put back");
      f.putBack();
      const back = w.draw();
      expect(back.input).toMatchObject({
        draft: `${text}\n${message}`,
        images: [image],
        locked: false,
      });
      expect(back.html).not.toContain("chat-undelivered");
      expect(w.command).toHaveBeenCalledTimes(2); // no replay or approval
    } else {
      expect(settled.html).not.toContain("Retry sending choices");
      // Accepted: the receipt consumes neither the draft nor its images; the
      // service's own row then takes over from the echo.
      expect(settled.html).toMatch(echoRows(message));
      f.turns = [userTurn(designSend.commandId, message)];
      expect(w.draw().html).not.toContain("chat-attempt");
      kept(w.draw().input, false);
    }
    // The draft was never replaced or merged: Send dispatches exactly it.
    const expected = outcome === "refused" ? `${text}\n${message}` : text;
    w.draw().input.onSend();
    await vi.waitFor(() =>
      expect(
        w.command.mock.calls
          .map(([cmd]) => cmd)
          .filter((cmd) => cmd.kind === "cadence-send"),
      ).toHaveLength(2),
    );
    const ordinary = w.command.mock.calls[3][0];
    expect(w.command.mock.calls.map(([cmd]) => cmd.kind)).toEqual([
      "cadence-design-edit",
      "cadence-send",
      "image-upload",
      "cadence-send",
    ]);
    expect(ordinary).toMatchObject({ intent: "message", text: expected });
    f.turns = [userTurn(ordinary.commandId, expected)];
    expect(w.draw().input).toMatchObject({
      draft: "",
      images: [],
      locked: false,
    });
  },
);

it("a recovered Cadence receipt has no captured composer entry to consume", () => {
  const w = workspace();
  const key = "cadence:draft:workspace:chat";
  const id = crypto.randomUUID();
  const text = "Draft kept through refresh";
  sessionStorage.setItem(key, text);
  sessionStorage.setItem(`${key}:pending`, id);
  sessionStorage.setItem(`${key}:model-command`, id);
  sessionStorage.setItem(
    `${key}:send-presentation`,
    JSON.stringify({
      commandId: id,
      source: "cadence-send",
      view: null,
      follow: true,
    }),
  );
  f.cadence = true;
  expect(w.draw().input).toMatchObject({ draft: text, locked: true });
  f.commands = [id];
  w.draw();
  expect(w.draw().input).toMatchObject({ draft: text, locked: false });
  expect(w.command).not.toHaveBeenCalled();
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
  expect(unobserved.html).not.toContain("无法读取对话。");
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
  expect(fresh.html).not.toContain("无法读取对话。");
  expect(fresh.input.canSend).toBe(false);
  fresh.input.onDraft("Too early");
  fresh.input.onSend();
  expect(w.command).not.toHaveBeenCalled();
  // Real read error retires freshNew immediately and surfaces the honest status.
  f.error = "unavailable";
  const failed = w.draw(true, "zh", true);
  expect(failed.html).not.toContain('data-entry="new"');
  expect(failed.html).not.toContain("chat-welcome");
  expect(failed.html).toContain("无法读取对话。");
});

/** The one receipt region: off screen, a live status, saying exactly `text`. */
function expectRegion(html: string, text: string) {
  const status = html.match(
    /<span\b(?=[^>]*class="[^"]*\bordinary-send-feedback\b)[^>]*>(?:<span>[^<]*<\/span>|[^<]*)<\/span>/g,
  );
  expect(status).toHaveLength(1);
  const region = status?.[0] ?? "";
  expect(region).toContain('role="status"');
  expect(region).not.toMatch(/\s(?:hidden|aria-hidden)\b/);
  expect(region).toContain("visually-hidden");
  expect(region.replace(/<[^>]*>/g, "")).toBe(text);
  return html.replace(region, "");
}

/** A receipt is announced once, off screen. No conversation flash and no
 * routine status text says anything more about it. */
function expectQuiet(html: string, receipt: string) {
  const outside = expectRegion(html, receipt);
  expect(outside).not.toContain("conversation-feedback");
  expect(outside).not.toMatch(
    /Message received|Conversation updated|composer-status|Send status unconfirmed|Send unconfirmed/,
  );
  return outside;
}

it("opens existing feedback silently; independent mode changes never flash", () => {
  const historical = () =>
    frame(() =>
      renderToStaticMarkup(<OrdinarySendFeedback receipt="prior-send" />),
    );
  expectQuiet(historical(), "");
  expectQuiet(historical(), ""); // including the initial effects

  const w = workspace();
  expectQuiet(w.draw().html, "");
  f.cadence = true;
  expectQuiet(w.draw().html, "");
  expect(w.command).not.toHaveBeenCalled();
});

it.each(["own exit", "other head", "other revision"] as const)(
  "atomic exit (%s): one announced receipt, and no flash for any mode change",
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
    const sent = w.draw().html;
    expectQuiet(sent, "Message received"); // HTTP first
    // The service's row is not read yet: the message stays where it stood.
    expect(sent).toMatch(echoRows("ordinary message"));
    f.head = outcome === "other head" ? "independent" : cmd.commandId;
    f.revision += outcome === "other revision" ? 2 : 1;
    f.cadence = false;
    f.turns = [
      ...f.turns,
      { ...userTurn(cmd.commandId, "ordinary message"), ordinal: 1 },
    ];
    const read = w.draw().html;
    expectQuiet(read, "Message received");
    expect(read).not.toContain("chat-attempt");
    if (outcome === "own exit") {
      expectQuiet(w.draw().html, "Message received");
      f.cadence = true; // an independent mode change compares to the advanced baseline
      f.revision++;
      w.draw();
    }
    expectQuiet(w.draw().html, "Message received");
    expect(w.command).toHaveBeenCalledOnce();
  },
);

it("editing an old turn on latest retains announced progress, receipt, captured head and parked draft", async () => {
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
  expect(editing.html).toContain("Editing message");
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
  // Routine progress is announced, never written under the composer; the
  // rewritten message stands in the transcript with only a spinning slot.
  expect(inFlight.html).toMatch(echoRows("rewrite"));
  expect(inFlight.html).toContain(
    '<span class="visually-hidden" role="status">Sending…</span>',
  );
  expect(inFlight.html).not.toContain('class="composer-status"');
  expect(inFlight.input.locked).toBe(true);
  accept();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const restored = w.draw();
  expect(restored.input.draft).toBe("parked draft");
  expect(restored.html).not.toContain("Editing message");
  expect(restored.input.locked).toBe(false);
  expect(f.choose.mock.calls).toEqual([[null, undefined]]);
  const accepted = w.draw().html;
  expectRegion(accepted, "Message received");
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
  "recovered pinned rewrite (%s): its receipt is announced once, off screen",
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
      expect(pending.html).toContain("Editing message");
      expect(pending.html).toContain(`title="${id}"`);
      expect(pending.html).toContain(">Refresh</button>");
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
    expect(gap.html).not.toMatch(/Editing message|>Refresh<\/button>/);
    // The receipt arrived with the pinned confirmation; it is said from then on.
    expectQuiet(
      gap.html,
      order === "already recorded" ? "" : "Message received",
    );
    expect(gap.html).toContain('<div class="chat-messages"></div>');
    if (order === "hidden during follow") {
      f.hidden = true;
      expect(w.draw().html).not.toContain("ordinary-send-feedback");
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
    expectQuiet(
      latest.html,
      order === "observed pending" ? "Message received" : "",
    );
    for (let read = 0; read < 2; read++) {
      f.summary = { ...history };
      f.turns = [userTurn(id, text)];
      // A receipt first observed now is announced; it is never said twice.
      expectQuiet(
        w.draw().html,
        order === "observed pending" ? "Message received" : "",
      );
    }
    if (order === "observed pending") {
      // The receipt is consumed: a new branch read neither repeats nor
      // withdraws the one announcement.
      f.choose("older");
      f.leaf = "older";
      f.summary = history;
      f.turns = [oldTurn];
      expectQuiet(w.draw().html, "Message received");
      expectQuiet(w.draw().html, "Message received");
    }
    f.hidden = true;
    expect(w.draw().html).not.toContain("ordinary-send-feedback");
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
    expect(pending).toMatch(echoRows(text));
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
        expectQuiet(confirmed.html, "Message received");
        expect(confirmed.input.draft).toBe("");
      }
    }
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (order === "unmatched") {
      const unknown = w.draw();
      // Unknown is not delivered: the row says so and keeps the way back.
      expect(unknown.input).toMatchObject({
        draft: "",
        locked: true,
        canSend: false,
      });
      expect(unknown.html).toContain(undeliveredRow(text, "unknown"));
      expect(unknown.html).toContain(">Put back in the message box</button>");
      expect(unknown.html).toContain(`title="${cmd.commandId}"`);
      expect(unknown.html).toContain(">Refresh</button>");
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
    expectQuiet(gap.html, "Message received");
    expect(gap.input.draft).toBe("");
    // The message it follows to latest stays in view while latest is read.
    expect(gap.html).toMatch(echoRows(text));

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
    expectQuiet(w.draw().html, "Message received");
    f.summary = history;
    f.leaf = "older";
    f.turns = [oldTurn];
    expectQuiet(w.draw().html, "Message received");
    f.hidden = true;
    expect(w.draw().html).not.toContain("ordinary-send-feedback");
    f.hidden = false;
    expectQuiet(w.draw().html, "");
    expectQuiet(w.draw().html, "");
    expect(w.command).toHaveBeenCalledOnce();
  },
);

it("omits the header on an empty new conversation while keeping feedback mounted, and drops redundant mode/origin notes on existing conversations", () => {
  const w = workspace();
  // Observed empty new conversation: no header bar, no "New conversation"/"Ordinary"
  // text, but the receipt region stays mounted.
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

  // Genuine mode read failure keeps the header clean while disabling the
  // mode button with its accessible/tooltip explanation.
  f.modeError = "unavailable";
  const degraded = w.draw(true, "zh").html;
  expect(degraded).not.toContain('class="conversation-meta"');
  expect(degraded).toContain(
    'class="mode-toggle unknown" aria-label="Cadence 状态未确认" disabled="" title="Cadence 状态未确认"',
  );
  expect(degraded).toContain('<span class="mode-toggle-label">Cadence</span>');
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
  expect(desktop).toContain('class="ghost composer-folder"');
  const mobile = w.draw(true, "zh", false, true).html;
  expect(mobile).not.toMatch(
    /ghost composer-folder|composer-cost|composer-git|execution-deck/,
  );
  expect(mobile).toContain('class="mobile-welcome-folder"');
  expect(mobile).toContain("新会话将在这个目录中运行");
  expect(mobile).toContain("<span>cadence</span>");
});
