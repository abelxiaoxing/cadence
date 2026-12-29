import { randomUUID } from "node:crypto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import {
  exportConversationMarkdown,
  formatConversationMarkdown,
  triggerMarkdownDownload,
} from "../../web/src/client/conversation-export";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import { useChatTools } from "../../web/src/components/workspace/chat/use-chat-tools";
import { useImageDrop } from "../../web/src/components/workspace/chat/use-image-drop";
import { FileChangeCard } from "../../web/src/components/workspace/FileChangeCard";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { currentToasts, dismissToast } from "../../web/src/layout/toasts";
import { hasAnsiEscape, parseAnsiSegments } from "../../web/src/rich/ansi";
import { highlightCodeLines } from "../../web/src/rich/code-highlight";
import { parseFileMutationArgs } from "../../web/src/rich/file-diff";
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

  it("detaches the download link and releases its blob even when the browser refuses the click", () => {
    vi.useFakeTimers();
    const links = new Set<unknown>();
    const link = {
      click() {
        expect(links.has(this)).toBe(true);
        throw new Error("download blocked");
      },
      remove() {
        links.delete(this);
      },
    };
    vi.stubGlobal("document", {
      createElement: () => link,
      body: { appendChild: (node: unknown) => links.add(node) },
    });
    const url = "blob:export";
    vi.spyOn(URL, "createObjectURL").mockReturnValue(url);
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    try {
      expect(() => triggerMarkdownDownload("Title", "# Title")).toThrow(
        "download blocked",
      );
      expect(links.size).toBe(0);
      vi.runAllTimers();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(url);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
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

  it("reports Markdown export errors when an earlier turn cannot be loaded", async () => {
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
    const reader = {
      workbenchRead: vi.fn().mockRejectedValue(new Error("unavailable")),
    };
    const alive = { current: true };
    function Probe({ exportRequest }: { exportRequest: number }) {
      useChatTools({
        id: "c1",
        branch: null,
        title: "Chat",
        available: true,
        centerEntry: false,
        hidden: false,
        alive,
        reader,
        count: 1,
        turns: [],
        exportRequest,
      });
      return null;
    }
    const root = createRoot(host as unknown as Element);
    const draw = (exportRequest: number) =>
      act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe exportRequest={exportRequest} />
          </LocaleProvider>,
        );
      });
    try {
      await draw(0);
      expect(reader.workbenchRead).not.toHaveBeenCalled();
      await draw(1);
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

  it("useChatTools ignores exportRequest when centerEntry, count=0, or hidden, then exports once eligible", async () => {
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
    const reader = {
      workbenchRead: vi.fn().mockRejectedValue(new Error("unavailable")),
    };
    const alive = { current: true };
    function Probe(props: {
      centerEntry: boolean;
      count: number;
      hidden: boolean;
      exportRequest: number;
    }) {
      useChatTools({
        id: "c1",
        branch: null,
        title: "Chat",
        available: true,
        alive,
        reader,
        turns: [],
        ...props,
      });
      return null;
    }
    const root = createRoot(host as unknown as Element);
    const draw = (props: {
      centerEntry: boolean;
      count: number;
      hidden: boolean;
      exportRequest: number;
    }) =>
      act(async () => {
        root.render(
          <LocaleProvider initial="en">
            <Probe {...props} />
          </LocaleProvider>,
        );
      });
    try {
      await draw({
        centerEntry: true,
        count: 1,
        hidden: false,
        exportRequest: 0,
      });
      // Ignored on centerEntry.
      await draw({
        centerEntry: true,
        count: 1,
        hidden: false,
        exportRequest: 1,
      });
      expect(reader.workbenchRead).not.toHaveBeenCalled();

      // Ignored when count === 0.
      await draw({
        centerEntry: false,
        count: 0,
        hidden: false,
        exportRequest: 2,
      });
      expect(reader.workbenchRead).not.toHaveBeenCalled();

      // Ignored when hidden === true.
      await draw({
        centerEntry: false,
        count: 1,
        hidden: true,
        exportRequest: 3,
      });
      expect(reader.workbenchRead).not.toHaveBeenCalled();

      // Fires once centerEntry=false, count>0, hidden=false and exportRequest increments.
      await draw({
        centerEntry: false,
        count: 1,
        hidden: false,
        exportRequest: 4,
      });
      expect(reader.workbenchRead).toHaveBeenCalledTimes(1);
    } finally {
      alive.current = false;
      await act(async () => root.unmount());
      for (const toast of currentToasts()) dismissToast(toast.id);
      vi.unstubAllGlobals();
    }
  });

  it("useImageDrop clears drag state on external dragleave, non-image dragleave, and window blur/drop", async () => {
    const doc = Object.assign(new EventTarget(), {
      documentElement: { lang: "en" },
      title: "",
    });
    const host = Object.assign(new EventTarget(), {
      nodeType: 1,
      tagName: "DIV",
      ownerDocument: doc,
    });
    const win = Object.assign(new EventTarget(), {
      location: { href: "http://127.0.0.1/" },
      HTMLIFrameElement: class {},
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);

    const addImages = vi.fn();
    let dropState!: ReturnType<typeof useImageDrop>;
    function Probe({ locked = false }: { locked?: boolean }) {
      dropState = useImageDrop(locked, addImages);
      return null;
    }
    const root = createRoot(host as unknown as Element);
    const imageDrag = {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file", type: "image/png" }],
      },
    } as unknown as React.DragEvent<HTMLElement>;
    const insideChild = {};
    const containerEl = {
      contains: (node: unknown) => node === insideChild,
    } as unknown as HTMLElement;

    try {
      await act(async () => {
        root.render(<Probe />);
      });

      // Nested enters (depth 2) followed by dragleave to outside relatedTarget resets immediately.
      await act(async () => {
        dropState.handlers.onDragEnter(imageDrag);
        dropState.handlers.onDragEnter(imageDrag);
      });
      expect(dropState.fileDragOver).toBe(true);
      await act(async () => {
        dropState.handlers.onDragLeave({
          currentTarget: containerEl,
          relatedTarget: null,
          dataTransfer: { types: [], items: [] },
        } as unknown as React.DragEvent<HTMLElement>);
      });
      expect(dropState.fileDragOver).toBe(false);

      // Dragleave inside container with scrubbed/non-image dataTransfer still decrements depth cleanly.
      await act(async () => {
        dropState.handlers.onDragEnter(imageDrag);
      });
      expect(dropState.fileDragOver).toBe(true);
      await act(async () => {
        dropState.handlers.onDragLeave({
          currentTarget: containerEl,
          relatedTarget: insideChild,
          dataTransfer: { types: [], items: [] },
        } as unknown as React.DragEvent<HTMLElement>);
      });
      expect(dropState.fileDragOver).toBe(false);

      // Window blur clears stranded overlay.
      await act(async () => {
        dropState.handlers.onDragEnter(imageDrag);
        dropState.handlers.onDragEnter(imageDrag);
      });
      expect(dropState.fileDragOver).toBe(true);
      await act(async () => {
        win.dispatchEvent(new Event("blur"));
      });
      expect(dropState.fileDragOver).toBe(false);

      // Window drop clears stranded overlay.
      await act(async () => {
        dropState.handlers.onDragEnter(imageDrag);
      });
      expect(dropState.fileDragOver).toBe(true);
      await act(async () => {
        win.dispatchEvent(new Event("drop"));
      });
      expect(dropState.fileDragOver).toBe(false);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
