/* Adapted from pi-web-ui web/src/components/Markdown.tsx (e8bab487af208bc9a1ab60a821652323f598127f).
 * Copyright (c) 2026 xing-shuyin. MIT; see licenses/pi-web-ui-MIT.txt.
 * Cadence removes plugin fences, file-path access and automatic external resources. */
import {
  createContext,
  type JSX,
  memo,
  type ReactNode,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { FiFileText, FiHash } from "react-icons/fi";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type { PluggableList } from "unified";
import { useT } from "../../i18n/locale";
import "./reading.css";
import {
  getHighlighterRevision,
  rehypeCodeHighlight,
  subscribeHighlighter,
} from "../../rich/code-highlight";
import { splitCodeLines } from "../../rich/code-lines";
import {
  getKatexRevision,
  rehypeMathKatex,
  subscribeKatex,
} from "../../rich/math-katex";
import remarkBackslashMath from "../../rich/remark-backslash-math";
import {
  parseAutoLinkedFileReference,
  parseProjectRelativeFileHref,
  resolveDocumentRelativeFileHref,
  resolvePreviewTarget,
  useFilePreviewLink,
} from "../workspace/file-preview-context";
import { CopyButton } from "./CopyButton";
import { findAnchorTarget } from "./markdown-anchors";
import { ReadingButton } from "./ReadingButton";
import { remarkFileReferences } from "./remark-file-references";

const MarkdownLinkContext = createContext<{
  projectLinks: boolean;
  turnCwd?: string;
  hostFilePath?: string;
}>({ projectLinks: false });

const MARKDOWN_COMPONENTS = {
  pre: PlainCodeBlock,
  a: MdLink,
  img: ({ alt }: { alt?: string }) => (
    <span className="omission">
      <span data-field-chrome="">[Image omitted: </span>
      {alt || <span data-field-chrome="">external/media content</span>}
      <span data-field-chrome="">]</span>
    </span>
  ),
};

const remarkPlugins = [remarkGfm, remarkMath, remarkBackslashMath];
const projectPlugins = [...remarkPlugins, remarkFileReferences];
const rehypePlugins: PluggableList = [
  [
    rehypeMathKatex,
    {
      strict: false,
      throwOnError: false,
      errorColor: "var(--err-text)",
      trust: false,
      maxExpand: 1000,
    },
  ],
  rehypeCodeHighlight,
];
/** Raw HTML stays skipped and untrusted embeds are disallowed; no remote resource loading. */
export function safeLink(href: string): string | undefined {
  if (href.startsWith("#") && ![...href].some((c) => c.charCodeAt(0) <= 32))
    return href;
  try {
    const url = new URL(href);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.searchParams.has("token")
    )
      return undefined;
    return href;
  } catch {
    return undefined;
  }
}
export function MarkdownBody({
  text,
  projectLinks = false,
  turnCwd,
  hostFilePath,
}: {
  text: string;
  /** Opt-in: resolve strictly project-relative file links (with optional line)
   * into the central read-only FilePreview via `useFilePreviewLink()`. */
  projectLinks?: boolean;
  turnCwd?: string;
  /** Project-relative path of the rendered Markdown document itself (e.g.
   * `docs/guide.md`), enabling project-bounded `..` and `#section` links. */
  hostFilePath?: string;
}) {
  useSyncExternalStore(
    subscribeHighlighter,
    getHighlighterRevision,
    getHighlighterRevision,
  );
  useSyncExternalStore(subscribeKatex, getKatexRevision, getKatexRevision);
  const linkCtx = useMemo(
    () => ({ projectLinks, turnCwd, hostFilePath }),
    [projectLinks, turnCwd, hostFilePath],
  );
  const body = (
    <ReactMarkdown
      remarkPlugins={
        projectLinks && !hostFilePath ? projectPlugins : remarkPlugins
      }
      remarkRehypeOptions={{
        footnoteLabelProperties: {
          className: ["sr-only"],
          dataFieldChrome: "",
        },
      }}
      rehypePlugins={rehypePlugins}
      skipHtml
      disallowedElements={[
        "iframe",
        "object",
        "embed",
        "script",
        "style",
        "video",
        "audio",
        "source",
        "form",
        "input",
      ]}
      components={MARKDOWN_COMPONENTS}
    >
      {text}
    </ReactMarkdown>
  );
  return projectLinks ? (
    <MarkdownLinkContext.Provider value={linkCtx}>
      {body}
    </MarkdownLinkContext.Provider>
  ) : (
    body
  );
}
export const Markdown = memo(function Markdown(props: {
  text: string;
  projectLinks?: boolean;
  turnCwd?: string;
  hostFilePath?: string;
}) {
  return (
    <div className="md">
      <MarkdownBody {...props} />
    </div>
  );
});
function MdLink({
  href,
  children,
  "data-file-reference": reference,
  ...props
}: JSX.IntrinsicElements["a"] & { "data-file-reference"?: string }) {
  const { t } = useT();
  const { projectLinks, turnCwd, hostFilePath } =
    useContext(MarkdownLinkContext);
  const previewLink = useFilePreviewLink();
  const target = href && safeLink(href);
  if (target) {
    const isHash = target.startsWith("#");
    return (
      <a
        data-field-chrome={
          "data-footnote-ref" in props || "data-footnote-backref" in props
            ? ""
            : undefined
        }
        href={target}
        target={isHash ? undefined : "_blank"}
        rel="noreferrer noopener"
        referrerPolicy="no-referrer"
        onClick={
          isHash
            ? (event) => {
                if (
                  event.defaultPrevented ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                const scope =
                  event.currentTarget.closest<HTMLElement>(
                    ".file-preview-rendered",
                  ) ?? event.currentTarget.closest<HTMLElement>(".md");
                if (!scope) return;
                findAnchorTarget(scope, target)?.scrollIntoView?.({
                  block: "start",
                });
              }
            : undefined
        }
      >
        {children}
      </a>
    );
  }
  const destination = reference ?? href;
  if (projectLinks && destination && previewLink) {
    const parsed =
      hostFilePath !== undefined
        ? resolveDocumentRelativeFileHref(destination, hostFilePath)
        : reference
          ? parseAutoLinkedFileReference(destination)
          : parseProjectRelativeFileHref(destination);
    const anchor =
      parsed && "anchor" in parsed && typeof parsed.anchor === "string"
        ? parsed.anchor
        : undefined;
    const resolved =
      parsed && resolvePreviewTarget(parsed.path, previewLink.baseCwd, turnCwd);
    if (parsed && resolved) {
      const lineLabel =
        parsed.line !== undefined
          ? extractLineLabel(destination, parsed.line)
          : undefined;
      const displayTarget =
        lineLabel !== undefined
          ? `${parsed.path}:${lineLabel}`
          : anchor
            ? `${parsed.path}#${anchor}`
            : parsed.path;
      return (
        <button
          type="button"
          className="md-file-link"
          title={`${displayTarget} · ${t("Open file")}`}
          aria-label={t("Open {path}", { path: displayTarget })}
          onClick={() =>
            previewLink.open(parsed.path, turnCwd, parsed.line, anchor)
          }
        >
          <FiFileText aria-hidden="true" />
          <span className="md-file-name">
            {reference ? parsed.path.split("/").pop() : children}
          </span>
          {parsed.line !== undefined &&
            lineLabel !== undefined &&
            (reference ||
              !labelIncludesLine(
                codeText(children),
                destination,
                lineLabel,
                parsed.line,
              )) && <span className="md-file-line">:{lineLabel}</span>}
        </button>
      );
    }
  }
  if (reference) return children;
  return (
    <span>
      {children}
      <span data-field-chrome=""> [link unavailable]</span>
    </span>
  );
}
// Only mounted, folded disclosures register an opener. Commit the one reveal
// before the history reader measures its Range; no deferred jump can outlive
// a new query, field page, or reader.
const folded = new WeakMap<HTMLPreElement, () => void>();
export function revealCodeMatch(range: Range) {
  const pre = range.startContainer.parentElement?.closest("pre");
  const open = pre && folded.get(pre);
  if (open) flushSync(open);
}
function PlainCodeBlock({
  children,
  node: _node,
  ...props
}: JSX.IntrinsicElements["pre"] & { node?: unknown }) {
  // react-markdown 传进来的是 <pre><code …>…</code></pre> 里的 code 元素；
  // 按逻辑行切分的是它内部的 span/文本 children，而不是 code 元素本身
  // （否则每行会嵌套一个克隆的 <code>，且尾随空行无法被丢弃）。
  const inner =
    children && typeof children === "object" && "props" in children
      ? (children as { props?: { children?: ReactNode } }).props?.children
      : children;
  const language =
    children && typeof children === "object" && "props" in children
      ? String(
          (children.props as { className?: string }).className ?? "",
        ).match(/(?:^|\s)language-([^\s]+)/)?.[1]
      : undefined;
  const { t } = useT();
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [numbered, setNumbered] = useState(true);
  const lines = useMemo(() => splitCodeLines(inner), [inner]);
  const source = useMemo(() => codeText(inner), [inner]);
  const multi = lines.length > 1;
  const long = lines.length > 32;
  const clipped = long && !showAll;
  const title = language || t("Code");
  const numWidth = `${String(lines.length).length + 1}ch`;
  const preClassName = [props.className, wrap ? "is-wrapped" : ""]
    .filter(Boolean)
    .join(" ");
  const actions = (
    <>
      <CopyButton text={source} className="output-copy" />
      {multi && (
        <button
          type="button"
          aria-label={t("Line numbers")}
          title={t("Line numbers")}
          aria-pressed={numbered}
          onClick={() => setNumbered(!numbered)}
        >
          <FiHash aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        className="ghost code-caption-btn"
        aria-pressed={wrap}
        onClick={() => setWrap(!wrap)}
      >
        {t(wrap ? "No wrap" : "Wrap")}
      </button>
    </>
  );
  const rows = lines.map((nodes, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: logical lines retain their positions as the fence streams
    <div className="code-line" key={i}>
      {multi && numbered && (
        <span
          data-field-chrome=""
          className="code-num"
          style={{ width: numWidth }}
        >
          {i + 1}
        </span>
      )}
      <code className="code-line-body hljs">{nodes}</code>
    </div>
  ));
  return (
    <div className="codeblock">
      <div data-field-chrome="" className="code-caption">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          {title}
        </button>
        {actions}
        <ReadingButton title={title}>
          <div className="codeblock">
            <div className="code-caption">{actions}</div>
            <pre className={preClassName || undefined}>{rows}</pre>
          </div>
        </ReadingButton>
      </div>
      <pre
        {...props}
        className={preClassName || undefined}
        hidden={!expanded}
        data-folded={clipped || undefined}
        ref={
          expanded && !clipped
            ? undefined
            : (pre) => {
                if (!pre) return;
                folded.set(pre, () => {
                  setExpanded(true);
                  setShowAll(true);
                });
                return () => {
                  folded.delete(pre);
                };
              }
        }
      >
        {rows}
      </pre>
      {expanded && long && (
        <div data-field-chrome="" className="code-fold-footer">
          <button
            type="button"
            className="ghost code-caption-btn"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            {showAll
              ? t("Collapse code")
              : t("Show all {count} lines", { count: lines.length })}
          </button>
        </div>
      )}
    </div>
  );
}

function extractLineLabel(destination: string, fallbackLine: number): string {
  const trimmed = destination.trim();
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    const hashMatch = /^L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C(\d+))?)?$/i.exec(
      trimmed.slice(hashIdx + 1),
    );
    if (hashMatch) {
      const [, start, startCol, end] = hashMatch;
      if (end) return `${start}-${end}`;
      if (startCol) return `${start}:${startCol}`;
      return start;
    }
  }
  const colonMatch = /:(\d+(?:-\d+|:\d+)?)$/.exec(trimmed);
  if (colonMatch) return colonMatch[1];
  return String(fallbackLine);
}

function labelIncludesLine(
  labelText: string,
  destination: string,
  lineLabel: string,
  line: number,
): boolean {
  const lower = labelText.trim().toLowerCase();
  const lowerLineLabel = lineLabel.toLowerCase();
  const candidates = [
    `:${lowerLineLabel}`,
    `:${line}`,
    `#l${lowerLineLabel}`,
    `#l${line}`,
  ];
  if (lowerLineLabel.includes("-")) {
    candidates.push(`#l${lowerLineLabel.replace("-", "-l")}`);
  }
  const trimmedDest = destination.trim();
  const hashIdx = trimmedDest.indexOf("#");
  if (hashIdx >= 0) {
    const frag = trimmedDest.slice(hashIdx + 1);
    if (/^L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.test(frag)) {
      candidates.push(`#${frag.toLowerCase()}`);
    }
  }
  return candidates.some((suffix) => lower.endsWith(suffix));
}

function codeText(children: unknown): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(codeText).join("");
  if (children && typeof children === "object" && "props" in children) {
    const props = (children as { props?: { children?: unknown } }).props;
    return codeText(props?.children);
  }
  return "";
}
