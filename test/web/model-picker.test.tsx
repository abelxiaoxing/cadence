import { act, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type {
  ModelCandidate,
  ModelCatalog,
  ModelChoiceState,
  Reply,
} from "../../src/service-contract.ts";
import type {
  ModelAvailability,
  ModelCatalogRead,
} from "../../web/src/client/use-model-catalog";
import {
  ModelPicker,
  nearestLevel,
} from "../../web/src/components/actions/ModelPicker";
import {
  distinctModelName,
  groupCatalogModels,
} from "../../web/src/components/actions/model-picker-helpers";
import {
  describeError,
  LocaleProvider,
  translate,
} from "../../web/src/i18n/locale";

const ready = {
  status: "ready",
  epoch: "epoch",
  attachmentVersion: 1,
} as const;
const entry = (
  levels: ModelCandidate["thinking"][number]["level"][],
  model = "m",
  provider = "local",
) =>
  ({
    provider,
    model,
    api: "openai-completions",
    thinking: levels.map((level) => ({ level, selectable: true })),
    eligibility: "candidate",
  }) satisfies ModelCandidate;
const catalog = (): ModelCatalog => ({
  entries: [entry(["off", "low", "high"])],
  status: "complete",
  withheld: 0,
  selected: null,
  remembered: {
    provider: "local",
    model: "m",
    api: "openai-completions",
    thinking: "low",
  },
  version: {
    epoch: "epoch",
    accessGeneration: 1,
    configRev: 1,
    catalogId: "catalog",
  },
});
function read(
  value?: ModelCatalog,
  extra: Partial<ModelCatalogRead> = {},
): ModelCatalogRead {
  return {
    catalog: value,
    loading: !value,
    isCurrent: () => true,
    reread: vi.fn(),
    accept: vi.fn(() => true),
    ...extra,
  };
}
function picker(
  availability: ModelAvailability,
  observation: ModelCatalogRead,
  props: Partial<Parameters<typeof ModelPicker>[0]> = {},
  locale: "en" | "zh" = "en",
) {
  return renderToStaticMarkup(
    <LocaleProvider initial={locale}>
      <ModelPicker
        client={{ chooseModel: vi.fn() }}
        availability={availability}
        read={observation}
        locked={false}
        open
        onOpenChange={() => {}}
        onChanged={() => {}}
        {...props}
      />
    </LocaleProvider>,
  );
}

it("keeps the current thinking level when offered, otherwise the nearest (lower on a tie)", () => {
  expect(nearestLevel(entry(["off", "low", "high"]), "low")).toBe("low");
  expect(nearestLevel(entry(["off", "low", "high"]), "medium")).toBe("low");
  expect(nearestLevel(entry(["off"]), "high")).toBe("off");
  expect(nearestLevel(entry(["max"]), "off")).toBe("max");
  expect(nearestLevel(entry(["off", "xhigh"]), "high")).toBe("xhigh");
  const partial = {
    ...entry(["off", "medium"]),
    thinking: [
      { level: "off", selectable: true },
      { level: "medium", selectable: false },
    ],
  } satisfies ModelCandidate;
  expect(nearestLevel(partial, "medium")).toBe("off");
});
it("keeps the wanted level without throwing when no level is selectable", () => {
  const none = {
    ...entry(["off", "low"]),
    thinking: [
      { level: "off", selectable: false },
      { level: "low", selectable: false },
    ],
  } satisfies ModelCandidate;
  expect(() => nearestLevel(none, "high")).not.toThrow();
  expect(nearestLevel(none, "high")).toBe("high");
});
it("renders one closed model button, no native select, and a neutral loading state", () => {
  const client = { chooseModel: vi.fn() };
  const html = picker(ready, read(), { client, open: false });
  expect(html).toContain('aria-label="Model: Reading models…"');
  expect(html).toContain('aria-haspopup="dialog"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("<select");
  expect(html).not.toContain('role="dialog"');
  expect(client.chooseModel).not.toHaveBeenCalled();
  const open = picker(
    ready,
    read(),
    { locked: true, awaitingSend: true },
    "zh",
  );
  expect(open).toContain('role="dialog"');
  expect(open).toContain("选择模型后会立即发送你的消息。");
  expect(open).not.toContain("model-search");
  expect(open).toContain("正在读取模型…");
  expect(open).toContain("当前回复结束后才能切换模型。");
  expect(open).not.toMatch(/所有者|显式/);
});
it("a bare public error code keeps its untranslated code without claiming a completed read", () => {
  const t = (key: string, vars?: Record<string, string>) =>
    translate("zh", key, vars);
  expect(describeError(t as never, "unavailable")).toBe(
    "服务暂时不可用（unavailable）。",
  );
  expect(describeError(t as never, "stale")).toContain("（stale）");
  expect(describeError(t as never, "corrupt-selected")).toBe(
    "所选文件被拒绝（corrupt-selected），未做任何修改。在服务主机上运行 cadence status --verbose 查看具体文件和字段。",
  );
  expect(describeError(t as never, "Send refused: stale")).toBe(
    "Send refused: stale",
  );
  expect(describeError(t as never, "constructor")).toBe("constructor");
});
it.each(["stopped", "not-started"] as const)(
  "%s shows selectable preview models and inline thinking without search, refresh, or boilerplate prose",
  (status) => {
    for (const locale of ["en", "zh"] as const) {
      const { version: _version, selected: _selected, ...preview } = catalog();
      const observation = read(undefined, { preview, loading: false });
      const client = { chooseModel: vi.fn() };
      const html = picker(
        { status },
        observation,
        { client, onPreviewChoice: vi.fn() },
        locale,
      );
      expect(html).toContain('role="option"');
      expect(html).toContain("model-thinking");
      expect(html).not.toContain("model-search");
      expect(html).not.toContain("model-popover-lead");
      expect(html).not.toContain("model-popover-notes");
      expect(html).not.toMatch(
        /刷新模型列表|Refresh models|发送时启用|Used when you send/,
      );
      expect(html).not.toMatch(/尚未启动|does not start|role="alert"/);
      expect(client.chooseModel).not.toHaveBeenCalled();
      expect(observation.reread).not.toHaveBeenCalled();
    }
  },
);
it("keeps non-current multi-thinking models collapsed with a chevron while current single-thinking models stay compact", () => {
  const mixed: ModelCatalog = {
    ...catalog(),
    entries: [
      entry(["off"], "LocalModel", "abel"),
      entry(
        ["off", "low", "medium", "high", "xhigh"],
        "gpt-6.2-astra",
        "codex",
      ),
    ],
    remembered: {
      provider: "abel",
      model: "LocalModel",
      api: "openai-completions",
      thinking: "off",
    },
  };
  const html = picker(ready, read(mixed));
  expect(html).toContain("LocalModel");
  expect(html).toContain("gpt-6.2-astra");
  expect(html).toContain("model-option-check");
  expect(html).toContain("model-option-chevron");
  expect(html).not.toContain("model-thinking");
  expect(html).not.toContain("model-popover-notes");
});
it("an unverified saved preference is labelled last-used, never installed or guaranteed usable", () => {
  const html = picker({ status: "stopped" }, read(), {
    lastModel: catalog().remembered,
  });
  expect(html).toContain("Last used: m · Low");
  expect(html).toContain("availability is checked when you send");
  expect(html).not.toContain("model-option-check");
});
it.each([
  ["preparing", "Preparing execution…"],
  ["connecting", "Checking execution state…"],
  ["unavailable", "Execution state unavailable"],
] as const)(
  "%s explains the execution state instead of a model catalog error",
  (status, message) => {
    const html = picker(
      { status },
      read(undefined, { error: "stale", loading: false }),
    );
    // The state is the closed control's name and tooltip. Preparing and
    // connecting are routine states whose word stays behind the ring.
    const written = status === "unavailable";
    expect(html).toContain(`aria-label="Model: ${message}"`);
    expect(html).toContain(`title="${message}"`);
    expect(html).toContain(
      written
        ? `<span class="model-trigger-text">${message}</span>`
        : '<span class="model-trigger-text"><span class="working-spin" aria-hidden="true"></span></span>',
    );
    expect(html).not.toContain("The model list could not be read");
    expect(html).not.toContain('role="option"');
  },
);
it("deferred execution without a preview callback shows Choose a model rather than a spinner even while read.loading is true", () => {
  for (const status of ["stopped", "not-started"] as const) {
    const html = picker({ status }, read(undefined, { loading: true }), {
      open: false,
    });
    expect(html).toContain(
      '<span class="model-trigger-text">Choose a model</span>',
    );
    expect(html).not.toContain("working-spin");
  }
});
it("preparing shows only the ring until a model is known, and a known model's name stays", () => {
  const ring =
    '<span class="model-trigger-text"><span class="working-spin" aria-hidden="true"></span></span>';
  for (const [locale, word] of [
    ["en", "Preparing execution…"],
    ["zh", "正在准备执行环境…"],
  ] as const) {
    const html = picker(
      { status: "preparing" },
      read(undefined, { loading: false }),
      { open: false },
      locale,
    );
    // Only the control's name keeps the words; no text on screen does.
    expect(html).toContain(
      `aria-label="${translate(locale, "Model: {model}", { model: word })}"`,
    );
    expect(html.replace(/<[^>]*>/g, "")).not.toContain(word);
    expect(html).toContain(ring);
  }
  // A chosen or last-used model is still what the closed control shows.
  const chosen = picker(
    { status: "preparing" },
    read(undefined, { loading: false }),
    { open: false, draftModel: catalog().remembered },
  );
  expect(chosen).toContain('<span class="model-trigger-text">m</span>');
  expect(chosen).not.toContain("working-spin");
  const remembered = picker(
    { status: "preparing" },
    read(undefined, { loading: false }),
    { open: false, lastModel: catalog().remembered },
  );
  expect(remembered).toContain('<span class="model-trigger-text">m</span>');
  expect(remembered).toContain('aria-label="Model: Last used: m · Low"');
  expect(remembered).not.toContain("working-spin");
});
it("only a failed live catalog read offers a retry; loading is neither failure nor no configured models", () => {
  const failed = picker(
    ready,
    read(undefined, { error: "unavailable", loading: false }),
  );
  expect(failed).toContain("Model list unavailable");
  expect(failed).toContain("The model list could not be read (unavailable).");
  expect(failed).toContain("Read again");
  expect(failed).not.toContain("No models are configured");
  const loading = picker(ready, read());
  expect(loading).toContain("Reading models…");
  expect(loading).not.toContain("Read again");
  expect(loading).not.toContain("No models are configured");
  const empty = picker(
    ready,
    read({ ...catalog(), entries: [], remembered: null }),
  );
  expect(empty).toContain("Choose a model");
  expect(empty).toContain("No models are configured");
});
it("a full or withheld catalog says what was left out and the next step, in at most two sentences", () => {
  const full = picker(
    ready,
    read({ ...catalog(), status: "capacity", entries: [] }),
  );
  expect(full).toContain(
    "Too many models are configured to list; none can be chosen here.",
  );
  const one = picker(ready, read({ ...catalog(), withheld: 1 }));
  expect(one).toContain(
    "1 model not shown: its provider or model ID contains a credential value or control characters. Change that value or ID, then reopen the picker.",
  );
  const many = picker(ready, read({ ...catalog(), withheld: 2 }));
  expect(many).toContain("2 models not shown:");
  for (const html of [full, one, many])
    for (const note of html.matchAll(/<p role="alert">(.*?)<\/p>/g))
      expect(note[1].split(/[.?!] /)).toHaveLength(
        note[1].includes("not shown") ? 2 : 1,
      );
});
it.each(["live-reply", "read-error", "obsolete", "loading", "ready"])(
  "%s: inspecting a catalog never unlocks invalid model or thinking choices",
  (status) => {
    const html = picker(
      ready,
      read(catalog(), {
        loading: status === "loading",
        error: status === "read-error" ? "stale" : undefined,
        isCurrent: () => status !== "obsolete",
      }),
      { locked: status === "live-reply" },
    );
    const buttons = [
      ...html.matchAll(
        /<button[^>]*(?:role="option"|aria-label="Thinking level:)[^>]*>/g,
      ),
    ].map((match) => match[0]);
    expect(buttons).toHaveLength(4);
    expect(buttons.every((button) => button.includes('disabled=""'))).toBe(
      status !== "ready",
    );
  },
);

// Invoke the real option callback captured during SSR. This exercises async
// callback fencing, not DOM mounting, event delivery or a real model mutation.
function optionCallback(node: ReactNode): (() => void) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const callback = optionCallback(child);
      if (callback) return callback;
    }
  } else if (
    isValidElement<{
      role?: string;
      onClick?: () => void;
      children?: ReactNode;
    }>(node)
  ) {
    if (node.props.role === "option") return node.props.onClick;
    return optionCallback(node.props.children);
  }
}
it.each(["before-click", "during-choice", "current"])(
  "%s: an obsolete catalog cannot choose or resume a waiting Send",
  async (phase) => {
    let current = true;
    let resolve: (reply: Reply<ModelChoiceState>) => void = () => {
      throw new Error("choice not dispatched");
    };
    const client = {
      chooseModel: vi.fn(
        () =>
          new Promise<Reply<ModelChoiceState>>((done) => {
            resolve = done;
          }),
      ),
    };
    const observation = read(catalog(), { isCurrent: () => current });
    const onChosen = vi.fn(),
      onChanged = vi.fn(),
      onOpenChange = vi.fn();
    let callback: (() => void) | undefined;
    function Probe() {
      const tree = ModelPicker({
        client,
        read: observation,
        availability: ready,
        locked: false,
        open: true,
        awaitingSend: true,
        onChosen,
        onChanged,
        onOpenChange,
      });
      callback = optionCallback(tree);
      return tree;
    }
    renderToStaticMarkup(<Probe />);
    expect(callback).toBeTypeOf("function");
    if (phase === "before-click") current = false;
    callback?.();
    if (phase === "before-click")
      expect(client.chooseModel).not.toHaveBeenCalled();
    else {
      expect(client.chooseModel).toHaveBeenCalledOnce();
      if (phase === "during-choice") current = false;
      resolve({
        kind: "ok",
        value: {
          version: catalog().version,
          selected: {
            sourceSelectionId: "source",
            provider: "local",
            model: "m",
            api: "openai-completions",
            thinking: "low",
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    }
    if (phase === "current") {
      expect(observation.accept).toHaveBeenCalledOnce();
      expect(onChosen).toHaveBeenCalledOnce();
      expect(onChanged).toHaveBeenCalledOnce();
      expect(onOpenChange).toHaveBeenCalledWith(false, "chosen");
    } else {
      expect(observation.accept).not.toHaveBeenCalled();
      expect(onChosen).not.toHaveBeenCalled();
      expect(onChanged).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
    }
  },
);
it.each([false, true])(
  "preview clicks only change the draft and close the panel (obsolete=%s)",
  (obsolete) => {
    const { version: _version, selected: _selected, ...preview } = catalog();
    let current = true;
    const observation = read(undefined, {
      preview,
      loading: false,
      isCurrent: () => current,
    });
    const client = { chooseModel: vi.fn() },
      onPreviewChoice = vi.fn(),
      onChosen = vi.fn(),
      onChanged = vi.fn(),
      onOpenChange = vi.fn();
    let click: (() => void) | undefined;
    function Probe() {
      const tree = ModelPicker({
        client,
        availability: { status: "stopped" },
        read: observation,
        locked: false,
        open: true,
        onPreviewChoice,
        onChosen,
        onChanged,
        onOpenChange,
      });
      click = optionCallback(tree);
      return tree;
    }
    renderToStaticMarkup(<Probe />);
    current = !obsolete;
    click?.();
    expect(client.chooseModel).not.toHaveBeenCalled();
    expect(onChosen).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(observation.accept).not.toHaveBeenCalled();
    if (obsolete) expect(onPreviewChoice).not.toHaveBeenCalled();
    else {
      expect(onPreviewChoice).toHaveBeenCalledWith(catalog().remembered);
      expect(onOpenChange).toHaveBeenCalledWith(false, "chosen");
    }
  },
);
it("a conversation's retained choice precedes the account default in a cold preview", () => {
  const { version: _version, selected: _selected, ...preview } = catalog();
  preview.entries.push({ ...preview.entries[0], model: "conversation-model" });
  const html = picker(
    { status: "stopped" },
    read(undefined, { preview, loading: false }),
    {
      lastModel: {
        provider: "local",
        model: "conversation-model",
        api: "openai-completions",
        thinking: "low",
      },
      onPreviewChoice: vi.fn(),
    },
  );
  expect(html).toContain('aria-label="Model: conversation-model · Low"');
});
it("pendingModel avoids loading text flash on switch without unlocking selection or hiding errors", () => {
  const placeholder = {
    provider: "local",
    model: "m",
    api: "openai-completions" as const,
    thinking: "xhigh" as const,
  };
  const loading = picker(ready, read(), {
    open: false,
    pendingModel: placeholder,
  });
  expect(loading).toContain('aria-label="Model: m · Extra high"');
  expect(loading).toContain('<span class="model-trigger-text">m</span>');
  expect(loading).toContain("Thinking · Extra high");
  const connecting = picker(
    { status: "connecting" },
    read(undefined, { loading: false }),
    { open: false, pendingModel: placeholder },
  );
  expect(connecting).toContain('aria-label="Model: m · Extra high"');
  expect(connecting).toContain('<span class="model-trigger-text">m</span>');
  expect(connecting).toContain("Thinking · Extra high");
  // Any real catalog error overrides the placeholder immediately.
  const failed = picker(
    ready,
    read(undefined, { error: "unavailable", loading: false }),
    { open: false, pendingModel: placeholder },
  );
  expect(failed).toContain("Model list unavailable");
  // Opening during loading still offers no selectable options.
  const openLoading = picker(ready, read(), {
    open: true,
    pendingModel: placeholder,
  });
  expect(openLoading).not.toContain('role="option"');
});

it("ModelPicker popover ignores Escape during IME composition including keyCode 229", () => {
  const onOpenChange = vi.fn();
  let onPopoverKey:
    | ((event: {
        key: string;
        nativeEvent: { isComposing?: boolean; keyCode?: number };
        stopPropagation: () => void;
      }) => void)
    | undefined;
  function Probe() {
    const root = ModelPicker({
      client: { chooseModel: vi.fn() },
      availability: ready,
      read: read(catalog()),
      locked: false,
      open: true,
      onOpenChange,
      onChanged: () => {},
    });
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      const el = node as {
        props?: {
          className?: string;
          onKeyDown?: typeof onPopoverKey;
          children?: unknown;
        };
      };
      if (el.props?.className === "model-popover" && el.props.onKeyDown) {
        onPopoverKey = el.props.onKeyDown;
      }
      walk(el.props?.children);
    };
    walk(root);
    return root;
  }
  renderToStaticMarkup(
    <LocaleProvider initial="en">
      <Probe />
    </LocaleProvider>,
  );
  if (!onPopoverKey) throw new Error("missing model-popover");
  onPopoverKey({
    key: "Escape",
    nativeEvent: { isComposing: true },
    stopPropagation: vi.fn(),
  });
  onPopoverKey({
    key: "Escape",
    nativeEvent: { isComposing: false, keyCode: 229 },
    stopPropagation: vi.fn(),
  });
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("offers a separate quick-thinking trigger button when ready with multiple thinking levels, and keeps inline span when locked", () => {
  const readyHtml = picker(ready, read(catalog()), { open: false });
  expect(readyHtml).toContain("model-thinking-trigger");
  expect(readyHtml).toContain('aria-haspopup="menu"');
  expect(readyHtml).toContain('aria-label="Change thinking level: Low"');
  // Single-thinking or locked model keeps the static inline span inside model-trigger.
  const lockedHtml = picker(ready, read(catalog()), {
    open: false,
    locked: true,
  });
  expect(lockedHtml).not.toContain("model-thinking-trigger");
  expect(lockedHtml).toContain('<span class="model-trigger-level"');
  const singleCat = catalog();
  singleCat.entries = [entry(["off"])];
  const singleHtml = picker(ready, read(singleCat), { open: false });
  expect(singleHtml).not.toContain("model-thinking-trigger");
});

it("marks thinking pills with data-thinking-level and expands the Recent copy first when current model is recent", () => {
  const storage = new Map<string, string>([
    ["cadence:recent-models", JSON.stringify(["local/m/openai-completions"])],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  });
  try {
    const multiCat = catalog();
    multiCat.entries = [
      entry(["off", "low", "high"], "m", "local"),
      entry(["off", "low"], "m2", "local"),
      entry(["off", "low"], "m3", "local"),
      entry(["off", "low"], "m4", "local"),
    ];
    const html = picker(ready, read(multiCat), { open: true });
    expect(html).toContain('data-thinking-level="low"');
    const recentEnd = html.indexOf("</fieldset>");
    const recentSlice = html.slice(0, recentEnd);
    expect(recentSlice).toContain("model-group-recent");
    expect(recentSlice).toContain('class="model-item current expanded"');
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the quick-thinking trigger focusable during chooseModel and restores focus to it on completion", async () => {
  const doc = Object.assign(new EventTarget(), {
    documentElement: {},
    title: "",
    activeElement: null as unknown,
  });
  const host = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: doc,
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    location: new URL("http://localhost/app"),
    HTMLIFrameElement: class {},
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  const focusTrigger = vi.fn();
  const focusThinking = vi.fn();
  const liveCat = catalog();
  let resolveChoice!: (reply: Reply<ModelChoiceState>) => void;
  const chooseModel = vi.fn(
    () =>
      new Promise<Reply<ModelChoiceState>>((resolve) => {
        resolveChoice = resolve;
      }),
  );
  const client = { chooseModel };
  const catalogRead = read(liveCat);
  const onChanged = vi.fn();
  const onChosen = vi.fn();
  let tree: ReactNode = null;
  function Probe() {
    tree = ModelPicker({
      client,
      availability: ready,
      read: catalogRead,
      locked: false,
      onOpenChange: () => {},
      onChanged,
      onChosen,
    });
    return null;
  }
  const findAll = (
    node: ReactNode,
    pred: (el: {
      type: unknown;
      props: Record<string, unknown>;
      ref?: { current?: unknown };
    }) => boolean,
    out: {
      type: unknown;
      props: Record<string, unknown>;
      ref?: { current?: unknown };
    }[] = [],
  ) => {
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, pred, out);
      return out;
    }
    if (!node || typeof node !== "object" || !("type" in node)) return out;
    const el = node as {
      type: unknown;
      props: Record<string, unknown>;
      ref?: { current?: unknown };
    };
    if (pred(el)) out.push(el);
    findAll(el.props.children as ReactNode, pred, out);
    return out;
  };
  const bindRefs = () => {
    const [mainBtn] = findAll(
      tree,
      (el) =>
        el.type === "button" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("model-trigger"),
    );
    const mainRef = (mainBtn?.props.ref ?? mainBtn?.ref) as
      | { current?: unknown }
      | undefined;
    if (mainRef) mainRef.current = { focus: focusTrigger };
    const [thinkBtn] = findAll(
      tree,
      (el) =>
        el.type === "button" &&
        typeof el.props.className === "string" &&
        el.props.className.includes("model-thinking-trigger"),
    );
    const thinkRef = (thinkBtn?.props.ref ?? thinkBtn?.ref) as
      | { current?: unknown }
      | undefined;
    if (thinkRef) thinkRef.current = { focus: focusThinking };
    return thinkBtn;
  };
  const root = createRoot(host as unknown as Element);
  try {
    await act(async () => {
      root.render(
        <LocaleProvider initial="en">
          <Probe />
        </LocaleProvider>,
      );
    });
    const thinkBtn = bindRefs();
    expect(thinkBtn?.props.disabled).toBeUndefined();
    await act(async () => {
      (thinkBtn?.props.onClick as (() => void) | undefined)?.();
    });
    bindRefs();
    const [highPill] = findAll(
      tree,
      (el) =>
        el.type === "button" &&
        el.props.role === "menuitemradio" &&
        el.props["data-thinking-level"] === "high",
    );
    expect(highPill).toBeDefined();
    await act(async () => {
      (highPill.props.onClick as (() => void) | undefined)?.();
    });
    const pendingThinkBtn = bindRefs();
    // Must stay focusable (aria-busy, not disabled) while the switch is in flight.
    expect(pendingThinkBtn?.props.disabled).toBeUndefined();
    expect(pendingThinkBtn?.props["aria-busy"]).toBe(true);
    await act(async () => {
      resolveChoice({
        kind: "ok",
        value: {
          version: { ...liveCat.version, configRev: 2 },
          selected: {
            provider: "local",
            model: "m",
            api: "openai-completions",
            thinking: "high",
            sourceSelectionId: "sel-high",
          },
        },
      });
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onChosen).toHaveBeenCalledTimes(1);
    expect(focusThinking).toHaveBeenCalledWith({ preventScroll: true });
    expect(focusTrigger).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("matches Pi CLI fuzzy search by distinct display name, renders auth source badges, and supports Favorites scope", () => {
  const ultra: ModelCandidate = {
    provider: "google-ai-ultra",
    model: "gemini-4-neon",
    name: "Gemini Neon",
    api: "google-interactions",
    authSource: "oauth",
    scoped: true,
    thinking: [
      { level: "low", selectable: true },
      { level: "high", selectable: true },
    ],
    eligibility: "candidate",
  };
  const kimi: ModelCandidate = {
    provider: "abelworkflow",
    model: "k3.2-flash",
    name: "Kimi K3.2 Flash",
    api: "openai-completions",
    authSource: "api_key",
    thinking: [{ level: "off", selectable: true }],
    eligibility: "candidate",
  };
  expect(distinctModelName(kimi)).toBe("Kimi K3.2 Flash");
  expect(distinctModelName(ultra)).toBeUndefined();
  const cat: ModelCatalog = {
    ...catalog(),
    entries: [ultra, kimi],
    remembered: null,
  };
  // Fuzzy search hits by display name ("gemini neon") even when distinctModelName omits repetition.
  const byName = groupCatalogModels(cat, "gemini neon", []);
  expect(byName.groups.map(([p, ms]) => [p, ms.map((m) => m.model)])).toEqual([
    ["google-ai-ultra", ["gemini-4-neon"]],
  ]);
  const byKimi = groupCatalogModels(cat, "kimi flash", []);
  expect(byKimi.groups.map(([p, ms]) => [p, ms.map((m) => m.model)])).toEqual([
    ["abelworkflow", ["k3.2-flash"]],
  ]);
  // Pi scoped-models defaults to only scoped entries cleanly.
  const scopedOnly = groupCatalogModels(cat, "", [], { scope: "scoped" });
  expect(scopedOnly.groups).toHaveLength(1);
  expect(scopedOnly.groups[0][0]).toBe("google-ai-ultra");
  expect(scopedOnly.groups[0][1].map((m) => m.model)).toEqual([
    "gemini-4-neon",
  ]);
  // Picker defaults to Pi scoped models, shows unambiguous OAuth group tag (not "登录"),
  // omits unscoped entries until switched to All, and keeps the settings link.
  const html = picker(
    ready,
    read(cat),
    {
      onOpenSettings: () => {},
    },
    "zh",
  );
  expect(html).toContain("gemini-4-neon");
  expect(html).not.toContain("k3.2-flash");
  expect(html).toContain("OAuth");
  expect(html).not.toContain("API Key");
  expect(html).toContain("已启用");
  expect(html).toContain("全部模型");
  expect(html).toContain("模型与角色设置…");
});
