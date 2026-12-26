/** Streaming transcript region with lazy turn rows, and question rail. */
import {
  Fragment,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FiArrowDown } from "react-icons/fi";
import type {
  CadenceConversation,
  ChatAttempt,
  ChatPending,
  ChatSummary,
  ChatTreeNode,
} from "../../../../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../../../../src/service/contracts/workflow.ts";
import {
  editHead,
  offBranch,
  type SendAnchor,
} from "../../../client/conversation-anchor";
import {
  type LoadedTurn,
  unsettled,
} from "../../../client/conversation-reader";
import { describeError, type Translator, useT } from "../../../i18n/locale";
import { SectionBoundary } from "../../../layout/SectionBoundary";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";
import type {
  useLazyWindow,
  WindowRow,
} from "../../../transcript/use-lazy-window";
import { LazyMount } from "../../transcript/LazyMount";
import type { WorkflowAgent } from "../AgentDock";
import { ConversationTreeIcon } from "../BranchesPanel";
import { ChatTurnView, WorkingRow } from "../ChatTurnView";
import type { placeDesign } from "../DesignCard";
import { QuestionRail, type RailQuestion } from "../QuestionRail";
import { undeliveredRow, WaitingMessages } from "../WaitingMessages";
import { WorkflowLine } from "../workflow/WorkflowLine";
import {
  WorkflowRecord,
  type WorkflowRecordAccess,
} from "../workflow/WorkflowRecord";
import { placeWorkflows } from "../workflow/workflow-helpers";
import type { SendEcho, UndeliveredEcho } from "./send-lifecycle";
import type { SearchRevealTarget, Target } from "./types";

interface TranscriptRowsProps {
  record: WorkflowRecordAccess;
  count: number;
  rows: readonly (WindowRow & { turn: LoadedTurn })[];
  lazy: ReturnType<typeof useLazyWindow>;
  scrollRef: RefObject<HTMLDivElement | null>;
  runs: ReadonlyMap<string, WorkflowRun>;
  turns: readonly LoadedTurn[];
  mobile: boolean;
  earlier: boolean;
  dockedRun?: WorkflowRun;
  latestSettledDeliveryId?: string;
  onOpenAgent?(agent: WorkflowAgent): void;
  onDiscuss(text: string): void;
  designSlot: ReturnType<typeof placeDesign>;
  designLine?: ReactNode;
  versions: ReadonlyMap<string, readonly ChatTreeNode[]>;
  firstOff?: string;
  jumpId: string | null;
  traceBranch: number;
  reading: boolean;
  expandedTraces?: ReadonlyMap<string, ReadonlySet<string>>;
  onExpandSteps(turn: string, steps: ReadonlySet<string>): void;
  canAnchor: boolean;
  onContinue(turnId: string): void;
  onEdit(turnId: string): void;
  onVersion(turnId: string, step: -1 | 1): void;
  anchored: SendAnchor | null;
  searchReveal?: SearchRevealTarget | null;
}

export interface ChatTranscriptProps {
  t: Translator["t"];
  tx: Translator["tx"];
  locale?: string;
  observed: boolean;
  available: boolean;
  activitySelected: boolean;
  summary?: ChatSummary;
  loadingEarlier: boolean;
  history: TranscriptRowsProps;
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll(): void;
  slowReading: boolean;
  showTranscriptReading: boolean;
  /** This tab's own Send on the branch shown: its message stands here at
   * once, with only a spinning reply slot, until the reader shows that
   * message's own row. */
  echo: Pick<SendEcho, "commandId" | "text" | "at"> | null;
  /** Earlier Sends of this tab on this branch that delivered nothing; each
   * waits here until its text is put back. */
  unsent: readonly UndeliveredEcho[];
  onPutBack(commandId: string): void;
  away: boolean;
  running?: boolean;
  hasNew?: boolean;
  attempt?: ChatAttempt | null;
  pendingInputs: readonly ChatPending[];
  undelivered: readonly ChatAttempt[];
  canWithdraw: boolean;
  recallable(waiting: ChatPending): boolean;
  onWithdraw(waiting: ChatPending, recall: boolean): void;
  onRestore(text: string): void;
  state?: CadenceConversation;
  failedRunsCount?: number;
  onRetryRuns?(): void;
  error: string;
  unconfirmedCommandId: string;
  onRefreshConversation(): void;
  onScrollToLatest(): void;
  target: Target | null;
  questions: readonly RailQuestion[];
  activeQuestion: number;
  onJump(messageId: string): void;
}

/** Announce only a live-to-terminal edge observed in this visible chat. A
 * historical, cached or newly selected reply is not a completion event. */
export const ReplyAnnouncement = memo(function ReplyAnnouncement({
  status,
}: {
  status?: ChatSummary["status"];
}) {
  const { t } = useT();
  const live = useRef(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    const wasLive = live.current;
    live.current = unsettled(status);
    if (!wasLive || live.current) setMessage("");
    else if (status === "completed") setMessage(t("Reply completed."));
    else if (status === "failed" || status === "timeout")
      setMessage(t("Reply failed."));
    else if (status === "canceled") setMessage(t("Reply interrupted."));
    else setMessage("");
  }, [status, t]);
  return (
    <span
      className="visually-hidden reply-announcement"
      role="status"
      aria-atomic="true"
    >
      {message}
    </span>
  );
});

function TranscriptNote({
  children,
  role,
}: {
  children: ReactNode;
  role?: "status";
}) {
  return (
    <p className="transcript-note" role={role}>
      {children}
    </p>
  );
}

/** Keep the loaded history independent of draft-bound controls
 * and the Send's first-frame echo. Only the window's rendering inputs
 * matter here, not the identity of its controller. */
function useTranscriptRows({
  record,
  count,
  rows,
  lazy: { hidden, placeholder, recordMeasured, register },
  scrollRef,
  runs,
  turns,
  mobile,
  earlier,
  dockedRun,
  latestSettledDeliveryId,
  onOpenAgent,
  onDiscuss,
  designSlot,
  designLine,
  versions,
  firstOff,
  jumpId,
  traceBranch,
  reading,
  expandedTraces,
  onExpandSteps,
  canAnchor,
  onContinue,
  onEdit,
  onVersion,
  anchored,
  searchReveal,
}: TranscriptRowsProps) {
  const placed = useMemo(
    () => placeWorkflows(turns, runs.values(), earlier, mobile),
    [turns, runs, earlier, mobile],
  );
  return useMemo(() => {
    const workflowLine = (run: WorkflowRun) => {
      if (run === dockedRun) return null;
      return (
        <SectionBoundary
          key={run.id}
          area="workflow"
          resetKey={`${run.epoch}:${run.status}`}
        >
          <WorkflowLine
            client={record.client}
            run={run}
            defaultExpanded={run.id === latestSettledDeliveryId}
            canCancelWorkflow={record.canCancelWorkflow}
            record={
              <WorkflowRecord
                {...record}
                id={run.id}
                onOpenAgent={onOpenAgent}
              />
            }
            onOpenStep={(step) =>
              onOpenAgent?.({
                runId: run.id,
                stepId: step.id,
                label: workflowAgentLabel(step.id),
              })
            }
            onDiscuss={onDiscuss}
            onChanged={record.onChanged}
          />
        </SectionBoundary>
      );
    };

    return {
      start: placed.start.map(workflowLine),
      startDesign: designSlot.kind === "start" && designLine,
      rows: rows.map(({ id: rowId, version, turn }, position) => {
        const forks = versions.get(rowId);
        const renderId = turn.renderId ?? turn.header.id;
        return (
          <Fragment key={renderId}>
            {rowId === firstOff && (
              <div className="chat-anchor-divider" aria-hidden="true">
                <ConversationTreeIcon />
              </div>
            )}
            <LazyMount
              id={rowId}
              show={!hidden.has(rowId) || rowId === jumpId}
              height={placeholder(rowId, version, 320)}
              containerRef={scrollRef}
              onMeasured={recordMeasured}
              lazyRef={register(rowId)}
            >
              {/* An earlier settled turn offers its end as the place to
                  continue from; a message may be rewritten where the
                  entry it continued is known. */}
              <SectionBoundary
                area="turn"
                resetKey={`${renderId}:${turn.header.status}:${traceBranch}`}
              >
                <ChatTurnView
                  key={traceBranch}
                  reading={reading}
                  expandedSteps={expandedTraces?.get(renderId)}
                  onExpandSteps={onExpandSteps}
                  turn={turn}
                  onContinue={
                    canAnchor && turn.header.entry && turn.ordinal < count - 1
                      ? onContinue
                      : undefined
                  }
                  onEdit={
                    canAnchor &&
                    editHead(turn, rows[position - 1]?.turn) !== undefined
                      ? onEdit
                      : undefined
                  }
                  version={
                    forks ? forks.findIndex((node) => node.id === rowId) + 1 : 0
                  }
                  versions={forks?.length ?? 0}
                  onVersion={onVersion}
                  off={offBranch(anchored, turn.ordinal)}
                  searchReveal={
                    searchReveal && searchReveal.ordinal === turn.ordinal
                      ? searchReveal
                      : undefined
                  }
                />
              </SectionBoundary>
            </LazyMount>
            {/* Workflows that started in this turn. */}
            {placed.after.get(rowId)?.map(workflowLine)}
            {designSlot.kind === "after" &&
              designSlot.turnId === rowId &&
              designLine}
          </Fragment>
        );
      }),
      end: placed.end.map(workflowLine),
      endDesign: designSlot.kind === "end" && designLine,
    };
  }, [
    record,
    count,
    rows,
    hidden,
    placeholder,
    recordMeasured,
    register,
    scrollRef,
    placed,
    dockedRun,
    latestSettledDeliveryId,
    onOpenAgent,
    onDiscuss,
    designSlot,
    designLine,
    versions,
    firstOff,
    jumpId,
    traceBranch,
    reading,
    expandedTraces,
    onExpandSteps,
    canAnchor,
    onContinue,
    onEdit,
    onVersion,
    anchored,
    searchReveal,
  ]);
}

export function ChatTranscript({
  t,
  tx,
  locale = "en",
  observed,
  available,
  activitySelected,
  summary,
  loadingEarlier,
  history: rowProps,
  scrollRef,
  onScroll,
  slowReading,
  showTranscriptReading,
  echo,
  unsent,
  onPutBack,
  away,
  running = false,
  hasNew = false,
  attempt,
  pendingInputs,
  undelivered,
  canWithdraw,
  recallable,
  onWithdraw,
  onRestore,
  state,
  failedRunsCount = 0,
  onRetryRuns,
  error,
  unconfirmedCommandId,
  onRefreshConversation,
  onScrollToLatest,
  target,
  questions,
  activeQuestion,
  onJump,
}: ChatTranscriptProps) {
  const history = useTranscriptRows(rowProps);
  return (
    <div
      className="chat-messages-wrap"
      data-reading={slowReading ? "" : undefined}
    >
      <div className="chat-messages" ref={scrollRef} onScroll={onScroll}>
        {activitySelected && !summary && (
          <p role="status" className="panel-hint">
            {t("History not readable yet.")}
          </p>
        )}
        {!available && !observed && !summary && history.rows.length === 0 && (
          <span role="status" className="visually-hidden">
            {t("Conversation content has not been read yet.")}
          </span>
        )}
        {/* Only the silhouettes are seen while a slow read runs; the status
            word is for readers of the page. */}
        {showTranscriptReading && (
          <div className="chat-reading-shell" role="status">
            <div className="chat-reading-skeleton" aria-hidden="true">
              <span className="chat-reading-bar user" />
              <span className="chat-reading-bar reply long" />
              <span className="chat-reading-bar reply short" />
            </div>
            <span className="visually-hidden">
              {t("Reading this conversation…")}
            </span>
          </div>
        )}
        {/* The row keeps its place: a ring while the earlier page is read,
            with the status word for readers of the page. */}
        {history.rows.length > 0 && rowProps.earlier && (
          <div className="chat-earlier" role="status">
            {loadingEarlier && (
              <>
                <span className="working-spin" aria-hidden="true" />
                <span className="visually-hidden">
                  {t("Reading earlier messages…")}
                </span>
              </>
            )}
          </div>
        )}
        {history.start}
        {history.startDesign}
        {history.rows}
        {history.end}
        {history.endDesign}
        {unsent.map((waiting) => (
          <Fragment key={waiting.commandId}>
            {undeliveredRow({
              t,
              tx,
              text: waiting.text,
              status: waiting.undelivered,
              notice:
                waiting.undelivered === "unknown" ? "" : t("Not delivered."),
              onRestore: () => onPutBack(waiting.commandId),
            })}
          </Fragment>
        ))}
        {/* The message at once in the same ChatTurnView shell so handoff to the
            observed turn has zero vertical/chrome shift; empty echoes (e.g.
            Design submission) render only the spinning reply slot. */}
        {echo && echo.text !== "" ? (
          <section
            className="chat-turn chat-turn-echo"
            aria-label={t("Conversation turn")}
          >
            <article className="msg msg-user msg-echo">
              <div className="msg-meta">
                <span className="msg-role">{t("You")}</span>
                {echo.at !== undefined && echo.at > 0 && (
                  <time
                    className="msg-time"
                    dateTime={new Date(echo.at).toISOString()}
                  >
                    {new Date(echo.at).toLocaleTimeString(
                      locale === "zh" ? "zh-CN" : "en-GB",
                      {
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      },
                    )}
                  </time>
                )}
              </div>
              <div className="msg-body">
                <div className="msg-text single">
                  <p className="chat-echo-text">{echo.text}</p>
                </div>
              </div>
            </article>
            <article className="msg msg-assistant">
              <div className="msg-body">
                <WorkingRow label={t("Working…")} />
              </div>
            </article>
          </section>
        ) : (
          echo && (
            <article className="msg msg-assistant">
              <div className="msg-body">
                <WorkingRow label={t("Working…")} />
              </div>
            </article>
          )
        )}
        {attempt && (
          <article className="chat-attempt" aria-label={t("Message")}>
            <p className="chat-attempt-text">{attempt.text}</p>
            <p className="inspector-note">
              <span className={`ep-state ${attempt.status}`}>
                {tx(attempt.status)}
              </span>{" "}
              {attempt.notice ? tx(attempt.notice) : ""}
            </p>
          </article>
        )}
        <WaitingMessages
          pending={pendingInputs}
          undelivered={undelivered}
          canWithdraw={canWithdraw}
          recallable={recallable}
          onWithdraw={onWithdraw}
          onRestore={onRestore}
        />
        {failedRunsCount > 0 && (
          <TranscriptNote role="status">
            {t("Workflow results unavailable.")}{" "}
            {onRetryRuns && (
              <button type="button" onClick={onRetryRuns}>
                {t("Refresh")}
              </button>
            )}
          </TranscriptNote>
        )}
        {state?.notice && (
          <p role="alert" className="banner-notice">
            {tx(state.notice)}
          </p>
        )}
        {error && (
          <p role="alert" className="banner-notice">
            {describeError(t, error)}
          </p>
        )}
        {unconfirmedCommandId && (
          <TranscriptNote>
            <span title={unconfirmedCommandId}>{t("Send unconfirmed.")}</span>{" "}
            <button type="button" onClick={onRefreshConversation}>
              {t("Refresh")}
            </button>
          </TranscriptNote>
        )}
      </div>
      {away && (
        <button
          type="button"
          className={`scroll-bottom${running ? " is-live" : ""}`}
          data-unread={!running && hasNew ? "true" : undefined}
          onClick={onScrollToLatest}
        >
          {(running || hasNew) && (
            <span
              className={`scroll-bottom-dot${running ? "" : " is-static"}`}
              aria-hidden="true"
            />
          )}
          <FiArrowDown aria-hidden="true" />
          {running
            ? t("Latest messages · Replying")
            : hasNew
              ? t("Latest messages · New reply")
              : t("Latest messages")}
        </button>
      )}
      {/* A jump to a turn not shown yet reads back to it first: a ring at
          the top of the transcript; the status word is for readers of the
          page. */}
      {target && (
        <p className="chat-jump-status" role="status">
          <span className="working-spin" aria-hidden="true" />
          <span className="visually-hidden">
            {t("Reading earlier messages…")}
          </span>
        </p>
      )}
      {questions.length > 1 && (
        <QuestionRail
          questions={questions}
          active={activeQuestion}
          reading={target?.id ?? null}
          onJump={onJump}
        />
      )}
    </div>
  );
}
