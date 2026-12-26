import { act, Children, isValidElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ChoiceVersion } from "../../src/service/contracts/models.ts";
import type {
  CadenceConversation,
  WorkbenchCommand,
  WorkbenchResult,
} from "../../src/service/contracts/workbench.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { CadenceModeButton } from "../../web/src/components/workspace/CadenceModeButton";
import type { ChatComposerProps } from "../../web/src/components/workspace/ChatComposer";
import { ChatWorkspace } from "../../web/src/components/workspace/ChatWorkspace";
import { ChatComposerDock } from "../../web/src/components/workspace/chat/ChatComposerDock";
import { FilesPanel } from "../../web/src/components/workspace/FilesPanel";
import {
  FilePreview,
  isMarkdownPath,
} from "../../web/src/components/workspace/files/FilePreview";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { transport } from "./fixtures";

const files = vi.hoisted(() => ({
  value: undefined as WorkbenchResult | undefined,
  error: undefined as string | undefined,
}));
const f = vi.hoisted(() => ({
  state: undefined as CadenceConversation | undefined,
  catalog: undefined as ChoiceVersion | undefined,
  no: () => {},
}));
vi.mock("../../web/src/client/use-workbench", async (load) => ({
  ...(await load<typeof import("../../web/src/client/use-workbench")>()),
  useWorkbench: (_: unknown, r: { kind?: string } | null) => ({
    refresh: f.no,
    error: r?.kind === "files" || r?.kind === "file" ? files.error : undefined,
    value:
      r?.kind === "files" || r?.kind === "file"
        ? files.value
        : r?.kind === "cadence-conversation"
          ? { kind: r.kind, state: f.state }
          : r?.kind === "conversation-context"
            ? {
                kind: r.kind,
                context: {
                  id: "chat",
                  cwd: "/fixture",
                  revision: 0,
                  model: {
                    provider: "fixture",
                    model: "fixture",
                    api: "openai-completions",
                    thinking: "low",
                  },
                },
              }
            : undefined,
  }),
}));
vi.mock("../../web/src/client/use-conversation", () => ({
  useConversation: () => ({
    summary: {
      id: "chat",
      title: "Fixture discussion",
      status: "completed",
      live: undefined,
      origin: "webui",
      leaf: "leaf",
    },
    pinned: false,
    leaf: "leaf",
    turns: [],
    runs: [],
    pending: [],
    choose: f.no,
    undelivered: [],
    commands: [],
    count: 1,
    refresh: f.no,
  }),
}));
vi.mock("../../web/src/client/use-model-catalog", () => ({
  useModelCatalog: () => ({
    catalog: f.catalog && {
      version: f.catalog,
      entries: [],
      status: "complete",
    },
    reread: f.no,
    isCurrent: () => true,
  }),
}));
afterEach(() => {
  files.value = undefined;
  files.error = undefined;
  f.state = undefined;
  f.catalog = undefined;
  vi.unstubAllGlobals();
});

it.each(["en", "zh"] as const)(
  "%s: the mode selector stages only a change of mode; unknown stays unselected and disabled",
  async (locale) => {
    const click = vi.fn();
    const render = (active: boolean, armed: boolean, known = true) =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <CadenceModeButton
            active={active}
            armed={armed}
            known={known}
            disabled={false}
            onClick={click}
          />
        </LocaleProvider>,
      );
    const chinese = locale === "zh";
    for (const [active, armed, cls, pressed] of [
      [false, false, "off", "false"],
      [false, true, "on armed", "true"],
      [true, true, "on", "true"],
      [true, false, "off leaving", "false"],
    ] as const) {
      const html = render(active, armed);
      expect(html).toContain(`class="mode-toggle ${cls}"`);
      expect(html).toContain('aria-label="Cadence"');
      expect(html).toContain(
        `<fieldset class="composer-mode" aria-label="${chinese ? "下次发送的模式" : "Mode for next send"}"`,
      );
      expect(html).toContain(
        `class="mode-chat" aria-pressed="${pressed === "false"}"`,
      );
      expect(html).toContain(`>${chinese ? "对话" : "Chat"}</button>`);
      expect(html).toContain(`aria-label="Cadence" aria-pressed="${pressed}"`);
      expect(html).toContain(chinese ? "直到你主动退出" : "until you exit");
      expect(html).toContain('class="mode-toggle-icon"');
      expect(html).toContain('<span class="mode-toggle-label">Cadence</span>');
      expect(html).not.toMatch(/disabled=/);
    }
    const neutral = chinese
      ? "Cadence 状态未确认"
      : "Cadence state unavailable";
    for (const active of [false, true]) {
      const html = render(active, active, false);
      expect(html).toContain('class="mode-toggle unknown"');
      expect(html).toContain('disabled=""');
      expect(html).toContain(`aria-label="${neutral}"`);
      expect(html).toContain(`title="${neutral}"`);
      expect(html).toContain('class="mode-toggle-icon"');
      expect(html).toContain(
        '<span class="mode-toggle-label">Cadence</span></button>',
      );
      expect(html).toContain('class="mode-chat" disabled=""');
      expect(html).not.toContain("aria-pressed=");
    }
    expect(click).not.toHaveBeenCalled();
    if (locale === "en") {
      expect(render(false, false)).not.toContain("data-transition=");
      expect(render(true, true)).not.toContain("data-transition=");
      vi.useFakeTimers();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      vi.stubGlobal("window", { HTMLIFrameElement: class {} });
      vi.stubGlobal("document", { documentElement: { lang: "" }, title: "" });
      const container = Object.assign(new EventTarget(), {
        nodeType: 1,
        tagName: "DIV",
        ownerDocument: new EventTarget(),
      });
      const root = createRoot(container as unknown as HTMLElement);
      let tree!: ReactElement<{
        children: ReactElement<{ onClick?(): void }>[];
      }>;
      const selectBoth = () => {
        for (const button of tree.props.children) button.props.onClick?.();
      };
      function Probe({ active, armed }: { active: boolean; armed: boolean }) {
        tree = CadenceModeButton({
          active,
          armed,
          known: true,
          disabled: false,
          onClick: click,
        });
        return null;
      }
      try {
        await act(async () =>
          root.render(
            <LocaleProvider initial="en">
              <Probe active={false} armed={false} />
            </LocaleProvider>,
          ),
        );
        expect(renderToStaticMarkup(tree)).not.toContain("data-transition=");
        selectBoth();
        expect(click).toHaveBeenCalledTimes(1);
        expect(tree.props.children[0].props.onClick).toBeUndefined();
        await act(async () =>
          root.render(
            <LocaleProvider initial="en">
              <Probe active={false} armed={true} />
            </LocaleProvider>,
          ),
        );
        expect(renderToStaticMarkup(tree)).toContain('data-transition="enter"');
        selectBoth();
        expect(click).toHaveBeenCalledTimes(2);
        expect(tree.props.children[1].props.onClick).toBeUndefined();
        await act(async () => {
          vi.advanceTimersByTime(460);
        });
        expect(renderToStaticMarkup(tree)).not.toContain("data-transition=");
        await act(async () =>
          root.render(
            <LocaleProvider initial="en">
              <Probe active={false} armed={false} />
            </LocaleProvider>,
          ),
        );
        expect(renderToStaticMarkup(tree)).toContain('data-transition="exit"');
        await act(async () => {
          vi.advanceTimersByTime(360);
        });
        expect(renderToStaticMarkup(tree)).not.toContain("data-transition=");
      } finally {
        await act(async () => root.unmount());
        vi.useRealTimers();
      }
    }
  },
);

function composer(tree: ReturnType<typeof ChatWorkspace>) {
  const dock = Children.toArray(tree.props.children).find(
    (el) => isValidElement(el) && el.type === ChatComposerDock,
  );
  if (!isValidElement<{ composerProps: ChatComposerProps }>(dock))
    throw Error("missing dock");
  return dock.props.composerProps;
}

function modeToggle(enabled: boolean) {
  const command = vi.fn(async (cmd: WorkbenchCommand) => ({
    kind: "ok",
    value: { kind: "accepted", commandId: cmd.commandId },
  }));
  const client = new ServiceClient(transport({ workbenchCommand: command }));
  const catalog: ChoiceVersion = {
    epoch: crypto.randomUUID(),
    accessGeneration: 1,
    configRev: 1,
    catalogId: crypto.randomUUID(),
    conversation: { id: "chat", cwd: "/fixture" },
  };
  // Entering Cadence is a normal Send, so it needs a chosen model to ride on.
  vi.spyOn(client, "models").mockResolvedValue({
    kind: "ok",
    value: {
      status: "complete",
      withheld: 0,
      remembered: null,
      entries: [],
      version: catalog,
      selected: {
        provider: "fixture",
        model: "fixture",
        api: "openai-completions",
        thinking: "low",
        sourceSelectionId: crypto.randomUUID(),
      },
    },
  });
  f.state = {
    id: "chat",
    revision: 1,
    enabled,
    head: enabled ? "turn-1" : null,
    runs: [],
  };
  f.catalog = catalog;
  return { client, command };
}

it.each([false, true])(
  "%s: clicking the mode toggle only changes next-Send intent without sending or preparing",
  async (enabled) => {
    const draft = "my draft";
    const storage = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) =>
        key === "cadence:draft:workspace:chat"
          ? draft
          : (storage.get(key) ?? null),
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    });
    const { client, command } = modeToggle(enabled);
    const prepare = vi.fn(async () => {});
    let click: (() => void) | undefined, editor: ChatComposerProps | undefined;
    function Probe() {
      const tree = ChatWorkspace({
        client,
        id: "chat",
        workspaceId: "workspace",
        initialCwd: "/fixture",
        enabled: true,
        actionsReady: false,
        modelAvailability: {
          status: "stopped",
        },
        prepareForSend: prepare,
        onModelChanged: f.no,
        onChanged: f.no,
        onReferenceUsed: f.no,
      });
      editor = composer(tree);
      click = editor.cadence.onClick;
      return tree;
    }
    renderToStaticMarkup(<Probe />);
    if (!click || !editor) throw Error("missing mode toggle");
    expect(editor.draft).toBe(draft);
    // Toggle stays usable even before execution starts.
    expect(editor.cadence.disabled).toBe(false);
    click();
    await Promise.resolve();
    expect(command).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(editor.draft).toBe(draft);
    expect(storage.get("cadence:prompt-history:workspace")).toBeUndefined();
  },
);

function renderFiles(
  cwd?: string,
  opts?: {
    initialListing?: {
      path: string;
      absPath: string;
      parent: string | null;
      entries: { name: string; path: string; directory: boolean }[];
      limited: boolean;
    };
    initialError?: string;
  },
) {
  return renderToStaticMarkup(
    <FilesPanel
      cwd={cwd}
      initialListing={opts?.initialListing}
      initialError={opts?.initialError}
      onReference={() => {}}
    />,
  );
}
it("files stay operable directly on disk whenever a folder is selected, and empty state is distinct from errors", () => {
  const absent = renderFiles(undefined);
  expect(absent).toContain("No folder selected.");
  expect(absent).toMatch(/aria-label="Refresh files" disabled=""/);
  expect(absent).not.toMatch(/No visible files|Reading files|file-preview/);
  const selected = renderFiles("/project/subdir");
  expect(selected).toContain("Project folder:");
  expect(selected).toContain("/project/subdir");
  expect(selected).toContain("Reading files…");
  // Previewing belongs to the centre layer; the drawer lists files only.
  expect(selected).not.toContain("file-preview");
  expect(selected).not.toContain('aria-label="New file" disabled=""');
});
it("only a successful empty file observation says there are no visible files", () => {
  expect(
    renderFiles("/project", {
      initialListing: {
        path: "",
        absPath: "/project",
        parent: "/",
        entries: [],
        limited: false,
      },
    }),
  ).toContain("No visible files");
  const html = renderFiles("/project", {
    initialError: "Directory not readable",
  });
  expect(html).not.toContain("No visible files");
  expect(html).toContain("Directory not readable");
});
it.each(["en", "zh"] as const)(
  "%s: each row offers quick chat reference and a more-actions menu trigger",
  (locale) => {
    const html = renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <FilesPanel
          cwd="/project"
          initialListing={{
            path: "",
            absPath: "/project",
            parent: "/",
            entries: [
              { name: "src", path: "src", directory: true },
              { name: "notes.md", path: "notes.md", directory: false },
            ],
            limited: false,
          }}
          onReference={() => {}}
        />
      </LocaleProvider>,
    );
    const actions = (name: string) =>
      [...html.matchAll(/class="file-attach[^"]*"[^>]*aria-label="([^"]+)"/g)]
        .map((match) => match[1])
        .filter((label) => label.includes(name));
    expect(actions("notes.md")).toEqual(
      locale === "zh"
        ? ["在对话中引用 notes.md（AI 需要时读取）", "notes.md 的更多操作"]
        : [
            "Reference notes.md in the chat (the agent reads it when needed)",
            "More actions for notes.md",
          ],
    );
    expect(actions("src")).toEqual(
      locale === "zh"
        ? ["链接文件夹路径 src 到对话", "src 的更多操作"]
        : ["Link folder path src to the chat", "More actions for src"],
    );
  },
);

it.each(["en", "zh"] as const)(
  "%s: preview reports an actual read, supports refresh with retained text, edit, image and binary states",
  (locale) => {
    const path = "notes.txt";
    const file = {
      kind: "text" as const,
      path,
      absPath: "/project/notes.txt",
      name: "notes.txt",
      text: "retained specimen",
      size: 17,
      limited: true,
      editable: false,
    };
    const render = (
      loading: boolean,
      value?: typeof file,
      error?: string,
      selected: string | null = path,
    ) =>
      renderToStaticMarkup(
        <LocaleProvider initial={locale}>
          <FilePreview
            path={selected}
            loading={loading}
            file={value}
            error={error}
            onClose={() => {}}
          />
        </LocaleProvider>,
      );
    const reading = locale === "en" ? "Reading…" : "读取中…";
    const pending = render(true);
    expect(pending).toContain(
      `<p class="quiet-loading" role="status"><span class="working-spin" aria-hidden="true"></span><span class="visually-hidden">${reading}</span></p>`,
    );
    expect(pending).toContain('title="notes.txt"');
    expect(pending).toContain(
      `aria-label="${locale === "en" ? "Close preview" : "关闭预览"}"`,
    );
    expect(pending).not.toContain('class="codeblock"');
    const refreshing = render(true, file);
    expect(refreshing).toContain(reading);
    expect(refreshing).toContain(file.text);
    const done = render(false, file);
    expect(done).toContain(file.text);
    expect(done).toContain('class="inspector-note"');
    expect(done).not.toContain(reading);
    const empty = render(false, {
      ...file,
      text: "",
      size: 0,
      limited: false,
      editable: true,
    });
    expect(empty).toContain('class="codeblock"');
    expect(empty).not.toMatch(/role="status"|role="alert"|inspector-note/);
    const failed = render(false, undefined, "stale");
    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain(reading);
    const changed = render(true, file, undefined, "next.txt");
    expect(changed).toContain('title="next.txt"');
    expect(changed).toContain(reading);
    expect(changed).not.toContain(file.text);
    expect(render(false, file, undefined, null)).toBe("");
  },
);

it("a Markdown file opens rendered with a view switch to its numbered source; other files have no switch", () => {
  expect(isMarkdownPath("README.md")).toBe(true);
  expect(isMarkdownPath("notes.MARKDOWN")).toBe(true);
  expect(isMarkdownPath("README.md.bak")).toBe(false);
  expect(isMarkdownPath("notes.txt")).toBe(false);
  const markdown = (path: string) => ({
    kind: "text" as const,
    path,
    absPath: `/project/${path}`,
    name: path,
    text: "# Title\n\n- one\n\n```js\nconst a = 1;\n```\n",
    size: 40,
    limited: false,
    editable: true,
  });
  const render = (path: string, locale: "en" | "zh" = "en") =>
    renderToStaticMarkup(
      <LocaleProvider initial={locale}>
        <FilePreview
          path={path}
          loading={false}
          file={markdown(path)}
          onClose={() => {}}
        />
      </LocaleProvider>,
    );
  // Rendered by default: headings, lists and code blocks as Markdown, with no
  // editor and none of the source view's numbered lines.
  const rendered = render("README.md");
  expect(rendered).toContain("<h1>Title</h1>");
  expect(rendered).toContain("<li>one</li>");
  expect(rendered).not.toContain("<textarea");
  // The heading is markup, not a line of the numbered source.
  expect(rendered).not.toContain("# Title");
  expect(rendered).not.toContain('class="code-num"');
  expect(rendered).toContain('role="group" aria-label="View"');
  expect(rendered).toMatch(/aria-pressed="true"[^>]*>Rendered</);
  expect(rendered).toMatch(/aria-pressed="false"[^>]*>Source</);
  // A non-Markdown text file keeps the numbered highlighted source and has no
  // switch to offer.
  const source = render("notes.txt");
  expect(source).toContain("code-line-body");
  expect(source).not.toContain('aria-label="View"');
  expect(source).not.toContain("<h1>");
  expect(source).not.toContain("Rendered");
  // An empty document renders as an empty page, without a status or warning.
  const empty = renderToStaticMarkup(
    <FilePreview
      path="EMPTY.md"
      loading={false}
      file={{ ...markdown("EMPTY.md"), text: "", size: 0 }}
      onClose={() => {}}
    />,
  );
  expect(empty).toContain('class="file-preview-rendered"');
  expect(empty).not.toMatch(/role="status"|role="alert"|inspector-note/);
  const chinese = render("README.md", "zh");
  expect(chinese).toContain('aria-label="视图"');
  expect(chinese).toContain(">渲染</button>");
  expect(chinese).toContain(">源码</button>");
  // The extension only decides for a text file: a binary of that name has no
  // rendered view to switch from.
  const binary = renderToStaticMarkup(
    <FilePreview
      path="blob.md"
      loading={false}
      file={{
        kind: "binary",
        path: "blob.md",
        absPath: "/project/blob.md",
        name: "blob.md",
        size: 10,
        mimeType: "application/octet-stream",
      }}
      onClose={() => {}}
    />,
  );
  expect(binary).toContain("Binary file");
  expect(binary).not.toContain('aria-label="View"');
});
