/** The managed project knowledge store: one route table and topic cards under a
 * fixed budget. This module reads, measures and lints; it never writes. The
 * store is a bounded cache of what cannot be cheaply re-derived from the code:
 * new knowledge has to displace or compress old knowledge, and a delivery
 * whose store is over budget does not pass. */
import { lstatSync, opendirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { workflowBoundary, workflowCovers } from "./contracts/workflow.ts";
import {
  KNOWLEDGE_LIMITS,
  readKnowledgeFile,
  readSourceKnowledgeFile,
  sectionScanLimit,
} from "./project-knowledge.ts";
import { safeWorkflowDirectory, safeWorkflowFile } from "./workflow-git.ts";

export const KNOWLEDGE_STORE = {
  /** Routes code areas to the documents and sections that own them. Every
   * worker and the coordinator receive it whole. */
  index: ".cadence/project.md",
  topics: ".cadence/knowledge",
  indexBytes: 4 * 1024,
  topicBytes: 8 * 1024,
  entryBytes: 1024,
  totalBytes: 200 * 1024,
  topicFiles: 64,
  /** Curated deliveries without any worker being routed to a route's target
   * before the curator is told it is a candidate for removal. */
  idleDeliveries: 8,
} as const;
/** Paths a delivery may always maintain: the store itself. */
export const KNOWLEDGE_SCOPE: readonly string[] = [
  KNOWLEDGE_STORE.index,
  KNOWLEDGE_STORE.topics,
];

export interface KnowledgeRoute {
  /** Code paths this route is for; a path covers itself and what is under it. */
  patterns: string[];
  /** The document to read first, and one of its headings when named. */
  target: string;
  section: string | null;
  summary: string;
}
export interface KnowledgeAnchor {
  path: string;
  /** Text that must occur in the file: a symbol or a test name. */
  symbol: string | null;
}
export interface KnowledgeEntry {
  topic: string;
  section: string | null;
  title: string;
  bytes: number;
  anchors: KnowledgeAnchor[];
}
export interface KnowledgeTopic {
  path: string;
  bytes: number;
  entries: KnowledgeEntry[];
}
export interface KnowledgeStore {
  index: { bytes: number; routes: KnowledgeRoute[]; unparsed: string[] } | null;
  topics: KnowledgeTopic[];
  totalBytes: number;
  /** More topic files exist than one observation reads. */
  limited: boolean;
}
export interface KnowledgeFinding {
  kind:
    | "over-budget"
    | "dead-route"
    | "unverified-route"
    | "dead-anchor"
    | "unanchored"
    | "duplicate"
    | "unparsed-route";
  path: string;
  detail: string;
  /** Whether this blocks delivery or is advisory for the curator. */
  blocking: boolean;
}

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const quoted = (text: string) =>
  [...text.matchAll(/`([^`]+)`/gu)].map((match) => match[1].trim());
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/gu, "");
const fenced = (line: string) => /^\s*(?:```|~~~)/u.test(line);

/** Index only requested first matches. At most six nested sections are open;
 * the next heading of equal or higher rank closes each one. */
function sectionRanges(
  body: string,
  headings: Iterable<string>,
  partial: boolean,
) {
  const wanted = new Set<string>();
  for (const heading of headings) wanted.add(slug(heading));
  type Range = { start: number; end: number; level: number };
  const found = new Map<string, Range>();
  const open: Range[] = [];
  let code = false;
  for (let start = 0; start < body.length; ) {
    const newline = body.indexOf("\n", start);
    // A scan ending in "## Setup" might actually have cut off "## Setup tips".
    if (newline < 0 && partial) break;
    const end = newline < 0 ? body.length : newline;
    const line = body.slice(start, end);
    if (fenced(line)) code = !code;
    const match = !code && HEADING.exec(line);
    if (match) {
      const level = match[1].length;
      while (open.length && open[open.length - 1].level >= level)
        open.pop()!.end = start;
      if (!wanted.size && !open.length) break;
      const key = slug(match[2]);
      if (wanted.delete(key)) {
        const range = { start, end: body.length, level };
        found.set(key, range);
        open.push(range);
      }
    }
    start = end + 1;
  }
  return found;
}
/** One section of a Markdown body: from the heading named `heading` (by its
 * text or its slug) to the next heading of the same or a higher level. */
export function knowledgeSection(body: string, heading: string): string | null {
  const range = sectionRanges(body, [heading], false).get(slug(heading));
  return range ? body.slice(range.start, range.end).trimEnd() : null;
}

/** One safe scan per document per observation. Lint only needs presence;
 * readers keep bounded excerpts, not a cache of multi-megabyte documents. */
export function resolveKnowledgeSections<T>(
  root: string,
  targets: readonly Pick<KnowledgeRoute, "target" | "section">[],
  select: (text: string, truncated: boolean) => T,
) {
  const documents = new Map<string, Set<string>>();
  for (const { target, section } of targets) {
    if (section === null) continue;
    const headings = documents.get(target);
    if (headings) headings.add(section);
    else documents.set(target, new Set([section]));
  }
  const results = new Map<string, T | "unverified">();
  for (const [target, headings] of documents) {
    const file = readKnowledgeFile(root, target, "section-scan");
    if (!file) continue;
    const ranges = sectionRanges(file.body, headings, file.truncated);
    const truncated =
      file.truncated ||
      file.body.length > KNOWLEDGE_LIMITS.fileBytes ||
      Buffer.byteLength(file.body) > KNOWLEDGE_LIMITS.fileBytes;
    for (const section of headings) {
      const label = routeLabel({ target, section });
      const range = ranges.get(slug(section));
      if (range)
        results.set(
          label,
          select(file.body.slice(range.start, range.end), truncated),
        );
      else if (file.truncated) results.set(label, "unverified");
    }
  }
  return results;
}
/** Route lines of the table's `## Routes` section:
 * ``- `src/area`, `test/area` -> `docs/topic.md#Heading` — what it settles``. */
export function knowledgeRoutes(body: string): {
  routes: KnowledgeRoute[];
  unparsed: string[];
} {
  const section = knowledgeSection(body, "Routes");
  const routes: KnowledgeRoute[] = [],
    unparsed: string[] = [];
  let code = false;
  for (const line of (section ?? "").split("\n").slice(1)) {
    if (fenced(line)) {
      code = !code;
      continue;
    }
    if (code) continue;
    if (!/^\s*[-*]\s+/u.test(line)) continue;
    const arrow =
      /^\s*[-*]\s+(.+?)\s*(?:->|→)\s*`([^`#\s]+)(?:#([^`]+))?`\s*(?:(?:—|–|:|-)\s*(.*))?$/u.exec(
        line,
      );
    const patterns = (arrow ? quoted(arrow[1]) : [])
      .map((p) =>
        p
          .replace(/^\.\//u, "")
          .replace(/\/\*{1,2}$/u, "")
          .replace(/\/+$/u, ""),
      )
      .filter(Boolean);
    if (!arrow || !patterns.length) {
      unparsed.push(line.trim().slice(0, 160));
      continue;
    }
    routes.push({
      patterns,
      target: posix.normalize(arrow[2]).replace(/\/+$/u, ""),
      section: arrow[3]?.trim() || null,
      summary: (arrow[4] ?? "").trim(),
    });
  }
  return { routes, unparsed };
}
/** Routes whose code area an assignment's write paths touch, ordered by match
 * specificity (exact file match > deeper ancestor prefix > broad reverse
 * overlap), breaking ties by table order so specific topic cards are never
 * crowded out by broad parent-directory routes. */
export function matchKnowledgeRoutes(
  routes: readonly KnowledgeRoute[],
  writes: readonly string[],
): KnowledgeRoute[] {
  const rank = (route: KnowledgeRoute): [number, number] | null => {
    let bestTier = -1;
    let bestDepth = -1;
    for (const pattern of route.patterns) {
      const depthOfPattern = pattern.split("/").length;
      for (const path of writes) {
        let tier = -1;
        let depth = 0;
        if (pattern === path) {
          tier = 2;
          depth = depthOfPattern;
        } else if (path.startsWith(`${pattern}/`)) {
          tier = 1;
          depth = depthOfPattern;
        } else if (pattern.startsWith(`${path}/`)) {
          tier = 0;
          depth = path.split("/").length;
        }
        if (tier > bestTier || (tier === bestTier && depth > bestDepth)) {
          bestTier = tier;
          bestDepth = depth;
        }
      }
    }
    return bestTier >= 0 ? [bestTier, bestDepth] : null;
  };
  return routes
    .map((route, index) => ({ route, index, match: rank(route) }))
    .filter(
      (
        entry,
      ): entry is {
        route: KnowledgeRoute;
        index: number;
        match: [number, number];
      } => entry.match !== null,
    )
    .sort(
      (a, b) =>
        b.match[0] - a.match[0] || b.match[1] - a.match[1] || a.index - b.index,
    )
    .map((entry) => entry.route);
}
/** A topic's entries: each `###` heading with its lines, and the anchors its
 * `Anchors:` line names (`` `path` `` or `` `path#symbol` ``). */
export function knowledgeEntries(
  topic: string,
  body: string,
): KnowledgeEntry[] {
  const lines = body.split("\n");
  const entries: KnowledgeEntry[] = [];
  let section: string | null = null,
    current: { title: string; start: number } | undefined,
    code = false;
  const close = (end: number) => {
    if (!current) return;
    const entryLines = lines.slice(current.start, end);
    const text = entryLines.join("\n");
    const anchorLines: string[] = [];
    let inFence = false;
    for (const line of entryLines) {
      if (fenced(line)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && /^\s*Anchors?\s*:/iu.test(line)) anchorLines.push(line);
    }
    const anchors = anchorLines
      .flatMap(quoted)
      .map((value): KnowledgeAnchor => {
        const at = value.indexOf("#");
        const rawPath = at < 0 ? value : value.slice(0, at);
        const normalized = posix.normalize(rawPath).replace(/\/+$/u, "");
        return at < 0
          ? { path: normalized, symbol: null }
          : {
              path: normalized,
              symbol: value.slice(at + 1).trim() || null,
            };
      });
    entries.push({
      topic,
      section,
      title: current.title,
      bytes: Buffer.byteLength(text),
      anchors,
    });
    current = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    if (fenced(lines[i])) code = !code;
    if (code) continue;
    const match = HEADING.exec(lines[i]);
    if (!match) continue;
    if (match[1].length <= 3) close(i);
    if (match[1].length === 2) section = match[2];
    if (match[1].length === 3) current = { title: match[2], start: i };
  }
  close(lines.length);
  return entries;
}
/** A fresh observation of the store. Unreadable or unsafe files are absent. */
export function readKnowledgeStore(root: string): KnowledgeStore {
  const table = readKnowledgeFile(root, KNOWLEDGE_STORE.index);
  const topics: KnowledgeTopic[] = [];
  let limited = false;
  let names: string[] = [];
  const walk = (relPrefix: string, depth: number): void => {
    if (depth > 8 || limited) return;
    let directory: string;
    try {
      directory = safeWorkflowDirectory(
        root,
        relPrefix
          ? `${KNOWLEDGE_STORE.topics}/${relPrefix}`
          : KNOWLEDGE_STORE.topics,
      );
    } catch {
      return;
    }
    const entries: { name: string; file: boolean; dir: boolean }[] = [];
    const dir = opendirSync(directory);
    try {
      for (let e = dir.readSync(); e; e = dir.readSync()) {
        if (e.isSymbolicLink()) continue;
        if (e.isFile() && /\.md$/iu.test(e.name))
          entries.push({ name: e.name, file: true, dir: false });
        else if (e.isDirectory())
          entries.push({ name: e.name, file: false, dir: true });
      }
    } finally {
      dir.closeSync();
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.file) {
        if (names.length >= KNOWLEDGE_STORE.topicFiles) {
          limited = true;
          return;
        }
        names.push(rel);
      } else if (entry.dir) {
        walk(rel, depth + 1);
        if (limited) return;
      }
    }
  };
  try {
    walk("", 0);
  } catch {
    names = [];
  }
  for (const name of names.sort()) {
    const path = `${KNOWLEDGE_STORE.topics}/${name}`;
    const file = readKnowledgeFile(root, path);
    if (!file) continue;
    topics.push({
      path,
      // A file longer than one read is measured by what was read: already over.
      bytes: file.truncated
        ? Number.MAX_SAFE_INTEGER
        : Buffer.byteLength(file.body),
      entries: knowledgeEntries(path, file.body),
    });
  }
  const index = table
    ? {
        bytes: table.truncated
          ? Number.MAX_SAFE_INTEGER
          : Buffer.byteLength(table.body),
        ...knowledgeRoutes(table.body),
      }
    : null;
  const addBytes = (a: number, b: number) =>
    a >= Number.MAX_SAFE_INTEGER || b >= Number.MAX_SAFE_INTEGER
      ? Number.MAX_SAFE_INTEGER
      : Math.min(Number.MAX_SAFE_INTEGER, a + b);
  return {
    index,
    topics,
    limited,
    totalBytes: topics.reduce(
      (sum, topic) => addBytes(sum, topic.bytes),
      index?.bytes ?? 0,
    ),
  };
}
function fileHas(root: string, path: string, symbol: string | null): boolean {
  const normalized = path.replace(/\/+$/u, "");
  if (!normalized || !workflowBoundary(normalized)) return false;
  if (/\.md$/iu.test(normalized)) {
    const file =
      readKnowledgeFile(root, normalized) ??
      readSourceKnowledgeFile(root, normalized);
    return !!file && (symbol === null || file.body.includes(symbol));
  }
  try {
    const stat = lstatSync(safeWorkflowFile(root, normalized));
    if (!stat.isFile()) return false;
    if (symbol === null) return true;
    if (stat.size > 4 * 1024 * 1024) return false;
    return readSource(root, normalized).includes(symbol);
  } catch {
    if (symbol !== null) return false;
    try {
      safeWorkflowDirectory(root, normalized);
      return true;
    } catch {
      return false;
    }
  }
}
function readSource(root: string, path: string): string {
  return readFileSync(safeWorkflowFile(root, path), "utf8");
}
const size = (bytes: number) =>
  bytes >= Number.MAX_SAFE_INTEGER ? "more than one read" : `${bytes} bytes`;

/** What a route leads to, as readers and the usage record name it. */
export const routeLabel = (
  route: Pick<KnowledgeRoute, "target" | "section">,
) => (route.section ? `${route.target}#${route.section}` : route.target);
export interface KnowledgeLint {
  findings: KnowledgeFinding[];
  /** What the route table leads to, by label. */
  routes: string[];
  /** Entries about code this delivery changed: the curator checks them again. */
  revalidate: KnowledgeEntry[];
  usage: {
    indexBytes: number;
    totalBytes: number;
    topics: { path: string; bytes: number; entries: number }[];
  };
}
/** Deterministic checks of the store against the tree at `root`. `changed` is
 * what this delivery changed: a budget violation always fails it; a broken
 * reference fails it only where this delivery wrote the entry or moved its
 * target, and is otherwise a note for the curator. */
export function lintKnowledge(
  root: string,
  changed: readonly string[],
): KnowledgeLint {
  const store = readKnowledgeStore(root);
  const touched = (path: string) =>
    workflowCovers(changed, path) ||
    changed.some((item) => workflowCovers([path], item));
  const findings: KnowledgeFinding[] = [];
  const over = (path: string, detail: string) =>
    findings.push({ kind: "over-budget", path, detail, blocking: true });
  if (store.index && store.index.bytes > KNOWLEDGE_STORE.indexBytes)
    over(
      KNOWLEDGE_STORE.index,
      `the route table is ${size(store.index.bytes)}; its budget is ${KNOWLEDGE_STORE.indexBytes}`,
    );
  if (store.limited)
    over(
      KNOWLEDGE_STORE.topics,
      `more than ${KNOWLEDGE_STORE.topicFiles} topic files`,
    );
  if (store.totalBytes > KNOWLEDGE_STORE.totalBytes)
    over(
      KNOWLEDGE_STORE.topics,
      `the store is ${size(store.totalBytes)}; its budget is ${KNOWLEDGE_STORE.totalBytes}`,
    );
  for (const line of store.index?.unparsed ?? [])
    findings.push({
      kind: "unparsed-route",
      path: KNOWLEDGE_STORE.index,
      detail:
        "Unparsed route. Use backticks around paths, e.g. - `source/path` -> `document.md#Heading` — summary. Received: " +
        line,
      blocking: touched(KNOWLEDGE_STORE.index),
    });
  const routes = store.index?.routes ?? [];
  const sections = resolveKnowledgeSections(root, routes, () => true);
  for (const route of routes) {
    const label = routeLabel(route);
    const resolved =
      route.section === null
        ? !!readKnowledgeFile(root, route.target)
        : sections.get(label);
    if (resolved === true) continue;
    const unverified = resolved === "unverified";
    findings.push({
      kind: unverified ? "unverified-route" : "dead-route",
      path: KNOWLEDGE_STORE.index,
      detail: unverified
        ? `${label}: ${sectionScanLimit}`
        : `${label} does not resolve`,
      blocking: touched(KNOWLEDGE_STORE.index) || touched(route.target),
    });
  }
  const revalidate: KnowledgeEntry[] = [];
  for (const topic of store.topics) {
    const mine = touched(topic.path);
    if (topic.bytes > KNOWLEDGE_STORE.topicBytes)
      over(
        topic.path,
        `the topic is ${size(topic.bytes)}; its budget is ${KNOWLEDGE_STORE.topicBytes}`,
      );
    const seen = new Set<string>();
    for (const entry of topic.entries) {
      if (entry.bytes > KNOWLEDGE_STORE.entryBytes)
        over(
          topic.path,
          `entry "${entry.title}" is ${entry.bytes} bytes; an entry's budget is ${KNOWLEDGE_STORE.entryBytes}`,
        );
      const key = slug(entry.title);
      if (seen.has(key))
        findings.push({
          kind: "duplicate",
          path: topic.path,
          detail: `entry "${entry.title}" appears more than once`,
          blocking: mine,
        });
      seen.add(key);
      if (!entry.anchors.length)
        findings.push({
          kind: "unanchored",
          path: topic.path,
          detail: `entry "${entry.title}" names no anchor`,
          blocking: mine,
        });
      for (const anchor of entry.anchors) {
        const moved = touched(anchor.path);
        if (!fileHas(root, anchor.path, anchor.symbol))
          findings.push({
            kind: "dead-anchor",
            path: topic.path,
            detail: `entry "${entry.title}": ${anchor.path}${anchor.symbol ? `#${anchor.symbol}` : ""} does not resolve`,
            blocking: mine || moved,
          });
      }
      if (entry.anchors.some((anchor) => touched(anchor.path)))
        revalidate.push(entry);
    }
  }
  return {
    findings,
    routes: [...new Set(routes.map(routeLabel))],
    revalidate,
    usage: {
      indexBytes: store.index?.bytes ?? 0,
      totalBytes: store.totalBytes,
      topics: store.topics.map((topic) => ({
        path: topic.path,
        bytes: topic.bytes,
        entries: topic.entries.length,
      })),
    },
  };
}
