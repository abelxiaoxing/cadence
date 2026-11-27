/** What a replay left unmerged, sorted by who can settle it. The pure sort is
 * here; the twin/mergeRefreshed Git steps run over real repositories. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import type {
  WorkflowBuild,
  WorkflowProposal,
} from "../src/service/contracts/workflow.ts";
import {
  classifyConflicts,
  conflictMarkers,
  describeConflict,
  parseUnmerged,
  refreshers,
} from "../src/service/workflow-derived.ts";
import { WorkflowMerge } from "../src/service/workflows/merge.ts";
import type { WorkflowRunner } from "../src/service/workflows/runner.ts";
import type { WorkflowStore } from "../src/service/workflows/store.ts";
import type {
  GitCommand,
  GitStepBody,
  Live,
} from "../src/service/workflows/types.ts";
import type { RunResult } from "../src/task-types.ts";

const A = "a".repeat(40),
  B = "b".repeat(40),
  C = "c".repeat(40);
const builds: WorkflowBuild[] = [
  { name: "bundle", command: "make dist", outputs: ["dist", "gen.ts"] },
  { name: "pins", command: "make pins", outputs: [], refreshes: ["pins.json"] },
  {
    name: "lock",
    command: "make lock",
    outputs: ["lock.bin"],
    refreshes: ["pins.json", "other.json"],
  },
];

it("reads Git's unmerged entries into the three sides of each path", () => {
  const listed = [
    `100644 ${A} 1\tsrc/a.ts`,
    `100644 ${B} 2\tsrc/a.ts`,
    `100755 ${C} 3\tsrc/a.ts`,
    // Both added: no common ancestor.
    `100644 ${B} 2\tnew file.ts`,
    `100644 ${C} 3\tnew file.ts`,
    // Deleted on the branch.
    `100644 ${A} 1\tgone.ts`,
    `100644 ${C} 3\tgone.ts`,
    "",
  ].join("\0");
  expect(parseUnmerged(listed)).toEqual([
    {
      path: "gone.ts",
      base: { mode: "100644", oid: A },
      theirs: { mode: "100644", oid: C },
    },
    {
      path: "new file.ts",
      ours: { mode: "100644", oid: B },
      theirs: { mode: "100644", oid: C },
    },
    {
      path: "src/a.ts",
      base: { mode: "100644", oid: A },
      ours: { mode: "100644", oid: B },
      theirs: { mode: "100755", oid: C },
    },
  ]);
  expect(parseUnmerged("")).toEqual([]);
  expect(() => parseUnmerged(`100644 ${A} 4\tx`)).toThrow();
  expect(() => parseUnmerged("not an entry")).toThrow();
});

it("sorts conflicts by who settles them: a rebuild, a recomputation, a worker, or a decision", () => {
  const file = (path: string, sides = "bot") => ({
    path,
    ...(sides.includes("b") ? { base: { mode: "100644", oid: A } } : {}),
    ...(sides.includes("o") ? { ours: { mode: "100644", oid: B } } : {}),
    ...(sides.includes("t") ? { theirs: { mode: "100644", oid: C } } : {}),
  });
  const link = { ...file("src/link"), theirs: { mode: "120000", oid: C } };
  const submodule = {
    path: "vendor/lib",
    base: { mode: "160000", oid: A },
    ours: { mode: "160000", oid: B },
    theirs: { mode: "160000", oid: C },
  };
  const sorted = classifyConflicts(
    [
      file("dist/app.js"),
      file("gen.ts", "ot"),
      file("pins.json"),
      // Created on both sides: nothing to recompute a common ancestor from.
      file("other.json", "ot"),
      file("src/a.ts"),
      file("src/added-by-both.ts", "ot"),
      file("src/deleted-on-branch.ts", "bt"),
      file("src/deleted-by-delivery.ts", "bo"),
      link,
      submodule,
    ],
    builds,
  );
  const paths = (list: { path: string }[]) => list.map((e) => e.path);
  expect(paths(sorted.derived)).toEqual(["dist/app.js", "gen.ts"]);
  expect(paths(sorted.refresh)).toEqual(["pins.json"]);
  // Created on both sides, Git still wrote both versions into the file.
  expect(paths(sorted.text)).toEqual([
    "other.json",
    "src/a.ts",
    "src/added-by-both.ts",
  ]);
  expect(paths(sorted.other)).toEqual([
    "src/deleted-on-branch.ts",
    "src/deleted-by-delivery.ts",
    "src/link",
    "vendor/lib",
  ]);
  expect(sorted.other.map(describeConflict)).toEqual([
    "src/deleted-on-branch.ts: deleted on the branch, changed by this delivery",
    "src/deleted-by-delivery.ts: changed on the branch, deleted by this delivery",
    "src/link: not a regular file on one side (a link or a changed file type)",
    "vendor/lib: a submodule pointer both sides moved",
  ]);
  // Without declared builds everything two sides have is text.
  expect(paths(classifyConflicts([file("dist/app.js")], []).text)).toEqual([
    "dist/app.js",
  ]);
});

it("the commands that recompute a file's values are the ones that declare it, in order", () => {
  expect(refreshers(builds, "pins.json").map((b) => b.name)).toEqual([
    "pins",
    "lock",
  ]);
  expect(refreshers(builds, "other.json").map((b) => b.name)).toEqual(["lock"]);
  expect(refreshers(builds, "dist/app.js")).toEqual([]);
});

it("the lines Git wrote around a conflict are told apart from a document's own rules", () => {
  const text = [
    "Title",
    "=======",
    "<<<<<<< HEAD",
    "the branch",
    "||||||| parent of 1234567 (Cadence: goal)",
    "the ancestor",
    "=======",
    "the delivery",
    ">>>>>>> 1234567 (Cadence: goal)",
    "<<<<<<<not a marker",
    ">>>>>>> ",
    "",
  ];
  expect(conflictMarkers(text.join("\n"))).toEqual([
    "<<<<<<< HEAD",
    "||||||| parent of 1234567 (Cadence: goal)",
    ">>>>>>> 1234567 (Cadence: goal)",
  ]);
  expect(conflictMarkers(text.join("\r\n"))).toHaveLength(3);
  // Reconciled: the heading's underline stays, no labelled line does.
  expect(conflictMarkers("Title\n=======\nboth\n")).toEqual([]);
});

/** A real Git repository in a fresh temporary home. */
function gitHome() {
  const home = mkdtempSync(join(tmpdir(), "derived-"));
  const cwd = join(home, "repo");
  mkdirSync(cwd);
  const git = (args: string[], allowFail = false): string => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
    if (r.status !== 0 && !allowFail)
      throw new Error(`git ${args.join(" ")} failed: ${r.stderr ?? r.stdout}`);
    return (r.stdout ?? "").trim();
  };
  return { home, cwd, git };
}

const put = (root: string, rel: string, text: string) => {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
};

const proposal = (builds: WorkflowBuild[]): WorkflowProposal =>
  ({
    plan: { goal: "twin the outputs", build: builds },
  }) as unknown as WorkflowProposal;

/** A real-Git runner: Git and the refresh commands run, the exits are the
 * answers; `overrides` pins a fixed exit for merge-file or the refreshers. */
function stubRunner(
  overrides: { mergeFileExit?: number | null; checkExit?: number | null } = {},
) {
  const result = (exitCode: number | null, output = ""): RunResult => ({
    outcome: "completed",
    closed: true,
    exitCode,
    signal: null,
    durationMs: 0,
    text: "",
    output,
    truncated: false,
  });
  const run = (cmd: string, args: string[], cwd: string): RunResult => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
    return result(r.status, `${r.stdout ?? ""}${r.stderr ?? ""}`);
  };
  return {
    gitStep: async (
      _live: unknown,
      cwd: string,
      _title: string,
      body: GitStepBody<unknown>,
    ) => {
      const git: GitCommand = (args) => Promise.resolve(run("git", args, cwd));
      const attempt = (args: string[]) =>
        Promise.resolve(
          args[0] === "merge-file" && overrides.mergeFileExit !== undefined
            ? result(overrides.mergeFileExit)
            : run("git", args, cwd),
        );
      return body(git, attempt);
    },
    check: async (_live: unknown, cwd: string, c: { command: string }) => ({
      result:
        overrides.checkExit !== undefined
          ? result(overrides.checkExit)
          : run("sh", ["-c", c.command], cwd),
      step: {
        id: "refresh",
        kind: "check",
        status: "completed",
        exitCode: 0,
        text: "",
        truncated: false,
      },
    }),
    success: (r: RunResult, step?: { id?: string }): void => {
      if (r.outcome !== "completed" || !r.closed || r.exitCode !== 0)
        throw new Error(
          `Operation ${r.outcome}: exit ${r.exitCode}${step?.id ? ` (${step.id})` : ""}`,
        );
    },
  };
}

it("twin reduces duplicate and nested outputs to top-level roots before the private-index read-tree", async () => {
  const { home, cwd, git } = gitHome();
  git(["init", "-q", "-b", "main"]);
  put(cwd, "dist/app.js", "app base\n");
  put(cwd, "dist/gen.ts", "gen base\n");
  put(cwd, "src/a.txt", "source base\n");
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  put(cwd, "dist/app.js", "app sealed\n");
  put(cwd, "dist/gen.ts", "gen sealed\n");
  put(cwd, "src/a.txt", "source sealed\n");
  git(["commit", "-qam", "sealed"]);
  const sealed = git(["rev-parse", "HEAD"]);
  const merge = new WorkflowMerge({} as WorkflowStore, {} as WorkflowRunner);
  const live = { delivery: { home } } as unknown as Live;
  const issued: string[][] = [];
  const gitCommand: GitCommand = (args, options) => {
    issued.push(args);
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        env: options?.index
          ? { ...process.env, GIT_INDEX_FILE: options.index }
          : process.env,
      },
    );
    if (r.status !== 0)
      throw new Error(`git ${args.join(" ")} failed: ${r.stderr ?? r.stdout}`);
    return Promise.resolve({
      outcome: "completed" as const,
      closed: true,
      exitCode: r.status,
      signal: null,
      durationMs: 0,
      text: "",
      output: `${r.stdout ?? ""}${r.stderr ?? ""}`,
      truncated: false,
    });
  };
  for (const builds of [
    // Nested (child declared first) and duplicated across steps.
    [
      { name: "gen", command: "make gen", outputs: ["dist/gen.ts"] },
      { name: "bundle", command: "make dist", outputs: ["dist", "dist"] },
    ],
    // Nested, parent declared first.
    [
      {
        name: "bundle",
        command: "make dist",
        outputs: ["dist", "dist/gen.ts"],
      },
    ],
  ]) {
    issued.length = 0;
    const twin = await merge.twin(
      live,
      cwd,
      proposal(builds),
      sealed,
      base,
      gitCommand,
    );
    // One removal and one restore of the top-level root, never the nested
    // path: the duplicate and the descendant of `dist` are out.
    expect(issued.filter((args) => args[0] === "rm")).toEqual([
      [
        "rm",
        "-r",
        "-q",
        "--force",
        "--cached",
        "--ignore-unmatch",
        "--",
        ":(literal)dist",
      ],
    ]);
    expect(issued.filter((args) => args[1]?.startsWith("--prefix"))).toEqual([
      ["read-tree", "--prefix=dist/", git(["rev-parse", `${base}:dist`])],
    ]);
    // The twin keeps the sealed sources and the base's derived root.
    expect(git(["show", "-s", "--format=%P", twin])).toBe(base);
    expect(git(["ls-tree", twin, "--", "dist"])).toBe(
      git(["ls-tree", base, "--", "dist"]),
    );
    expect(git(["show", `${twin}:src/a.txt`])).toBe("source sealed");
  }
});

/** Base, a branch commit and a delivery commit that both sides changed the
 * two refresh targets in, merged so the worktree holds Git's conflict state. */
function conflictedRefreshes() {
  const { home, cwd, git } = gitHome();
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(cwd, "a.json"), '{"a":1,"b":2}\n');
  writeFileSync(join(cwd, "z.json"), '{"z":1}\n');
  git(["add", "-A"]);
  git(["commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  writeFileSync(join(cwd, "a.json"), '{"a":10,"b":2}\n');
  writeFileSync(join(cwd, "z.json"), '{"z":10}\n');
  git(["commit", "-qam", "branch"]);
  git(["checkout", "-q", "--detach", base]);
  writeFileSync(join(cwd, "a.json"), '{"a":1,"b":20}\n');
  writeFileSync(join(cwd, "z.json"), '{"z":20}\n');
  git(["commit", "-qam", "delivery"]);
  const delivery = git(["rev-parse", "HEAD"]);
  git(["checkout", "-q", "main"]);
  git(["merge", "--no-commit", "--no-ff", delivery], true);
  return { home, cwd, git };
}

const refreshEntries = (f: { git: (args: string[]) => string }) =>
  parseUnmerged(f.git(["ls-files", "--unmerged", "-z"]));

it("mergeRefreshed puts every still-conflicted refresh target at each stage before any refresher runs, and keeps a marked merge on disk", async () => {
  const f = conflictedRefreshes();
  const entries = refreshEntries(f);
  expect(entries.map((e) => e.path)).toEqual(["a.json", "z.json"]);
  const obsLog = join(f.home, "observed.log");
  // The refresher only observes: neither file is recomputed, so both keep
  // their entries both sides changed, and both stay in conflict.
  put(
    f.home,
    "obs.mjs",
    [
      'import { appendFileSync, readFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(obsLog)}, readFileSync("a.json", "utf8").split("\\n").join("") + "\\t" + readFileSync("z.json", "utf8").split("\\n").join("") + "\\n");`,
      "",
    ].join("\n"),
  );
  const merge = new WorkflowMerge(
    {} as WorkflowStore,
    stubRunner() as unknown as WorkflowRunner,
  );
  const live = { delivery: { home: f.home } } as unknown as Live;
  const residual = await merge.mergeRefreshed(
    live,
    f.cwd,
    proposal([
      {
        name: "obs",
        command: `node ${JSON.stringify(join(f.home, "obs.mjs"))}`,
        outputs: [],
        refreshes: ["a.json", "z.json"],
      },
    ]),
    entries,
  );
  // Every refresher run saw the whole still-conflicted batch at the stage's
  // version: no conflict markers anywhere, each file exactly as that side
  // has it. The second entry's runs see the first entry's file re-checked
  // out, not the marked merge it left behind.
  expect(readFileSync(obsLog, "utf8").trim().split("\n")).toEqual([
    '{"a":10,"b":2}\t{"z":10}',
    '{"a":1,"b":2}\t{"z":1}',
    '{"a":1,"b":20}\t{"z":20}',
    '{"a":10,"b":2}\t{"z":10}',
    '{"a":1,"b":2}\t{"z":1}',
    '{"a":1,"b":20}\t{"z":20}',
  ]);
  // Both stay unmerged; each is back on disk with the marked merge both
  // sides hold, not a bare stage version a later entry's batch checkout left
  // behind.
  const markers = [
    "<<<<<<< HEAD",
    "||||||| common ancestor",
    ">>>>>>> this delivery",
  ];
  expect(residual).toEqual(
    new Map([
      ["a.json", markers],
      ["z.json", markers],
    ]),
  );
  const a = readFileSync(join(f.cwd, "a.json"), "utf8");
  expect(conflictMarkers(a)).toEqual(residual.get("a.json"));
  expect(a).toContain('{"a":10,"b":2}');
  expect(a).toContain('{"a":1,"b":20}');
  const z = readFileSync(join(f.cwd, "z.json"), "utf8");
  expect(conflictMarkers(z)).toEqual(residual.get("z.json"));
  expect(z).toContain('{"z":10}');
  expect(z).toContain('{"z":20}');
  expect(refreshEntries(f).map((e) => e.path)).toEqual(["a.json", "z.json"]);
});

it("mergeRefreshed stages a cleanly refreshed file, skips its stages for later entries, and keeps the later residual marked", async () => {
  const f = conflictedRefreshes();
  const entries = refreshEntries(f);
  const obsLog = join(f.home, "observed.log");
  // a.json's refresher recomputes it to a constant, so all three of its
  // stages agree and it merges clean; z.json's only observes, so the entries
  // both sides changed stay in conflict.
  put(
    f.home,
    "refresh-a.mjs",
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync("a.json", ${JSON.stringify('{"a":99}\n')});`,
      "",
    ].join("\n"),
  );
  put(
    f.home,
    "obs.mjs",
    [
      'import { appendFileSync, readFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(obsLog)}, readFileSync("a.json", "utf8").split("\\n").join("") + "\\t" + readFileSync("z.json", "utf8").split("\\n").join("") + "\\n");`,
      "",
    ].join("\n"),
  );
  const merge = new WorkflowMerge(
    {} as WorkflowStore,
    stubRunner() as unknown as WorkflowRunner,
  );
  const live = { delivery: { home: f.home } } as unknown as Live;
  const residual = await merge.mergeRefreshed(
    live,
    f.cwd,
    proposal([
      {
        name: "pins-a",
        command: `node ${JSON.stringify(join(f.home, "refresh-a.mjs"))}`,
        outputs: [],
        refreshes: ["a.json"],
      },
      {
        name: "obs",
        command: `node ${JSON.stringify(join(f.home, "obs.mjs"))}`,
        outputs: [],
        refreshes: ["z.json"],
      },
    ]),
    entries,
  );
  // a.json is resolved before z.json's runs: its refresher sees the merged
  // value, never a stage checkout of a file with no stages left; z.json is
  // at the stage's version, no markers.
  expect(readFileSync(obsLog, "utf8").trim().split("\n")).toEqual([
    '{"a":99}\t{"z":10}',
    '{"a":99}\t{"z":1}',
    '{"a":99}\t{"z":20}',
  ]);
  expect(residual).toEqual(
    new Map([
      [
        "z.json",
        ["<<<<<<< HEAD", "||||||| common ancestor", ">>>>>>> this delivery"],
      ],
    ]),
  );
  const z = readFileSync(join(f.cwd, "z.json"), "utf8");
  expect(conflictMarkers(z)).toEqual(residual.get("z.json"));
  expect(z).toContain('{"z":10}');
  expect(z).toContain('{"z":20}');
  expect(readFileSync(join(f.cwd, "a.json"), "utf8")).toBe('{"a":99}\n');
  expect(f.git(["diff", "--cached", "--name-only", "--", "a.json"])).toBe(
    "a.json",
  );
  expect(refreshEntries(f).map((e) => e.path)).toEqual(["z.json"]);
});

it("mergeRefreshed fails when a refresher exits nonzero (including null and negative), and on merge-file errors (null, negative, >127)", async () => {
  const live = () =>
    ({
      delivery: { home: mkdtempSync(join(tmpdir(), "derived-")) },
    }) as unknown as Live;
  const refresh = {
    name: "refresh",
    command: "true",
    outputs: [],
    refreshes: ["a.json", "z.json"],
  };
  // A real command that exits nonzero.
  {
    const f = conflictedRefreshes();
    const merge = new WorkflowMerge(
      {} as WorkflowStore,
      stubRunner() as unknown as WorkflowRunner,
    );
    await expect(
      merge.mergeRefreshed(
        live(),
        f.cwd,
        proposal([{ ...refresh, command: "exit 3" }]),
        refreshEntries(f),
      ),
    ).rejects.toThrow();
  }
  for (const checkExit of [null, -1]) {
    const f = conflictedRefreshes();
    const merge = new WorkflowMerge(
      {} as WorkflowStore,
      stubRunner({ checkExit }) as unknown as WorkflowRunner,
    );
    await expect(
      merge.mergeRefreshed(
        live(),
        f.cwd,
        proposal([refresh]),
        refreshEntries(f),
      ),
    ).rejects.toThrow();
  }
  for (const mergeFileExit of [null, -1, 128]) {
    const f = conflictedRefreshes();
    const merge = new WorkflowMerge(
      {} as WorkflowStore,
      stubRunner({ mergeFileExit }) as unknown as WorkflowRunner,
    );
    await expect(
      merge.mergeRefreshed(
        live(),
        f.cwd,
        proposal([refresh]),
        refreshEntries(f),
      ),
    ).rejects.toThrow();
  }
});
