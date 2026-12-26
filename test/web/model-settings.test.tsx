/** Dedicated tests for ModelSettingsDialog (roles, favorites search beyond 60
 * entries, live vs preview catalog refresh, abort on unmount) and ModelPicker
 * focus/Tab stability during rerenders. */
import {
  act,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelPreview } from "../../src/service/contracts/models.ts";
import type { ServiceClient } from "../../src/service-client.ts";
import type {
  ModelCandidate,
  ModelCatalog,
} from "../../src/service-contract.ts";
import type {
  ModelAvailability,
  ModelCatalogRead,
} from "../../web/src/client/use-model-catalog";
import { ModelPicker } from "../../web/src/components/actions/ModelPicker";
import {
  ModelSettingsDialog,
  WORKFLOW_ROLE_META,
} from "../../web/src/components/workspace/ModelSettingsDialog";
import { LocaleProvider } from "../../web/src/i18n/locale";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function headlessRoot() {
  vi.stubGlobal("HTMLElement", class FakeElement {});
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    matchMedia: () => ({ matches: false }),
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("document", {
    documentElement: { dataset: {} },
    title: "",
    activeElement: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: new EventTarget(),
  });
  return createRoot(container as unknown as HTMLElement);
}

function findAll(
  node: ReactNode,
  match: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((n) => findAll(n, match));
  if (!isValidElement(node)) return [];
  const el = node as ReactElement<Record<string, unknown>>;
  const out = match(el) ? [el] : [];
  if (el.props.children)
    out.push(...findAll(el.props.children as ReactNode, match));
  return out;
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (!isValidElement(node)) return "";
  return textOf((node.props as { children?: ReactNode }).children);
}

function makeCandidates(count: number): ModelCandidate[] {
  return Array.from({ length: count }, (_, i) => ({
    provider: i < 35 ? "alpha" : "zeta",
    model: `model-${String(i).padStart(3, "0")}`,
    api: "openai-completions",
    thinking: [{ level: "medium", selectable: true }],
    eligibility: "candidate",
  }));
}

it("WORKFLOW_ROLE_META assigns 3-tier recommendations across all 4 workflow roles", () => {
  expect(WORKFLOW_ROLE_META.coordinator.tier).toBe("strong");
  expect(WORKFLOW_ROLE_META.planning.tier).toBe("strong");
  expect(WORKFLOW_ROLE_META.implementation.tier).toBe("balanced");
  expect(WORKFLOW_ROLE_META.research.tier).toBe("fast");
});

it("ModelSettingsDialog renders >60 favorites with search & pinned starred items, refreshes live owner with network=true, and aborts in-flight refresh on unmount", async () => {
  const entries = makeCandidates(70);
  const catalog: ModelCatalog = {
    version: {
      epoch: "00000000-0000-4000-8000-000000000001",
      accessGeneration: 1,
      configRev: 1,
      catalogId: "00000000-0000-4000-8000-000000000002",
    },
    selected: null,
    status: "complete",
    entries,
    withheld: 0,
    remembered: null,
    sdk: { version: "1.11.0", source: "managed" },
  };
  let refreshSignal: AbortSignal | undefined;
  let resolveSecondRefresh: ((value: unknown) => void) | undefined;
  let modelCallCount = 0;
  const models = vi.fn(
    (
      signal?: AbortSignal,
      _location?: unknown,
      _reload?: boolean,
      refreshNetwork?: boolean,
    ) => {
      modelCallCount++;
      if (refreshNetwork && modelCallCount === 2) {
        refreshSignal = signal;
        return Promise.resolve({ kind: "ok" as const, value: catalog });
      }
      if (refreshNetwork && modelCallCount >= 3) {
        refreshSignal = signal;
        return new Promise((resolve) => {
          resolveSecondRefresh = resolve;
        });
      }
      return Promise.resolve({ kind: "ok" as const, value: catalog });
    },
  );
  const workbenchRead = vi.fn(async () => ({
    kind: "ok" as const,
    value: {
      kind: "workflow-role-settings" as const,
      epoch: catalog.version.epoch,
      roles: {},
      defaultModel: null,
      // Star the 69th model (beyond the old 60-item slice) to verify it stays visible and pinned first.
      favoriteModels: ["zeta/model-069"],
    },
  }));
  const client = {
    models,
    workbenchRead,
    workbenchCommand: vi.fn(async () => ({
      kind: "ok" as const,
      value: { kind: "accepted" as const, commandId: "cmd" },
    })),
  } as unknown as ServiceClient;

  let rendered: ReactNode = null;
  function Probe() {
    rendered = ModelSettingsDialog({
      client,
      actionsReady: true,
      onClose: () => {},
    });
    return null;
  }

  const root = headlessRoot();
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });
    // Switch to Catalog & sign-in tab.
    const [catalogTab] = findAll(
      rendered,
      (el) =>
        el.type === "button" &&
        el.props.role === "tab" &&
        textOf(el).includes("Catalog"),
    );
    expect(catalogTab.props.tabIndex).toBe(-1);
    const [roles] = findAll(rendered, (el) => el.props.role === "tab");
    const target = { focus: vi.fn(), click: catalogTab.props.onClick };
    const currentTarget = {};
    Object.assign(currentTarget, {
      parentElement: { querySelectorAll: () => [currentTarget, target] },
    });
    await act(async () => {
      (roles.props.onKeyDown as (event: unknown) => void)({
        key: "End",
        currentTarget,
        preventDefault: vi.fn(),
      });
    });
    expect(target.focus).toHaveBeenCalledOnce();
    const [panel] = findAll(rendered, (el) => el.props.role === "tabpanel");
    expect(panel.props["aria-labelledby"]).toBe(catalogTab.props.id);
    expect(catalogTab.props["aria-controls"]).toBe(panel.props.id);
    // All 70 candidates render (no 60-item truncation), and the starred model-069 is pinned first.
    const favChips = findAll(
      rendered,
      (el) =>
        el.type === "button" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("catalog-fav-chip"),
    );
    expect(favChips).toHaveLength(70);
    expect(textOf(favChips[0])).toContain("zeta/model-069");
    expect(favChips[0].props["aria-pressed"]).toBe(true);

    // Filtering favorites narrows to the searched model.
    const [favSearch] = findAll(
      rendered,
      (el) => el.type === "input" && el.props.type === "search",
    );
    expect(favSearch).toBeDefined();
    await act(async () => {
      (favSearch.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "model-068" },
      });
    });
    const filteredChips = findAll(
      rendered,
      (el) =>
        el.type === "button" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("catalog-fav-chip"),
    );
    expect(filteredChips).toHaveLength(1);
    expect(textOf(filteredChips[0])).toContain("zeta/model-068");

    // Clicking Refresh passes refreshNetwork=true with an AbortSignal.
    const [refreshBtn] = findAll(
      rendered,
      (el) =>
        el.type === "button" && textOf(el).includes("Refresh model catalog"),
    );
    await act(async () => {
      (refreshBtn.props.onClick as () => void)();
    });
    expect(models).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      undefined,
      true,
      true,
    );
    expect(textOf(rendered)).toContain("Model catalog refreshed.");

    // Starting another refresh and unmounting aborts the in-flight signal.
    const [refreshBtn2] = findAll(
      rendered,
      (el) =>
        el.type === "button" && textOf(el).includes("Refresh model catalog"),
    );
    await act(async () => {
      (refreshBtn2.props.onClick as () => void)();
    });
    expect(refreshSignal?.aborted).toBe(false);
    await act(async () => {
      root.unmount();
    });
    expect(refreshSignal?.aborted).toBe(true);
    resolveSecondRefresh?.({ kind: "ok", value: catalog });
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

it("ModelSettingsDialog preview mode forwards { refresh: true } and reports local-only reload notice", async () => {
  const preview: ModelPreview = {
    status: "complete",
    entries: makeCandidates(2),
    withheld: 0,
    remembered: null,
  };
  const previewModels = vi.fn(async () => preview);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            kind: "workbench-settings",
            epoch: "00000000-0000-4000-8000-000000000001",
            roles: {},
            defaultModel: null,
            favoriteModels: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ),
  );
  let rendered: ReactNode = null;
  function Probe() {
    rendered = ModelSettingsDialog({
      actionsReady: false,
      csrf: "csrf-token",
      previewModels,
      onClose: () => {},
    });
    return null;
  }
  const root = headlessRoot();
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });
    const [catalogTab] = findAll(
      rendered,
      (el) =>
        el.type === "button" &&
        el.props.role === "tab" &&
        textOf(el).includes("Catalog"),
    );
    await act(async () => {
      (catalogTab.props.onClick as () => void)();
    });
    const [refreshBtn] = findAll(
      rendered,
      (el) =>
        el.type === "button" && textOf(el).includes("Refresh model catalog"),
    );
    await act(async () => {
      (refreshBtn.props.onClick as () => void)();
    });
    expect(previewModels).toHaveBeenLastCalledWith(expect.any(AbortSignal), {
      refresh: true,
    });
    expect(textOf(rendered)).toContain("Local catalog reloaded.");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

it("ModelPicker does not steal focus on rerenders with a fresh reread callback and only intercepts Tab inside the filter input", async () => {
  const entries: ModelCandidate[] = [
    {
      provider: "alpha",
      model: "m1",
      api: "openai-completions",
      scoped: true,
      thinking: [{ level: "off", selectable: true }],
      eligibility: "candidate",
    },
    {
      provider: "beta",
      model: "m2",
      api: "openai-completions",
      thinking: [{ level: "off", selectable: true }],
      eligibility: "candidate",
    },
  ];
  const cat: ModelCatalog = {
    version: {
      epoch: "00000000-0000-4000-8000-000000000001",
      accessGeneration: 1,
      configRev: 1,
      catalogId: "00000000-0000-4000-8000-000000000002",
    },
    selected: null,
    status: "complete",
    entries,
    withheld: 0,
    remembered: null,
  };
  const availability: ModelAvailability = {
    status: "ready",
    epoch: cat.version.epoch,
    attachmentVersion: 1,
  };
  const focusFilter = vi.fn();
  const fakeFilterInput = { focus: focusFilter };
  const onOpenChange = vi.fn();
  let triggerRerender!: () => void;
  let rendered: ReactNode = null;
  function Probe() {
    const [, setTick] = useState(0);
    triggerRerender = () => setTick((n) => n + 1);
    // Simulate useModelCatalog returning a fresh reread function every render.
    const read: ModelCatalogRead = {
      catalog: cat,
      loading: false,
      isCurrent: () => true,
      reread: () => {},
      accept: () => true,
    };
    rendered = ModelPicker({
      availability,
      read,
      locked: false,
      open: true,
      onOpenChange,
      onChanged: () => {},
    });
    return null;
  }
  const root = headlessRoot();
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });
    // Bind filter input ref and trigger parent rerender while already open.
    const [inputEl] = findAll(
      rendered,
      (el) => el.type === "input" && el.props.type === "search",
    );
    const inputRef = inputEl?.props.ref as { current?: unknown } | undefined;
    if (inputRef) inputRef.current = fakeFilterInput;
    const focusBeforeRerender = focusFilter.mock.calls.length;
    await act(async () => {
      triggerRerender();
    });
    expect(focusFilter.mock.calls.length).toBe(focusBeforeRerender);

    // Tab outside the filter input (e.g. on an option button) must NOT call preventDefault.
    const [popover] = findAll(
      rendered,
      (el) =>
        el.type === "div" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("model-popover"),
    );
    const onKeyDown = popover.props.onKeyDown as (e: {
      key: string;
      shiftKey?: boolean;
      preventDefault: () => void;
    }) => void;
    const prevOutside = vi.fn();
    (document as unknown as { activeElement: unknown }).activeElement = {
      closest: () => null,
    };
    await act(async () => {
      onKeyDown({ key: "Tab", preventDefault: prevOutside });
    });
    expect(prevOutside).not.toHaveBeenCalled();

    // A plain Tab must also leave the filter; scope belongs to the tablist.
    const prevInside = vi.fn();
    (document as unknown as { activeElement: unknown }).activeElement =
      fakeFilterInput;
    await act(async () => {
      onKeyDown({ key: "Tab", preventDefault: prevInside });
    });
    expect(prevInside).not.toHaveBeenCalled();
    expect(textOf(rendered)).not.toContain("m2");
    const tabs = findAll(rendered, (el) => el.props.role === "tab");
    expect(tabs.map((tab) => tab.props.tabIndex)).toEqual([0, -1]);
    const buttons = tabs.map((tab) => ({
      focus: vi.fn(),
      click: tab.props.onClick,
    }));
    await act(async () => {
      (tabs[0].props.onKeyDown as (event: unknown) => void)({
        key: "ArrowLeft",
        currentTarget: Object.assign(buttons[0], {
          parentElement: { querySelectorAll: () => buttons },
        }),
        preventDefault: vi.fn(),
      });
    });
    expect(buttons[1].focus).toHaveBeenCalledOnce();
    expect(textOf(rendered)).toContain("m2");
    const [panel] = findAll(rendered, (el) => el.props.role === "tabpanel");
    expect(panel.props.id).toBe(tabs[1].props["aria-controls"]);
    expect(panel.props["aria-labelledby"]).toBe(tabs[1].props.id);
    expect(popover.props["aria-modal"]).toBeUndefined();
    const [trigger] = findAll(
      rendered,
      (el) => el.props["aria-haspopup"] === "dialog",
    );
    const focus = vi.fn();
    const triggerRef = trigger.props.ref as { current: unknown };
    triggerRef.current = { focus };
    const blur = popover.props.onBlur as (event: unknown) => void;
    const currentTarget = { contains: (el: unknown) => el === fakeFilterInput };
    await act(async () =>
      blur({ currentTarget, relatedTarget: fakeFilterInput }),
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    await act(async () => blur({ currentTarget, relatedTarget: {} }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(focus).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

it("keeps focus in the mobile sheet while loading and restores it on backdrop dismissal", async () => {
  const root = headlessRoot();
  vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: true,
  } as MediaQueryList);
  const onOpenChange = vi.fn();
  const trigger = { focus: vi.fn() };
  const close = {
    tabIndex: 0,
    focus: vi.fn(),
    getClientRects: () => [{}],
    closest: () => null,
  };
  const sheet = {
    focus: vi.fn(),
    contains: (target: unknown) => target === close,
    querySelectorAll: () => [close],
  };
  const read: ModelCatalogRead = {
    loading: true,
    isCurrent: () => true,
    reread: vi.fn(),
    accept: () => true,
  };
  let rendered: ReactNode;
  function Probe() {
    rendered = ModelPicker({
      availability: { status: "stopped" },
      open: true,
      locked: false,
      read,
      onOpenChange,
      onChanged: vi.fn(),
    });
    const [button] = findAll(
      rendered,
      (el) => el.props["aria-haspopup"] === "dialog",
    );
    const [dialog] = findAll(rendered, (el) => el.props.role === "dialog");
    const buttonRef = button.props.ref as { current: unknown };
    const dialogRef = dialog.props.ref as { current: unknown };
    buttonRef.current = trigger;
    dialogRef.current = sheet;
    return null;
  }
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });
    const [dialog] = findAll(rendered, (el) => el.props.role === "dialog");
    expect(dialog.props["aria-modal"]).toBe(true);
    expect(sheet.focus).toHaveBeenCalledOnce();
    const key = dialog.props.onKeyDown as (event: unknown) => void;
    const preventDefault = vi.fn();
    key({ key: "Tab", currentTarget: sheet, target: close, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(close.focus).toHaveBeenCalledOnce();
    const blur = dialog.props.onBlur as (event: unknown) => void;
    blur({ currentTarget: sheet, relatedTarget: {} });
    expect(sheet.focus).toHaveBeenCalledTimes(2);
    expect(onOpenChange).not.toHaveBeenCalled();
    const [backdrop] = findAll(
      rendered,
      (el) => el.props.className === "model-popover-backdrop",
    );
    await act(async () => (backdrop.props.onClick as () => void)());
    expect(trigger.focus).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  } finally {
    await act(async () => root.unmount());
  }
});
