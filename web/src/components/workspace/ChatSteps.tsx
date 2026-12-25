/* A turn's tool cards and message text, adapted from pi-web-ui ToolCallBlock,
 * HalfRingSpinner and Message. MIT (c) 2026 xing-shuyin. A card keeps its
 * recorded arguments and output, read only once opened; its glyph says what was
 * recorded for that call, never whether the work succeeded. */
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { IconType } from "react-icons";
import {
  FiBookOpen,
  FiCheck,
  FiClipboard,
  FiCompass,
  FiCpu,
  FiEdit2,
  FiEdit3,
  FiExternalLink,
  FiFileText,
  FiFolder,
  FiMinus,
  FiSearch,
  FiSliders,
  FiTerminal,
  FiTool,
  FiX,
} from "react-icons/fi";
import type { ChatStep } from "../../../../src/service/contracts/workbench.ts";
import {
  stepIdentity,
  type TurnSource,
  unsettled,
} from "../../client/conversation-reader";
import { lastSegment } from "../../client/user-files";
import { describeError, type MessageKey, useT } from "../../i18n/locale";
import { hasAnsiEscape, parseAnsiSegments } from "../../rich/ansi";
import { parseFileMutationArgs } from "../../rich/file-diff";
import { CopyButton } from "../rich/CopyButton";
import { Markdown } from "../rich/Markdown";
import { CollapsibleHead } from "../transcript/CollapsibleHead";
import { ChatImages } from "./ChatImages";
import { FileChangeCard } from "./FileChangeCard";
import {
  resolvePreviewTarget,
  useFilePreviewLink,
} from "./file-preview-context";
import { stepActive, useStepDetail } from "./turn-source";
import "./trace-row.css";

/** Turns saved before `omitted` existed carry this line in `notice`. It states
 * the retention rule rather than an outcome of the turn, so it is not shown. */
export const LEGACY_OMITTED_NOTICE =
  "Hidden thinking, signatures and media are not retained.";

export interface IndexedStep {
  step: ChatStep;
  index: number;
  key: string;
}
/** A turn's user messages and, in recorded order, what followed them: message
 * text, thinking blocks and tool calls. An assistant message that only carried
 * tool calls has no text and is not shown. */
export function turnParts(steps: readonly ChatStep[]): {
  user: IndexedStep[];
  replies: IndexedStep[];
} {
  const indexed = steps.map((step, index) => ({
    step,
    index,
    key: stepIdentity(step),
  }));
  return {
    user: indexed.filter(({ step }) => step.role === "user"),
    replies: indexed.filter(
      ({ step }) =>
        step.role === "tool" ||
        step.role === "thinking" ||
        (step.role === "assistant" && step.text.trim() !== ""),
    ),
  };
}

type Tone = "exec" | "read" | "edit" | "search" | "default";
const TOOLS: Readonly<
  Record<
    string,
    readonly [IconType, Tone, import("../../i18n/locale").MessageKey?]
  >
> = {
  cadence_knowledge: [FiBookOpen, "read", "Read project knowledge"],
  cadence_research: [FiSearch, "search", "Research"],
  cadence_design: [FiSliders, "default", "Choose options"],
  cadence_deliver: [FiClipboard, "default", "Start implementation"],
  cadence_plan: [FiClipboard, "default", "Prepare plan"],
  bash: [FiTerminal, "exec"],
  powershell: [FiTerminal, "exec"],
  read: [FiFileText, "read"],
  ls: [FiFolder, "read"],
  write: [FiEdit3, "edit"],
  edit: [FiEdit2, "edit"],
  grep: [FiSearch, "search"],
  find: [FiCompass, "search"],
};
const PLAIN_TOOL: readonly [IconType, Tone] = [FiTool, "default"];
// Tool names are model-chosen: `constructor` or `__proto__` must not reach the prototype.
const toolLook = (name: string) =>
  Object.hasOwn(TOOLS, name) ? TOOLS[name] : PLAIN_TOOL;

/** Explicit call state is separate from immutable content and reply outcome.
 * Old history without it remains neutral unless it records an actual error. */
export type ToolState = "run" | "ok" | "err" | "idle";
export function toolState(turn: TurnSource, index: number): ToolState {
  const step = turn.steps[index];
  if (step?.error || step?.state === "failed") return "err";
  if (step?.state === "completed") return "ok";
  if (step && stepActive(step) && unsettled(turn.header.status)) return "run";
  return "idle";
}
const STATE_LABEL: Readonly<Record<ToolState, MessageKey>> = {
  run: "Tool call in progress",
  ok: "Tool result recorded",
  err: "Tool error recorded",
  idle: "No tool result yet",
};

export function HalfRingSpinner() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      width="1em"
      height="1em"
      className="half-ring-spin"
      aria-hidden="true"
    >
      <path d="M 12 2 A 10 10 0 0 1 12 22" />
    </svg>
  );
}

/** A message's text. A clipped listing reads the whole text once the step can
 * no longer change; until then only its preview exists. */
export function StepText({
  turn,
  index,
  step,
  copy = true,
  render = (text) => <Markdown text={text} />,
}: {
  turn: TurnSource;
  index: number;
  step: ChatStep;
  /** False where the message's action bar already copies this very text. */
  copy?: boolean;
  render?(text: string): ReactNode;
}) {
  const { t } = useT();
  const settled = index < turn.header.stable;
  const full = useStepDetail(turn, index, step, step.clipped && settled);
  const text = full.value?.text ?? step.text;
  return (
    <>
      {step.images?.length ? (
        <ChatImages images={step.images} turn={turn} />
      ) : null}
      {text.trim() !== "" && (
        <div className="msg-text single">
          <div className="msg-text-main">{render(text)}</div>
          {copy && <CopyButton text={text} className="msg-text-copy" />}
        </div>
      )}
      {step.clipped && settled && !full.value && (
        <p className={full.error ? "banner-notice" : "quiet-loading"}>
          {full.error ? (
            describeError(t, full.error)
          ) : (
            <>
              <span className="working-spin" aria-hidden="true" />
              <span className="visually-hidden">
                {t("Reading the rest of this message…")}
              </span>
            </>
          )}
        </p>
      )}
    </>
  );
}

/** A command as typed, or the arguments as recorded when they hold none. */
function toolCommand(args: string): string | undefined {
  try {
    const value: unknown = JSON.parse(args);
    const command =
      value && typeof value === "object" && Object.hasOwn(value, "command")
        ? (value as { command: unknown }).command
        : undefined;
    return typeof command === "string" && command ? command : undefined;
  } catch {
    return undefined;
  }
}
function readableArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

const PREVIEWABLE_FILE_TOOLS = new Set(["read", "edit", "write"]);
export const TOOL_OUTPUT_LINE_LIMIT = 400;

export function formatStepDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60)
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m${rem}s`;
}

function fileExtBadge(target: string): string {
  const base = lastSegment(target);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return "";
  const ext = base.slice(dot + 1).toUpperCase();
  return ext.length <= 5 ? ext : "";
}

function renderThinkingInlineText(text: string): ReactNode {
  if (!text.includes("`")) return text;
  const parts: ReactNode[] = [];
  const regex = /`([^`\n]+)`/g;
  let last = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(<code key={match.index}>{match[1]}</code>);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function ReadBatchItem({
  turn,
  index,
  step,
  forceOpen = false,
  forceOpenTicket = 0,
  searchQuery,
}: {
  turn: TurnSource;
  index: number;
  step: ChatStep;
  forceOpen?: boolean;
  forceOpenTicket?: number;
  searchQuery?: string;
}) {
  const previewLink = useFilePreviewLink();
  const [userExpanded, setUserExpanded] = useState(false);
  const [revealed, setRevealed] = useState(forceOpen || forceOpenTicket > 0);
  useEffect(() => {
    if (forceOpen || forceOpenTicket > 0) setRevealed(true);
  }, [forceOpen, forceOpenTicket]);
  if (userExpanded || revealed) {
    return (
      <ToolStep
        turn={turn}
        index={index}
        step={step}
        forceOpen={forceOpen}
        forceOpenTicket={forceOpenTicket || (userExpanded ? 1 : 0)}
        searchQuery={searchQuery}
      />
    );
  }
  const state = toolState(turn, index);
  const turnCwd = turn.header.execution?.cwd;
  const previewPath =
    previewLink && step.target
      ? resolvePreviewTarget(step.target, previewLink.baseCwd, turnCwd)
      : null;
  const ext = fileExtBadge(step.target);
  const name = lastSegment(step.target) || step.target;
  return (
    <div className={`toolcall ${state}`}>
      <button
        type="button"
        className="read-pill"
        title={step.target}
        onClick={() => {
          if (previewPath && previewLink)
            previewLink.open(step.target, turnCwd);
          else setUserExpanded(true);
        }}
      >
        {ext ? (
          <span className="read-pill-ext" aria-hidden="true">
            {ext}
          </span>
        ) : (
          <FiFileText className="read-pill-icon" aria-hidden="true" />
        )}
        <span className="read-pill-name">{name}</span>
        {step.durationMs !== undefined && (
          <span className="read-pill-dur">
            {formatStepDuration(step.durationMs)}
          </span>
        )}
      </button>
    </div>
  );
}

export function ToolStep({
  turn,
  index,
  step,
  forceOpen = false,
  forceOpenTicket = 0,
  searchQuery,
}: {
  turn: TurnSource;
  index: number;
  step: ChatStep;
  forceOpen?: boolean;
  forceOpenTicket?: number;
  searchQuery?: string;
}) {
  const { t } = useT();
  const previewLink = useFilePreviewLink();
  // Arguments and output are read only once the card is opened.
  const [open, setOpen] = useState(forceOpen || forceOpenTicket > 0);
  const [wrapOutput, setWrapOutput] = useState(false);
  const [tallOutput, setTallOutput] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const scrollCardIntoView = () => {
    requestAnimationFrame(() => {
      cardRef.current?.scrollIntoView?.({ block: "nearest" });
    });
  };
  const [outputLimit, setOutputLimit] = useState(TOOL_OUTPUT_LINE_LIMIT);
  useEffect(() => {
    if (forceOpen || forceOpenTicket > 0) setOpen(true);
  }, [forceOpen, forceOpenTicket]);
  const detail = useStepDetail(turn, index, step, open);
  const outputView = useMemo(() => {
    const raw = detail.value?.text ?? "";
    if (!raw) return null;
    const lines = raw.split("\n");
    const total = lines.length;
    let effectiveLimit = outputLimit;
    if (forceOpen && searchQuery && total > effectiveLimit) {
      const needle = searchQuery.trim().toLowerCase();
      if (needle) {
        const hitIndex = lines.findIndex((line) =>
          line.toLowerCase().includes(needle),
        );
        if (hitIndex >= effectiveLimit) {
          effectiveLimit = Math.min(total, hitIndex + 21);
        }
      }
    }
    if (total <= effectiveLimit) {
      return { text: raw, shown: total, total, truncated: false };
    }
    return {
      text: lines.slice(0, effectiveLimit).join("\n"),
      shown: effectiveLimit,
      total,
      truncated: true,
    };
  }, [detail.value?.text, outputLimit, forceOpen, searchQuery]);
  const [Icon, tone, label] = toolLook(step.name);
  const state = toolState(turn, index);
  const status = t(STATE_LABEL[state]);
  const args = detail.value?.args;
  const command = args ? toolCommand(args) : undefined;
  // An edit or write shows what it asked for as a change, from these arguments.
  const change = useMemo(
    () => (args ? parseFileMutationArgs(step.name, args) : null),
    [step.name, args],
  );
  const turnCwd = turn.header.execution?.cwd;
  const previewPath =
    previewLink && step.target && PREVIEWABLE_FILE_TOOLS.has(step.name)
      ? resolvePreviewTarget(step.target, previewLink.baseCwd, turnCwd)
      : null;
  const argumentText = args && !change ? (command ?? readableArgs(args)) : "";
  return (
    <div ref={cardRef} className={`toolcall ${state}${open ? " open" : ""}`}>
      <CollapsibleHead
        open={open}
        onToggle={() => setOpen((shown) => !shown)}
        headClassName="toolcall-head"
        titleText={t(open ? "Collapse" : "Show arguments and output")}
        icon={<Icon aria-hidden="true" />}
        iconClassName={`toolcall-icon tc-tone-${tone}`}
        titleClassName="toolcall-name"
        summary={
          <>
            <span
              className="toolcall-status"
              role="img"
              title={status}
              aria-label={status}
            >
              {state === "err" ? (
                <FiX aria-hidden="true" />
              ) : state === "ok" ? (
                <FiCheck aria-hidden="true" />
              ) : state === "run" ? (
                <HalfRingSpinner />
              ) : (
                <FiMinus aria-hidden="true" />
              )}
            </span>
            {step.target && (
              <span className="toolcall-path" title={step.target}>
                {tone === "exec" && "$ "}
                {step.target}
              </span>
            )}
            {step.durationMs !== undefined && (
              <span className="toolcall-duration">
                {formatStepDuration(step.durationMs)}
              </span>
            )}
          </>
        }
        after={
          (previewPath || step.target) && (
            <>
              {previewPath && previewLink && (
                <button
                  type="button"
                  className="chead-copy toolcall-open-file"
                  aria-label={t("Open current file: {path}", {
                    path: step.target,
                  })}
                  title={t(
                    "Open current file on disk (not a historical snapshot)",
                  )}
                  onClick={() => previewLink.open(step.target, turnCwd)}
                >
                  <FiExternalLink aria-hidden="true" />
                </button>
              )}
              {step.target && (
                <CopyButton
                  text={step.target}
                  label={t("Copy tool summary")}
                  className="chead-copy"
                />
              )}
            </>
          )
        }
      >
        {label ? (
          <span title={step.name}>{t(label)}</span>
        ) : (
          step.name || t("Tool")
        )}
      </CollapsibleHead>
      {open && (
        <div className="toolcall-body">
          {step.parts === 0 ? (
            <p className="inspector-note">
              {t("Nothing more is recorded for this call.")}
            </p>
          ) : detail.value ? (
            <>
              {detail.value.args && (
                <div className="toolcall-args">
                  {change ? (
                    <FileChangeCard
                      data={change}
                      failed={state === "err"}
                      turnCwd={turnCwd}
                    />
                  ) : (
                    <>
                      <div className="toolcall-output-label">
                        {t(command ? "Command" : "Arguments")}
                        <CopyButton
                          text={argumentText}
                          label={t(command ? "Copy command" : "Copy arguments")}
                          className="output-copy"
                        />
                      </div>
                      {command ? (
                        <div className="termline">
                          <FiTerminal
                            className="termline-icon"
                            aria-hidden="true"
                          />
                          <code>{argumentText}</code>
                        </div>
                      ) : (
                        <pre>{argumentText}</pre>
                      )}
                    </>
                  )}
                </div>
              )}
              {detail.value.text && outputView && (
                <div className="toolcall-output">
                  <div className="toolcall-output-label">
                    <span>
                      {t(state === "err" ? "Error output" : "Output")} ·{" "}
                      {status}
                    </span>
                    <span className="toolcall-output-actions">
                      <button
                        type="button"
                        className="ghost toolcall-output-btn"
                        aria-pressed={wrapOutput}
                        onClick={() => setWrapOutput((v) => !v)}
                      >
                        {t(wrapOutput ? "No wrap" : "Wrap")}
                      </button>
                      <button
                        type="button"
                        className="ghost toolcall-output-btn"
                        aria-expanded={tallOutput}
                        onClick={() => setTallOutput((v) => !v)}
                      >
                        {t(tallOutput ? "Compact height" : "Full height")}
                      </button>
                      <CopyButton
                        text={detail.value.text}
                        label={t("Copy output")}
                        className="output-copy"
                      />
                    </span>
                  </div>
                  <pre
                    className={
                      `${wrapOutput ? "is-wrapped" : ""}${tallOutput ? " is-expanded" : ""}`.trim() ||
                      undefined
                    }
                  >
                    {hasAnsiEscape(outputView.text)
                      ? parseAnsiSegments(outputView.text).map((seg, i) =>
                          seg.className ? (
                            <span
                              // biome-ignore lint/suspicious/noArrayIndexKey: parsed immutable ANSI segments
                              key={i}
                              className={seg.className}
                            >
                              {seg.text}
                            </span>
                          ) : (
                            seg.text
                          ),
                        )
                      : outputView.text}
                  </pre>
                  {outputView.truncated && (
                    <p className="file-diff-more">
                      {t("Showing the first {shown} of {total} lines.", {
                        shown: outputView.shown,
                        total: outputView.total,
                      })}{" "}
                      {outputView.total - outputView.shown >
                        TOOL_OUTPUT_LINE_LIMIT && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setOutputLimit(
                                (limit) => limit + TOOL_OUTPUT_LINE_LIMIT,
                              )
                            }
                          >
                            {t("Show {count} more lines", {
                              count: TOOL_OUTPUT_LINE_LIMIT,
                            })}
                          </button>{" "}
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => setOutputLimit(Number.POSITIVE_INFINITY)}
                      >
                        {t("Show all lines")}
                      </button>
                    </p>
                  )}
                  {tallOutput && outputView.shown > 20 && (
                    <div className="toolcall-output-foot">
                      <button
                        type="button"
                        className="ghost toolcall-output-btn"
                        onClick={() => {
                          setTallOutput(false);
                          scrollCardIntoView();
                        }}
                      >
                        {t("Compact height")}
                      </button>
                      <button
                        type="button"
                        className="ghost toolcall-output-btn"
                        onClick={() => {
                          setOpen(false);
                          scrollCardIntoView();
                        }}
                      >
                        {t("Collapse")}
                      </button>
                    </div>
                  )}
                  {step.exitCode !== undefined && (
                    <p
                      className={`toolcall-exit-note${step.exitCode !== 0 ? " is-err" : ""}`}
                    >
                      {t("exit code {code}", { code: step.exitCode })}
                    </p>
                  )}
                </div>
              )}
              {!detail.value.text && step.exitCode !== undefined && (
                <p
                  className={`toolcall-exit-note${step.exitCode !== 0 ? " is-err" : ""}`}
                >
                  {t("(no output, exit code {code})", { code: step.exitCode })}
                </p>
              )}
            </>
          ) : (
            <p className={detail.error ? "banner-notice" : "quiet-loading"}>
              {detail.error ? (
                describeError(t, detail.error)
              ) : (
                <>
                  <span className="working-spin" aria-hidden="true" />
                  <span className="visually-hidden">{t("Reading…")}</span>
                </>
              )}
            </p>
          )}
          {detail.value && detail.error && (
            <p className="banner-notice">{describeError(t, detail.error)}</p>
          )}
        </div>
      )}
    </div>
  );
}

/** Adapted from the existing pi-web-ui ThinkingBlock (MIT (c) 2026
 * xing-shuyin). An activity has no detail affordance; readable Pi thinking
 * takes its place with the same step identity and starts folded. */
export function ThinkingStep({
  turn,
  index,
  step,
  forceOpen = false,
  forceOpenTicket = 0,
  inlinePreview = false,
}: {
  turn: TurnSource;
  index: number;
  step: ChatStep;
  forceOpen?: boolean;
  forceOpenTicket?: number;
  searchQuery?: string;
  inlinePreview?: boolean;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(forceOpen || forceOpenTicket > 0);
  useEffect(() => {
    if (forceOpen || forceOpenTicket > 0) setOpen(true);
  }, [forceOpen, forceOpenTicket]);
  const detail = useStepDetail(
    turn,
    index,
    step,
    (open || inlinePreview) && step.parts > 0,
  );
  const recording = stepActive(step) && unsettled(turn.header.status);
  const row = `thinking${recording ? " run" : ""}`;
  if (step.parts === 0)
    return (
      <span className="visually-hidden" role="status">
        {t(
          recording
            ? "Thinking in progress"
            : step.state === "completed"
              ? "Thinking activity ended"
              : "Thinking content unavailable",
        )}
      </span>
    );
  const text = detail.value?.text.trim() ?? "";
  return (
    <div className={`${row}${open ? " open" : ""}`}>
      <CollapsibleHead
        open={open}
        onToggle={() => setOpen((shown) => !shown)}
        headClassName="thinking-head"
        titleText={t(open ? "Collapse" : "Show thinking")}
        icon={<FiCpu aria-hidden="true" />}
        iconClassName="thinking-icon"
        titleClassName="thinking-label"
        after={text && <CopyButton text={text} className="chead-copy" />}
      >
        {t("Thinking")}
      </CollapsibleHead>
      {!open && inlinePreview && text && (
        <div className="thinking-inline">{renderThinkingInlineText(text)}</div>
      )}
      {open && (
        <div className="thinking-body">
          {text ? (
            renderThinkingInlineText(text)
          ) : (
            <p
              className={
                detail.error
                  ? "banner-notice"
                  : detail.value
                    ? "inspector-note"
                    : "quiet-loading"
              }
            >
              {detail.error ? (
                describeError(t, detail.error)
              ) : detail.value ? (
                t("No thinking text is recorded for this block.")
              ) : (
                <>
                  <span className="working-spin" aria-hidden="true" />
                  <span className="visually-hidden">{t("Reading…")}</span>
                </>
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
