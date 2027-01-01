/** DesignCard editing, revision verification, and one-shot designRequest
 * issuance for a conversation's active design batch. */
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type DesignAnswer,
  type DesignDraft,
  available as questionAvailable,
  reviseDesign,
} from "../../../../../src/service/contracts/design.ts";
import type { ConversationContext } from "../../../../../src/service/contracts/models.ts";
import type { CadenceConversation } from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { canonicalJson } from "../../../../../src/service-contract.ts";
import type { SendAnchor } from "../../../client/conversation-anchor";
import type { useConversation } from "../../../client/use-conversation";
import { pageHidden } from "../../../client/visibility";
import { describeError, useT } from "../../../i18n/locale";
import { type DesignSave, placeDesign } from "../DesignCard";
import type { ViewerTicket } from "./types";

/** A one-shot continuation created only by the local final answer's receipt. */
export interface DesignRequest {
  draft: DesignDraft;
  revision: number;
  current(): boolean;
}

export function useDesignSession({
  client,
  id,
  viewer,
  allocation,
  view,
  latest,
  unreadable,
  historicalBranch,
  conversation,
  context,
  state,
  latestState,
  setEditedState,
  actionsReady,
  canSend,
  cadenceKnown,
  running,
  busy,
  setBusy,
  clearError,
  anchor,
  attaching,
  activeImplementation,
  alive,
  sendGeneration,
  renderedBranch,
  decisionBusy,
  workflowRefresh,
}: {
  client: ServiceClient;
  id: string;
  viewer?: ViewerTicket;
  allocation?: AbortSignal;
  view: unknown;
  latest: boolean;
  unreadable: boolean;
  historicalBranch: boolean;
  conversation: ReturnType<typeof useConversation>;
  context?: ConversationContext;
  state?: CadenceConversation;
  latestState: RefObject<CadenceConversation | undefined>;
  setEditedState: Dispatch<SetStateAction<CadenceConversation | undefined>>;
  actionsReady: boolean;
  canSend: boolean;
  cadenceKnown: boolean;
  running: boolean;
  busy: boolean;
  setBusy: Dispatch<SetStateAction<boolean>>;
  clearError(): void;
  anchor: SendAnchor | null;
  attaching: boolean;
  activeImplementation: boolean;
  alive: RefObject<boolean>;
  sendGeneration: RefObject<number>;
  renderedBranch: AbortSignal;
  /** Mutex preventing concurrent decision writes. */
  decisionBusy: RefObject<boolean>;
  workflowRefresh(): void;
}) {
  const { t } = useT();
  const { turns, earlier, pinned, leaf } = conversation;
  const [designRequest, setDesignRequest] = useState<DesignRequest>();

  const activeDesign =
    state?.enabled && state.id === id ? state.design : undefined;
  const designDisabled =
    historicalBranch ||
    !!anchor ||
    attaching ||
    busy ||
    !!running ||
    !actionsReady ||
    !canSend ||
    !cadenceKnown ||
    (activeImplementation && !!activeDesign?.submitted);

  // A late receipt cannot follow the reader to another branch, attachment,
  // or even back from a visibility gap. Busy includes this save itself, so
  // it gates entry, not the lifetime of the receipt.
  const capturedView = useMemo(
    () => ({
      view,
      leaf,
      pinned,
      anchor,
      attaching,
      cwd: context?.cwd,
      revision: context?.revision,
      actionsReady,
      cadenceKnown,
      running,
    }),
    [
      view,
      leaf,
      pinned,
      anchor,
      attaching,
      context?.cwd,
      context?.revision,
      actionsReady,
      cadenceKnown,
      running,
    ],
  );
  const designView = useRef(capturedView);
  designView.current = capturedView;
  const generation = sendGeneration.current;
  const currentView = () =>
    alive.current &&
    generation === sendGeneration.current &&
    !renderedBranch.aborted &&
    !allocation?.aborted &&
    latest &&
    !pageHidden() &&
    !unreadable &&
    (!viewer || viewer.current()) &&
    capturedView === designView.current;

  const editDesign = async (
    answers: DesignAnswer[],
    options?: { revokeImageGrant?: boolean },
  ): Promise<DesignSave> => {
    const stale = {
      kind: "failed",
      error: t("The choices changed before this answer was saved."),
    } as const;
    if (
      !state ||
      !activeDesign ||
      decisionBusy.current ||
      designDisabled ||
      !currentView() ||
      latestState.current?.id !== id ||
      latestState.current.revision !== state.revision ||
      latestState.current.design?.id !== activeDesign.id ||
      latestState.current.design.revision !== activeDesign.revision
    )
      return stale;
    clearError();
    setDesignRequest(undefined);
    decisionBusy.current = true;
    setBusy(true);
    try {
      const commandId = crypto.randomUUID();
      const revokeImageGrant = options?.revokeImageGrant === true;
      const expected = reviseDesign(
        activeDesign,
        answers,
        false,
        revokeImageGrant ? { revokeImageGrant: true } : undefined,
      );
      const response = await client.workbenchCommand({
        kind: "cadence-design-edit",
        commandId,
        conversationId: id,
        revision: state.revision,
        designId: activeDesign.id,
        answers: expected.answers,
        head: leaf,
        ...(revokeImageGrant ? { revokeImageGrant: true } : {}),
      });
      if (!currentView()) return stale;
      if (response.kind !== "ok") {
        if (response.error.code === "stale") return stale;
        return { kind: "failed", error: describeError(t, response.error.code) };
      }
      if (
        response.value.kind !== "cadence-design-edited" ||
        response.value.commandId !== commandId
      )
        return stale;
      const next = response.value.state;
      const draft = next.design;
      const last = latestState.current;
      if (
        !last?.enabled ||
        last.id !== id ||
        last.head !== state.head ||
        last.notice ||
        next.id !== id ||
        !next.enabled ||
        next.notice ||
        next.head !== state.head ||
        next.revision !== state.revision + 1 ||
        !draft ||
        canonicalJson(draft) !== canonicalJson(expected) ||
        !(
          (last.revision === state.revision &&
            last.design?.id === activeDesign.id &&
            last.design.revision === activeDesign.revision) ||
          (last.revision === next.revision &&
            last.design &&
            canonicalJson(last.design) === canonicalJson(draft))
        )
      )
        return stale;
      latestState.current = next;
      setEditedState(next);
      if (
        !revokeImageGrant &&
        !draft.submitted &&
        draft.questions.filter((q) => questionAvailable(q, draft.answers))
          .length === draft.answers.length
      ) {
        setDesignRequest({
          draft,
          revision: next.revision,
          current: () =>
            currentView() &&
            !decisionBusy.current &&
            latestState.current?.id === id &&
            latestState.current.enabled &&
            !latestState.current.notice &&
            latestState.current.head === next.head &&
            latestState.current.revision === next.revision &&
            latestState.current.design?.id === draft.id &&
            latestState.current.design.revision === draft.revision &&
            !latestState.current.design.submitted,
        });
      }
      return { kind: "saved", draft };
    } catch (err) {
      return {
        kind: "failed",
        error: describeError(
          t,
          err instanceof Error ? err.message : "unavailable",
        ),
      };
    } finally {
      if (alive.current && generation === sendGeneration.current) {
        decisionBusy.current = false;
        setBusy(false);
        workflowRefresh();
      }
    }
  };

  const designSlot = useMemo(
    () => placeDesign(turns, activeDesign, earlier),
    [turns, activeDesign, earlier],
  );

  const retire = useCallback(() => {
    setDesignRequest(undefined);
  }, []);

  return {
    activeDesign,
    designDisabled,
    designRequest,
    designSlot,
    editDesign,
    retire,
  };
}
