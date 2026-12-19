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
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type { PluggableList } from "unified";
import "katex/dist/katex.min.css";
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
  parseProjectRelativeFileHref,
  resolveDocumentRelativeFileHref,
  resolvePreviewTarget,
  useFilePreviewLink,
} from "../workspace/file-preview-context";
import { CopyButton } from "./CopyButton";
import { findAnchorTarget } from "./markdown-anchors";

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
      remarkPlugins={remarkPlugins}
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
function MdLink({ href, children, ...props }: JSX.IntrinsicElements["a"]) {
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
  if (projectLinks && href && previewLink) {
    const parsed =
      hostFilePath !== undefined
        ? resolveDocumentRelativeFileHref(href, hostFilePath)
        : parseProjectRelativeFileHref(href);
    const anchor =
      parsed && "anchor" in parsed && typeof parsed.anchor === "string"
        ? parsed.anchor
        : undefined;
    const resolved =
      parsed && resolvePreviewTarget(parsed.path, previewLink.baseCwd, turnCwd);
    if (parsed && resolved) {
      const displayTarget =
        parsed.line !== undefined
          ? `${parsed.path}:${parsed.line}`
          : anchor
            ? `${parsed.path}#${anchor}`
            : parsed.path;
      return (
        <button
          type="button"
          className="md-file-link"
          title={`${displayTarget} · ${t("Open current file on disk (not a historical snapshot)")}`}
          onClick={() =>
            previewLink.open(parsed.path, turnCwd, parsed.line, anchor)
          }
        >
          {children}
        </button>
      );
    }
  }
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
  const { t, locale } = useT();
  const [expanded, setExpanded] = useState(true);
  const [wrap, setWrap] = useState(false);
  let offset = 0;
  const lines = splitCodeLines(inner).map((nodes) => {
    const key = `code-offset:${offset}`;
    offset += codeText(nodes).length + 1;
    return { key, nodes };
  });
  const multi = lines.length > 1;
  const numWidth = multi ? `${String(lines.length).length + 1}ch` : undefined;
  const preClassName = [props.className, wrap ? "is-wrapped" : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className="codeblock">
      <div data-field-chrome="" className="code-caption">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          {language || (locale === "zh" ? "代码" : "Code")}
        </button>
        <CopyButton text={codeText(children)} className="output-copy" />
        <button
          type="button"
          className="ghost code-caption-btn"
          aria-pressed={wrap}
          onClick={() => setWrap((v) => !v)}
        >
          {t(wrap ? "No wrap" : "Wrap")}
        </button>
      </div>
      <pre
        {...props}
        className={preClassName || undefined}
        hidden={!expanded}
        ref={
          expanded
            ? undefined
            : (pre) => {
                if (!pre) return;
                folded.set(pre, () => setExpanded(true));
                return () => {
                  folded.delete(pre);
                };
              }
        }
      >
        {lines.map(({ nodes, key }, i) => (
          <div className="code-line" key={key}>
            {multi && (
              <span
                data-field-chrome=""
                className="code-num"
                style={numWidth ? { width: numWidth } : undefined}
              >
                {i + 1}
              </span>
            )}
            <code className="code-line-body hljs">{nodes}</code>
          </div>
        ))}
      </pre>
      {expanded && lines.length > 20 && (
        <div data-field-chrome="" className="code-fold-footer">
          <button
            type="button"
            className="ghost code-caption-btn"
            onClick={() => setExpanded(false)}
          >
            {t("Collapse code")}
          </button>
        </div>
      )}
    </div>
  );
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
