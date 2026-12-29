// File manager unit & SSR tests: ContextMenu layout, 3-target file menu,
// smart rename selection, free breadcrumbs, recursive search tree, and the
// centre preview the file list opens into.
import { act, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AppInspector } from "../../web/src/app/AppInspector";
import { LazyFilePreviewLayer } from "../../web/src/app/lazy-views";
import { useFilePreview } from "../../web/src/app/use-file-preview";
import type { BrowserClient } from "../../web/src/client/browser";
import {
  breadcrumbsFor,
  buildSearchTree,
  createUserFilesClient,
  formatFileSize,
  hostPath,
  renameSelectionRange,
  type UserFileEntry,
  type UserFileReadResult,
  type UserFilesClient,
} from "../../web/src/client/user-files";
import {
  clampMenuPosition,
  contextMenuRows,
  nextEnabledIndex,
} from "../../web/src/components/ui/ContextMenu";
import { BranchesPanel } from "../../web/src/components/workspace/BranchesPanel";
import {
  buildFileMenuItems,
  type FileMenuActions,
  FilesPanel,
  type FilesPanelPreview,
} from "../../web/src/components/workspace/FilesPanel";
import { FileDirectoryList } from "../../web/src/components/workspace/files/FileDirectoryList";
import { FilePreview } from "../../web/src/components/workspace/files/FilePreview";
import { FilePreviewLayer } from "../../web/src/components/workspace/files/FilePreviewLayer";
import {
  findSearchNodeWithParent,
  SearchTreeRows,
} from "../../web/src/components/workspace/files/FileSearchTree";
import { InlineNameForm } from "../../web/src/components/workspace/files/InlineNameForm";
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

it("promotes rounded file sizes without carrying values that still display as 1023.9", () => {
  const mib = 1024 ** 2;
  const gib = 1024 ** 3;
  expect(formatFileSize(1023)).toBe("1023 B");
  expect(formatFileSize(1024)).toBe("1.0 KiB");
  expect(formatFileSize(mib - 52)).toBe("1023.9 KiB");
  expect(formatFileSize(mib - 51)).toBe("1.0 MiB");
  expect(formatFileSize(gib - 52429)).toBe("1023.9 MiB");
  expect(formatFileSize(gib - 52428)).toBe("1.00 GiB");
});

it.each(["xhr", "fetch"])(
  "keeps the %s upload outcome when the progress display throws",
  async (transport) => {
    const file = new File(["ok"], "note.txt");
    const value = {
      path: file.name,
      absPath: `/project/${file.name}`,
      name: file.name,
      size: file.size,
    };
    let body = JSON.stringify({ kind: "ok", value });
    let httpStatus = 200;
    class Upload {
      upload: {
        onprogress?(event: {
          lengthComputable: boolean;
          loaded: number;
          total: number;
        }): void;
      } = {};
      onload?: () => void;
      status = httpStatus;
      responseText = body;
      open = vi.fn();
      setRequestHeader = vi.fn();
      send() {
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 1,
          total: 2,
        });
        this.onload?.();
      }
    }
    vi.stubGlobal("XMLHttpRequest", transport === "xhr" ? Upload : undefined);
    vi.stubGlobal(
      "fetch",
      async () => new Response(body, { status: httpStatus }),
    );
    const seen: number[] = [];
    const client = createUserFilesClient(() => "token");
    const upload = () =>
      client.upload("/project", "", file, (percent) => {
        seen.push(percent);
        throw new Error("display unavailable");
      });
    try {
      await expect(upload()).resolves.toEqual(value);
      expect(seen).toEqual(transport === "xhr" ? [50, 100] : [100]);
      body = JSON.stringify({
        kind: "error",
        error: { code: "conflict", message: "file exists" },
      });
      httpStatus = 409;
      await expect(upload()).rejects.toMatchObject({
        code: "conflict",
        message: "file exists",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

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
  expect(html).toContain('<p class="inspector-note">List truncated.</p>');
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
  // The preview is the centre layer's, not a pane inside the drawer.
  expect(html).not.toContain("file-preview");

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
  let preview!: ReturnType<typeof useFilePreview>;
  let observed = "running:1";
  // Wired as App and FilesPanel wire them: one preview shared above the list.
  function Probe() {
    preview = useFilePreview({ baseCwd: "/project", providedClient: client });
    state = useFilesPanel({
      baseCwd: "/project",
      providedHome: "/home/u",
      observed,
      providedClient: client,
      preview,
      onReference: () => {},
    });
    return null;
  }
  const draw = () => act(async () => root.render(<Probe />));
  try {
    await draw();
    await act(async () => preview.openFilePreview("a.ts"));
    expect(preview.path).toBe("a.ts");
    const readsAfterOpen = vi.mocked(client.read).mock.calls.length;

    // 1. Mark dirty and request switching to b.ts -> sets pendingPath.
    await act(async () => preview.handleDirtyChange(true));
    await act(async () => preview.openFilePreview("b.ts"));
    expect(preview.pendingPath).toBe("b.ts");

    // 2. Background observed tick refreshes listing but must NOT re-read dirty a.ts.
    observed = "running:2";
    await draw();
    expect(vi.mocked(client.read).mock.calls.length).toBe(readsAfterOpen);

    // 3. Reverting edits (dirty -> false) clears stuck pendingPath.
    await act(async () => preview.handleDirtyChange(false));
    expect(preview.pendingPath).toBeNull();

    // 4. Stale save for a.ts resolving after switching to b.ts does not clobber b.ts.
    await act(async () => preview.handleDirtyChange(true));
    const savePromise = preview.savePreviewText("a.ts", "edited-a");
    await act(async () => preview.openFilePreview("b.ts"));
    await act(async () => preview.confirmPendingSwitch());
    expect(preview.path).toBe("b.ts");
    await act(async () => preview.handleDirtyChange(true));
    await act(async () => preview.openFilePreview("c.ts"));
    expect(preview.pendingPath).toBe("c.ts");
    resolveWrite({ path: "a.ts", absPath: "/project/a.ts", size: 8 });
    await act(async () => {
      await savePromise;
    });
    // b.ts's dirty state & pending switch to c.ts remain intact.
    expect(preview.path).toBe("b.ts");
    expect(preview.pendingPath).toBe("c.ts");
    await act(async () => preview.handleDirtyChange(false));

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

/** App's wiring of the list and the shared preview over one client. */
function previewHarness(client: UserFilesClient) {
  const root = headlessRoot();
  const scope = { baseCwd: "/project" };
  let state!: ReturnType<typeof useFilesPanel>;
  let preview!: ReturnType<typeof useFilePreview>;
  function Probe() {
    preview = useFilePreview({
      baseCwd: scope.baseCwd,
      providedClient: client,
    });
    state = useFilesPanel({
      baseCwd: scope.baseCwd,
      providedHome: "/home/u",
      observed: "",
      providedClient: client,
      preview,
      onReference: () => {},
    });
    return null;
  }
  return {
    scope,
    state: () => state,
    preview: () => preview,
    draw: () => act(async () => root.render(<Probe />)),
    unmount: () => act(async () => root.unmount()),
  };
}

const entry = (path: string, directory = false): UserFileEntry => ({
  name: path.split("/").pop() ?? path,
  path,
  directory,
});

/** Elements of a captured React tree that match, in document order. */
function elementsWhere<P extends Record<string, unknown>>(
  node: ReactNode,
  match: (element: ReactElement<P>) => boolean,
): ReactElement<P>[] {
  if (Array.isArray(node))
    return node.flatMap((child) => elementsWhere(child, match));
  if (!isValidElement<P>(node)) return [];
  return [
    ...(match(node) ? [node] : []),
    ...elementsWhere(node.props.children as ReactNode, match),
  ];
}

it("renaming, moving and deleting the file or folder of a dirty preview is refused; once clean the preview follows and closes with it", async () => {
  const client = mockFilesClient();
  const panel = previewHarness(client);
  const { state, preview } = panel;
  try {
    await panel.draw();
    await act(async () => preview().openFilePreview("dir/a.ts"));
    await act(async () => preview().handleDirtyChange(true));

    // The file, then its folder: neither request leaves for the service.
    await act(async () => state().startRename(entry("dir/a.ts")));
    await act(async () => state().setRenameDraft("b.ts"));
    await act(async () => state().submitRename());
    await act(async () => state().startRename(entry("dir", true)));
    await act(async () => state().setRenameDraft("dir2"));
    await act(async () => state().submitRename());
    expect(client.rename).not.toHaveBeenCalled();
    // Cut the folder and paste it elsewhere.
    await act(async () =>
      state().setMenu({
        x: 0,
        y: 0,
        target: { kind: "dir", entry: entry("dir", true) },
      }),
    );
    await act(async () =>
      state()
        .menuItems.find((item) => item.id === "cut")
        ?.onSelect(),
    );
    await act(async () =>
      state().setMenu({
        x: 0,
        y: 0,
        target: { kind: "list", dir: "elsewhere", label: "elsewhere" },
      }),
    );
    await act(async () =>
      state()
        .menuItems.find((item) => item.id === "paste")
        ?.onSelect(),
    );
    expect(client.copy).not.toHaveBeenCalled();
    await act(async () => state().setMenu(null));
    await act(async () => state().setDeleting(entry("dir", true)));
    await act(async () => state().confirmDelete());
    expect(client.remove).not.toHaveBeenCalled();
    expect(preview().path).toBe("dir/a.ts");
    expect(preview().dirty).toBe(true);

    // Clean: a rename, then a move, carries the open path along and reads it
    // again under its new path.
    await act(async () => preview().handleDirtyChange(false));
    await act(async () => state().startRename(entry("dir", true)));
    await act(async () => state().setRenameDraft("dir2"));
    await act(async () => state().submitRename());
    expect(preview().path).toBe("dir2/a.ts");
    await act(async () =>
      state().setMenu({
        x: 0,
        y: 0,
        target: { kind: "list", dir: "elsewhere", label: "elsewhere" },
      }),
    );
    const readsBeforeMove = vi.mocked(client.read).mock.calls.length;
    // A blank-area menu pastes into the listed folder.
    await act(async () =>
      state()
        .menuItems.find((item) => item.id === "paste")
        ?.onSelect(),
    );
    expect(client.copy).toHaveBeenCalledWith("/project", "dir2", "", true);
    expect(preview().path).toBe("copied/a.ts");
    expect(vi.mocked(client.read).mock.calls.length).toBe(readsBeforeMove + 1);
    // Deleting the folder that holds it closes the preview.
    await act(async () => state().setDeleting(entry("copied", true)));
    await act(async () => state().confirmDelete());
    expect(client.remove).toHaveBeenCalledWith("/project", "copied");
    expect(preview().path).toBeNull();
  } finally {
    await panel.unmount();
    vi.unstubAllGlobals();
  }
});

it("a requested close is immediate when clean and asks first while dirty; the latest request owns the confirmation; a save refreshes the listing", async () => {
  const client = mockFilesClient();
  const panel = previewHarness(client);
  const { preview } = panel;
  try {
    await panel.draw();
    await act(async () => {
      expect(preview().requestClose()).toBe(true);
    });
    expect(preview().path).toBeNull();
    await act(async () => preview().openFilePreview("a.ts"));
    await act(async () => preview().handleDirtyChange(true));
    await act(async () => {
      expect(preview().requestClose()).toBe(false);
    });
    expect(preview().path).toBe("a.ts");
    expect(preview().pendingClose).toBe(true);
    // A file switch requested afterwards owns the confirmation instead.
    await act(async () => preview().openFilePreview("b.ts"));
    expect(preview().pendingPath).toBe("b.ts");
    expect(preview().pendingClose).toBe(false);
    await act(async () => {
      expect(preview().requestClose()).toBe(false);
    });
    expect(preview().pendingPath).toBeNull();
    expect(preview().pendingClose).toBe(true);
    await act(async () => preview().cancelPendingSwitch());
    expect(preview().pendingClose).toBe(false);

    const lists = vi.mocked(client.list).mock.calls.length;
    await act(async () => {
      await preview().savePreviewText("a.ts", "edited");
    });
    expect(preview().dirty).toBe(false);
    expect(preview().saved).toBe(1);
    expect(vi.mocked(client.list).mock.calls.length).toBe(lists + 1);
  } finally {
    await panel.unmount();
    vi.unstubAllGlobals();
  }
});

it("unmounting aborts the preview's in-flight read through the signal given to the client", async () => {
  let readSignal: AbortSignal | undefined;
  const client = mockFilesClient({
    read: vi.fn((_cwd: string, _path: string, signal?: AbortSignal) => {
      readSignal = signal;
      return new Promise<UserFileReadResult>(() => {});
    }),
  });
  const panel = previewHarness(client);
  try {
    await panel.draw();
    await act(async () => panel.preview().openFilePreview("a.ts"));
    expect(readSignal?.aborted).toBe(false);
    await panel.unmount();
    expect(readSignal?.aborted).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("selecting another folder closes the open preview and drops its edits before anything is read there", async () => {
  const client = mockFilesClient();
  const panel = previewHarness(client);
  const { preview } = panel;
  try {
    await panel.draw();
    await act(async () => preview().openFilePreview("a.ts"));
    await act(async () => preview().handleDirtyChange(true));
    const reads = vi.mocked(client.read).mock.calls.length;
    panel.scope.baseCwd = "/other";
    await panel.draw();
    expect(preview().path).toBeNull();
    expect(preview().dirty).toBe(false);
    // Not even the same-named file in the new folder is read on the old path.
    expect(vi.mocked(client.read).mock.calls.length).toBe(reads);
    await act(async () => preview().openFilePreview("a.ts"));
    expect(vi.mocked(client.read).mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "/other",
      "a.ts",
    ]);
  } finally {
    await panel.unmount();
    vi.unstubAllGlobals();
  }
});

it("retries a rejected file preview hint on focus and still opens the selected file", async () => {
  const preload = vi
    .spyOn(LazyFilePreviewLayer, "preload")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(undefined);
  const onOpenFile = vi.fn();
  let tree!: ReactNode;
  function Rows() {
    tree = FileDirectoryList({
      visibleEntries: [entry("dir", true), entry("note.txt")],
      listError: null,
      selected: null,
      cutSrc: null,
      renaming: null,
      renameDraft: "",
      renameBusy: false,
      onNavigate: vi.fn(),
      onOpenFile,
      onReference: vi.fn(),
      onStartRename: vi.fn(),
      onRenameChange: vi.fn(),
      onRenameSubmit: vi.fn(),
      onRenameCancel: vi.fn(),
      onOpenButtonMenu: vi.fn(),
    });
    return null;
  }
  try {
    renderToStaticMarkup(<Rows />);
    const [folder, file] = elementsWhere<{
      className: string;
      onMouseEnter(): void;
      onFocus(): void;
      onClick(): void;
    }>(tree, (element) => element.props.className === "file-main");
    expect(folder.props.onMouseEnter).toBeUndefined();
    await file.props.onMouseEnter();
    await file.props.onFocus();
    file.props.onClick();
    expect(preload).toHaveBeenCalledTimes(2);
    expect(onOpenFile).toHaveBeenCalledWith("note.txt");
  } finally {
    preload.mockRestore();
  }
});

it("a file row opens the centre preview through the panel's preview prop, which highlights the open file", async () => {
  const listing = {
    path: "",
    absPath: "/project",
    parent: null,
    limited: false,
    entries: [
      { name: "src", path: "src", directory: true },
      { name: "README.md", path: "README.md", directory: false },
    ],
  };
  const preview: FilesPanelPreview = {
    path: "README.md",
    saved: 0,
    openFilePreview: vi.fn(),
    refresh: vi.fn(),
    isDirtyUnder: () => false,
    remapPath: vi.fn(),
    dropPath: vi.fn(),
  };
  const rows = (tree: ReactNode) => {
    const [found] = elementsWhere(
      tree,
      (element) => element.type === FileDirectoryList,
    );
    if (!found) throw new Error("missing file rows");
    return found.props;
  };
  const client = mockFilesClient();
  const root = headlessRoot();
  let wired!: ReactNode;
  let bare!: ReactNode;
  function Wired() {
    wired = FilesPanel({
      cwd: "/project",
      filesClient: client,
      preview,
      initialListing: listing,
      onReference: () => {},
    });
    return null;
  }
  function Bare() {
    bare = FilesPanel({
      cwd: "/project",
      filesClient: client,
      initialListing: listing,
      onReference: () => {},
    });
    return null;
  }
  try {
    await act(async () => root.render(<Wired />));
    // The open file is the highlighted row; a click opens another through the
    // shared preview rather than a pane inside the drawer.
    expect(rows(wired).selected).toBe("README.md");
    (rows(wired).onOpenFile as (path: string) => void)("src/notes.md");
    expect(preview.openFilePreview).toHaveBeenCalledWith("src/notes.md");
    await act(async () => root.render(<Bare />));
    expect(rows(bare).selected).toBeNull();
    expect(() =>
      (rows(bare).onOpenFile as (path: string) => void)("README.md"),
    ).not.toThrow();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
  const html = renderToStaticMarkup(
    <FilesPanel
      cwd="/project"
      initialListing={listing}
      preview={preview}
      onReference={() => {}}
    />,
  );
  expect(html).not.toContain("file-preview");
  expect(html).toContain('class="file-item file selected"');
  expect(html).toContain('aria-current="true"');
  const unselected = renderToStaticMarkup(
    <FilesPanel
      cwd="/project"
      initialListing={listing}
      onReference={() => {}}
    />,
  );
  expect(unselected).not.toContain("aria-current");
  expect(unselected).not.toContain("file-preview");
});

it("a requested close of edited work shows the discard bar: Keep editing withdraws it and Discard closes", async () => {
  expect(
    renderToStaticMarkup(
      <FilePreview
        path="a.ts"
        loading={false}
        pendingClose
        onClose={() => {}}
      />,
    ),
  ).toContain("Discard unsaved changes?");
  const root = headlessRoot();
  const onClose = vi.fn();
  const onCancelSwitch = vi.fn();
  const onConfirmSwitch = vi.fn();
  let pendingClose = true;
  let tree!: ReactNode;
  function Probe() {
    tree = FilePreview({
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
      pendingClose,
      onClose,
      onCancelSwitch,
      onConfirmSwitch,
    });
    return null;
  }
  const bars = () =>
    elementsWhere(
      tree,
      (element) => element.props.className === "file-unsaved-bar",
    ).length;
  const click = (label: string) => {
    const [button] = elementsWhere(
      tree,
      (element) =>
        element.type === "button" && element.props.children === label,
    );
    if (!button) throw new Error(`missing ${label} button`);
    return act(async () => (button.props.onClick as () => void)());
  };
  try {
    await act(async () => root.render(<Probe />));
    expect(bars()).toBe(1);
    await click("Keep editing");
    expect(onCancelSwitch).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // The host withdraws its request; the bar goes with it.
    pendingClose = false;
    await act(async () => root.render(<Probe />));
    expect(bars()).toBe(0);
    pendingClose = true;
    await act(async () => root.render(<Probe />));
    await click("Discard");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirmSwitch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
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

// ---- Centre preview layer (files/FilePreviewLayer.tsx) ----

/** What the layer's layout effect may focus: an element the `HTMLElement`
 * global it tests against accepts, with a recorded focus call. */
class Focusable {
  isConnected = true;
  readonly focus = vi.fn();
  /** A file row carrying `data-path`, whose main button is `button`. */
  static row(path: string, button: Focusable): Focusable {
    return Object.assign(new Focusable(), {
      dataset: { path },
      querySelector: (selector: string) =>
        selector === "button.file-main" ? button : null,
    });
  }
}

/** The layer reads the document for the element to hand focus back to. */
function stubDocument(activeElement: unknown, rows: Focusable[] = []) {
  vi.stubGlobal("HTMLElement", Focusable);
  vi.stubGlobal("document", {
    activeElement,
    querySelectorAll: (selector: string) =>
      selector === ".file-item[data-path]" ? rows : [],
  });
}

const focusCalls = (element: Focusable) => element.focus.mock.calls;

/** The layer over one shared preview, wired as App wires them: shown while
 * a file is open. Its hooks belong to the Probe, so it is called on every
 * render to keep their count stable, and unmounting is its close. */
function layerHarness(client: UserFilesClient) {
  const root = headlessRoot();
  let preview!: ReturnType<typeof useFilePreview>;
  let tree!: ReactNode;
  function Probe() {
    preview = useFilePreview({ baseCwd: "/project", providedClient: client });
    const element = FilePreviewLayer({
      path: preview.path ?? "",
      cwd: "/project",
      preview,
    });
    tree = preview.path ? element : null;
    return null;
  }
  return {
    preview: () => preview,
    tree: () => tree,
    draw: () => act(async () => root.render(<Probe />)),
    unmount: () => act(async () => root.unmount()),
  };
}

type KeyPress = {
  key: string;
  defaultPrevented: boolean;
  preventDefault: () => void;
};

/** A key delivered to the layer's own handler, as React would after the
 * editor or a context menu let it bubble. */
async function press(
  tree: ReactNode,
  key: string,
  defaultPrevented = false,
): Promise<KeyPress> {
  const [layer] = elementsWhere(
    tree,
    (element) => element.props.className === "file-preview-layer",
  );
  if (!layer) throw new Error("missing preview layer");
  const event: KeyPress = { key, defaultPrevented, preventDefault: vi.fn() };
  await act(async () => {
    (layer.props.onKeyDown as (event: KeyPress) => void)(event);
  });
  return event;
}

/** Mounts the layer over an open file, then unmounts it: the cleanup is the close. */
async function closeLayer(client: UserFilesClient) {
  const layer = layerHarness(client);
  try {
    await layer.draw();
    await act(async () => layer.preview().openFilePreview("README.md"));
  } finally {
    await layer.unmount();
  }
}

it("an Escape reaching the preview layer closes a clean file at once and asks before discarding edits; an Escape already handled is left alone", async () => {
  const client = mockFilesClient();
  stubDocument(null);
  const layer = layerHarness(client);
  const { preview, tree } = layer;
  try {
    await layer.draw();
    await act(async () => preview().openFilePreview("a.ts"));
    expect(
      (await press(tree(), "Escape")).preventDefault,
    ).toHaveBeenCalledTimes(1);
    expect(preview().path).toBeNull();
    expect(tree()).toBeNull();

    await act(async () => preview().openFilePreview("a.ts"));
    await act(async () => preview().handleDirtyChange(true));
    expect(
      (await press(tree(), "Escape")).preventDefault,
    ).toHaveBeenCalledTimes(1);
    // Unsaved edits keep the file open under the discard bar.
    expect(preview().path).toBe("a.ts");
    expect(preview().pendingClose).toBe(true);
    const shown = renderToStaticMarkup(tree() as ReactElement);
    expect(shown).toContain('class="file-unsaved-bar"');
    expect(shown).toContain("Discard unsaved changes?");
    await act(async () => preview().cancelPendingSwitch());

    // The editor cancels its own editing and a context menu closes itself
    // first; the layer leaves a key either of them handled alone.
    expect(
      (await press(tree(), "Escape", true)).preventDefault,
    ).not.toHaveBeenCalled();
    expect(preview().pendingClose).toBe(false);
    expect(preview().path).toBe("a.ts");
    expect((await press(tree(), "a")).preventDefault).not.toHaveBeenCalled();
    expect(preview().path).toBe("a.ts");
  } finally {
    await layer.unmount();
    vi.unstubAllGlobals();
  }
});

it("closing the preview layer returns focus to the file row that opened it, or to what was focused before once the row is gone", async () => {
  const client = mockFilesClient();
  // The row is still listed: its main button, not the element focused before.
  const opener = new Focusable();
  const button = new Focusable();
  stubDocument(opener, [Focusable.row("README.md", button)]);
  try {
    await closeLayer(client);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(focusCalls(button)).toEqual([[{ preventScroll: true }]]);
  expect(focusCalls(opener)).toEqual([]);

  // The file left the list: whatever had focus before, as the drawers do.
  const before = new Focusable();
  stubDocument(before);
  try {
    await closeLayer(client);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(focusCalls(before)).toEqual([[{ preventScroll: true }]]);

  // With nothing connected to focus, nothing is focused.
  const detached = Object.assign(new Focusable(), { isConnected: false });
  stubDocument(detached);
  try {
    await closeLayer(client);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(focusCalls(detached)).toEqual([]);
});

it("switching to another file keeps one preview layer and reads only the new file", async () => {
  const client = mockFilesClient();
  const rowButton = new Focusable();
  stubDocument(null, [
    Focusable.row("a.ts", rowButton),
    Focusable.row("b.ts", rowButton),
  ]);
  const layer = layerHarness(client);
  const sections = (tree: ReactNode) =>
    elementsWhere(
      tree,
      (element) => element.props.className === "file-preview-layer",
    );
  const previews = (tree: ReactNode) =>
    elementsWhere(tree, (element) => element.type === FilePreview);
  const reads = () =>
    vi.mocked(client.read).mock.calls.map((call) => call.slice(0, 2));
  try {
    await layer.draw();
    expect(layer.tree()).toBeNull();
    await act(async () => layer.preview().openFilePreview("a.ts"));
    expect(reads()).toEqual([["/project", "a.ts"]]);
    expect(sections(layer.tree())).toHaveLength(1);
    const [first] = previews(layer.tree());
    await act(async () => layer.preview().openFilePreview("b.ts"));
    // One layer: its unmount cleanup (a return of focus to the row) did not
    // run, and the same unkeyed preview now shows the new file; nothing else
    // was read.
    expect(sections(layer.tree())).toHaveLength(1);
    expect(focusCalls(rowButton)).toEqual([]);
    const [second] = previews(layer.tree());
    expect(second.type).toBe(first.type);
    expect(second.key).toBe(first.key);
    expect(second.props.path).toBe("b.ts");
    expect(layer.preview().path).toBe("b.ts");
    expect(layer.preview().file?.path).toBe("b.ts");
    expect(reads()).toEqual([
      ["/project", "a.ts"],
      ["/project", "b.ts"],
    ]);
  } finally {
    await layer.unmount();
    vi.unstubAllGlobals();
  }
});

it("switching the right inspector's tabs keeps the open preview and reads nothing", async () => {
  const client = mockFilesClient();
  const root = headlessRoot();
  let preview!: ReturnType<typeof useFilePreview>;
  let tree!: ReactNode;
  function Probe({ tab }: { tab: "files" | "branches" }) {
    preview = useFilePreview({ baseCwd: "/project", providedClient: client });
    tree = AppInspector({
      branchesTab: tab === "branches",
      filesTab: tab === "files",
      chatId: "c1",
      closeDrawer: () => {},
      workingFolder: "/project",
      observed: "",
      preview,
      onReferenceFile: () => {},
      seed: null,
      historyKey: "c1",
      taskId: null,
      historyClient: {} as BrowserClient["client"],
      historyPlaceholder: "",
    });
    return null;
  }
  const draw = (tab: "files" | "branches") =>
    act(async () => root.render(<Probe tab={tab} />));
  const reads = () => vi.mocked(client.read).mock.calls.length;
  /** The open file, as the file list's rows highlight it. */
  const highlighted = (tree: ReactNode) => {
    const [files] = elementsWhere<{ preview: { path: string | null } }>(
      tree,
      (element) => element.type === FilesPanel,
    );
    return files.props.preview.path;
  };
  try {
    await draw("files");
    await act(async () => preview.openFilePreview("README.md"));
    expect(reads()).toBe(1);
    expect(highlighted(tree)).toBe("README.md");
    // The tree tab replaces the file list; the preview lives above the tabs.
    await draw("branches");
    expect(tree).toMatchObject({ type: BranchesPanel });
    expect(preview.path).toBe("README.md");
    expect(reads()).toBe(1);
    await draw("files");
    // Back on the file tab, the same open file is still the highlighted row.
    expect(highlighted(tree)).toBe("README.md");
    expect(preview.path).toBe("README.md");
    expect(reads()).toBe(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("entering edit mode without typing stays clean across quiet disk updates and preserves user edits once dirty", async () => {
  const root = headlessRoot();
  const onDirtyChange = vi.fn();
  const onSave = vi.fn(async () => {});
  let tree!: ReactNode;
  function Probe({
    text,
    diskChanged = false,
  }: {
    text: string;
    diskChanged?: boolean;
  }) {
    tree = FilePreview({
      cwd: "/project",
      path: "a.ts",
      file: {
        kind: "text",
        path: "a.ts",
        absPath: "/project/a.ts",
        name: "a.ts",
        text,
        size: text.length,
        limited: false,
        editable: true,
      },
      loading: false,
      error: null,
      diskChanged,
      onDirtyChange,
      onSave,
      onClose: () => {},
    });
    return null;
  }
  const draw = (text: string, diskChanged = false) =>
    act(async () =>
      root.render(<Probe text={text} diskChanged={diskChanged} />),
    );
  const findButton = (label: string) =>
    elementsWhere<{
      "aria-label"?: string;
      disabled?: boolean;
      onClick?: () => void;
    }>(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === label,
    )[0];
  const findTextarea = () =>
    elementsWhere<{
      value?: string;
      onChange?: (event: { target: { value: string } }) => void;
    }>(tree, (el) => el.type === "textarea")[0];

  try {
    await draw("v1");
    await act(async () => findButton("Edit file").props.onClick?.());
    expect(findTextarea().props.value).toBe("v1");
    expect(findButton("Save file").props.disabled).toBe(true);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);

    // Background disk sync updates originalText while user has not typed:
    // editor follows "v2" immediately and never turns stale "v1" dirty.
    await draw("v2");
    expect(findTextarea().props.value).toBe("v2");
    expect(findButton("Save file").props.disabled).toBe(true);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);

    // Once the user actually edits, dirty turns true and subsequent disk
    // updates preserve the draft and show the disk-changed notice.
    await act(async () =>
      findTextarea().props.onChange?.({ target: { value: "v2-edited" } }),
    );
    expect(onDirtyChange).toHaveBeenCalledWith(true);
    expect(findButton("Save file").props.disabled).toBe(false);
    await draw("v3", true);
    expect(findTextarea().props.value).toBe("v2-edited");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("renders chat-reference and more-actions buttons on FileSearchTree rows and resolves nested parent nodes", () => {
  const tree = buildSearchTree(
    [
      {
        name: "app.ts",
        path: "src/web/app.ts",
        relPath: "src/web/app.ts",
        directory: false,
      },
    ],
    "",
  );
  const found = findSearchNodeWithParent(tree, "src/web/app.ts");
  expect(found?.node.path).toBe("src/web/app.ts");
  expect(found?.parent?.path).toBe("src/web");

  const html = renderToStaticMarkup(
    <LocaleProvider initial="en">
      <SearchTreeRows
        nodes={tree}
        depth={0}
        menuPath="src/web/app.ts"
        collapsed={[]}
        selected={null}
        cutSrc={null}
        renaming={null}
        renameDraft=""
        renameBusy={false}
        onToggle={() => {}}
        onOpenDir={() => {}}
        onOpenFile={() => {}}
        onReference={() => {}}
        onOpenButtonMenu={() => {}}
        onStartRename={() => {}}
        onRenameChange={() => {}}
        onRenameSubmit={() => {}}
        onRenameCancel={() => {}}
      />
    </LocaleProvider>,
  );
  expect(html).toContain('class="file-attach ref"');
  expect(html).toContain('class="file-attach more"');
  expect(html.match(/aria-haspopup="menu" aria-expanded="true"/g)).toHaveLength(
    1,
  );
  expect(
    html.match(/aria-haspopup="menu" aria-expanded="false"/g),
  ).toHaveLength(2);
});

it("keeps FilePreview in edit mode after save and shows the parent directory prefix with copy button", async () => {
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", { documentElement: {}, title: "" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  const onSave = vi.fn(async () => {});
  let tree: ReactNode;
  function Probe() {
    tree = FilePreview({
      path: "src/service/demo.ts",
      cwd: "/project",
      loading: false,
      file: {
        kind: "text",
        path: "src/service/demo.ts",
        absPath: "/project/src/service/demo.ts",
        name: "demo.ts",
        text: "v1",
        size: 2,
        limited: false,
        editable: true,
      },
      onSave,
      onClose: () => {},
    });
    return null;
  }
  const draw = () =>
    act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
  const findButton = (label: string) =>
    elementsWhere<{
      "aria-label"?: string;
      disabled?: boolean;
      onClick?: () => void;
    }>(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === label,
    )[0];
  const findTextarea = () =>
    elementsWhere<{
      value?: string;
      readOnly?: boolean;
      onChange?: (event: { target: { value: string } }) => void;
    }>(tree, (el) => el.type === "textarea")[0];

  try {
    await draw();
    const headerHtml = renderToStaticMarkup(
      <LocaleProvider initial="en">
        <FilePreview
          path="src/service/demo.ts"
          cwd="/project"
          loading={false}
          file={{
            kind: "text",
            path: "src/service/demo.ts",
            absPath: "/project/src/service/demo.ts",
            name: "demo.ts",
            text: "v1",
            size: 2,
            limited: false,
            editable: true,
          }}
          onSave={onSave}
          onClose={() => {}}
        />
      </LocaleProvider>,
    );
    expect(headerHtml).toContain("src/service/");
    expect(headerHtml).toContain('aria-label="Copy relative path"');
    await act(async () => findButton("Edit file").props.onClick?.());
    await act(async () =>
      findTextarea().props.onChange?.({ target: { value: "v2" } }),
    );
    await act(async () => findButton("Save file").props.onClick?.());
    expect(onSave).toHaveBeenCalledWith("src/service/demo.ts", "v2");
    // Stays in edit mode after saving instead of jumping back to readonly view.
    expect(findTextarea()).toBeDefined();
    expect(findTextarea().props.readOnly).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("FilePreviewLayer and InlineNameForm ignore IME composing keys including keyCode 229", async () => {
  const client = mockFilesClient();
  stubDocument(null);
  const layer = layerHarness(client);
  try {
    await layer.draw();
    await act(async () => layer.preview().openFilePreview("a.ts"));
    const [section] = elementsWhere<{
      className?: string;
      onKeyDown?: (event: {
        key: string;
        defaultPrevented: boolean;
        nativeEvent: { isComposing?: boolean; keyCode?: number };
        preventDefault: () => void;
      }) => void;
    }>(layer.tree(), (el) => el.props.className === "file-preview-layer");
    const composingEsc = {
      key: "Escape",
      defaultPrevented: false,
      nativeEvent: { isComposing: true },
      preventDefault: vi.fn(),
    };
    const safari229Esc = {
      key: "Escape",
      defaultPrevented: false,
      nativeEvent: { isComposing: false, keyCode: 229 },
      preventDefault: vi.fn(),
    };
    await act(async () => {
      section.props.onKeyDown?.(composingEsc);
      section.props.onKeyDown?.(safari229Esc);
    });
    expect(composingEsc.preventDefault).not.toHaveBeenCalled();
    expect(safari229Esc.preventDefault).not.toHaveBeenCalled();
    expect(layer.preview().path).toBe("a.ts");
  } finally {
    await layer.unmount();
    vi.unstubAllGlobals();
  }

  // InlineNameForm ignores composing Escape and prevents Safari keyCode 229 Enter form submit.
  const onCancel = vi.fn();
  vi.stubGlobal("document", { documentElement: {}, title: "" });
  const root = headlessRoot();
  let formTree: ReactNode;
  function FormProbe() {
    formTree = InlineNameForm({
      icon: null,
      value: "demo",
      placeholder: "Name",
      ariaLabel: "File name",
      busy: false,
      onChange: () => {},
      onSubmit: () => {},
      onCancel,
    });
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <FormProbe />
        </LocaleProvider>,
      ),
    );
    const [input] = elementsWhere<{
      onKeyDown?: (event: {
        key: string;
        nativeEvent: { isComposing?: boolean; keyCode?: number };
        stopPropagation: () => void;
        preventDefault: () => void;
      }) => void;
    }>(formTree, (el) => el.type === "input");
    const escComposing = {
      key: "Escape",
      nativeEvent: { isComposing: true },
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    };
    const enterActiveComposing = {
      key: "Enter",
      nativeEvent: { isComposing: true, keyCode: 229 },
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    };
    const enter229 = {
      key: "Enter",
      nativeEvent: { isComposing: false, keyCode: 229 },
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    };
    const escPlain = {
      key: "Escape",
      nativeEvent: { isComposing: false, keyCode: 27 },
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
    };
    input.props.onKeyDown?.(escComposing);
    expect(onCancel).not.toHaveBeenCalled();
    expect(escComposing.preventDefault).not.toHaveBeenCalled();
    // Active composition Enter is never prevented so IME commit stays intact.
    input.props.onKeyDown?.(enterActiveComposing);
    expect(enterActiveComposing.preventDefault).not.toHaveBeenCalled();
    input.props.onKeyDown?.(enter229);
    expect(enter229.preventDefault).toHaveBeenCalledTimes(1);
    input.props.onKeyDown?.(escPlain);
    expect(onCancel).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("useFilePreview attaches beforeunload only while dirty, suppresses focus restore on nav close, and saves without loading flash", async () => {
  const listeners = new Map<string, Set<(event: BeforeUnloadEvent) => void>>();
  let diskText = "v1";
  const client = mockFilesClient({
    read: vi.fn(async (_cwd, path) => ({
      kind: "text" as const,
      path,
      absPath: `/project/${path}`,
      name: path,
      text: diskText,
      size: diskText.length,
      limited: false,
      editable: true,
    })),
    write: vi.fn(async (_cwd, path, text) => {
      diskText = text;
      return { path, absPath: `/project/${path}`, size: text.length };
    }),
  });
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
    addEventListener: (
      type: string,
      fn: (event: BeforeUnloadEvent) => void,
    ) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (
      type: string,
      fn: (event: BeforeUnloadEvent) => void,
    ) => {
      listeners.get(type)?.delete(fn);
    },
  });
  vi.stubGlobal("document", { documentElement: {}, title: "" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let preview!: ReturnType<typeof useFilePreview>;
  const loadingSeenDuringSave: boolean[] = [];
  let watchingSave = false;
  function Probe() {
    preview = useFilePreview({ baseCwd: "/project", providedClient: client });
    if (watchingSave) loadingSeenDuringSave.push(preview.loading);
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    await act(async () => preview.openFilePreview("a.ts"));
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0);

    await act(async () => preview.handleDirtyChange(true));
    expect(listeners.get("beforeunload")?.size).toBe(1);
    const beforeUnloadEvent = {
      preventDefault: vi.fn(),
      returnValue: undefined as unknown,
    } as unknown as BeforeUnloadEvent;
    for (const fn of listeners.get("beforeunload") ?? []) fn(beforeUnloadEvent);
    expect(beforeUnloadEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(beforeUnloadEvent.returnValue).toBe("");

    // Saving updates file.text in-place, clears dirty & beforeunload, and
    // checks disk quietly without flashing loading=true or diskChanged=true.
    watchingSave = true;
    await act(async () => preview.savePreviewText("a.ts", "v2"));
    watchingSave = false;
    expect(loadingSeenDuringSave).not.toContain(true);
    expect(preview.dirty).toBe(false);
    expect(preview.diskChanged).toBe(false);
    expect(preview.file?.kind === "text" && preview.file.text).toBe("v2");
    expect(listeners.get("beforeunload")?.size ?? 0).toBe(0);

    // Dirty check without premature close: allows clean async navigation to
    // keep the preview open if the remote switch fails, while still rejecting dirty edits.
    let canLeave = false;
    await act(async () => {
      canLeave = preview.requestClose({
        restoreFocus: false,
        closeIfClean: false,
      });
    });
    expect(canLeave).toBe(true);
    expect(preview.path).toBe("a.ts");

    await act(async () => preview.handleDirtyChange(true));
    await act(async () => {
      canLeave = preview.requestClose({
        restoreFocus: false,
        closeIfClean: false,
      });
    });
    expect(canLeave).toBe(false);
    expect(preview.pendingClose).toBe(true);
    await act(async () => preview.handleDirtyChange(false));

    // Navigation close suppresses focus restore once, then resets.
    let closed = false;
    await act(async () => {
      closed = preview.requestClose({ restoreFocus: false });
    });
    expect(closed).toBe(true);
    expect(preview.path).toBeNull();
    expect(preview.consumeRestoreFocus()).toBe(false);
    expect(preview.consumeRestoreFocus()).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("FilePreview updates exit-edit label by dirty state and indents via insertText with fallback", async () => {
  const execCommand = vi.fn(() => true);
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", {
    documentElement: {},
    title: "",
    activeElement: null,
    execCommand,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let tree: ReactNode;
  function Probe() {
    tree = FilePreview({
      path: "src/app.ts",
      cwd: "/project",
      loading: false,
      file: {
        kind: "text",
        path: "src/app.ts",
        absPath: "/project/src/app.ts",
        name: "app.ts",
        text: "const a = 1;",
        size: 12,
        limited: false,
        editable: true,
      },
      onSave: async () => {},
      onClose: () => {},
    });
    return null;
  }
  const findButton = (label: string) =>
    elementsWhere<{
      "aria-label"?: string;
      onClick?: () => void;
    }>(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === label,
    )[0];
  const findTextarea = () =>
    elementsWhere<{
      value?: string;
      onChange?: (event: { target: { value: string } }) => void;
      onKeyDown?: (event: {
        key: string;
        ctrlKey?: boolean;
        metaKey?: boolean;
        shiftKey?: boolean;
        nativeEvent: { isComposing?: boolean; keyCode?: number };
        preventDefault: () => void;
        stopPropagation: () => void;
        currentTarget: {
          value: string;
          selectionStart: number;
          selectionEnd: number;
          isConnected: boolean;
          setSelectionRange: (s: number, e: number) => void;
        };
      }) => void;
    }>(tree, (el) => el.type === "textarea")[0];

  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    await act(async () => findButton("Edit file").props.onClick?.());
    // Clean edit state offers "Done editing"; dirty state offers "Cancel editing".
    expect(findButton("Done editing")).toBeDefined();
    expect(findButton("Cancel editing")).toBeUndefined();

    // Tab uses document.execCommand("insertText") to keep native undo stack.
    const setSelectionRange = vi.fn();
    const ta = {
      value: "const a = 1;",
      selectionStart: 0,
      selectionEnd: 0,
      isConnected: true,
      setSelectionRange,
    };
    await act(async () => {
      findTextarea().props.onKeyDown?.({
        key: "Tab",
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: ta,
      });
    });
    expect(execCommand).toHaveBeenCalledWith("insertText", false, "  ");

    // When execCommand returns false, controlled fallback updates draft cleanly.
    execCommand.mockReturnValueOnce(false);
    await act(async () => {
      findTextarea().props.onKeyDown?.({
        key: "Tab",
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: ta,
      });
    });
    expect(findTextarea().props.value).toBe("  const a = 1;");
    expect(findButton("Cancel editing")).toBeDefined();
    expect(findButton("Done editing")).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("FilePreview save returns focus from body/preview without stealing focus from external controls", async () => {
  const body = { tagName: "BODY" };
  const outsideControl = { tagName: "INPUT" };
  const doc = {
    documentElement: {},
    title: "",
    body,
    activeElement: body as unknown,
  };
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  const root = createRoot(container as unknown as HTMLElement);
  let resolveSave: (() => void) | null = null;
  const onSave = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      }),
  );
  const taFocus = vi.fn();
  const fakeTextarea = { focus: taFocus };
  const fakeSection = {
    contains: (node: unknown) => node === fakeTextarea,
  };
  let tree: ReactNode;
  function Probe() {
    tree = FilePreview({
      path: "src/app.ts",
      cwd: "/project",
      loading: false,
      file: {
        kind: "text",
        path: "src/app.ts",
        absPath: "/project/src/app.ts",
        name: "app.ts",
        text: "v1",
        size: 2,
        limited: false,
        editable: true,
      },
      onSave,
      onClose: () => {},
    });
    return null;
  }
  const attachRefs = () => {
    const [section] = elementsWhere<{
      className?: string;
      ref?: { current: unknown };
    }>(
      tree,
      (el) => el.type === "section" && el.props.className === "file-preview",
    );
    if (section?.props.ref) section.props.ref.current = fakeSection;
    const [ta] = elementsWhere<{ ref?: { current: unknown } }>(
      tree,
      (el) => el.type === "textarea",
    );
    if (ta?.props.ref) ta.props.ref.current = fakeTextarea;
  };
  const findButton = (label: string) =>
    elementsWhere<{
      "aria-label"?: string;
      onClick?: () => void;
    }>(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === label,
    )[0];
  const findTextarea = () =>
    elementsWhere<{
      onChange?: (event: { target: { value: string } }) => void;
    }>(tree, (el) => el.type === "textarea")[0];

  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    await act(async () => findButton("Edit file").props.onClick?.());
    attachRefs();

    // 1. User moved focus to an outside control during async save -> must NOT steal focus.
    await act(async () =>
      findTextarea().props.onChange?.({ target: { value: "v2" } }),
    );
    attachRefs();
    await act(async () => {
      findButton("Save file").props.onClick?.();
    });
    doc.activeElement = outsideControl;
    await act(async () => {
      resolveSave?.();
    });
    expect(taFocus).not.toHaveBeenCalled();

    // 2. Focus dropped to document.body when Save became disabled -> returns focus to textarea.
    await act(async () =>
      findTextarea().props.onChange?.({ target: { value: "v3" } }),
    );
    attachRefs();
    await act(async () => {
      findButton("Save file").props.onClick?.();
    });
    doc.activeElement = body;
    await act(async () => {
      resolveSave?.();
    });
    expect(taFocus).toHaveBeenCalledWith({ preventScroll: true });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("opens a newly created editable text file straight into edit mode via autoEditTicket", async () => {
  const doc = {
    documentElement: {},
    title: "",
    body: { tagName: "BODY" },
    activeElement: null as unknown,
  };
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = headlessRoot();
  let tree: ReactNode;
  function Probe({
    autoEditTicket,
    editable,
  }: {
    autoEditTicket: number;
    editable: boolean;
  }) {
    tree = FilePreview({
      path: "src/fresh.ts",
      cwd: "/project",
      autoEditTicket,
      loading: false,
      file: {
        kind: "text",
        path: "src/fresh.ts",
        absPath: "/project/src/fresh.ts",
        name: "fresh.ts",
        text: "",
        size: 0,
        limited: false,
        editable,
      },
      onSave: async () => {},
      onClose: () => {},
    });
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe autoEditTicket={1} editable={true} />
        </LocaleProvider>,
      ),
    );
    const editors = elementsWhere(tree, (el) => el.type === "textarea");
    expect(editors).toHaveLength(1);
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe autoEditTicket={2} editable={false} />
        </LocaleProvider>,
      ),
    );
    const editorsWhenReadOnly = elementsWhere(
      tree,
      (el) => el.type === "textarea",
    );
    expect(editorsWhenReadOnly).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("FilePreview image zoom keys scale the preview when clear, but yield to defaultPrevented and open modals", async () => {
  const listeners = new Set<(event: KeyboardEvent) => void>();
  let openModal: unknown = null;
  const root = headlessRoot();
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
    addEventListener: (type: string, cb: (event: KeyboardEvent) => void) => {
      if (type === "keydown") listeners.add(cb);
    },
    removeEventListener: (type: string, cb: (event: KeyboardEvent) => void) => {
      if (type === "keydown") listeners.delete(cb);
    },
  });
  vi.stubGlobal("document", {
    documentElement: {},
    title: "",
    body: { tagName: "BODY" },
    activeElement: null,
    querySelector: (selector: string) =>
      selector.includes("dialog[open]") ? openModal : null,
  });
  let tree: ReactNode = null;
  function Probe() {
    tree = FilePreview({
      path: "img/shot.png",
      cwd: "/project",
      loading: false,
      rawUrl: "/raw/shot.png",
      file: {
        kind: "image",
        path: "img/shot.png",
        absPath: "/project/img/shot.png",
        name: "shot.png",
        size: 1024,
        mimeType: "image/png",
      },
      onClose: () => {},
    });
    return null;
  }
  const dispatch = async (
    key: string,
    extra: Partial<{ defaultPrevented: boolean }> = {},
  ) => {
    const preventDefault = vi.fn();
    const event = {
      key,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      defaultPrevented: false,
      isComposing: false,
      keyCode: 0,
      target: { closest: () => null },
      preventDefault,
      ...extra,
    } as unknown as KeyboardEvent;
    await act(async () => {
      for (const cb of listeners) cb(event);
    });
    return preventDefault;
  };
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    const imgWrapper = elementsWhere(
      tree,
      (el) => typeof el.type === "function",
    ).find((el) => (el.type as { name?: string }).name === "FilePreviewImage");
    expect(imgWrapper).toBeDefined();
    let imgTree: ReactNode = null;
    function ImgProbe() {
      const ImgComp = imgWrapper?.type as (
        p: Record<string, unknown>,
      ) => ReactNode;
      imgTree = ImgComp(imgWrapper?.props ?? {});
      return null;
    }
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <ImgProbe />
        </LocaleProvider>,
      ),
    );
    const [img] = elementsWhere<{
      onLoad?: (e: {
        currentTarget: { naturalWidth: number; naturalHeight: number };
      }) => void;
      style?: { width?: number };
    }>(imgTree, (el) => el.type === "img");
    await act(async () => {
      img.props.onLoad?.({
        currentTarget: { naturalWidth: 200, naturalHeight: 100 },
      });
    });

    // 1. Open modal dialog blocks preview zoom keys.
    openModal = {};
    expect(await dispatch("1")).not.toHaveBeenCalled();

    // 2. Already defaultPrevented event is ignored even without an open modal.
    openModal = null;
    expect(
      await dispatch("1", { defaultPrevented: true }),
    ).not.toHaveBeenCalled();

    // 3. Normal key press scales to actual size (100%) and 0 resets to fit.
    expect(await dispatch("1")).toHaveBeenCalledTimes(1);
    const [zoomedImg] = elementsWhere<{ style?: { width?: number } }>(
      imgTree,
      (el) => el.type === "img",
    );
    expect(zoomedImg.props.style?.width).toBe(200);
    expect(await dispatch("0")).toHaveBeenCalledTimes(1);
    const [fitImg] = elementsWhere<{ style?: { width?: number } }>(
      imgTree,
      (el) => el.type === "img",
    );
    expect(fitImg.props.style).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
