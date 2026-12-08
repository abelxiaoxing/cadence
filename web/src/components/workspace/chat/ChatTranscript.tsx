/** Streaming transcript region with current-plan drawer, lazy turn rows, and question rail. */
import { Fragment, type ReactNode, type RefObject } from "react";
import { FiArrowDown } from "react-icons/fi";
import type {
  CadenceConversation,
  ChatAttempt,
  ChatPending,
  ChatSummary,
  ChatTreeNode,
} from "../../../../../src/service/contracts/workbench.ts";
import type {
  WorkflowProposal,
  WorkflowRun,
} from "../../../../../src/service/contracts/workflow.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import {
  editHead,
  offBranch,
  type SendAnchor,
} from "../../../client/conversation-anchor";
import type { LoadedTurn } from "../../../client/conversation-reader";
import { describeError, type Translator } from "../../../i18n/locale";
import { workflowAgentLabel } from "../../../navigation/workflow-assignments";
import type { useLazyWindow } from "../../../transcript/use-lazy-window";
import { LazyMount } from "../../transcript/LazyMount";
import type { WorkflowAgent } from "../AgentDock";
import { ConversationTreeIcon } from "../BranchesPanel";
import { ChatTurnView, WorkingRow } from "../ChatTurnView";
import type { placeDesign } from "../DesignCard";
import { QuestionRail } from "../QuestionRail";
import { undeliveredRow, WaitingMessages } from "../WaitingMessages";
import {
  type CanCancelWorkflow,
  PlanCard,
  type placeWorkflows,
  WorkflowLine,
} from "../WorkflowPanel";
import type { SendEcho, UndeliveredEcho } from "./send-lifecycle";
import type { Target } from "./types";

export interface ChatTranscriptProps {
  t: Translator["t"];
  tx: Translator["tx"];
  client: ServiceClient;
  hidden: boolean;
  observed: boolean;
  available: boolean;
  activitySelected: boolean;
  summary?: ChatSummary;
  count: number;
  earlier: boolean;
  loadingEarlier: boolean;
  turns: readonly LoadedTurn[];
  rows: readonly {
    id: string;
    role: string;
    version: number;
    turn: LoadedTurn;
  }[];
  lazy: ReturnType<typeof useLazyWindow>;
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll(): void;
  slowReading: boolean;
  showTranscriptReading: boolean;
  /** This tab's own Send on the branch shown: its message stands here at
   * once, with only a spinning reply slot, until the reader shows that
   * message's own row. */
  echo: Pick<SendEcho, "commandId" | "text"> | null;
  /** Earlier Sends of this tab on this branch that delivered nothing; each
   * waits here until its text is put back. */
  unsent: readonly UndeliveredEcho[];
  onPutBack(commandId: string): void;
  planOpen: boolean;
  planPanelId: string;
  binding: string;
  proposal: WorkflowProposal | null | undefined;
  canApprove: boolean;
  approvalAction: "approve" | "validate" | "restore" | "readonly";
  canValidatePlan: boolean;
  revalidating: boolean;
  previousProposal?: WorkflowProposal;
  approvalHint?: string;
  onValidatePlan(): void;
  onApprovePlan(): void;
  placed: ReturnType<typeof placeWorkflows>;
  canCancelWorkflow?: CanCancelWorkflow;
  onOpenAgent?(agent: WorkflowAgent): void;
  onWorkflowChanged(): void;
  designSlot: ReturnType<typeof placeDesign>;
  designLine?: ReactNode;
  versions: ReadonlyMap<string, readonly ChatTreeNode[]>;
  firstOff?: string;
  jumpId: string | null;
  traceBranch: number;
  away: boolean;
  expandedTraces?: ReadonlyMap<string, ReadonlySet<string>>;
  onExpandSteps(turn: string, steps: ReadonlySet<string>): void;
  canAnchor: boolean;
  onContinue(turnId: string): void;
  onEdit(turnId: string): void;
  onVersion(turnId: string, step: -1 | 1): void;
  anchored: SendAnchor | null;
  attempt?: ChatAttempt | null;
  pendingInputs: readonly ChatPending[];
  undelivered: readonly ChatAttempt[];
  canWithdraw: boolean;
  recallable(waiting: ChatPending): boolean;
  onWithdraw(waiting: ChatPending, recall: boolean): void;
  onRestore(text: string): void;
  approving: string;
  cadenceKnown: boolean;
  state?: CadenceConversation;
  runsCount: number;
  error: string;
  unconfirmedCommandId: string;
  onRefreshConversation(): void;
  onScrollToLatest(): void;
  target: Target | null;
  questions: readonly { id: string; text: string }[];
  activeQuestion: number;
  onJump(messageId: string): void;
}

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

export function ChatTranscript({
  t,
  tx,
  client,
  hidden,
  observed,
  available,
  activitySelected,
  summary,
  count,
  earlier,
  loadingEarlier,
  turns,
  rows,
  lazy,
  scrollRef,
  onScroll,
  slowReading,
  showTranscriptReading,
  echo,
  unsent,
  onPutBack,
  planOpen,
  planPanelId,
  binding,
  proposal,
  canApprove,
  approvalAction,
  canValidatePlan,
  revalidating,
  previousProposal,
  approvalHint,
  onValidatePlan,
  onApprovePlan,
  placed,
  canCancelWorkflow,
  onOpenAgent,
  onWorkflowChanged,
  designSlot,
  designLine,
  versions,
  firstOff,
  jumpId,
  traceBranch,
  away,
  expandedTraces,
  onExpandSteps,
  canAnchor,
  onContinue,
  onEdit,
  onVersion,
  anchored,
  attempt,
  pendingInputs,
  undelivered,
  canWithdraw,
  recallable,
  onWithdraw,
  onRestore,
  approving,
  cadenceKnown,
  state,
  runsCount,
  error,
  unconfirmedCommandId,
  onRefreshConversation,
  onScrollToLatest,
  target,
  questions,
  activeQuestion,
  onJump,
}: ChatTranscriptProps) {
  const workflowLine = (run: WorkflowRun) => (
    <WorkflowLine
      key={run.id}
      client={client}
      run={run}
      canCancelWorkflow={canCancelWorkflow}
      onOpen={() =>
        onOpenAgent?.({ runId: run.id, stepId: null, label: run.goal })
      }
      onOpenStep={(step) =>
        onOpenAgent?.({
          runId: run.id,
          stepId: step.id,
          label: workflowAgentLabel(step.id),
        })
      }
      onChanged={onWorkflowChanged}
    />
  );

  return (
    <div
      className="chat-messages-wrap"
      data-reading={slowReading ? "" : undefined}
      data-reviewing={planOpen || undefined}
    >
      {planOpen && proposal && (
        <div className="current-plan-panel" id={planPanelId}>
          <PlanCard
            key={binding}
            proposal={proposal}
            canApprove={canApprove}
            action={approvalAction}
            canValidate={canValidatePlan}
            validating={revalidating}
            previous={previousProposal}
            approvalHint={approvalHint}
            onValidate={onValidatePlan}
            onApprove={onApprovePlan}
          />
          {error && (
            <p role="alert" className="banner-notice">
              {describeError(t, error)}
            </p>
          )}
        </div>
      )}
      <div
        className="chat-messages"
        inert={planOpen || undefined}
        ref={scrollRef}
        onScroll={onScroll}
      >
        {activitySelected && !summary && (
          <p role="status" className="panel-hint">
            {t(
              "Activity was discovered; session history is not yet readable. No transcript was created.",
            )}
          </p>
        )}
        {!available && !observed && (
          <p role="status" className="panel-hint">
            {t(
              "Conversation content has not been read. You can keep a draft; nothing is sent until the context is available.",
            )}
          </p>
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
        {turns.length > 0 && earlier && (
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
        {placed.start.map(workflowLine)}
        {designSlot.kind === "start" && designLine}
        {rows.map(({ id: rowId, version, turn }, position) => {
          const forks = versions.get(rowId);
          const renderId = turn.renderId ?? turn.header.id;
          return (
            <Fragment key={renderId}>
              {rowId === firstOff && (
                <p className="chat-anchor-divider">
                  <ConversationTreeIcon />
                  {t(
                    "From here on, the turns stay on their own path: the message being written will not have them in its context.",
                  )}
                </p>
              )}
              <LazyMount
                id={rowId}
                show={!lazy.hidden.has(rowId) || rowId === jumpId}
                height={lazy.placeholder(rowId, version, 320)}
                containerRef={scrollRef}
                onMeasured={lazy.recordMeasured}
                lazyRef={lazy.register(rowId)}
              >
                {/* An earlier settled turn offers its end as the place to
                    continue from; a message may be rewritten where the
                    entry it continued is known. */}
                <ChatTurnView
                  key={traceBranch}
                  reading={away && !hidden}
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
                />
              </LazyMount>
              {/* Workflows that started in this turn. */}
              {placed.after.get(rowId)?.map(workflowLine)}
              {designSlot.kind === "after" &&
                designSlot.turnId === rowId &&
                designLine}
            </Fragment>
          );
        })}
        {placed.end.map(workflowLine)}
        {designSlot.kind === "end" && designLine}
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
        {/* The message at once; no tag says it is still on its way. */}
        {echo && echo.text !== "" && (
          <article className="chat-attempt" aria-label={t("Message")}>
            <p className="chat-attempt-text">{echo.text}</p>
          </article>
        )}
        {echo && (
          <article className="msg msg-assistant">
            <div className="msg-body">
              <WorkingRow label={t("Working…")} />
            </div>
          </article>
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
        {approving && (
          <TranscriptNote role="status">
            {t("Observing approval request {id}; no approval is replayed.", {
              id: approving,
            })}
          </TranscriptNote>
        )}
        {cadenceKnown &&
          state?.enabled &&
          !state.proposal &&
          runsCount === 0 && (
            <TranscriptNote>
              {t(
                "Cadence stays on for this conversation until you explicitly exit.",
              )}
            </TranscriptNote>
          )}
        {state?.notice && (
          <p role="alert" className="banner-notice">
            {tx(state.notice)}
          </p>
        )}
        {error && !planOpen && (
          <p role="alert" className="banner-notice">
            {describeError(t, error)}
          </p>
        )}
        {unconfirmedCommandId && (
          <TranscriptNote>
            {t("Send outcome not yet observed:")}{" "}
            <code>{unconfirmedCommandId}</code>{" "}
            <button type="button" onClick={onRefreshConversation}>
              {t("Observe current state")}
            </button>
          </TranscriptNote>
        )}
      </div>
      {away && (
        <button
          type="button"
          className="scroll-bottom"
          onClick={onScrollToLatest}
        >
          <FiArrowDown aria-hidden="true" />
          {t("Latest messages")}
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
