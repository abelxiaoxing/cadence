// File manager unit & SSR tests: ContextMenu layout, 3-target file menu,
// smart rename selection, free breadcrumbs, recursive search tree, and preview.
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  breadcrumbsFor,
  buildSearchTree,
  hostPath,
  renameSelectionRange,
  type UserFileReadResult,
  type UserFilesClient,
} from "../../web/src/client/user-files";
import {
  clampMenuPosition,
  contextMenuRows,
  nextEnabledIndex,
} from "../../web/src/components/ui/ContextMenu";
import {
  buildFileMenuItems,
  type FileMenuActions,
  FilePreview,
  FilesPanel,
} from "../../web/src/components/workspace/FilesPanel";
import { useFilesPanel } from "../../web/src/components/workspace/files/use-files-panel";
import { LocaleProvider, translate } from "../../web/src/i18n/locale";

function noopActions(): FileMenuActions {
  return {
    onPreview: vi.fn(),
    onOpenDir: vi.fn(),
    onDownload: vi.fn(),
    onReference: vi.fn(),
    onCreate: vi.fn(),
    onUpload: vi.fn(),
    onPaste: vi.fn(),
    onRename: vi.fn(),
    onDuplicate: vi.fn(),
    onCut: vi.fn(),
    onCopy: vi.fn(),
    onCopyName: vi.fn(),
    onCopyFullPath: vi.fn(),
    onCopyRelativePath: vi.fn(),
    onDelete: vi.fn(),
    onRefresh: vi.fn(),
  };
}

it("clamps floating context menu positions and computes auto separators and keyboard navigation", () => {
  expect(clampMenuPosition(900, 700, 200, 300, 1000, 800)).toEqual({
    x: 792,
    y: 492,
  });
  expect(clampMenuPosition(-20, 0, 200, 300, 1000, 800)).toEqual({
    x: 8,
    y: 8,
  });

  const items = [
    { id: "a", label: "A", group: "open", onSelect: () => {} },
    { id: "b", label: "B", group: "open", disabled: true, onSelect: () => {} },
    { id: "c", label: "C", group: "edit", onSelect: () => {} },
    { id: "d", label: "D", group: "danger", danger: true, onSelect: () => {} },
  ];
  const rows = contextMenuRows(items);
  expect(rows.map((r) => (r.kind === "sep" ? "---" : r.item.id))).toEqual([
    "a",
    "b",
    "---",
    "c",
    "---",
    "d",
  ]);
  expect(nextEnabledIndex(items, -1, 1)).toBe(0);
  expect(nextEnabledIndex(items, 0, 1)).toBe(2); // skips disabled index 1
  expect(nextEnabledIndex(items, 0, -1)).toBe(3); // wraps backward
});

it("builds distinct grouped menus for file, folder and blank list targets, and targets subfolder on dir create", () => {
  const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
  const actions = noopActions();

  const fileItems = buildFileMenuItems(
    {
      kind: "file",
      entry: { name: "index.ts", path: "src/index.ts", directory: false },
    },
    { currentPath: "src", hasClipboard: true, t, actions },
  );
  expect(fileItems.map((i) => i.id)).toEqual([
    "open",
    "download",
    "reference",
    "rename",
    "duplicate",
    "cut",
    "copy",
    "copy-name",
    "copy-path",
    "copy-rel",
    "delete",
  ]);
  expect(fileItems.find((i) => i.id === "rename")?.shortcut).toBe("F2");
  expect(fileItems.at(-1)).toMatchObject({ id: "delete", danger: true });

  const dirItems = buildFileMenuItems(
    {
      kind: "dir",
      entry: { name: "utils", path: "src/utils", directory: true },
    },
    { currentPath: "src", hasClipboard: true, t, actions },
  );
  expect(dirItems.map((i) => i.id)).toContain("new-file");
  expect(dirItems.map((i) => i.id)).toContain("new-dir");
  expect(dirItems.map((i) => i.id)).toContain("paste");
  expect(dirItems.map((i) => i.id)).not.toContain("download");
  // Right-clicking a folder creates inside that folder without leaving currentPath
  dirItems.find((i) => i.id === "new-file")?.onSelect();
  expect(actions.onCreate).toHaveBeenCalledWith("src/utils", "utils", "file");

  const listItems = buildFileMenuItems(
    { kind: "list", dir: "src", label: "src" },
    { currentPath: "src", hasClipboard: false, t, actions },
  );
  expect(listItems.map((i) => i.id)).toEqual([
    "new-file",
    "new-dir",
    "upload",
    "refresh",
  ]);

  // Protected root omits destructive and rename actions, and absolute path omits copy-rel
  const rootItems = buildFileMenuItems(
    { kind: "dir", entry: { name: "/", path: "/", directory: true } },
    { currentPath: "@root", hasClipboard: false, t, actions },
  );
  expect(rootItems.map((i) => i.id)).not.toContain("delete");
  expect(rootItems.map((i) => i.id)).not.toContain("rename");
  expect(rootItems.map((i) => i.id)).not.toContain("copy-rel");
});

it("selects file stems excluding extensions on rename, builds free breadcrumbs and recursive search trees", () => {
  expect(renameSelectionRange("FilesPanel.tsx", false)).toEqual([0, 10]);
  expect(renameSelectionRange("archive.tar.gz", false)).toEqual([0, 11]);
  expect(renameSelectionRange(".env", false)).toEqual([0, 4]);
  expect(renameSelectionRange("README", false)).toEqual([0, 6]);
  expect(renameSelectionRange("src.v2", true)).toEqual([0, 6]);

  expect(breadcrumbsFor("/home/u/app", "", "Root")).toEqual([
    { label: "app", path: "" },
  ]);
  expect(breadcrumbsFor("/home/u/app", "src/service", "Root")).toEqual([
    { label: "app", path: "" },
    { label: "src", path: "src" },
    { label: "service", path: "src/service" },
  ]);
  expect(breadcrumbsFor("/home/u/app", "/home/u", "Root")).toEqual([
    { label: "/", path: "/" },
    { label: "home", path: "/home" },
    { label: "u", path: "/home/u" },
  ]);
  expect(hostPath("/home/u/app", "/etc/hosts")).toBe("/etc/hosts");
  expect(hostPath("/home/u/app", "src/a.ts")).toBe("/home/u/app/src/a.ts");

  const tree = buildSearchTree(
    [
      {
        name: "b.ts",
        path: "src/sub/b.ts",
        relPath: "sub/b.ts",
        directory: false,
      },
      { name: "a.ts", path: "src/a.ts", relPath: "a.ts", directory: false },
    ],
    "src",
  );
  expect(tree.map((n) => n.name)).toEqual(["sub", "a.ts"]);
  expect(tree[0].children[0]).toMatchObject({
    name: "b.ts",
    path: "src/sub/b.ts",
    matched: true,
  });

  // Ancestor-scope search mixes relative wire paths (inside cwd) and absolute wire paths (outside cwd)
  const ancestorTree = buildSearchTree(
    [
      {
        name: "match.ts",
        path: "src/match.ts",
        relPath: "app/src/match.ts",
        directory: false,
      },
      {
        name: "sibling.txt",
        path: "/outer/sibling.txt",
        relPath: "sibling.txt",
        directory: false,
      },
      {
        name: "win.ini",
        path: "C:/Windows/win.ini",
        relPath: "C:/Windows/win.ini",
        directory: false,
      },
    ],
    "/outer",
  );
  expect(ancestorTree.map((n) => n.name)).toEqual(["app", "C:", "sibling.txt"]);
  expect(ancestorTree[0]).toMatchObject({
    name: "app",
    path: "/outer/app",
    directory: true,
  });
  expect(ancestorTree[0].children[0].children[0]).toMatchObject({
    name: "match.ts",
    path: "src/match.ts",
    matched: true,
  });
  expect(ancestorTree[1]).toMatchObject({
    name: "C:",
    path: "C:",
    directory: true,
  });
});

it("file-list errors and bounded listings use the right inspector's auxiliary reading role", () => {
  const html = renderToStaticMarkup(
    <FilesPanel
      cwd="/project"
      onReference={() => {}}
      initialError="Unavailable"
      initialListing={{
        path: "",
        absPath: "/project",
        parent: null,
        entries: [],
        limited: true,
      }}
    />,
  );
  expect(html).toContain(
    '<p class="inspector-note" role="alert">Unavailable</p>',
  );
  expect(html).toContain(
    '<p class="inspector-note">Bounded listing; narrow the directory to see more.</p>',
  );
});

it("hides dotfiles by default in FilesPanel and renders image, binary, and editable text previews", () => {
  const html = renderToStaticMarkup(
    <LocaleProvider initial="zh">
      <FilesPanel
        cwd="/project"
        home="/home/u"
        initialListing={{
          path: "",
          absPath: "/project",
          parent: "/",
          entries: [
            { name: ".env", path: ".env", directory: false },
            { name: "README.md", path: "README.md", directory: false },
          ],
          limited: false,
        }}
        onReference={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain("README.md");
  expect(html).not.toContain(".env");
  expect(html).toContain('aria-label="新建文件"');
  expect(html).toContain('aria-label="新建文件夹"');
  expect(html).toContain('aria-label="显示隐藏文件"');

  const imgHtml = renderToStaticMarkup(
    <FilePreview
      path="logo.png"
      loading={false}
      file={{
        kind: "image",
        path: "logo.png",
        absPath: "/project/logo.png",
        name: "logo.png",
        size: 2048,
        mimeType: "image/png",
      }}
      rawUrl="/workbench/v1/files/raw?cwd=%2Fproject&path=logo.png"
      onClose={() => {}}
    />,
  );
  expect(imgHtml).toContain("<img");
  expect(imgHtml).toContain("2.0 KiB");

  const binHtml = renderToStaticMarkup(
    <FilePreview
      path="app.wasm"
      loading={false}
      file={{
        kind: "binary",
        path: "app.wasm",
        absPath: "/project/app.wasm",
        name: "app.wasm",
        size: 4096,
        mimeType: "application/octet-stream",
      }}
      downloadUrl="/workbench/v1/files/raw?cwd=%2Fproject&path=app.wasm&download=1"
      onClose={() => {}}
    />,
  );
  expect(binHtml).toContain("Binary file (4.0 KiB)");
  expect(binHtml).toContain("Download");

  const editableHtml = renderToStaticMarkup(
    <FilePreview
      path="a.ts"
      loading={false}
      file={{
        kind: "text",
        path: "a.ts",
        absPath: "/project/a.ts",
        name: "a.ts",
        text: "const a = 1;",
        size: 12,
        limited: false,
        editable: true,
      }}
      pendingSwitch="b.ts"
      onSave={async () => {}}
      onClose={() => {}}
    />,
  );
  expect(editableHtml).toContain('aria-label="Edit file"');
  expect(editableHtml).toContain("Discard unsaved changes?");
});

function headlessRoot() {
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  return createRoot(container as unknown as HTMLElement);
}

function mockFilesClient(
  overrides: Partial<UserFilesClient> = {},
): UserFilesClient {
  return {
    meta: vi.fn(async () => ({
      csrf: "tok",
      home: "/home/u",
      platform: "linux",
    })),
    list: vi.fn(async (_cwd, path) => ({
      path,
      absPath: `/project/${path}`,
      parent: path ? "" : null,
      entries: [],
      limited: false,
    })),
    search: vi.fn(async () => ({ results: [], truncated: false })),
    read: vi.fn(
      async (_cwd, path): Promise<UserFileReadResult> => ({
        kind: "text",
        path,
        absPath: `/project/${path}`,
        name: path.split("/").pop() ?? path,
        text: `content:${path}`,
        size: 12,
        limited: false,
        editable: true,
      }),
    ),
    write: vi.fn(async (_cwd, path, text) => ({
      path,
      absPath: `/project/${path}`,
      size: text.length,
    })),
    create: vi.fn(async (_cwd, _dir, name, kind) => ({
      path: name,
      absPath: `/project/${name}`,
      name,
      directory: kind === "dir",
    })),
    rename: vi.fn(async (_cwd, _path, newName) => ({
      path: newName,
      absPath: `/project/${newName}`,
      name: newName,
    })),
    copy: vi.fn(async (_cwd, _src, destDir) => ({
      path: destDir ? `${destDir}/copied` : "copied",
      absPath: `/project/${destDir ? `${destDir}/copied` : "copied"}`,
      name: "copied",
    })),
    remove: vi.fn(async (_cwd, path) => ({ deleted: true as const, path })),
    upload: vi.fn(async (_cwd, _dir, file) => ({
      path: file.name,
      absPath: `/project/${file.name}`,
      name: file.name,
      size: file.size,
    })),
    rawUrl: (_cwd, path) => `/raw?path=${encodeURIComponent(path)}`,
    ...overrides,
  };
}

it("clears pendingSelected when edits become clean, protects dirty edits from background observed refreshes, updates nested clipboard paths, and aborts uploads on unmount", async () => {
  let resolveWrite!: (value: {
    path: string;
    absPath: string;
    size: number;
  }) => void;
  let uploadSignal: AbortSignal | undefined;
  const client = mockFilesClient({
    write: vi.fn(
      () =>
        new Promise<{ path: string; absPath: string; size: number }>(
          (resolve) => {
            resolveWrite = resolve;
          },
        ),
    ),
    upload: vi.fn(
      (
        _cwd: string,
        _dir: string,
        _file: File,
        _onProgress?: (percent: number) => void,
        signal?: AbortSignal,
      ) =>
        new Promise<{
          path: string;
          absPath: string;
          name: string;
          size: number;
        }>((_resolve, reject) => {
          uploadSignal = signal;
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    ),
  });
  const root = headlessRoot();
  let unmounted = false;
  let state!: ReturnType<typeof useFilesPanel>;
  let observed = "running:1";
  function Probe() {
    state = useFilesPanel({
      baseCwd: "/project",
      providedHome: "/home/u",
      observed,
      providedClient: client,
      onReference: () => {},
    });
    return null;
  }
  const draw = () => act(async () => root.render(<Probe />));
  try {
    await draw();
    await act(async () => state.openFilePreview("a.ts"));
    expect(state.selected).toBe("a.ts");
    const readsAfterOpen = vi.mocked(client.read).mock.calls.length;

    // 1. Mark dirty and request switching to b.ts -> sets pendingSelected.
    await act(async () => state.handleDirtyChange(true));
    await act(async () => state.openFilePreview("b.ts"));
    expect(state.pendingSelected).toBe("b.ts");

    // 2. Background observed tick refreshes listing but must NOT re-read dirty a.ts.
    observed = "running:2";
    await draw();
    expect(vi.mocked(client.read).mock.calls.length).toBe(readsAfterOpen);

    // 3. Reverting edits (dirty -> false) clears stuck pendingSelected.
    await act(async () => state.handleDirtyChange(false));
    expect(state.pendingSelected).toBeNull();

    // 4. Stale save for a.ts resolving after switching to b.ts does not clobber b.ts.
    await act(async () => state.handleDirtyChange(true));
    const savePromise = state.savePreviewText("a.ts", "edited-a");
    await act(async () => state.openFilePreview("b.ts"));
    await act(async () => state.confirmPendingSwitch());
    expect(state.selected).toBe("b.ts");
    await act(async () => state.handleDirtyChange(true));
    await act(async () => state.openFilePreview("c.ts"));
    expect(state.pendingSelected).toBe("c.ts");
    resolveWrite({ path: "a.ts", absPath: "/project/a.ts", size: 8 });
    await act(async () => {
      await savePromise;
    });
    // b.ts's dirty state & pending switch to c.ts remain intact.
    expect(state.selected).toBe("b.ts");
    expect(state.pendingSelected).toBe("c.ts");
    await act(async () => state.handleDirtyChange(false));

    // 5. Renaming and deleting a parent folder keeps nested clipboard paths valid.
    await act(async () => {
      state.setMenu({
        x: 0,
        y: 0,
        target: {
          kind: "file",
          entry: { name: "sub.ts", path: "dir/sub.ts", directory: false },
        },
      });
    });
    const cutItem = state.menuItems.find((item) => item.id === "cut");
    await act(async () => cutItem?.onSelect());
    expect(state.clipboard).toEqual({ src: "dir/sub.ts", cut: true });

    await act(async () =>
      state.startRename({ name: "dir", path: "dir", directory: true }),
    );
    await act(async () => state.setRenameDraft("dir2"));
    await act(async () => state.submitRename());
    expect(state.clipboard).toEqual({ src: "dir2/sub.ts", cut: true });

    await act(async () =>
      state.setDeleting({ name: "dir2", path: "dir2", directory: true }),
    );
    await act(async () => state.confirmDelete());
    expect(state.clipboard).toBeNull();

    // 6. Unmounting aborts in-flight uploads.
    await act(async () =>
      state.upload.uploadFiles("", [new File(["hi"], "hi.txt")]),
    );
    expect(uploadSignal?.aborted).toBe(false);
    await act(async () => root.unmount());
    unmounted = true;
    expect(uploadSignal?.aborted).toBe(true);
  } finally {
    if (!unmounted) await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("disables Discard while FilePreview is saving", async () => {
  let resolveSave!: () => void;
  const root = headlessRoot();
  let previewTree!: ReactNode;
  function Probe() {
    previewTree = FilePreview({
      path: "a.ts",
      loading: false,
      file: {
        kind: "text",
        path: "a.ts",
        absPath: "/project/a.ts",
        name: "a.ts",
        text: "v1",
        size: 2,
        limited: false,
        editable: true,
      },
      pendingSwitch: "b.ts",
      onSave: () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
      onClose: () => {},
    });
    return null;
  }
  const findButton = (
    node: ReactNode,
    match: (props: Record<string, unknown>) => boolean,
  ): Record<string, unknown> | undefined => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findButton(child, match);
        if (hit) return hit;
      }
      return undefined;
    }
    if (!node || typeof node !== "object" || !("type" in node))
      return undefined;
    const el = node as ReactElement<Record<string, unknown>>;
    if (el.type === "button" && match(el.props)) return el.props;
    return findButton(el.props.children as ReactNode, match);
  };
  const findTextarea = (
    node: ReactNode,
  ): Record<string, unknown> | undefined => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findTextarea(child);
        if (hit) return hit;
      }
      return undefined;
    }
    if (!node || typeof node !== "object" || !("type" in node))
      return undefined;
    const el = node as ReactElement<Record<string, unknown>>;
    if (el.type === "textarea") return el.props;
    return findTextarea(el.props.children as ReactNode);
  };
  const draw = () => act(async () => root.render(<Probe />));
  try {
    await draw();
    const editBtn = findButton(
      previewTree,
      (p) => p["aria-label"] === "Edit file",
    );
    if (!editBtn) throw new Error("missing Edit file button");
    await act(async () => (editBtn.onClick as () => void)());
    const ta = findTextarea(previewTree);
    if (!ta) throw new Error("missing editor textarea");
    await act(async () =>
      (ta.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "v2" },
      }),
    );
    const saveBtn = findButton(
      previewTree,
      (p) => p["aria-label"] === "Save file",
    );
    if (!saveBtn) throw new Error("missing Save file button");
    // Start save without awaiting resolution yet.
    await act(async () => {
      (saveBtn.onClick as () => void)();
    });
    const discardBtn = findButton(previewTree, (p) => p.children === "Discard");
    expect(discardBtn?.disabled).toBe(true);
    await act(async () => {
      resolveSave();
    });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
