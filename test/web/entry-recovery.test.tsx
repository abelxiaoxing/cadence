import { afterEach, expect, it, vi } from "vitest";
import { publicError } from "../../src/service-contract";
import {
  BUILD_RELOAD_MARKER,
  buildReloadUrl,
  cleanBuildQuery,
  LOGIN_RETURN_AT,
  LOGIN_RETURN_FRESH_MS,
  loginReturnFresh,
  reloadIfBuildChanged,
  reloadToLatestBuild,
  rememberLoginReturn,
  restoreLoginReturn,
  signInAgain,
} from "../../web/src/client/project-route";
import { readEntry } from "../../web/src/client/workbench-entry";

afterEach(() => vi.unstubAllGlobals());

// The retry lifetime (including hung headers/body, online and departure) is
// exercised against the mounted Workbench hooks in stale-banner.test.tsx.
it.each([401, 403, 502, 200])(
  "does not switch to the direct owner after a %s or malformed entry",
  async (status) => {
    const calls = vi.fn(async () => Response.json({}, { status }));
    vi.stubGlobal("fetch", calls);
    await expect(readEntry(new AbortController().signal)).rejects.toThrow();
    expect(calls).toHaveBeenCalledExactlyOnceWith(
      "/workbench/v1",
      expect.objectContaining({ cache: "no-store" }),
    );
  },
);
it("recognizes the direct owner's definite route refusal", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { kind: "error", error: publicError("invalid") },
      { status: 400 },
    ),
  );
  expect(await readEntry(new AbortController().signal)).toBeNull();
});
it("after explicit login only restores validated chat/leaf on the same entry once", () => {
  const location = {
    pathname: "/app",
    search: `?project=${"b".repeat(64)}`,
    hash: "#chat=session-A&leaf=abc123ef&extra=discard",
  };
  const storage = new Map();
  vi.stubGlobal("sessionStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { replaceState: vi.fn(), state: null });
  rememberLoginReturn();
  location.hash = "";
  restoreLoginReturn();
  restoreLoginReturn();
  expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
    null,
    "",
    "#chat=session-A&leaf=abc123ef",
  );
});
const storageOf = (entries: [string, string][] = []) => {
  const storage = new Map<string, string>(entries);
  vi.stubGlobal("sessionStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });
  return storage;
};
it("a restored sign-in return is marked, so a refusal right after it is not answered by another automatic return", () => {
  const storage = storageOf([
    ["cadence:login-return", JSON.stringify(["", "#chat=session-A"])],
  ]);
  vi.stubGlobal("location", { pathname: "/app", search: "", hash: "" });
  vi.stubGlobal("history", { replaceState: vi.fn(), state: null });
  expect(loginReturnFresh()).toBe(false);
  restoreLoginReturn();
  const at = Number(storage.get(LOGIN_RETURN_AT));
  expect(at).toBeGreaterThan(0);
  expect(loginReturnFresh(at)).toBe(true);
  expect(loginReturnFresh(at + LOGIN_RETURN_FRESH_MS - 1)).toBe(true);
  expect(loginReturnFresh(at + LOGIN_RETURN_FRESH_MS)).toBe(false);
  // A marker from the future is no guard either.
  expect(loginReturnFresh(at - 1)).toBe(false);
  // The return was consumed: a second entry neither restores nor re-marks it.
  vi.mocked(history.replaceState).mockClear();
  restoreLoginReturn();
  expect(history.replaceState).not.toHaveBeenCalled();
  expect(Number(storage.get(LOGIN_RETURN_AT))).toBe(at);
});
it.each([
  ["a project", `?project=${"b".repeat(64)}`],
  ["no project", ""],
])(
  "a sign-in return that saved no conversation (%s) is marked too, so a refusal right after it is not answered by another automatic return",
  (_kind, search) => {
    const storage = storageOf();
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("location", { pathname: "/app", search, hash: "" });
    const history = { replaceState: vi.fn(), state: null };
    vi.stubGlobal("history", history);
    // Refused with no conversation selected: the entry alone is kept.
    signInAgain();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual([
      search,
      null,
    ]);
    expect(loginReturnFresh()).toBe(false);
    // The way back restores nothing, and still marks the return.
    restoreLoginReturn();
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(storage.has("cadence:login-return")).toBe(false);
    const at = Number(storage.get(LOGIN_RETURN_AT));
    expect(at).toBeGreaterThan(0);
    expect(loginReturnFresh(at)).toBe(true);
    // A second entry does not re-mark it.
    restoreLoginReturn();
    expect(Number(storage.get(LOGIN_RETURN_AT))).toBe(at);
  },
);
it("an entry without a saved return is not marked, and unreadable storage neither throws nor guards", () => {
  const storage = storageOf();
  vi.stubGlobal("location", { pathname: "/app", search: "", hash: "" });
  vi.stubGlobal("history", { replaceState: vi.fn(), state: null });
  restoreLoginReturn();
  expect(storage.has(LOGIN_RETURN_AT)).toBe(false);
  for (const value of ["soon", "-1", "NaN", "Infinity", ""]) {
    storage.set(LOGIN_RETURN_AT, value);
    expect(loginReturnFresh(), value).toBe(false);
  }
  vi.stubGlobal("sessionStorage", {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
    removeItem() {
      throw new Error("blocked");
    },
  });
  expect(() => restoreLoginReturn()).not.toThrow();
  expect(loginReturnFresh()).toBe(false);
});
it("returning to sign-in keeps this entry's conversation for the way back, then reloads the page once", () => {
  const project = `?project=${"b".repeat(64)}`;
  const reload = vi.fn();
  const storage = storageOf();
  vi.stubGlobal("window", {
    location: { reload },
  });
  vi.stubGlobal("location", {
    pathname: "/app",
    search: project,
    hash: "#chat=session-A&activity=1",
  });
  signInAgain();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual([
    project,
    "#chat=session-A&activity=1",
  ]);
  // Without a conversation to return to, the entry alone is kept, so the way
  // back is still marked; the page still returns.
  vi.stubGlobal("location", { pathname: "/app", search: "", hash: "" });
  signInAgain();
  expect(JSON.parse(storage.get("cadence:login-return") ?? "null")).toEqual([
    "",
    null,
  ]);
  expect(reload).toHaveBeenCalledTimes(2);
});

it("switches once via a cache-busted /app?v= URL when server build changes, cleans v on arrival, and never loops", async () => {
  const project = "a".repeat(64);
  const oldBuild = "1".repeat(64);
  const nextBuild = "2".repeat(64);
  const storage = new Map<string, string>();
  const location = {
    pathname: "/app",
    search: `?project=${project}`,
    hash: "#chat=session-A",
    replace: vi.fn(),
    reload: vi.fn(),
  };
  const history = { replaceState: vi.fn(), state: null };
  vi.stubGlobal("window", { location, history });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", history);
  vi.stubGlobal("sessionStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });

  expect(buildReloadUrl(nextBuild, location)).toBe(
    `/app?project=${project}&v=${nextBuild}#chat=session-A`,
  );
  // Same build does not reload.
  expect(reloadIfBuildChanged(oldBuild, oldBuild)).toBe(false);
  expect(location.replace).not.toHaveBeenCalled();

  // Different server build navigates once via cache-busted URL and sets loop guard.
  expect(reloadIfBuildChanged(nextBuild, oldBuild)).toBe(true);
  expect(location.replace).toHaveBeenCalledExactlyOnceWith(
    `/app?project=${project}&v=${nextBuild}#chat=session-A`,
  );
  expect(storage.get(BUILD_RELOAD_MARKER)).toBe(`${oldBuild}->${nextBuild}`);

  // Repeating the same stale pair does not loop.
  expect(reloadIfBuildChanged(nextBuild, oldBuild)).toBe(false);
  expect(location.replace).toHaveBeenCalledTimes(1);

  // Landing on the new build cleans `?v=` while preserving project + hash and retires the guard.
  location.search = `?project=${project}&v=${nextBuild}`;
  cleanBuildQuery(nextBuild);
  expect(storage.has(BUILD_RELOAD_MARKER)).toBe(false);
  expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(
    null,
    "",
    `/app?project=${project}#chat=session-A`,
  );

  // Explicit reloadToLatestBuild probes /app when buildId is unknown and navigates with `?v=`.
  location.replace.mockClear();
  location.search = `?project=${project}`;
  const probedBuild = "3".repeat(64);
  const fetchSpy = vi.fn(
    async () =>
      new Response(null, {
        status: 200,
        headers: { "X-Cadence-Web-Build": probedBuild },
      }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  await reloadToLatestBuild();
  expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
    `/app?project=${project}`,
    expect.objectContaining({
      cache: "no-store",
      headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    }),
  );
  expect(location.replace).toHaveBeenCalledExactlyOnceWith(
    `/app?project=${project}&v=${probedBuild}#chat=session-A`,
  );
});
