import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ServiceClient } from "../../src/service-client.ts";
import { EMPTY_ACTIVE_RUNS } from "../../web/src/app/use-app-connection";
import { useAppRosters } from "../../web/src/app/use-app-rosters";
import { useFilePreview } from "../../web/src/app/use-file-preview";
import { EMPTY_RUNS } from "../../web/src/app/use-legacy-task-connection";
import { ObservationAccess } from "../../web/src/client/observer";
import type {
  UserFileReadResult,
  UserFilesClient,
} from "../../web/src/client/user-files";
import { groupCatalogModels } from "../../web/src/components/actions/model-picker-helpers";
import { LocaleProvider } from "../../web/src/i18n/locale";
import { lazyComponent } from "../../web/src/layout/lazy-component";
import type { ModelCatalog } from "../../web/src/types";
import { transport } from "./fixtures";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

it("EMPTY_RUNS and EMPTY_ACTIVE_RUNS are frozen module-level singletons", () => {
  expect(Object.isFrozen(EMPTY_RUNS)).toBe(true);
  expect(Object.isFrozen(EMPTY_ACTIVE_RUNS)).toBe(true);
  expect(EMPTY_RUNS).toHaveLength(0);
  expect(EMPTY_ACTIVE_RUNS).toHaveLength(0);
});

it("useFilePreview.panelPreview keeps stable identity across preview read and dirty edits", async () => {
  const client: UserFilesClient = {
    meta: vi.fn(async () => ({
      csrf: "tok",
      home: "/home/u",
      platform: "linux",
    })),
    list: vi.fn(async (_cwd, path) => ({
      path,
      absPath: `/project/${path}`,
      parent: null,
      entries: [],
      limited: false,
    })),
    search: vi.fn(async () => ({ results: [], truncated: false })),
    read: vi.fn(
      async (_cwd, path): Promise<UserFileReadResult> => ({
        kind: "text",
        path,
        absPath: `/project/${path}`,
        name: path,
        text: "hello",
        size: 5,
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
    rename: vi.fn(async (_cwd, _path, name) => ({
      path: name,
      absPath: `/project/${name}`,
      name,
    })),
    copy: vi.fn(async (_cwd, _src, dest) => ({
      path: dest,
      absPath: `/project/${dest}`,
      name: dest,
    })),
    remove: vi.fn(async (_cwd, path) => ({ deleted: true as const, path })),
    upload: vi.fn(async (_cwd, _dir, file) => ({
      path: file.name,
      absPath: `/project/${file.name}`,
      name: file.name,
      size: file.size,
    })),
    rawUrl: (_cwd, path) => `/raw/${path}`,
  };
  let preview!: ReturnType<typeof useFilePreview>;
  function Probe() {
    preview = useFilePreview({ baseCwd: "/project", providedClient: client });
    return null;
  }
  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    await act(async () => preview.openFilePreview("a.ts"));
    const afterOpen = preview.panelPreview;
    const fullAfterOpen = preview;

    // Marking dirty changes the full preview object but leaves panelPreview stable.
    await act(async () => preview.handleDirtyChange(true));
    expect(preview).not.toBe(fullAfterOpen);
    expect(preview.panelPreview).toBe(afterOpen);

    // Requesting close while dirty sets pendingClose without invalidating panelPreview.
    await act(async () => {
      expect(preview.requestClose()).toBe(false);
    });
    expect(preview.pendingClose).toBe(true);
    expect(preview.panelPreview).toBe(afterOpen);

    // Saving increments `saved`, which intentionally updates panelPreview so the list refreshes.
    await act(async () => preview.savePreviewText("a.ts", "updated"));
    expect(preview.panelPreview).not.toBe(afterOpen);
    expect(preview.panelPreview.saved).toBe(afterOpen.saved + 1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("useAppRosters.onDiagnostics deduplicates identical errors while invoking the latest remounted retry handle", async () => {
  const client = new ServiceClient({
    ...transport(),
    workbenchRead: vi.fn(async () => ({
      kind: "ok" as const,
      value: { kind: "conversations" as const, entries: [], next: null },
    })),
  });
  const access = new ObservationAccess();
  const source = {
    handoffs: 0,
    client,
    access,
    attachmentVersion: 1,
    allocationSignal: new AbortController().signal,
    observeChats: false,
    observeWorkflows: false,
    historyAllowed: true,
    rosterScope: "ws1",
    modelEpoch: "e1",
    wrongWorkspace: false,
    projectObserved: true,
    signInRequired: false,
    conversationAvailable: true,
    connectionFailed: false,
    connectionBusy: false,
    connectionReady: true,
    allocated: () => true,
    refresh: () => true,
    chatKey: "p1:chat-1",
    readSelected: () => true,
  };
  const nav = {
    chatId: "chat-1",
    freshChatId: null,
    newConversationCwd: "/project",
    filesConversationId: "files",
    historyTitle: "",
  };

  let rosters!: ReturnType<typeof useAppRosters>;
  function Probe() {
    rosters = useAppRosters({ source, nav });
    return null;
  }
  const root = headlessRoot();
  try {
    await act(async () =>
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      ),
    );
    const oldRetry = vi.fn();
    const newRetry = vi.fn();
    await act(async () =>
      rosters.chat.onDiagnostics({
        context: "unavailable",
        head: undefined,
        prepareOnly: false,
        workflow: undefined,
        runs: undefined,
        retry: oldRetry,
      }),
    );
    const firstIssues = rosters.chatIssues;
    expect(firstIssues?.context).toBe("unavailable");

    // A remounted ChatWorkspace reports the same errors with a new retry handle.
    await act(async () =>
      rosters.chat.onDiagnostics({
        context: "unavailable",
        head: undefined,
        prepareOnly: false,
        workflow: undefined,
        runs: undefined,
        retry: newRetry,
      }),
    );
    // Object identity stays deduplicated, yet refresh invokes the newly mounted retry closure.
    expect(rosters.chatIssues).toBe(firstIssues);
    rosters.refreshConnection();
    expect(oldRetry).not.toHaveBeenCalled();
    expect(newRetry).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("groupCatalogModels pins eligible recent entries only when unfiltered and groups by provider", () => {
  const mk = (
    provider: string,
    model: string,
    eligibility: ModelCatalog["entries"][number]["eligibility"] = "candidate",
  ): ModelCatalog["entries"][number] => ({
    provider,
    model,
    api: "openai-completions",
    eligibility,
    thinking: [{ level: "medium", selectable: true }],
  });
  const catalog = {
    status: "complete" as const,
    withheld: 0,
    entries: [
      mk("alpha", "m1"),
      mk("alpha", "m2", "auth-unavailable"),
      mk("beta", "m3"),
      mk("gamma", "m4"),
    ],
  };

  const unfiltered = groupCatalogModels(catalog, "", [
    "beta/m3/openai-completions",
    "alpha/m2/openai-completions",
    "missing/x/openai-completions",
  ]);
  expect(unfiltered.recentEntries.map((e) => e.model)).toEqual(["m3"]);
  expect(unfiltered.groups.map(([provider]) => provider)).toEqual([
    "alpha",
    "beta",
    "gamma",
  ]);

  const filtered = groupCatalogModels(catalog, "beta", [
    "beta/m3/openai-completions",
  ]);
  expect(filtered.recentEntries).toEqual([]);
  expect(
    filtered.groups.map(([p, rows]) => [p, rows.map((r) => r.model)]),
  ).toEqual([["beta", ["m3"]]]);
});

it("lazyComponent preserves child mount identity and internal state across parent re-renders after async resolution", async () => {
  let mounts = 0;
  let unmounts = 0;
  let observedLabel = "";
  let observedDraft = "";
  let setChildDraft!: (next: string) => void;

  function Target({ label }: { label: string }) {
    const [draft, setDraft] = useState("initial");
    setChildDraft = setDraft;
    observedLabel = label;
    observedDraft = draft;
    useEffect(() => {
      mounts++;
      return () => {
        unmounts++;
      };
    }, []);
    return null;
  }

  let resolveLoad!: (component: typeof Target) => void;
  const LazyTarget = lazyComponent<{ label: string }>(
    () =>
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
  );

  const root = headlessRoot();
  try {
    await act(async () => {
      root.render(<LazyTarget label="v1" />);
    });
    expect(mounts).toBe(0);
    expect(unmounts).toBe(0);

    await act(async () => {
      resolveLoad(Target);
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(observedLabel).toBe("v1");
    expect(observedDraft).toBe("initial");

    await act(async () => {
      setChildDraft("user-typed");
    });
    expect(observedDraft).toBe("user-typed");

    // Parent re-render with updated props after `loaded` is populated must
    // update in place without unmounting or resetting child state.
    await act(async () => {
      root.render(<LazyTarget label="v2" />);
    });
    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(observedLabel).toBe("v2");
    expect(observedDraft).toBe("user-typed");
  } finally {
    await act(async () => root.unmount());
  }
  expect(unmounts).toBe(1);
});
