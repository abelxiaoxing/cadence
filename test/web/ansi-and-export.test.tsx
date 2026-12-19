import { randomUUID } from "node:crypto";
import { act, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import {
  exportConversationMarkdown,
  formatConversationMarkdown,
} from "../../web/src/client/conversation-export";
import type {
  LoadedTurn,
  TurnSource,
} from "../../web/src/client/conversation-reader";
import { ToolStep } from "../../web/src/components/workspace/ChatSteps";
import { ChatTurnView } from "../../web/src/components/workspace/ChatTurnView";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import { useChatTools } from "../../web/src/components/workspace/chat/use-chat-tools";
import { FileChangeCard } from "../../web/src/components/workspace/FileChangeCard";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { currentToasts, dismissToast } from "../../web/src/layout/toasts";
import { hasAnsiEscape, parseAnsiSegments } from "../../web/src/rich/ansi";
import { highlightCodeLines } from "../../web/src/rich/code-highlight";
import { parseFileMutationArgs } from "../../web/src/rich/file-diff";
import { SEARCH_HIGHLIGHT_NAME } from "../../web/src/rich/search-highlight";
import { transport } from "./fixtures";

describe("Batch 4 reading, ANSI, diff highlighting and Markdown export", () => {
  it("parses safe ANSI SGR color/style codes and strips non-SGR control escapes", () => {
    expect(hasAnsiEscape("plain text")).toBe(false);
    const raw =
      "\x1b[1;31mFAIL\x1b[0m \x1b[2K\x1b]8;;https://evil.example\x07link\x1b]8;;\x07 \x1b[32mPASS\x1b[0m";
    expect(hasAnsiEscape(raw)).toBe(true);
    const segments = parseAnsiSegments(raw);
    expect(segments).toEqual([
      { text: "FAIL", className: "ansi-bold ansi-fg-red" },
      { text: " link " },
      { text: "PASS", className: "ansi-fg-green" },
    ]);
  });

  it("highlights FileChangeCard lines with HAST syntax spans intersected with word-level diff tokens", () => {
    const data = parseFileMutationArgs(
      "edit",
      JSON.stringify({
        path: "src/app.ts",
        oldText: "const count = 1;",
        newText: "const total = 1;",
      }),
    );
    expect(data).not.toBeNull();
    if (!data) throw new Error("expected parsed diff");
    const html = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <FileChangeCard data={data} />
      </LocaleProvider>,
    );
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("char-del");
    expect(html).toContain("char-add");
    expect(html).toContain("count");
    expect(html).toContain("total");

    // Plaintext falls back to null without invented syntax tokens.
    expect(highlightCodeLines("hello", "plaintext")).toBeNull();
  });

  it("formats a conversation branch to clean Markdown and safely fences triple backticks", () => {
    const md = formatConversationMarkdown({
      title: "Fix build",
      turns: [
        {
          ordinal: 0,
          header: {
            id: "t1",
            status: "completed",
            notice: "",
            omitted: { thinking: false, media: false, other: false },
            steps: 3,
            stable: 3,
            entry: "e1",
            parent: null,
            at: 1735000000000,
          },
          steps: [
            {
              id: "u1",
              role: "user",
              text: "Check tests",
              name: "",
              target: "",
              error: false,
              clipped: false,
              parts: 0,
            },
            {
              id: "tc1",
              role: "tool",
              name: "bash",
              target: "echo `date`\n&& bun test",
              text: "ok\n```raw```",
              error: false,
              clipped: false,
              parts: 1,
            },
            {
              id: "a1",
              role: "assistant",
              text: "All tests pass.",
              name: "",
              target: "",
              error: false,
              clipped: false,
              parts: 0,
            },
          ],
        },
      ],
    });
    expect(md).toContain("# Fix build");
    expect(md).toContain("## User");
    expect(md).toContain("Check tests");
    expect(md).toContain("> Tool: ``bash echo `date` && bun test``");
    expect(md).toContain("````\nok\n```raw```\n````");
    expect(md).toContain("All tests pass.");
  });

  it("defers search jump until an unloaded earlier turn arrives and reports Markdown export errors", async () => {
    for (const toast of currentToasts()) dismissToast(toast.id);
    const doc = Object.assign(new EventTarget(), {
      documentElement: { lang: "en" },
      title: "",
    });
    const host = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: doc,
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1/" },
      HTMLIFrameElement: class {},
    });
    const showFrom = vi.fn();
    const setJump = vi.fn();
    const reader = {
      workbenchRead: vi.fn().mockRejectedValue(new Error("unavailable")),
    };
    let api: ReturnType<typeof useChatTools> | undefined;
    const turn0: LoadedTurn = {
      ordinal: 0,
      header: {
        id: "t0",
        status: "completed",
        notice: "",
        omitted: { thinking: false, media: false, other: false },
        steps: 1,
        stable: 1,
        entry: "e0",
        parent: null,
        at: 1,
      },
      steps: [],
      detail: async () => ({ text: "", args: "" }),
    };
    const turn5: LoadedTurn = {
      ...turn0,
      ordinal: 5,
      header: { ...turn0.header, id: "t5", entry: "e5" },
    };
    const alive = { current: true };
    function Probe({ turns }: { turns: readonly LoadedTurn[] }) {
      const value = useChatTools({
        id: "c1",
        branch: null,
        title: "Chat",
        available: true,
        centerEntry: false,
        hidden: false,
        alive,
        reader,
        count: 6,
        turns,
        searchRequest: 0,
        exportRequest: 0,
        showFrom,
        setJump,
      });
      useEffect(() => {
        api = value;
      });
      return null;
    }
    const root = createRoot(host as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe turns={[turn5]} />
          </LocaleProvider>,
        );
      });
      expect(api).toBeDefined();
      // Jump to an unloaded earlier turn: showFrom runs immediately, setJump waits.
      await act(async () => {
        api?.handleSelectSearchHit(
          {
            conversationId: "c1",
            title: "Chat",
            updatedAt: 1,
            leaf: null,
            turnId: "t0",
            ordinal: 0,
            role: "assistant",
            snippet: "found",
            matchStart: 0,
            matchEnd: 5,
          },
          "found",
        );
      });
      expect(showFrom).toHaveBeenCalledWith(0);
      expect(setJump).not.toHaveBeenCalled();
      // Once the earlier turn arrives in turns, setJump fires cleanly.
      await act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe turns={[turn0, turn5]} />
          </LocaleProvider>,
        );
      });
      expect(setJump).toHaveBeenCalledWith({ id: "t0" });

      // Export failure surfaces an error toast instead of failing silently.
      await act(async () => {
        api?.handleExportMarkdown();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        currentToasts().some(
          (toast) =>
            toast.level === "error" && toast.text.includes("Export failed:"),
        ),
      ).toBe(true);
    } finally {
      alive.current = false;
      await act(async () => root.unmount());
      for (const toast of currentToasts()) dismissToast(toast.id);
      vi.unstubAllGlobals();
    }
  });

  it("expands ToolStep past 400 lines for search hits and keeps ChatTurnView search highlight StrictMode-safe with async MutationObserver refresh", async () => {
    // 1. ToolStep expands past 400 lines when forceOpen + searchQuery hits line 460.
    const longOut = Array.from({ length: 600 }, (_, i) =>
      i === 459 ? "line-460-target-needle" : `line-${i + 1}`,
    ).join("\n");
    const toolTurn: TurnSource = {
      header: {
        id: "t-tool",
        status: "completed",
        notice: "",
        omitted: { thinking: false, media: false, other: false },
        steps: 1,
        stable: 1,
        entry: "e-tool",
        parent: null,
        at: 1,
      },
      steps: [
        {
          id: "call_1",
          role: "tool",
          name: "bash",
          target: "run-long",
          text: "",
          error: false,
          clipped: false,
          parts: 1,
          state: "completed",
        },
      ],
      detail: async () => ({ text: longOut, args: '{"command":"run-long"}' }),
    };

    const highlights = new Map<string, unknown>();
    const highlightSet = vi.fn((name: string, val: unknown) => {
      highlights.set(name, val);
    });
    const highlightDelete = vi.fn((name: string) => highlights.delete(name));
    const observerHolder: { cb: (() => void) | null } = { cb: null };
    const observerDisconnect = vi.fn();
    class FakeMutationObserver {
      constructor(cb: () => void) {
        observerHolder.cb = cb;
      }
      observe() {}
      disconnect = observerDisconnect;
    }
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }

    let textContent = "Reading…";
    const fakeTextNode = {
      get nodeValue() {
        return textContent;
      },
      parentElement: { closest: () => null },
    };
    const fakeDoc = Object.assign(new EventTarget(), {
      documentElement: { lang: "en" },
      title: "",
      createTreeWalker: () => {
        let done = false;
        return {
          nextNode() {
            if (done) return null;
            done = true;
            return fakeTextNode;
          },
        };
      },
      createRange: () => ({
        start: 0,
        end: 0,
        startContainer: fakeTextNode,
        setStart(_n: unknown, s: number) {
          this.start = s;
        },
        setEnd(_n: unknown, e: number) {
          this.end = e;
        },
      }),
    });
    const fakeStepEl = {
      ownerDocument: fakeDoc,
      scrollIntoView: vi.fn(),
    };
    const fakeHost = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: fakeDoc,
    });
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("window", {
      location: { href: "http://127.0.0.1/" },
      HTMLIFrameElement: class {},
    });
    vi.stubGlobal("CSS", {
      highlights: { set: highlightSet, delete: highlightDelete },
      escape: (v: string) => v,
    });
    vi.stubGlobal("Highlight", FakeHighlight);
    vi.stubGlobal("MutationObserver", FakeMutationObserver);

    let toolTree: unknown = null;
    function ToolProbe() {
      toolTree = ToolStep({
        turn: toolTurn,
        index: 0,
        step: toolTurn.steps[0],
        forceOpen: true,
        searchQuery: "target-needle",
      });
      return null;
    }
    const toolRoot = createRoot(fakeHost as unknown as Element);
    try {
      await act(async () => {
        toolRoot.render(
          <LocaleProvider initial="en">
            <ToolProbe />
          </LocaleProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      const collectText = (node: unknown): string => {
        if (typeof node === "string") return node;
        if (Array.isArray(node)) return node.map(collectText).join("");
        if (node && typeof node === "object" && "props" in node) {
          return collectText(
            (node as { props?: { children?: unknown } }).props?.children,
          );
        }
        return "";
      };
      const renderedText = collectText(toolTree);
      expect(renderedText).toContain("line-460-target-needle");
      expect(renderedText).not.toContain("line-599");
    } finally {
      await act(async () => toolRoot.unmount());
    }

    // 2. ChatTurnView under StrictMode runs highlight cleanly, observes async
    // arrival past 60ms, and cleans up CSS.highlights on unmount.
    const RenderTurn = (
      ChatTurnView as unknown as {
        type: (props: Parameters<typeof ChatTurnView>[0]) => unknown;
      }
    ).type;
    let turnTree: unknown = null;
    function TurnProbe({ ticket }: { ticket: number }) {
      turnTree = RenderTurn({
        turn: toolTurn,
        searchReveal: {
          ticket,
          ordinal: 0,
          turnId: "t-tool",
          role: "tool",
          stepId: "call_1",
          toolName: "bash",
          query: "target-needle",
        },
      });
      // Wire the captured replyBody ref to return fakeStepEl for querySelector.
      const section = turnTree as {
        props?: { children?: unknown };
      } | null;
      const walk = (node: unknown) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        const el = node as {
          props?: {
            className?: string;
            children?: unknown;
            ref?: { current?: unknown };
          };
          ref?: { current?: unknown };
        };
        const refObj = el.props?.ref ?? el.ref;
        if (el.props?.className === "msg-body" && refObj && "current" in refObj)
          refObj.current = { querySelector: () => fakeStepEl };
        walk(el.props?.children);
      };
      walk(section);
      return null;
    }
    const turnRoot = createRoot(fakeHost as unknown as Element);
    try {
      await act(async () => {
        turnRoot.render(
          <StrictMode>
            <LocaleProvider initial="en">
              <TurnProbe ticket={1} />
            </LocaleProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(70);
      });
      // At 60ms detail still says "Reading…", so MutationObserver is armed.
      expect(highlights.has(SEARCH_HIGHLIGHT_NAME)).toBe(false);
      expect(observerHolder.cb).not.toBeNull();
      // Async detail arrives later -> observer refreshes highlight & disconnects.
      textContent = "output with target-needle inside";
      observerHolder.cb?.();
      expect(highlights.has(SEARCH_HIGHLIGHT_NAME)).toBe(true);
      expect(observerDisconnect).toHaveBeenCalled();
      await act(async () => turnRoot.unmount());
      expect(highlightDelete).toHaveBeenCalledWith(SEARCH_HIGHLIGHT_NAME);
      expect(highlights.has(SEARCH_HIGHLIGHT_NAME)).toBe(false);
    } finally {
      await act(async () => turnRoot.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("clears the ChatWorkspace file drag overlay in capture phase even when ChatComposer stops drop propagation", async () => {
    const doc = Object.assign(new EventTarget(), {
      documentElement: { lang: "en" },
      title: "",
    });
    const host = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: doc,
    });
    const loc = new URL("http://127.0.0.1/app");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("location", loc);
    vi.stubGlobal("window", {
      location: loc,
      HTMLIFrameElement: class {},
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const client = new ServiceClient(transport());
    const id = randomUUID();
    const treeHolder: {
      current: {
        props?: {
          className?: string;
          onDragEnter?: (event: {
            dataTransfer: {
              types: string[];
              items?: { kind: string; type: string }[];
            };
          }) => void;
          onDropCapture?: () => void;
        };
      } | null;
    } = { current: null };
    function WorkspaceProbe() {
      treeHolder.current = ChatWorkspace({
        client,
        id,
        workspaceId: "checkout:/w",
        initialCwd: "/w",
        enabled: true,
        modelAvailability: { status: "not-started" },
        onChanged: () => {},
        onModelChanged: () => {},
        onReferenceUsed: () => {},
      }) as typeof treeHolder.current;
      return null;
    }

    const root = createRoot(host as unknown as Element);
    try {
      await act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <WorkspaceProbe />
          </LocaleProvider>,
        );
      });
      expect(treeHolder.current?.props?.className).toBe("chat-workspace");
      // Non-image file drags do not show the image-drop overlay, and dragOver
      // still prevents default with dropEffect="none" so dropping cannot navigate the tab.
      await act(async () => {
        treeHolder.current?.props?.onDragEnter?.({
          dataTransfer: {
            types: ["Files"],
            items: [{ kind: "file", type: "text/plain" }],
          },
        });
      });
      expect(treeHolder.current?.props?.className).toBe("chat-workspace");
      const nonImageOver = {
        preventDefault: vi.fn(),
        dataTransfer: {
          types: ["Files"],
          items: [{ kind: "file", type: "application/pdf" }],
          dropEffect: "",
        },
      };
      (
        treeHolder.current?.props as {
          onDragOver?: (event: typeof nonImageOver) => void;
        }
      )?.onDragOver?.(nonImageOver);
      expect(nonImageOver.preventDefault).toHaveBeenCalledTimes(1);
      expect(nonImageOver.dataTransfer.dropEffect).toBe("none");
      await act(async () => {
        treeHolder.current?.props?.onDragEnter?.({
          dataTransfer: { types: ["Files"] },
        });
      });
      expect(treeHolder.current?.props?.className).toContain(
        "is-file-dragover",
      );
      // Simulates dropping directly on ChatComposer where onDrop stops bubbling:
      // onDropCapture still runs on the workspace section and clears the overlay.
      await act(async () => {
        treeHolder.current?.props?.onDropCapture?.();
      });
      expect(treeHolder.current?.props?.className).toBe("chat-workspace");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("expands clipped stable user/assistant steps via conversation-step when exporting Markdown", async () => {
    const workbenchRead = vi.fn(
      async (req: { kind: string; part?: number }) => {
        if (req.kind === "conversation-step") {
          return {
            kind: "ok" as const,
            value: {
              kind: "conversation-step" as const,
              conversationId: "c1",
              leaf: null,
              turnId: "t0",
              step: 0,
              part: req.part ?? 0,
              item: {
                id: "s0",
                role: "assistant" as const,
                text: req.part === 0 ? "Part-A " : "Part-B-full",
                args: "",
                name: "",
                target: "",
                error: false,
              },
            },
          };
        }
        return {
          kind: "error" as const,
          error: {
            code: "unavailable" as const,
            effect: "none" as const,
            recovery: "observe" as const,
          },
        };
      },
    );
    const markdown = await exportConversationMarkdown({
      client: { workbenchRead },
      conversationId: "c1",
      leaf: null,
      title: "Exported",
      count: 1,
      loadedTurns: [
        {
          ordinal: 0,
          header: {
            id: "t0",
            status: "completed",
            notice: "",
            omitted: { thinking: false, media: false, other: false },
            steps: 1,
            stable: 1,
            entry: "e0",
            parent: null,
            at: 1,
          },
          steps: [
            {
              id: "s0",
              role: "assistant",
              text: "Part-A",
              clipped: true,
              name: "",
              target: "",
              error: false,
              parts: 2,
            },
          ],
        },
      ],
    });
    expect(workbenchRead).toHaveBeenCalledTimes(2);
    expect(markdown).toContain("Part-A Part-B-full");
  });

  it("pages unloaded turns beyond STEP_READ, uses global step indices for conversation-step, and marks truncated outputs", async () => {
    const allSteps = [
      {
        id: "u0",
        renderId: "ru0",
        role: "user" as const,
        text: "Original user prompt at step 0",
        clipped: false,
        name: "",
        target: "",
        error: false,
        parts: 1,
      },
      ...Array.from({ length: 24 }, (_, idx) => ({
        id: `t${idx + 1}`,
        role: "tool" as const,
        name: "read",
        target: `file-${idx + 1}.ts`,
        text: idx === 0 ? "clipped-tool-preview" : "",
        clipped: idx === 0,
        error: false,
        parts: 1,
      })),
      {
        id: "a25",
        renderId: "ra25",
        role: "assistant" as const,
        text: "Clipped final ",
        clipped: true,
        name: "",
        target: "",
        error: false,
        parts: 2,
      },
    ];
    const header = {
      id: "turn-long",
      status: "completed" as const,
      notice: "",
      omitted: { thinking: false, media: false, other: false },
      steps: allSteps.length,
      stable: allSteps.length,
      entry: "e-long",
      parent: null,
      at: 1,
    };
    const requestedStepIndices: number[] = [];
    const workbenchRead = vi.fn(
      async (req: {
        kind: string;
        before?: number | null;
        step?: number;
        part?: number;
      }) => {
        if (req.kind === "conversation-turn") {
          const end = req.before ?? allSteps.length;
          const start = Math.max(0, end - 24);
          return {
            kind: "ok" as const,
            value: {
              kind: "conversation-turn" as const,
              conversationId: "c-long",
              leaf: null,
              ordinal: 0,
              start,
              turn: header,
              steps: allSteps.slice(start, end),
            },
          };
        }
        if (req.kind === "conversation-step") {
          requestedStepIndices.push(req.step ?? -1);
          return {
            kind: "ok" as const,
            value: {
              kind: "conversation-step" as const,
              conversationId: "c-long",
              leaf: null,
              turnId: "turn-long",
              step: req.step ?? -1,
              part: req.part ?? 0,
              item: {
                id: "a25",
                renderId: "ra25",
                role: "assistant" as const,
                text: req.part === 0 ? "Clipped final " : "answer complete!",
                args: "",
                name: "",
                target: "",
                error: false,
              },
            },
          };
        }
        return {
          kind: "error" as const,
          error: {
            code: "unavailable" as const,
            effect: "none" as const,
            recovery: "observe" as const,
          },
        };
      },
    );
    let reportedStats = { truncatedSteps: 0, incompleteTurns: 0 };
    const markdown = await exportConversationMarkdown({
      client: { workbenchRead },
      conversationId: "c-long",
      leaf: null,
      title: "Long turn",
      count: 1,
      loadedTurns: [],
      onStats: (stats) => {
        reportedStats = stats;
      },
    });
    expect(markdown).toContain("Original user prompt at step 0");
    expect(markdown).toContain("Clipped final answer complete!");
    expect(markdown).toContain("Tool output truncated in export.");
    expect(requestedStepIndices).toEqual([25, 25]);
    expect(reportedStats).toEqual({ truncatedSteps: 1, incompleteTurns: 0 });
  });

  it("does not report clipped non-exported thinking steps as truncated, and flags mismatched page headers as incomplete", async () => {
    const workbenchRead = vi.fn(
      async (req: { kind: string; before?: number | null }) => {
        if (req.kind === "conversation-turn") {
          if (req.before === null) {
            return {
              kind: "ok" as const,
              value: {
                kind: "conversation-turn" as const,
                conversationId: "c-meta",
                leaf: "leaf-a",
                ordinal: 1,
                start: 2,
                turn: {
                  id: "t1",
                  status: "completed" as const,
                  notice: "",
                  omitted: { thinking: false, media: false, other: false },
                  steps: 4,
                  stable: 4,
                  entry: "e1",
                  parent: null,
                  at: 2,
                },
                steps: [
                  {
                    id: "a1",
                    role: "assistant" as const,
                    text: "Tail answer",
                    clipped: false,
                    name: "",
                    target: "",
                    error: false,
                    parts: 1,
                  },
                ],
              },
            };
          }
          // Simulate a mid-export branch shift where the older page reports a different step count.
          return {
            kind: "ok" as const,
            value: {
              kind: "conversation-turn" as const,
              conversationId: "c-meta",
              leaf: "leaf-a",
              ordinal: 1,
              start: 0,
              turn: {
                id: "t1",
                status: "completed" as const,
                notice: "",
                omitted: { thinking: false, media: false, other: false },
                steps: 99,
                stable: 99,
                entry: "e1",
                parent: null,
                at: 2,
              },
              steps: [],
            },
          };
        }
        return {
          kind: "error" as const,
          error: {
            code: "unavailable" as const,
            effect: "none" as const,
            recovery: "observe" as const,
          },
        };
      },
    );
    let stats = { truncatedSteps: -1, incompleteTurns: -1 };
    const markdown = await exportConversationMarkdown({
      client: { workbenchRead },
      conversationId: "c-meta",
      leaf: "leaf-a",
      title: "Thinking and mismatch",
      count: 2,
      loadedTurns: [
        {
          ordinal: 0,
          header: {
            id: "t0",
            status: "completed",
            notice: "",
            omitted: { thinking: false, media: false, other: false },
            steps: 3,
            stable: 3,
            entry: "e0",
            parent: null,
            at: 1,
          },
          steps: [
            {
              id: "u0",
              role: "user",
              text: "Hello",
              clipped: false,
              name: "",
              target: "",
              error: false,
              parts: 1,
            },
            {
              id: "th0",
              role: "thinking",
              text: "very long clipped thinking...",
              clipped: true,
              name: "",
              target: "",
              error: false,
              parts: 4,
            },
            {
              id: "a0",
              role: "assistant",
              text: "Complete reply",
              clipped: false,
              name: "",
              target: "",
              error: false,
              parts: 1,
            },
          ],
        },
      ],
      onStats: (next) => {
        stats = next;
      },
    });
    expect(markdown).toContain("Complete reply");
    expect(markdown).toContain("Earlier steps in this turn could not be read");
    expect(markdown).not.toContain("very long clipped thinking");
    expect(stats).toEqual({ truncatedSteps: 0, incompleteTurns: 1 });
  });
});
