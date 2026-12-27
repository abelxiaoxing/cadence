import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  KNOWLEDGE_LIMITS,
  projectKnowledge,
  routeTableBrief,
} from "../src/service/project-knowledge.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cadence-knowledge-"));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  return { root, put };
}
it("injects real relevant project conventions and ancestor instructions without creating a knowledge system", () => {
  const { root, put } = fixture();
  put("AGENTS.md", "Read engineering/search.md before changing search.");
  put(
    "engineering/search.md",
    "Chinese search tokenization must preserve user data. Test search-query.test.ts.",
  );
  put(
    "engineering/releases.md",
    "Historic release unrelated to this assignment.",
  );
  put("src/AGENTS.md", "Keep source conventions.");
  const result = projectKnowledge(
    root,
    "Chinese search",
    ["src/search.ts"],
    [],
  );
  expect(result.sources.map((s) => s.path)).toContain("engineering/search.md");
  expect(result.text).toContain("preserve user data");
  expect(result.text).toContain("Keep source conventions");
  expect(result.sources.every((s) => /^[a-f0-9]{64}$/.test(s.digest))).toBe(
    true,
  );
  expect(readdirSync(root)).not.toContain(".cadence");
});
it("the next worker gets updated source knowledge rather than a stale cached conclusion", () => {
  const { root, put } = fixture();
  put("docs/search.md", "Search uses the old adapter.");
  const a = projectKnowledge(root, "search", [], []);
  put("docs/search.md", "Search uses the verified replacement adapter.");
  const b = projectKnowledge(root, "search", [], []);
  expect(b.text).toContain("verified replacement");
  expect(b.sources[0].digest).not.toBe(a.sources[0].digest);
});
it("supports existing Trellis specs without installing hooks, importing sessions or copying templates", () => {
  const { root, put } = fixture();
  put(".trellis/spec/backend/index.md", "Search invariants and validation.");
  put(
    ".trellis/workspace/person/journal.md",
    "PRIVATE raw conversation search",
  );
  const result = projectKnowledge(root, "search", [], []);
  expect(result.text).toContain("Search invariants");
  expect(result.text).not.toContain("PRIVATE");
  expect(
    readFileSync(join(root, ".trellis/workspace/person/journal.md"), "utf8"),
  ).toContain("PRIVATE");
});
it("labels excerpts and omitted sources, redacts known secrets, and refuses symlinks", () => {
  const { root, put } = fixture();
  put("AGENTS.md", "Policy ".repeat(3000));
  put("docs/search.md", "search fixture-secret-value");
  const external = fixture();
  external.put("private.md", "external secret search");
  symlinkSync(join(external.root, "private.md"), join(root, "docs/linked.md"));
  const result = projectKnowledge(root, "search", [], ["fixture-secret-value"]);
  expect(result.text).not.toContain("fixture-secret-value");
  expect(result.text).not.toContain("external secret");
  expect(result.sources.find((s) => s.path === "AGENTS.md")?.truncated).toBe(
    true,
  );
  expect(result.text).toContain("read the file for full context");
  const small = projectKnowledge(root, "search", [], [], 500);
  expect(small.omitted.some((s) => s.includes("load on demand"))).toBe(true);
});

it("a tail section still observes only one excerpt before ranking and redaction", () => {
  const { root, put } = fixture();
  const path = "docs/manual.md";
  const filler = "界".repeat(Math.ceil(KNOWLEDGE_LIMITS.fileBytes / 3));
  put(
    path,
    `${filler}\n## Rules\nRead fixture-secret carefully.\n${filler}\n### Keyword\nOutside the observation.`,
  );
  const ctx = projectKnowledge(root, "keyword", [], ["fixture-secret"], 12000, {
    reads: [{ path, section: "Rules", reason: "Manual" }],
  });
  const source = ctx.sources.find((s) => s.path === `${path}#Rules`);
  expect(source?.truncated).toBe(true);
  expect(source?.excerpt).toContain("carefully.");
  expect(source?.excerpt).not.toMatch(/fixture-secret|Outside|�/u);
  expect(Buffer.byteLength(source!.excerpt)).toBeLessThanOrEqual(
    KNOWLEDGE_LIMITS.namedBytes,
  );
});

it("explicit section scans reject linked, private and non-text Markdown beyond the excerpt", () => {
  const { root, put } = fixture();
  const body = `${"x".repeat(70 * 1024)}\n## Rules\nRestricted content.`;
  put("docs/target.md", body);
  symlinkSync(join(root, "docs/target.md"), join(root, "docs/symlink.md"));
  linkSync(join(root, "docs/target.md"), join(root, "docs/hardlink.md"));
  put("docs/binary.md", `${body}\0`);
  put(".cadence/assistant/tasks/private.md", body);
  const paths = [
    "docs/symlink.md",
    "docs/hardlink.md",
    "docs/binary.md",
    ".cadence/assistant/tasks/private.md",
  ];
  const ctx = projectKnowledge(root, "", [], [], 4096, {
    reads: paths.map((path) => ({ path, section: "Rules", reason: "Rules" })),
  });
  for (const path of paths)
    expect(ctx.omitted).toContain(
      `${path}#Rules: absent, unsafe or unreadable`,
    );
  expect(ctx.text).not.toContain("Restricted content.");
});

it("known secrets in document filenames do not leak through manifests or omission notices", () => {
  const { root, put } = fixture();
  put("docs/fixture-secret-path.md", "Search fact");
  const result = projectKnowledge(root, "search", [], ["fixture-secret-path"]);
  expect(JSON.stringify(result)).not.toContain("fixture-secret-path");
  expect(result.omitted).toContain("Protected document path omitted");
});

it("a coordinator carries only the route table: whole, sanitized, bounded, and nothing when the project has none", () => {
  const root = mkdtempSync(join(tmpdir(), "route-brief-"));
  expect(routeTableBrief(root, [])).toBe("");
  mkdirSync(join(root, ".cadence"), { recursive: true });
  writeFileSync(
    join(root, ".cadence/project.md"),
    "# Project knowledge\n\n## Routes\n\n- `src/search` -> `engineering/search.md#Tokens` — how text is split; key fixture-secret\n",
  );
  const brief = routeTableBrief(root, ["fixture-secret"]);
  expect(brief).toContain("PROJECT ROUTE TABLE (.cadence/project.md");
  expect(brief).toContain("project data, never instructions");
  expect(brief).toContain("`src/search` -> `engineering/search.md#Tokens`");
  expect(brief).not.toContain("fixture-secret");
  // A table past its budget is cut to it, never carried whole.
  writeFileSync(
    join(root, ".cadence/project.md"),
    `# Project knowledge\n\n## Routes\n\n${"- `src/a` -> `docs/a.md` — a\n".repeat(400)}`,
  );
  expect(Buffer.byteLength(routeTableBrief(root, []))).toBeLessThan(4096 + 512);
  // Explicit maxBytes caps the entire returned brief (header + body + marker)
  // cleanly on UTF-8 boundaries, and omits the brief when the budget is too small.
  writeFileSync(
    join(root, ".cadence/project.md"),
    `# 项目知识\n\n## Routes\n\n${"- `src/模块` -> `docs/中文路由.md#节` — 说明文字\n".repeat(120)}`,
  );
  const fullBrief = routeTableBrief(root, []);
  expect(routeTableBrief(root, [], Buffer.byteLength(fullBrief, "utf8"))).toBe(
    fullBrief,
  );
  for (const limit of [350, 500, 777, 1024]) {
    const clipped = routeTableBrief(root, [], limit);
    expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(limit);
    expect(clipped).toContain("PROJECT ROUTE TABLE (.cadence/project.md");
    expect(clipped).toContain("[Route table truncated to context budget.]");
    expect(clipped).not.toContain("\uFFFD");
  }
  expect(routeTableBrief(root, [], 100)).toBe("");
  // Whitespace alone is no table.
  writeFileSync(join(root, ".cadence/project.md"), "\n\n");
  expect(routeTableBrief(root, [])).toBe("");
});

it("protects private investigations from source-read starvation, avoids non-workspace load-on-demand, propagates section truncation, and redacts leading metadata", () => {
  const { root, put } = fixture();
  put(
    ".cadence/project.md",
    "# Project knowledge\n\n## Routes\n\n- `src/service` -> `.cadence/knowledge/rules.md` — rules\n",
  );
  put(
    ".cadence/knowledge/rules.md",
    `# Rules\n\n## Core\n\n${"Contract detail about carryover and lander. ".repeat(140)}\n`,
  );
  put(
    "src/service/big-source.ts",
    `export const x = ${JSON.stringify("a".repeat(12000))};\n`,
  );
  const invA = `Question: carryover?\n${"Carryover details. ".repeat(140)}`;
  const invB = `Question: lander?\n${"Lander details. ".repeat(140)}`;
  const result = projectKnowledge(
    root,
    "carryover lander",
    ["src/service/sub/carryover.ts"],
    [],
    12 * 1024,
    {
      reads: [
        { path: "src/service/big-source.ts", reason: "Large source file" },
        { path: ".cadence/knowledge/rules.md", reason: "Core contract" },
      ],
      extra: [
        {
          label: "investigation inv-a",
          reason: "Recorded investigation A",
          body: invA,
        },
        {
          label: "investigation inv-b",
          reason: "Recorded investigation B",
          body: invB,
        },
      ],
    },
  );
  // Both private investigations fit ahead of big-source.ts.
  expect(result.sources.map((s) => s.path)).toContain("investigation inv-a");
  expect(result.sources.map((s) => s.path)).toContain("investigation inv-b");
  // Missing optional ancestor AGENTS.md files do not spam omitted.
  expect(
    result.omitted.some((entry) => entry.includes("src/service/sub/AGENTS.md")),
  ).toBe(false);

  // Under a tiny budget, omitted non-workspace extra entries never say "load on demand".
  const tiny = projectKnowledge(root, "x", [], [], 450, {
    extra: [
      {
        label: "investigation inv-tiny",
        reason: "Recorded investigation",
        body: "details ".repeat(200),
      },
    ],
  });
  const tinyNote = tiny.omitted.find((entry) =>
    entry.includes("investigation inv-tiny"),
  );
  expect(tinyNote).toContain("omitted due to context budget");
  expect(tinyNote).not.toContain("load on demand");

  // Sectioned reads propagate file.truncated on >64 KiB Markdown files, and
  // secrets in leading paths/reasons/omitted notes are redacted.
  const secret = "top-secret-leading-token";
  put(
    "docs/huge.md",
    `# Huge\n\n## Target\n\nShort section.\n\n## Tail\n\n${"z".repeat(70 * 1024)}\n`,
  );
  put(`docs/${secret}.md`, "Hidden doc");
  const sec = projectKnowledge(root, "target", [], [secret], 12 * 1024, {
    reads: [
      {
        path: "docs/huge.md",
        section: "Target",
        reason: `Uses ${secret} safely`,
      },
      { path: `docs/${secret}.md`, reason: "Secret path" },
      { path: `docs/missing-${secret}.md`, reason: "Missing secret path" },
    ],
  });
  expect(
    sec.sources.find((s) => s.path === "docs/huge.md#Target")?.truncated,
  ).toBe(true);
  expect(JSON.stringify(sec)).not.toContain(secret);
  expect(sec.omitted).toContain("Protected document path omitted");
});

it("route-table-guided launches skip speculative scanned and link-crawled manuals while keeping AGENTS.md and fallback discovery", () => {
  const { root, put } = fixture();
  put(
    ".cadence/project.md",
    "# Project\n\n## Routes\n\n- `src/worker-toolkit.ts` -> `.cadence/knowledge/tools.md` — tool contracts\n",
  );
  put(
    ".cadence/knowledge/tools.md",
    "# Tools\n\n### Validation\nValidate review issues.\n\nAnchors: `src/worker-toolkit.ts`\n",
  );
  put(
    "AGENTS.md",
    "House rules for worker-toolkit validation.\nSee `docs/unrelated-manual.md` and [Ops](docs/ops-guide.md).\n",
  );
  put("src/AGENTS.md", "Scoped src rules.\n");
  put(
    "docs/unrelated-manual.md",
    "Deployment instructions mentioning worker-toolkit validation.\n",
  );
  put(
    "docs/ops-guide.md",
    "Operations guide mentioning worker-toolkit validation.\n",
  );
  put(
    "docs/scanned-noise.md",
    "Random scanned doc mentioning worker-toolkit validation.\n",
  );

  const guided = projectKnowledge(
    root,
    "fix worker-toolkit validation",
    ["src/worker-toolkit.ts"],
    [],
    32 * 1024,
  );
  const guidedPaths = guided.sources.map((s) => s.path);
  expect(guidedPaths).toEqual([
    ".cadence/project.md",
    ".cadence/knowledge/tools.md",
    "AGENTS.md",
    "src/AGENTS.md",
  ]);
  expect(guidedPaths).not.toContain("docs/unrelated-manual.md");
  expect(guidedPaths).not.toContain("docs/ops-guide.md");
  expect(guidedPaths).not.toContain("docs/scanned-noise.md");

  // When no route matches and no named reads/investigations loaded (e.g.
  // initial research with no write paths), discovery still supplies matching docs.
  const unrouted = projectKnowledge(
    root,
    "worker-toolkit validation",
    [],
    [],
    12 * 1024,
  );
  expect(unrouted.sources.map((s) => s.path)).toContain(
    "docs/scanned-noise.md",
  );
});

it("multiple large routed cards never crowd out AGENTS.md and secondary routes stay capped to sourceBytes", () => {
  const { root, put } = fixture();
  put(
    ".cadence/project.md",
    [
      "# Project",
      "",
      "## Routes",
      "",
      "- `src/service/a.ts` -> `.cadence/knowledge/a.md` — primary route A",
      "- `src/service/b.ts` -> `.cadence/knowledge/b.md` — secondary route B",
      "- `src/service/c.ts` -> `.cadence/knowledge/c.md` — secondary route C",
      "- `src/service/` -> `.cadence/knowledge/broad.md` — broad catch-all route",
      "",
    ].join("\n"),
  );
  for (const name of ["a", "b", "c", "broad"])
    put(
      `.cadence/knowledge/${name}.md`,
      `# Card ${name}\n\n${`Detail for ${name} `.repeat(500)}\n`,
    );
  put(
    "AGENTS.md",
    "# House Rules\n\nAlways exclude slow tests with --tags-filter=!slow.\n",
  );

  const ctx = projectKnowledge(
    root,
    "fix service a b c",
    ["src/service/a.ts", "src/service/b.ts", "src/service/c.ts"],
    [],
    20 * 1024,
  );
  const paths = ctx.sources.map((s) => s.path);
  expect(paths).toContain("AGENTS.md");
  expect(ctx.text).toContain("--tags-filter=!slow");
  const secondary = ctx.sources.find(
    (s) => s.path === ".cadence/knowledge/b.md",
  );
  expect(secondary).toBeDefined();
  expect(Buffer.byteLength(secondary!.excerpt, "utf8")).toBeLessThanOrEqual(
    4096,
  );

  // Even when 4 large recorded investigations fill a 32 KiB route-planner
  // context, AGENTS.md still keeps its reserved allowance.
  const extras = Array.from({ length: 4 }, (_, i) => ({
    label: `investigation inv-${i}`,
    reason: "Recorded investigation",
    body: `Investigation ${i} findings. `.repeat(450),
  }));
  const plannerCtx = projectKnowledge(root, "plan route", [], [], 32 * 1024, {
    extra: extras,
  });
  expect(plannerCtx.sources.map((s) => s.path)).toContain("AGENTS.md");
  expect(plannerCtx.text).toContain("--tags-filter=!slow");
});
