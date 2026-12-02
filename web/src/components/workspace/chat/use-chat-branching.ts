/** Session tree reading, branch switching, message version stepping, trace disclosure, and jump targets. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ChatSummary,
  ChatTreeNode,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { firstLine, offBranch } from "../../../client/conversation-anchor";
import {
  type LoadedTurn,
  unsettled,
} from "../../../client/conversation-reader";
import {
  branchQuestions,
  messageVersions,
  questionOrdinal,
  useConversationTree,
} from "../../../client/conversation-tree";
import { rememberBranch } from "../../../client/project-route";
import type { useConversation } from "../../../client/use-conversation";
import { describeError, useT } from "../../../i18n/locale";
import type { BranchesView } from "../BranchesPanel";
import { turnParts } from "../ChatSteps";
import type { useSendAnchor } from "../use-send-anchor";
import type { ChatActsRef, Target } from "./types";

export function useChatBranching({
  client,
  id,
  available,
  observed,
  summary,
  conversation,
  replacedHeads,
  rows,
  activeTurn,
  setJump,
  centerEntry,
  observedEmpty,
  running,
  busy,
  pending,
  awaitingModel,
  sendAnchor,
  recoveredSource,
  textarea,
  clearError,
  refuse,
  onUserNavigation,
  retireBranchControls,
  acts,
  onBranches,
}: {
  client: ServiceClient;
  id: string;
  available: boolean;
  observed: boolean;
  summary?: ChatSummary;
  conversation: ReturnType<typeof useConversation>;
  replacedHeads: RefObject<WeakSet<ChatSummary>>;
  rows: readonly { id: string; turn: LoadedTurn }[];
  activeTurn: string | null;
  setJump(jump: { id: string } | null): void;
  centerEntry: boolean;
  observedEmpty: boolean;
  running: boolean;
  busy: boolean;
  pending: string;
  awaitingModel: boolean;
  sendAnchor: ReturnType<typeof useSendAnchor>;
  recoveredSource?: symbol;
  textarea: RefObject<HTMLTextAreaElement | null>;
  clearError(): void;
  refuse(text: string): void;
  onUserNavigation(): void;
  retireBranchControls(): void;
  acts: ChatActsRef;
  onBranches?(view: BranchesView): void;
}) {
  const { t } = useT();
  const { turns, pinned } = conversation;
  const { anchor } = sendAnchor;
  const releaseAnchor = sendAnchor.release;

  // Workspace lifetime is one conversation. Keep only explicit disclosures,
  // above the window that unmounts turn bodies. Normal latest-leaf growth is
  // not a branch switch; a non-continuing head is (including a terminal fork).
  const [expandedTraces, setExpandedTraces] =
    useState<ReadonlyMap<string, ReadonlySet<string>>>();
  const [traceBranch, setTraceBranch] = useState(0);
  const retireTraceChoices = useCallback(() => {
    setExpandedTraces(undefined);
    // Retire mounted focus/visibility holds on a shared ancestor too.
    setTraceBranch((previous) => previous + 1);
  }, []);
  const rememberTrace = useCallback(
    (turn: string, steps: ReadonlySet<string>) => {
      setExpandedTraces((prior) => {
        const next = new Map(prior);
        if (steps.size) next.set(turn, steps);
        else next.delete(turn);
        return next.size ? next : undefined;
      });
    },
    [],
  );

  // The reader publishes a head only after its turn reads succeed. Keep the
  // old view's choices until that switch, even if the reads are slow or fail.
  useLayoutEffect(() => {
    if (
      conversation.summary &&
      replacedHeads.current.delete(conversation.summary)
    )
      retireTraceChoices();
  }, [conversation.summary, replacedHeads, retireTraceChoices]);

  const newest = turns.at(-1);
  const newestLive = unsettled(newest?.header.status);
  // One tree read for the branch shown feeds the version pagers, the question
  // rail and the Branches tab. It is made again when the branch gains or
  // changes a message, not for every entry a reply appends.
  const treeRead = useConversationTree(
    client,
    id,
    conversation.leaf,
    [
      newest?.header.id ?? "",
      conversation.count,
      conversation.branches,
      newestLive,
    ].join(),
    available && !!summary,
  );
  const { tree } = treeRead;

  const versions = useMemo(
    () => messageVersions(tree ?? { nodes: [], truncated: false }),
    [tree],
  );

  // The branch's user messages; a live turn's own is not on the listed branch
  // until it settles, so it is added from the turn shown.
  const questions = useMemo(() => {
    const listed = branchQuestions(tree?.nodes ?? []).map((node) => ({
      id: node.id,
      text: node.text,
    }));
    if (
      !newest ||
      !newestLive ||
      listed.some((question) => question.id === newest.header.id)
    )
      return listed;
    const text = turnParts(newest.steps).user[0]?.step.text ?? "";
    return [...listed, { id: newest.header.id, text: firstLine(text) }];
  }, [tree, newest, newestLive]);

  const [target, setTarget] = useState<Target | null>(null);

  // Changes the branch shown: readonly. An anchor belongs to the branch it
  // was set on, so it is released and the draft set aside for it comes back.
  // `first` is the oldest turn to show at once, for a branch entered at one of
  // its messages.
  const selectedView = conversation.pinned ? conversation.leaf : null;
  const readBranch = (leaf: string | null, first?: number) => {
    if (leaf !== selectedView) retireTraceChoices();
    conversation.choose(leaf, first);
    rememberBranch(id, leaf);
  };
  const chooseBranch = (leaf: string | null, first?: number) => {
    onUserNavigation();
    retireBranchControls();
    releaseAnchor();
    readBranch(leaf, first);
  };

  // An anchor may move only while nothing of this conversation is in flight.
  const canAnchor = !running && !busy && !pending && !awaitingModel;
  const toComposer = () => {
    clearError();
    textarea.current?.focus();
  };
  const startContinue = (turn: LoadedTurn) => {
    if (!canAnchor || !turn.header.entry) return;
    // After the newest turn is where a message goes anyway.
    if (turn.ordinal >= conversation.count - 1) releaseAnchor();
    else sendAnchor.continueAfter(turn);
    toComposer();
  };
  const startEdit = (turn: LoadedTurn) => {
    if (!canAnchor) return;
    const previous = turns.find((other) => other.ordinal === turn.ordinal - 1);
    if (sendAnchor.edit(turn, previous, recoveredSource)) toComposer();
    else
      refuse(
        t(
          "This message cannot be rewritten from here: the entry it continued is not known.",
        ),
      );
  };
  // Brings a message of the session into view: its branch is shown first
  // when it is on another one, and its turn read when it is not shown yet.
  // `then` may also move the anchor to it.
  const show = (messageId: string, then: Target["then"]) =>
    setTarget({ id: messageId, then });

  // Another version of a message: its branch, opened at that same turn.
  const stepVersion = (turnId: string, step: -1 | 1) => {
    const list = versions.get(turnId) ?? [];
    const next = list[list.findIndex((node) => node.id === turnId) + step];
    if (!next) return;
    chooseBranch(
      next.leaf === summary?.leaf ? null : next.leaf,
      turns.find((turn) => turn.header.id === turnId)?.ordinal,
    );
    show(next.id, "show");
  };

  acts.current = {
    chooseBranch,
    followSend({ anchorTurn, follow, view }) {
      const held = sendAnchor.current();
      const originalAnchor = !!held && held.turnId === anchorTurn;
      if (originalAnchor) releaseAnchor();
      if (
        follow &&
        (view === undefined ? originalAnchor : view === selectedView)
      ) {
        retireBranchControls();
        readBranch(null);
      }
    },
    show,
    stepVersion,
  };

  // Turn rows are memoized: each gets callbacks that never change.
  const continueFrom = useCallback(
    (turnId: string) => acts.current.show(turnId, "continue"),
    [acts],
  );
  const editFrom = useCallback(
    (turnId: string) => acts.current.show(turnId, "edit"),
    [acts],
  );
  const versionStep = useCallback(
    (turnId: string, step: -1 | 1) => acts.current.stepVersion(turnId, step),
    [acts],
  );
  const jumpTo = useCallback(
    (messageId: string) => acts.current.show(messageId, "show"),
    [acts],
  );
  const chooseLatestBranch = useCallback(
    () => acts.current.chooseBranch(null),
    [acts],
  );

  // The target's turn is shown: act on it and scroll there. Until then the
  // tree of the branch shown says where it is: on another branch, which is
  // then shown, or at a turn of this one, which is then read.
  useEffect(() => {
    if (!target) return;
    const shown = turns.find((turn) => turn.header.id === target.id);
    if (shown) {
      setTarget(null);
      if (target.then === "edit") startEdit(shown);
      else if (target.then === "continue") startContinue(shown);
      setJump({ id: shown.header.id });
      return;
    }
    const giveUp = (why: string) => {
      setTarget(null);
      refuse(why);
    };
    // The conversation's own read error is already shown in the transcript.
    if (conversation.error) return setTarget(null);
    if (!observed || (!turns.length && conversation.count > 0)) return;
    if (!treeRead.current) {
      if (treeRead.error && !treeRead.loading)
        giveUp(describeError(t, treeRead.error));
      return;
    }
    const node = tree?.nodes.find((other) => other.id === target.id);
    if (node && !node.current && !target.switched) {
      chooseBranch(node.leaf === summary?.leaf ? null : node.leaf);
      return setTarget({ ...target, switched: true });
    }
    const ordinal = questionOrdinal(
      questions,
      target.id,
      turns,
      conversation.count,
      newestLive,
    );
    // Not in the tree read, or the turn in its place is another message.
    if (ordinal === undefined || turns.some((turn) => turn.ordinal === ordinal))
      return giveUp(t("That message could not be found in this conversation."));
    conversation.showFrom(ordinal);
  });

  // What the Branches tab shows and may ask for; its callbacks never change.
  const onBranchesRef = useRef(onBranches);
  onBranchesRef.current = onBranches;
  const treeActions = useMemo(
    () => ({
      onShow: (node: ChatTreeNode) => acts.current.show(node.id, "show"),
      onEdit: (node: ChatTreeNode) => acts.current.show(node.id, "edit"),
      onContinue: (node: ChatTreeNode) =>
        acts.current.show(node.id, "continue"),
      onLatest: () => acts.current.chooseBranch(null),
    }),
    [acts],
  );
  const {
    error: treeError,
    loading: treeLoading,
    refresh: treeRefresh,
  } = treeRead;
  const treeFailure = treeError ?? (!summary ? conversation.error : undefined);
  const awaitingTree = !tree && !treeFailure && !centerEntry && !observedEmpty;
  const treeBusy = treeLoading || awaitingTree;
  useEffect(() => {
    onBranchesRef.current?.({
      id,
      tree,
      error: treeFailure,
      loading: treeBusy,
      pinned,
      canAct: canAnchor,
      onRefresh: treeRefresh,
      ...treeActions,
    });
  }, [
    id,
    tree,
    treeFailure,
    treeBusy,
    pinned,
    canAnchor,
    treeRefresh,
    treeActions,
  ]);

  // The turns the message being composed will not have in its context. A
  // restored anchor dims nothing unless its own turn is on the branch shown.
  const anchored =
    anchor !== null &&
    (turns.some((turn) => turn.header.id === anchor.turnId) ||
      questions.some((question) => question.id === anchor.turnId))
      ? anchor
      : null;
  const firstOff = anchored
    ? rows.find(({ turn }) => offBranch(anchored, turn.ordinal))?.id
    : undefined;
  const activeQuestion =
    activeTurn === null
      ? questions.length - 1
      : questions.findIndex((question) => question.id === activeTurn);

  return {
    expandedTraces,
    traceBranch,
    rememberTrace,
    versions,
    questions,
    target,
    canAnchor,
    chooseLatestBranch,
    continueFrom,
    editFrom,
    versionStep,
    jumpTo,
    anchored,
    firstOff,
    activeQuestion,
  };
}
