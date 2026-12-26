import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

// Exercise the actual dependency-free script delivered to an old document.
const script = readFileSync("web/dist/assets/start.js", "utf8");
const oldBuild = "a".repeat(64),
  nextBuild = "b".repeat(64);
function page(storage: Map<string, string>, build = nextBuild, status = 200) {
  const handlers = new Map();
  const notice = { hidden: true, querySelector: () => ({}) };
  const document = {
    addEventListener: handlers.set.bind(handlers),
    readyState: "complete",
    getElementById: vi.fn((): typeof notice | null => notice),
  };
  const location = {
    pathname: "/app",
    search: `?project=${"c".repeat(64)}`,
    hash: "#chat=kept",
    reload: vi.fn(),
    replace: vi.fn(),
  };
  const fetch = vi.fn(
    async () =>
      new Response(null, { status, headers: { "X-Cadence-Web-Build": build } }),
  );
  class HTMLScriptElement {
    type = "module";
    constructor(private readonly name: string) {}
    getAttribute() {
      return this.name;
    }
  }
  runInNewContext(script, {
    document,
    HTMLScriptElement,
    location,
    URLSearchParams,
    navigator: { language: "en" },
    fetch,
    sessionStorage: {
      getItem: storage.get.bind(storage),
      setItem: storage.set.bind(storage),
      removeItem: storage.delete.bind(storage),
    },
    AbortController,
    setTimeout,
    clearTimeout,
  });
  const event = (kind: string, name = `/ui/${oldBuild}/assets/cadence.js`) =>
    handlers.get(kind)({ target: new HTMLScriptElement(name) });
  return { location, document, event, fetch, notice };
}
it("rechecks the authenticated document, not an API, and permits just one cache-busted navigation in a failure chain", async () => {
  const storage = new Map();
  const first = page(storage);
  await first.event("error");
  await first.event("error");
  expect(first.fetch).toHaveBeenCalledExactlyOnceWith(
    `/app${first.location.search}`,
    expect.objectContaining({
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: {
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
    }),
  );
  expect(first.location.replace).toHaveBeenCalledExactlyOnceWith(
    `/app?project=${"c".repeat(64)}&v=${nextBuild}#chat=kept`,
  );
  expect(first.location.reload).not.toHaveBeenCalled();
  expect(first.notice.hidden).toBe(true);
  expect(first.location.hash).toBe("#chat=kept");
  const second = page(storage);
  await second.event("error");
  expect(second.location.replace).not.toHaveBeenCalled();
  expect(second.location.reload).not.toHaveBeenCalled();
  expect(second.notice.hidden).toBe(false);
  await second.event("load");
  expect(storage.size).toBe(0);
});
it("recovers even if the module failure was observed before the body was parsed", async () => {
  const p = page(new Map());
  p.document.readyState = "loading";
  await p.event("error");
  expect(p.fetch).not.toHaveBeenCalled();
  await p.event("DOMContentLoaded");
  expect(p.location.replace).toHaveBeenCalledExactlyOnceWith(
    `/app?project=${"c".repeat(64)}&v=${nextBuild}#chat=kept`,
  );
});
it("refuses automatic navigation without a working cross-reload guard", async () => {
  const storage = new Map<string, string>();
  vi.spyOn(storage, "set").mockImplementation(() => {
    throw Error("blocked");
  });
  const p = page(storage);
  await p.event("error");
  expect(p.notice.hidden).toBe(false);
  expect(p.location.replace).not.toHaveBeenCalled();
  expect(p.location.reload).not.toHaveBeenCalled();
});
it("does not reload on an unchanged build, refused entry, lazy chunk or after mounting", async () => {
  for (const [id, status] of [
    [oldBuild, 200],
    [nextBuild, 401],
  ] as const) {
    const p = page(new Map(), id, status);
    await p.event("error");
    expect(p.location.replace).not.toHaveBeenCalled();
    expect(p.location.reload).not.toHaveBeenCalled();
  }
  const p = page(new Map());
  await p.event("error", `/ui/${oldBuild}/assets/timeline-client.js`);
  p.document.getElementById.mockReturnValueOnce(null);
  await p.event("error");
  expect(p.fetch).not.toHaveBeenCalled();
});
it("applies supported themes before mount and falls back to Obsidian for retired choices", () => {
  const runWithTheme = (saved: string | null) => {
    const dataset: Record<string, string> = {};
    runInNewContext(script, {
      document: {
        documentElement: { dataset },
        addEventListener: () => {},
        readyState: "loading",
        getElementById: () => null,
      },
      HTMLScriptElement: class {},
      location: { pathname: "/app", search: "", hash: "" },
      URLSearchParams,
      navigator: { language: "en" },
      fetch: vi.fn(),
      localStorage: {
        getItem: (key: string) => (key === "cadence-theme" ? saved : null),
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      AbortController,
      setTimeout,
      clearTimeout,
    });
    return dataset.theme;
  };
  expect(runWithTheme("dark")).toBe("dark");
  expect(runWithTheme("light")).toBe("light");
  for (const saved of ["system", "midnight", "graphite", "bogus", null])
    expect(runWithTheme(saved)).toBe("dark");
});

it("syncs theme-color metadata for Soft Mint startup before React mounts", () => {
  const runStartup = (
    saved: string | null,
    options: { metaPresent?: boolean; readyState?: string } = {},
  ) => {
    const dataset: Record<string, string> = {};
    const meta = { content: "#101114" };
    let hasMeta = options.metaPresent ?? true;
    const listeners = new Map<string, () => void>();
    runInNewContext(script, {
      document: {
        documentElement: { dataset },
        querySelector: (selector: string) =>
          selector === 'meta[name="theme-color"]' && hasMeta ? meta : null,
        addEventListener: (event: string, listener: () => void) => {
          listeners.set(event, listener);
        },
        readyState: options.readyState ?? "loading",
        getElementById: () => null,
      },
      HTMLScriptElement: class {},
      location: { pathname: "/app", search: "", hash: "" },
      URLSearchParams,
      navigator: { language: "en" },
      fetch: vi.fn(),
      localStorage: {
        getItem: (key: string) => (key === "cadence-theme" ? saved : null),
      },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      AbortController,
      setTimeout,
      clearTimeout,
    });
    return {
      dataset,
      meta,
      fireDomContentLoaded: () => {
        hasMeta = true;
        listeners.get("DOMContentLoaded")?.();
      },
    };
  };

  const lightImmediate = runStartup("light", { metaPresent: true });
  expect(lightImmediate.dataset.theme).toBe("light");
  expect(lightImmediate.meta.content).toBe("#e5f0e7");

  const lightDeferred = runStartup("light", {
    metaPresent: false,
    readyState: "loading",
  });
  expect(lightDeferred.dataset.theme).toBe("light");
  expect(lightDeferred.meta.content).toBe("#101114");
  lightDeferred.fireDomContentLoaded();
  expect(lightDeferred.meta.content).toBe("#e5f0e7");

  // Do not clobber a theme switched back to dark before DOMContentLoaded fires.
  const switchedBeforeDcl = runStartup("light", {
    metaPresent: false,
    readyState: "loading",
  });
  switchedBeforeDcl.dataset.theme = "dark";
  switchedBeforeDcl.fireDomContentLoaded();
  expect(switchedBeforeDcl.meta.content).toBe("#101114");

  for (const saved of ["dark", "system", null]) {
    const dark = runStartup(saved, { metaPresent: true });
    expect(dark.dataset.theme).toBe("dark");
    expect(dark.meta.content).toBe("#101114");
  }
});
