// useFilePreview's quiet background disk check must never wipe the preview
// that is already on screen; only explicit navigation reports read failures.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  type FilePreviewApi,
  useFilePreview,
} from "../../web/src/app/use-file-preview";
import type {
  UserFileReadResult,
  UserFilesClient,
} from "../../web/src/client/user-files";
import { LocaleProvider } from "../../web/src/i18n/locale";

function headlessRoot() {
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", { documentElement: {}, title: "" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  return createRoot(container as unknown as HTMLElement);
}

function textFile(path: string, text: string): UserFileReadResult {
  return {
    kind: "text",
    path,
    absPath: `/project/${path}`,
    name: path,
    text,
    size: text.length,
    limited: false,
    editable: true,
  };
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
    read: vi.fn(async (_cwd, path) => textFile(path, "v1")),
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

function previewText(preview: FilePreviewApi): string | undefined {
  const file = preview.file;
  return file?.kind === "text" ? file.text : undefined;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderPreview(client: UserFilesClient) {
  const root = headlessRoot();
  let preview!: FilePreviewApi;
  function Probe() {
    preview = useFilePreview({ baseCwd: "/project", providedClient: client });
    return null;
  }
  await act(async () =>
    root.render(
      <LocaleProvider initial="en">
        <Probe />
      </LocaleProvider>,
    ),
  );
  return { root, preview: () => preview };
}

it("keeps the last good preview when a clean background disk check fails", async () => {
  let failRead = false;
  const client = mockFilesClient({
    read: vi.fn(async (_cwd, path) => {
      if (failRead) throw new Error("transient read failure");
      return textFile(path, "v1");
    }),
  });
  const { root, preview } = await renderPreview(client);
  try {
    await act(async () => preview().openFilePreview("a.ts"));
    await flush();
    expect(previewText(preview())).toBe("v1");
    expect(preview().error).toBeNull();

    failRead = true;
    await act(async () => preview().checkDiskChanged());
    await flush();

    expect(preview().path).toBe("a.ts");
    expect(previewText(preview())).toBe("v1");
    expect(preview().error).toBeNull();
    expect(preview().diskChanged).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("still reports a failed explicit navigation read", async () => {
  let failRead = false;
  const client = mockFilesClient({
    read: vi.fn(async (_cwd, path) => {
      if (failRead) throw new Error("transient read failure");
      return textFile(path, "v1");
    }),
  });
  const { root, preview } = await renderPreview(client);
  try {
    await act(async () => preview().openFilePreview("a.ts"));
    await flush();
    expect(previewText(preview())).toBe("v1");

    failRead = true;
    await act(async () => preview().openFilePreview("b.ts"));
    await flush();

    expect(preview().path).toBe("b.ts");
    expect(preview().file).toBeUndefined();
    expect(preview().error).toBe("transient read failure");
    expect(preview().loading).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps dirty edits and diskChanged semantics when background checks run", async () => {
  let diskText = "v1";
  let failRead = false;
  const client = mockFilesClient({
    read: vi.fn(async (_cwd, path) => {
      if (failRead) throw new Error("transient read failure");
      return textFile(path, diskText);
    }),
  });
  const { root, preview } = await renderPreview(client);
  try {
    await act(async () => preview().openFilePreview("a.ts"));
    await flush();
    await act(async () => preview().handleDirtyChange(true));

    diskText = "v2";
    await act(async () => preview().checkDiskChanged());
    await flush();
    expect(preview().diskChanged).toBe(true);
    expect(previewText(preview())).toBe("v1");
    expect(preview().error).toBeNull();

    failRead = true;
    await act(async () => preview().checkDiskChanged());
    await flush();
    expect(preview().diskChanged).toBe(true);
    expect(previewText(preview())).toBe("v1");
    expect(preview().error).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("clears diskChanged when disk reverts to the loaded file while dirty", async () => {
  let diskText = "v1";
  const client = mockFilesClient({
    read: vi.fn(async (_cwd, path) => textFile(path, diskText)),
  });
  const { root, preview } = await renderPreview(client);
  try {
    await act(async () => preview().openFilePreview("a.ts"));
    await flush();
    expect(previewText(preview())).toBe("v1");
    expect(preview().dirty).toBe(false);
    expect(preview().diskChanged).toBe(false);

    await act(async () => preview().handleDirtyChange(true));
    expect(preview().dirty).toBe(true);

    diskText = "v2";
    await act(async () => preview().checkDiskChanged());
    await flush();
    expect(preview().diskChanged).toBe(true);
    expect(preview().dirty).toBe(true);
    expect(previewText(preview())).toBe("v1");

    diskText = "v1";
    await act(async () => preview().checkDiskChanged());
    await flush();
    expect(preview().diskChanged).toBe(false);
    expect(preview().dirty).toBe(true);
    expect(previewText(preview())).toBe("v1");
    expect(preview().error).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
