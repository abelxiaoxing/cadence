/* Adapted from pi-web-ui ChatInput/MessageList: bottom composer, streaming
 * transcript, tool cards and per-conversation drafts. MIT (c) 2026 xing-shuyin.
 * No upstream prompt, dispatch tool, queue, plugin or subagent runtime.
 * Cadence: the branch shown (the view) and the entry the next message
 * continues (the anchor) are separate. Choosing a branch, a version or a
 * question only reads; an anchor only changes what the next Send names. */

import { useCallback, useEffect, useMemo, useState } from "react";
import type { ChatSummary } from "../../../../src/service/contracts/workbench.ts";
import { useT } from "../../i18n/locale";
import { ConversationTitle } from "../../layout/ConversationTitle";
import { SectionBoundary } from "../../layout/SectionBoundary";
import { ChatTurnView } from "./ChatTurnView";
import { OrdinarySendFeedback } from "./ChatWelcome";
import "./conversation-entry.css";
import { ChatComposerDock } from "./chat/ChatComposerDock";
import { useChatDecisionViews } from "./chat/ChatDecisionPanel";
import { ChatHeader } from "./chat/ChatHeader";
import { ChatTranscript, ReplyAnnouncement } from "./chat/ChatTranscript";
import {
  type ChatDiagnostics,
  type ChatWorkspaceProps,
  type ConversationActivity,
  followLatest,
  followsLatest,
  observedReplyClock,
  READING_GRACE_MS,
  type ReplyClock,
  type ViewerTicket,
} from "./chat/types";
import { useChatInteraction } from "./chat/use-chat-interaction";
import { useChatSession } from "./chat/use-chat-session";
import { useImageDrop } from "./chat/use-image-drop";
import { deriveWorkspaceEntryAttribute } from "./chat/workspace-capabilities";
import { ExecutionDeck } from "./ExecutionDeck";
import { dockedResearch } from "./execution-deck-helpers";
import { useConversationTitle } from "./sidebar/conversation-title";
import { WorkflowStop } from "./workflow/WorkflowLine";

export type { ChatSummary };
export {
  type ChatDiagnostics,
  ChatTurnView,
  type ChatWorkspaceProps,
  type ConversationActivity,
  followLatest,
  followsLatest,
  observedReplyClock,
  READING_GRACE_MS,
  type ReplyClock,
  type ViewerTicket,
};

export function ChatWorkspace(props: ChatWorkspaceProps) {
  const {
    client,
    id,
    activitySelected = false,
    enabled,
    viewer,
    runReader,
    available = enabled,
    canCancelWorkflow,
    workbenchStream,
    onChanged,
    hidden = false,
    onOpenAgent,
    onOpenBranches,
    mobile = false,
    workingFolder,
    knownProjectPaths,
    onOpenFolder,
  } = props;
  const { t, tx, locale } = useT();
  const session = useChatSession(props);
  const {
    readers,
    draftKey,
    draftState,
    sendState,
    wf,
    deckRuns,
    presence,
    received,
    display,
    capabilities,
  } = session;
  const {
    conversation,
    observed,
    workflow,
    state,
    cadence,
    cadenceKnown,
    summary,
    status,
    running,
  } = readers;
  const { echo, unsent, matchedPending } = display;
  const { nextCadence } = capabilities;
  const {
    scrollState,
    branching,
    editing,
    sendCtrl,
    receiptId,
    unconfirmedCommandId,
    git,
    composerProps,
  } = useChatInteraction(props, session);

  const parked =
    !!draftState.sendAnchor.anchor || draftState.sendAnchor.attaching;
  const { panel, designLine } = useChatDecisionViews({
    draftKey,
    hidden,
    parked,
    wf,
    designStatus: sendCtrl.designStatus,
    designFailed: sendCtrl.designFailed,
    retryDesign: sendCtrl.retryDesign,
  });

  const refreshWorkflow = workflow.refresh;
  const onWorkflowChanged = useCallback(() => {
    refreshWorkflow();
    onChanged();
  }, [refreshWorkflow, onChanged]);
  const onDiscuss = useCallback(
    (text: string) => {
      editing.appendDiscussion(text);
      scrollState.textarea.current?.focus();
    },
    [editing.appendDiscussion, scrollState.textarea],
  );

  const [waitingAnchorJump, setWaitingAnchorJump] = useState<string | null>(
    null,
  );
  const anchorTurnId = draftState.sendAnchor.anchor?.turnId ?? null;
  useEffect(() => {
    if (waitingAnchorJump && anchorTurnId !== waitingAnchorJump)
      setWaitingAnchorJump(null);
  }, [waitingAnchorJump, anchorTurnId]);
  useEffect(() => {
    if (!waitingAnchorJump) return;
    const loaded = conversation.turns.find(
      (turn) => turn.header.id === waitingAnchorJump,
    );
    if (!loaded) return;
    setWaitingAnchorJump(null);
    scrollState.setJump({ id: loaded.header.id });
  }, [conversation.turns, waitingAnchorJump, scrollState.setJump]);

  const handleJumpToAnchor = useCallback(() => {
    const held = draftState.sendAnchor.anchor;
    if (!held) return;
    const loaded = conversation.turns.find(
      (turn) => turn.header.id === held.turnId,
    );
    if (loaded) {
      setWaitingAnchorJump(null);
      scrollState.setJump({ id: loaded.header.id });
    } else {
      conversation.showFrom(Math.max(0, held.from - 1));
      setWaitingAnchorJump(held.turnId);
    }
  }, [
    draftState.sendAnchor.anchor,
    conversation.turns,
    conversation.showFrom,
    scrollState.setJump,
  ]);

  const dockedRun = deckRuns && dockedResearch(deckRuns);
  const record = useMemo(
    () => ({
      client,
      reader: runReader,
      viewer,
      workbenchStream,
      canCancelWorkflow,
      onChanged: onWorkflowChanged,
    }),
    [
      client,
      runReader,
      viewer,
      workbenchStream,
      canCancelWorkflow,
      onWorkflowChanged,
    ],
  );
  const history = {
    onDiscuss,
    record,
    count: conversation.count,
    rows: scrollState.rows,
    lazy: scrollState.lazy,
    scrollRef: scrollState.scroll,
    runs: wf.flows.runs,
    turns: conversation.turns,
    mobile,
    earlier: conversation.earlier,
    dockedRun,
    latestSettledDeliveryId: mobile ? undefined : wf.latestSettledDeliveryId,
    onOpenAgent,
    designSlot: wf.designSlot,
    designLine,
    versions: branching.versions,
    firstOff: branching.firstOff,
    jumpId: scrollState.jump?.id ?? null,
    traceBranch: branching.traceBranch,
    reading: scrollState.away && !hidden,
    expandedTraces: branching.expandedTraces,
    onExpandSteps: branching.rememberTrace,
    canAnchor: branching.canAnchor,
    onContinue: branching.continueFrom,
    onEdit: branching.editFrom,
    onVersion: branching.versionStep,
    anchored: branching.anchored,
  };

  const showHeader = !hidden && !presence.centerEntry;
  const first = conversation.turns[0];
  const displayTitle = useConversationTitle(
    client,
    summary,
    first?.ordinal === 0
      ? first.steps.find((step) => step.role === "user")?.text
      : undefined,
    observed &&
      cadenceKnown &&
      !conversation.pinned &&
      !running &&
      !!wf.activeDesign &&
      !wf.activeDesign.submitted,
  );

  // An undelivered text goes back into the message box; nothing is sent. The
  // hidden draft is still that text unless another was written since.
  const putBack = (commandId: string) => {
    const waiting = sendState.lifecycle.undelivered.find(
      (echo) => echo.commandId === commandId,
    );
    if (!waiting) return;
    const kept = draftState.entry === waiting.entry;
    sendState.apply({ type: "echo-retired", id: commandId });
    if (!kept && waiting.text !== "") editing.appendDiscussion(waiting.text);
    scrollState.textarea.current?.focus();
  };

  const { fileDragOver, handlers } = useImageDrop(
    composerProps.imagesLocked,
    editing.addImages,
  );

  return (
    <section
      className={`chat-workspace${fileDragOver ? " is-file-dragover" : ""}`}
      {...handlers}
      data-entry={deriveWorkspaceEntryAttribute({
        centerEntry: presence.centerEntry,
        received,
        hasRecord: presence.hasRecord,
      })}
      hidden={hidden}
      aria-label={
        !cadenceKnown
          ? t("Conversation")
          : cadence
            ? t("Cadence conversation")
            : t("Ordinary conversation")
      }
    >
      {fileDragOver && (
        <div className="chat-drop-overlay" aria-hidden="true">
          <span>{t("Drop images to attach")}</span>
        </div>
      )}
      {!hidden && <OrdinarySendFeedback key={id} receipt={receiptId} />}
      {!hidden && !conversation.pinned && (
        <ReplyAnnouncement
          key={id}
          status={
            observed && available && !conversation.error ? status : undefined
          }
        />
      )}
      {showHeader && (
        <ConversationTitle>
          <ChatHeader
            t={t}
            tx={tx}
            title={summary?.title}
            displayTitle={displayTitle}
            activitySelected={activitySelected}
            headStale={!!presence.headError && observed}
            status={status}
            archived={summary?.archived}
            branches={conversation.branches}
            pinned={conversation.pinned}
            onOpenBranches={onOpenBranches}
            onShowLatest={branching.chooseLatestBranch}
          />
        </ConversationTitle>
      )}
      <SectionBoundary
        area="transcript"
        resetKey={branching.traceBranch}
        hidden={hidden}
      >
        <ChatTranscript
          t={t}
          tx={tx}
          locale={locale}
          observed={observed}
          available={available}
          activitySelected={activitySelected}
          summary={summary}
          loadingEarlier={conversation.loadingEarlier}
          history={history}
          scrollRef={scrollState.scroll}
          onScroll={scrollState.handleScroll}
          slowReading={presence.slowReading}
          showTranscriptReading={presence.showTranscriptReading}
          echo={echo}
          unsent={unsent}
          onPutBack={putBack}
          away={scrollState.away}
          running={running}
          hasNew={scrollState.hasNewWhileAway}
          attempt={conversation.attempt}
          pendingInputs={conversation.pending}
          undelivered={conversation.undelivered}
          canWithdraw={sendCtrl.inputCurrent() && !sendState.busy}
          recallable={sendCtrl.recallable}
          onWithdraw={(waiting, recall) =>
            void sendCtrl.withdrawInput(waiting, recall)
          }
          onRestore={sendCtrl.restoreUndelivered}
          state={state}
          failedRunsCount={wf.failedRunsCount}
          onRetryRuns={wf.flows.refresh}
          error={matchedPending ? "" : sendState.error}
          unconfirmedCommandId={unconfirmedCommandId}
          onRefreshConversation={() => {
            sendState.apply({ type: "observe", id: unconfirmedCommandId });
            conversation.refresh();
          }}
          onScrollToLatest={scrollState.scrollToLatest}
          target={branching.target}
          questions={branching.questions}
          activeQuestion={branching.activeQuestion}
          onJump={branching.jumpTo}
        />
      </SectionBoundary>
      <ChatComposerDock
        deck={
          deckRuns && (
            <SectionBoundary
              area="workflow"
              resetKey={branching.traceBranch}
              hidden={hidden}
            >
              <ExecutionDeck
                key={branching.traceBranch}
                client={runReader ?? client}
                runs={deckRuns}
                observedRuns={wf.flows.runs}
                unreadableRuns={wf.flows.unreadable}
                onDisclose={wf.setDisclosed}
                observationUnavailable={!available || !!conversation.error}
                context={readers.usage}
                record={record}
                onOpenAgent={onOpenAgent}
                stop={
                  dockedRun && (
                    <WorkflowStop
                      client={client}
                      run={dockedRun}
                      canCancelWorkflow={canCancelWorkflow}
                      onChanged={onWorkflowChanged}
                    />
                  )
                }
              />
            </SectionBoundary>
          )
        }
        t={t}
        centerEntry={presence.centerEntry}
        mobile={mobile}
        hidden={hidden}
        nextCadence={nextCadence}
        workingFolder={workingFolder}
        knownProjectPaths={knownProjectPaths}
        onOpenFolder={onOpenFolder}
        dockRef={scrollState.dock}
        leaving={scrollState.leaving}
        anchor={draftState.sendAnchor.anchor}
        pinned={conversation.pinned}
        running={running}
        attaching={draftState.sendAnchor.attaching}
        busy={sendState.busy}
        pending={sendState.pending}
        onJumpToAnchor={
          draftState.sendAnchor.anchor ? handleJumpToAnchor : undefined
        }
        onReleaseAnchor={() => {
          setWaitingAnchorJump(null);
          draftState.sendAnchor.release();
          scrollState.textarea.current?.focus();
        }}
        designCard={
          <SectionBoundary
            area="workflow"
            resetKey={wf.activeDesign?.id ?? ""}
            hidden={hidden}
          >
            {panel}
          </SectionBoundary>
        }
        git={git}
        costUsd={readers.cache?.costUsd}
        composerProps={composerProps}
      />
    </section>
  );
}
