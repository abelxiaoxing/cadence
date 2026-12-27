/** The managed knowledge store: its route table, topic cards, budget and the
 * deterministic checks a delivery must pass. Files only; nothing is executed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import {
  KNOWLEDGE_STORE,
  knowledgeEntries,
  knowledgeRoutes,
  knowledgeSection,
  lintKnowledge,
  matchKnowledgeRoutes,
  readKnowledgeStore,
} from "../src/service/knowledge-store.ts";
import {
  KNOWLEDGE_LIMITS,
  projectKnowledge,
  readKnowledgeFile,
} from "../src/service/project-knowledge.ts";

function project(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-store-"));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(files)) put(path, text);
  return { root, put, drop: (path: string) => rmSync(join(root, path)) };
}
const TABLE = `# Project knowledge

Where things are decided. Keep it short.

## Routes

- \`src/delivery\`, \`test/delivery\` -> \`.cadence/knowledge/delivery.md#Scheduling\` — how assignments are scheduled
- \`web/src\` -> \`docs/ui.md\` — what the interface may show
- \`src/legacy/**\` → \`.cadence/knowledge/delivery.md\`: older pipeline notes
`;
const TOPIC = `# Delivery

## Scheduling

### Assignments that run together never share a write path
Kind: contract
Why: a picked commit must not conflict.
Anchors: \`src/delivery/schedule.ts#contended\`, \`test/delivery/schedule.test.ts\`
Source: delivery 876fc6f, 2026-11-10

### A lone assignment runs in the candidate
Kind: practice
Why: a serial plan creates no other worktree.
Anchors: \`src/delivery/schedule.ts#inCandidate\`

## Integration

### Picks keep one parent
Kind: contract
Anchors: \`src/delivery/integrate.ts\`
`;
const files = () => ({
  ".cadence/project.md": TABLE,
  ".cadence/knowledge/delivery.md": TOPIC,
  "docs/ui.md": "# Interface\n\nWhat may be shown.\n",
  "src/delivery/schedule.ts":
    "export const contended = 1;\nexport const inCandidate = 2;\n",
  "src/delivery/integrate.ts": "export const pick = 1;\n",
  "test/delivery/schedule.test.ts": "it('schedules', () => {});\n",
});

it("the route table names, per code area, the document and section to read first", () => {
  const { routes, unparsed } = knowledgeRoutes(
    `${TABLE}- not a route at all\n- \`src/x\` -> nowhere\n`,
  );
  expect(routes).toEqual([
    {
      patterns: ["src/delivery", "test/delivery"],
      target: ".cadence/knowledge/delivery.md",
      section: "Scheduling",
      summary: "how assignments are scheduled",
    },
    {
      patterns: ["web/src"],
      target: "docs/ui.md",
      section: null,
      summary: "what the interface may show",
    },
    {
      patterns: ["src/legacy"],
      target: ".cadence/knowledge/delivery.md",
      section: null,
      summary: "older pipeline notes",
    },
  ]);
  expect(unparsed).toEqual(["- not a route at all", "- `src/x` -> nowhere"]);
  // A write path under a route's area, or a directory that contains it, matches.
  const targets = (writes: string[]) =>
    matchKnowledgeRoutes(routes, writes).map((r) => r.target);
  expect(targets(["src/delivery/schedule.ts"])).toEqual([
    ".cadence/knowledge/delivery.md",
  ]);
  expect(targets(["src"])).toEqual([
    ".cadence/knowledge/delivery.md",
    ".cadence/knowledge/delivery.md",
  ]);
  expect(targets(["web/src/App.tsx", "README.md"])).toEqual(["docs/ui.md"]);
  expect(targets(["src/deliveryx/a.ts", "docs/guide.md"])).toEqual([]);
});

it("a section is addressed by its heading and ends at the next heading of its level", () => {
  expect(knowledgeSection(TOPIC, "Scheduling")).toContain(
    "A lone assignment runs in the candidate",
  );
  expect(knowledgeSection(TOPIC, "scheduling")).not.toContain("## Integration");
  expect(knowledgeSection(TOPIC, "Integration")).toBe(
    "## Integration\n\n### Picks keep one parent\nKind: contract\nAnchors: `src/delivery/integrate.ts`",
  );
  expect(knowledgeSection(TOPIC, "Absent")).toBeNull();
  // A heading inside a code fence is not a heading.
  expect(knowledgeSection("# A\n\n```md\n## B\n```\n\ntext\n", "B")).toBeNull();
});

it("lint and readers resolve real tail headings past a split UTF-8 character and a fenced example", () => {
  const path = "docs/guide.md";
  const fence = "~~~md\n";
  const example = `${fence}${"x".repeat(KNOWLEDGE_LIMITS.fileBytes - fence.length - 1)}界\n## 后续 Rules\nexample only\n## Absent\n~~~\n`;
  const rules = "## 后续 Rules ###\n真实内容\n### Details\nNested rule.";
  const { root } = project({
    [KNOWLEDGE_STORE.index]: [
      "## Routes",
      "- `src` -> `docs/guide.md#后续-rules`",
      "- `src` -> `docs/guide.md#Details`",
      "- `other` -> `docs/guide.md#Absent`",
    ].join("\n"),
    [path]: `${example}${rules}\n## Next\nLast rule.`,
  });
  const excerpt = readKnowledgeFile(root, path);
  expect(excerpt?.truncated).toBe(true);
  expect(excerpt?.body).not.toMatch(/�|真实内容/u);
  expect(lintKnowledge(root, [path]).findings).toEqual([
    expect.objectContaining({
      kind: "dead-route",
      detail: "docs/guide.md#Absent does not resolve",
      blocking: true,
    }),
  ]);
  const ctx = projectKnowledge(root, "", ["src/x.ts"], [], 4096, {
    reads: [{ path, section: "Next", reason: "Also requested" }],
  });
  expect(
    ctx.sources.filter((s) => s.path.startsWith(path)).map((s) => s.excerpt),
  ).toEqual(["## Next\nLast rule.", rules, "### Details\nNested rule."]);
  expect(Buffer.byteLength(ctx.text)).toBeLessThanOrEqual(4096);
});

it("an incomplete heading at the independent scan limit is unverified, not a match or a dead route", () => {
  const path = "docs/large.md";
  const prefix = "## First\nFound early.\n## Body\n";
  const cut = "\n## Last";
  const padding =
    KNOWLEDGE_LIMITS.sectionScanBytes - prefix.length - cut.length;
  const { root } = project({
    [KNOWLEDGE_STORE.index]:
      "## Routes\n- `src` -> `docs/large.md#First`\n- `src` -> `docs/large.md#Last`\n",
    [path]: `${prefix}${"x".repeat(padding)}${cut} example\n## Last\nBeyond the limit.`,
  });
  expect(lintKnowledge(root, [KNOWLEDGE_STORE.index]).findings).toEqual([
    expect.objectContaining({
      kind: "unverified-route",
      detail: expect.stringMatching(/large\.md#Last.*unverified.*limit/u),
      blocking: true,
    }),
  ]);
  expect(lintKnowledge(root, []).findings[0]?.blocking).toBe(false);
  const ctx = projectKnowledge(root, "", ["src/x.ts"], []);
  expect(ctx.text).toContain("Found early.");
  expect(ctx.sources.some((s) => s.path.endsWith("#Last"))).toBe(false);
  expect(ctx.omitted.join(" ")).toMatch(/large\.md#Last.*unverified.*limit/u);
});

it("a topic is read as entries with their section and anchors", () => {
  const entries = knowledgeEntries(".cadence/knowledge/delivery.md", TOPIC);
  expect(entries.map((e) => [e.section, e.title, e.anchors.length])).toEqual([
    ["Scheduling", "Assignments that run together never share a write path", 2],
    ["Scheduling", "A lone assignment runs in the candidate", 1],
    ["Integration", "Picks keep one parent", 1],
  ]);
  expect(entries[0].anchors).toEqual([
    { path: "src/delivery/schedule.ts", symbol: "contended" },
    { path: "test/delivery/schedule.test.ts", symbol: null },
  ]);
  expect(entries.every((e) => e.bytes > 0 && e.bytes < 400)).toBe(true);
});

it("a store inside its budget with resolvable references has nothing to report", () => {
  const p = project(files());
  const store = readKnowledgeStore(p.root);
  expect(store.index?.routes).toHaveLength(3);
  expect(store.topics.map((t) => t.path)).toEqual([
    ".cadence/knowledge/delivery.md",
  ]);
  const lint = lintKnowledge(p.root, []);
  expect(lint.findings).toEqual([]);
  expect(lint.revalidate).toEqual([]);
  expect(lint.usage.totalBytes).toBe(
    Buffer.byteLength(TABLE) + Buffer.byteLength(TOPIC),
  );
  // A project without a store is simply empty, not an error.
  expect(lintKnowledge(project({}).root, [])).toMatchObject({
    findings: [],
    usage: { totalBytes: 0, indexBytes: 0, topics: [] },
  });
});

it("the budget always holds: a route table, topic, entry or store over it fails the delivery", () => {
  const filler = (bytes: number) => "x".repeat(bytes);
  const oversized = (path: string, text: string, expected: string) => {
    const p = project({ ...files(), [path]: text });
    const blocking = lintKnowledge(p.root, []).findings.filter(
      (f) => f.kind === "over-budget",
    );
    expect(blocking.length, path).toBeGreaterThan(0);
    expect(blocking.every((f) => f.blocking)).toBe(true);
    expect(blocking.map((f) => f.detail).join(" ")).toContain(expected);
  };
  oversized(
    ".cadence/project.md",
    `${TABLE}\n${filler(KNOWLEDGE_STORE.indexBytes)}\n`,
    "the route table is",
  );
  oversized(
    ".cadence/knowledge/big.md",
    `# Big\n\n### One\nAnchors: \`docs/ui.md\`\n${filler(KNOWLEDGE_STORE.entryBytes)}\n`,
    'entry "One" is',
  );
  oversized(
    ".cadence/knowledge/long.md",
    `# Long\n\n${Array.from({ length: 12 }, (_, i) => `### Entry ${i}\nAnchors: \`docs/ui.md\`\n${filler(800)}\n`).join("\n")}`,
    "the topic is",
  );
  const many = project(files());
  for (let i = 0; i < 30; i++)
    many.put(
      `.cadence/knowledge/t${i}.md`,
      `# T${i}\n\n${Array.from({ length: 9 }, (_, n) => `### E${n}\nAnchors: \`docs/ui.md\`\n${filler(760)}\n`).join("\n")}`,
    );
  expect(
    lintKnowledge(many.root, [])
      .findings.map((f) => f.detail)
      .join(" "),
  ).toContain("the store is");
});

it("an unparseable route identifies the line and shows the accepted syntax to its author", () => {
  const p = project(files());
  const bad = "- README.md -> README.md — running the CLI";
  p.put(".cadence/project.md", TABLE + bad + "\n");
  const finding = lintKnowledge(p.root, [".cadence/project.md"]).findings.find(
    (f) => f.kind === "unparsed-route",
  );
  expect(finding?.detail).toContain(bad);
  expect(finding?.detail).toContain("`source/path` -> `document.md#Heading`");
  expect(finding?.blocking).toBe(true);
});
it("a broken reference fails only the delivery that wrote it or moved its target; elsewhere it is a note, and touched code asks for a recheck", () => {
  const p = project(files());
  p.drop("src/delivery/integrate.ts");
  p.put("docs/ui.md", "# Interface\n");
  p.put(
    ".cadence/project.md",
    TABLE.replace("`docs/ui.md`", "`docs/ui.md#Colours`"),
  );
  // Somebody else's delivery: nothing here was written or moved by it.
  const idle = lintKnowledge(p.root, ["README.md"]);
  expect(idle.findings.map((f) => [f.kind, f.blocking])).toEqual([
    ["dead-route", false],
    ["dead-anchor", false],
  ]);
  // This delivery removed the anchored file: its own breakage.
  const mover = lintKnowledge(p.root, ["src/delivery/integrate.ts"]);
  expect(mover.findings.find((f) => f.kind === "dead-anchor")).toMatchObject({
    blocking: true,
    detail: expect.stringContaining("src/delivery/integrate.ts"),
  });
  // This delivery edited the table: its routes must resolve.
  expect(
    lintKnowledge(p.root, [".cadence/project.md"]).findings.find(
      (f) => f.kind === "dead-route",
    ),
  ).toMatchObject({ blocking: true });
  // Code an entry is about changed: the entry is to be checked again.
  const touched = lintKnowledge(p.root, ["src/delivery/schedule.ts"]);
  expect(touched.revalidate.map((e) => e.title)).toEqual([
    "Assignments that run together never share a write path",
    "A lone assignment runs in the candidate",
  ]);
  // A symbol that left the file is a dead anchor even though the file exists.
  p.put("src/delivery/schedule.ts", "export const inCandidate = 2;\n");
  expect(
    lintKnowledge(p.root, ["src/delivery/schedule.ts"]).findings.some(
      (f) => f.kind === "dead-anchor" && f.detail.includes("#contended"),
    ),
  ).toBe(true);
});

it("an entry a delivery writes needs an anchor and a title of its own", () => {
  const p = project(files());
  p.put(
    ".cadence/knowledge/notes.md",
    "# Notes\n\n### Same\nAnchors: `docs/ui.md`\n\n### Same\nAnchors: `docs/ui.md`\n\n### Bare\nNo evidence named.\n",
  );
  const kinds = (changed: string[]) =>
    lintKnowledge(p.root, changed)
      .findings.filter((f) => f.path.endsWith("notes.md"))
      .map((f) => [f.kind, f.blocking]);
  expect(kinds([".cadence/knowledge/notes.md"])).toEqual([
    ["duplicate", true],
    ["unanchored", true],
  ]);
  expect(kinds([])).toEqual([
    ["duplicate", false],
    ["unanchored", false],
  ]);
});

it("a worker receives the route table, then what the agreement names, then what the table routes its write paths to; discovery only fills the rest", () => {
  const p = project({
    ...files(),
    "AGENTS.md": "# Rules\n\nAlways run the checks.\n",
    "docs/guide.md": `# Guide\n\n## Setup\n\n${"setup detail. ".repeat(40)}\n\n## Limits\n\nThe limit is 16.\n`,
  });
  const context = projectKnowledge(
    p.root,
    "change the scheduler",
    ["src/delivery/schedule.ts"],
    [],
    12 * 1024,
    {
      reads: [
        {
          path: "docs/guide.md",
          section: "Limits",
          reason: "Bounds that apply",
        },
        {
          research: "0f8b1a52-7a3c-4f0e-9d51-2f6c1e7a9b10",
          reason: "resolved elsewhere",
        },
      ],
      extra: [
        {
          label: "investigation 0f8b1a52",
          reason: "Recorded investigation: where scheduling happens",
          body: "Scheduling is in src/delivery/schedule.ts.",
        },
      ],
    },
  );
  expect(context.sources.map((s) => s.path).slice(0, 4)).toEqual([
    ".cadence/project.md",
    "docs/guide.md#Limits",
    "investigation 0f8b1a52",
    ".cadence/knowledge/delivery.md#Scheduling",
  ]);
  expect(context.text).toContain("The limit is 16.");
  // Only the section that was named, not the rest of the document.
  expect(context.text).not.toContain("setup detail.");
  expect(context.text).toContain("Named by the agreement: Bounds that apply");
  expect(context.text).toContain(
    "Routed for src/delivery, test/delivery: how assignments are scheduled",
  );
  expect(context.text).not.toContain("Picks keep one parent");
  expect(context.sources.map((s) => s.path)).toContain("AGENTS.md");
  // A named document that is missing is said to be missing.
  const missing = projectKnowledge(p.root, "x", [], [], 12 * 1024, {
    reads: [{ path: "docs/absent.md", reason: "r" }],
  });
  expect(missing.omitted).toContain(
    "docs/absent.md: absent, unsafe or unreadable",
  );
});

it("a long document contributes the sections about the reader's terms, and a Chinese goal still matches Chinese documents", () => {
  const p = project({
    "AGENTS.md": `# 规则\n\n## 构建\n\n${"构建相关的说明。".repeat(400)}\n\n## 调度器\n\n并行任务的调度规则：同时运行的任务不能写同一个路径。\n\n## 发布\n\n${"发布相关的说明。".repeat(400)}\n`,
  });
  const context = projectKnowledge(
    p.root,
    "请修改并行调度器的排队策略",
    ["src/x.ts"],
    [],
    12 * 1024,
  );
  const agents = context.sources.find((s) => s.path === "AGENTS.md");
  expect(agents?.truncated).toBe(true);
  expect(agents?.excerpt).toContain("同时运行的任务不能写同一个路径");
  expect(Buffer.byteLength(agents?.excerpt ?? "")).toBeLessThanOrEqual(4096);
});

it("named sources that do not fit keep their reason as a pointer", () => {
  const p = project({
    ...files(),
    "docs/big.md": `# Big\n\n${"detail ".repeat(3000)}\n`,
  });
  const context = projectKnowledge(p.root, "x", [], [], 2048, {
    reads: [
      { path: "docs/ui.md", reason: "Small and first" },
      { path: "docs/big.md", reason: "Too large for what is left" },
    ],
  });
  expect(context.sources.map((s) => s.path)).toContain("docs/ui.md");
  expect(Buffer.byteLength(context.text)).toBeLessThanOrEqual(2048);
  expect(context.text).toMatch(
    /load\s+on\s+demand|load relevant files on demand/u,
  );
});
it("lint names what the route table leads to, and a reader reports which of it its write paths were routed to", () => {
  const p = project({
    [KNOWLEDGE_STORE.index]:
      "# Project knowledge\n\n## Routes\n\n- `src/a` -> `docs/a.md#Rules` — a\n- `src/b` -> `docs/b.md` — b\n",
    "docs/a.md": "# A\n\n## Rules\n\nKeep a.\n",
    "docs/b.md": "# B\n\nKeep b.\n",
    "src/a/x.ts": "export const x = 1;\n",
  });
  expect(lintKnowledge(p.root, []).routes).toEqual([
    "docs/a.md#Rules",
    "docs/b.md",
  ]);
  expect(
    projectKnowledge(p.root, "change x", ["src/a/x.ts"], []).routed,
  ).toEqual(["docs/a.md#Rules"]);
  expect(projectKnowledge(p.root, "change x", ["lib/y.ts"], []).routed).toEqual(
    [],
  );
});

it("strips trailing slashes in route patterns and recursively lints nested knowledge topics", () => {
  const p = project({
    [KNOWLEDGE_STORE.index]:
      "# Project knowledge\n\n## Routes\n\n- `src/service/`, `agents/` -> `.cadence/knowledge/sub/nested.md` — service rules\n",
    ".cadence/knowledge/sub/nested.md":
      "# Nested\n\n### Rule\nAnchors: `src/service/missing.ts`\nKeep nested topics checked.\n",
    "src/service/owner.ts": "export const ok = true;\n",
  });
  const store = readKnowledgeStore(p.root);
  expect(store.index?.routes[0]?.patterns).toEqual(["src/service", "agents"]);
  expect(
    matchKnowledgeRoutes(store.index?.routes ?? [], ["src/service/owner.ts"]),
  ).toHaveLength(1);
  expect(store.topics.map((t) => t.path)).toEqual([
    ".cadence/knowledge/sub/nested.md",
  ]);
  const lint = lintKnowledge(p.root, [".cadence/knowledge/sub/nested.md"]);
  expect(
    lint.findings.some(
      (f) =>
        f.kind === "dead-anchor" &&
        f.blocking &&
        f.path === ".cadence/knowledge/sub/nested.md",
    ),
  ).toBe(true);
});

it("matchKnowledgeRoutes orders exact file matches ahead of deeper prefixes and broad reverse overlaps", () => {
  const routes = knowledgeRoutes(`# Project knowledge

## Routes

- \`src/service/\` -> \`.cadence/knowledge/broad-service.md\` — broad service overview
- \`src/service/workflows/\` -> \`.cadence/knowledge/workflows.md\` — workflows subtree
- \`src/service/workflows/lander.ts\` -> \`.cadence/knowledge/lander.md\` — exact lander file
- \`test/web/workspace.test.tsx\` -> \`.cadence/knowledge/web.md\` — unrelated narrow test
`).routes;
  expect(
    matchKnowledgeRoutes(routes, [
      "src/service/workflows/lander.ts",
      "test",
    ]).map((r) => r.target),
  ).toEqual([
    ".cadence/knowledge/lander.md",
    ".cadence/knowledge/workflows.md",
    ".cadence/knowledge/broad-service.md",
    ".cadence/knowledge/web.md",
  ]);
});

it("saturates totalBytes at Number.MAX_SAFE_INTEGER when a store file exceeds one read", () => {
  const p = project({
    ...files(),
    ".cadence/knowledge/huge.md": `# Huge\n\n${"x".repeat(70 * 1024)}\n`,
  });
  const store = readKnowledgeStore(p.root);
  expect(store.totalBytes).toBe(Number.MAX_SAFE_INTEGER);
  const lint = lintKnowledge(p.root, []);
  const storeOver = lint.findings.find(
    (f) => f.kind === "over-budget" && f.detail.includes("the store is"),
  );
  expect(storeOver?.detail).toContain("more than one read");
});
