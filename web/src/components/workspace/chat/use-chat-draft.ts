/** Draft persistence, image attachments, send-anchor parking, and plan-phrase origin safety. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ChoiceVersion,
  ConversationContext,
} from "../../../../../src/service/contracts/models.ts";
import type { WorkflowProposal } from "../../../../../src/service/contracts/workflow.ts";
import {
  canonicalJson,
  decodeModelSelector,
  type ModelSelector,
} from "../../../../../src/service-contract.ts";
import type { FolderDraft } from "../../../client/folder-draft";
import type { ModelAvailability } from "../../../client/use-model-catalog";
import { useT } from "../../../i18n/locale";
import type { ChatComposerProps } from "../ChatComposer";
import { useImageDraft } from "../ChatImages";
import { type ComposerDraft, useSendAnchor } from "../use-send-anchor";
import { stored } from "./types";

export type DraftEntry = ComposerDraft & { parked?: ComposerDraft };

// Native Undo returns text, not an edit ID. If every nonempty draft belonged
// to one discussion, so does a restored edit, regardless of its length or
// wording. In mixed histories only an unambiguous recorded value can prove
// that origin. Neither proof ever carries a plan-confirmation binding.
const MAX_ORIGIN_KEYS = 512;
const MAX_ORIGIN_TEXT = 32;

export type DraftOrigins = {
  common?: symbol | null;
  short: ReadonlyMap<string, symbol | null>;
};

function rememberDraft(origins: DraftOrigins, entry: DraftEntry): DraftOrigins {
  const key = entry.text.trim();
  if (!key) return origins;
  const source =
    !entry.parked && typeof entry.source === "symbol" ? entry.source : null;
  const common =
    origins.common === undefined || origins.common === source ? source : null;
  let short = origins.short;
  const previous = short.get(key);
  // Never evict a conflict to make space: missing evidence fails closed.
  if (
    key.length <= MAX_ORIGIN_TEXT &&
    (previous !== undefined || short.size < MAX_ORIGIN_KEYS)
  ) {
    const known = previous === undefined || previous === source ? source : null;
    if (previous !== known) short = new Map(short).set(key, known);
  }
  return short === origins.short && common === origins.common
    ? origins
    : { common, short };
}

export function useChatDraft({
  draftKey,
  initialDraft,
  onDraftApplied,
  alive,
  refuse,
}: {
  draftKey: string;
  initialDraft?: FolderDraft;
  onDraftApplied?(): void;
  alive: RefObject<boolean>;
  refuse(text: string): void;
}) {
  const { t } = useT();
  // Only text survives draft storage.
  // A plan confirmation gets its source from an explicit composer edit below.
  const [{ entry }, updateEditor] = useState<{
    entry: DraftEntry;
    origins: DraftOrigins;
  }>(() => ({
    entry: { text: stored(draftKey, initialDraft?.text) },
    origins: { short: new Map() },
  }));
  const setEntry = useCallback(
    (edit: (prior: DraftEntry, origins: DraftOrigins) => DraftEntry) => {
      updateEditor((prior) => {
        const origins = rememberDraft(prior.origins, prior.entry);
        const next = edit(prior.entry, origins);
        return next === prior.entry ? prior : { entry: next, origins };
      });
    },
    [],
  );
  const draft = entry.text;
  const setDraft = useCallback(
    (update: string | ((text: string) => string)) => {
      setEntry((previous) => {
        if (typeof update === "string") return { text: update };
        const text = update(previous.text);
        return text === previous.text ? previous : { text };
      });
    },
    [setEntry],
  );

  useEffect(() => {
    if (initialDraft) onDraftApplied?.();
  }, [initialDraft, onDraftApplied]);

  const imageDraft = useImageDraft();
  const sentImages = useRef<readonly File[]>([]);
  const sentDraft = useRef(draft);

  // The entry the next message continues when that is not the end of the
  // view, and the draft set aside for it.
  const sendAnchor = useSendAnchor({
    draftKey,
    draft: entry,
    setDraft: setEntry,
    images: imageDraft,
    alive,
    onUnread: () =>
      refuse(
        t(
          "Part of the message could not be read back. Check the text and images before sending.",
        ),
      ),
  });

  const [pendingMode, setPendingMode] = useState<"enter" | "exit" | null>(
    () => {
      const saved = stored(`${draftKey}:mode`);
      return saved === "enter" || saved === "cadence"
        ? "enter"
        : saved === "exit"
          ? "exit"
          : null;
    },
  );

  const [draftModel, setDraftModel] = useState<ModelSelector | null>(() => {
    try {
      const saved = sessionStorage.getItem(`${draftKey}:model`);
      if (saved) return decodeModelSelector(JSON.parse(saved));
    } catch {
      /* Optional browser draft. */
    }
    return initialDraft?.model ?? null;
  });

  useEffect(() => {
    try {
      if (draftModel)
        sessionStorage.setItem(`${draftKey}:model`, JSON.stringify(draftModel));
      else sessionStorage.removeItem(`${draftKey}:model`);
    } catch {
      /* Selection remains in memory. */
    }
  }, [draftKey, draftModel]);

  useEffect(() => {
    try {
      if (pendingMode) sessionStorage.setItem(`${draftKey}:mode`, pendingMode);
      else sessionStorage.removeItem(`${draftKey}:mode`);
    } catch {
      /* local preference only */
    }
  }, [draftKey, pendingMode]);

  useEffect(() => {
    try {
      sessionStorage.setItem(draftKey, draft);
    } catch {
      /* draft still usable in memory */
    }
  }, [draft, draftKey]);

  return {
    entry,
    setEntry,
    draft,
    setDraft,
    imageDraft,
    sentImages,
    sentDraft,
    sendAnchor,
    pendingMode,
    setPendingMode,
    draftModel,
    setDraftModel,
  };
}

export function useDraftEditing({
  id,
  entry,
  setEntry,
  imageDraft,
  anchor,
  running,
  liveRun,
  nextCadence,
  cadence,
  cadenceKnown,
  reviewed,
  planApprovable,
  contextKnown,
  binding,
  approvalAction,
  availability,
  catalogVersion,
  context,
  draftModel,
  proposal,
  reference,
  onReferenceUsed,
  textarea,
  imageLockReason,
  refuse,
  clearError,
}: {
  id: string;
  entry: DraftEntry;
  setEntry(
    edit: (prior: DraftEntry, origins: DraftOrigins) => DraftEntry,
  ): void;
  imageDraft: ReturnType<typeof useImageDraft>;
  anchor: ReturnType<typeof useSendAnchor>["anchor"];
  running: boolean;
  liveRun?: { commandId: string; epoch: string };
  nextCadence: boolean;
  cadence: boolean;
  cadenceKnown: boolean;
  reviewed: boolean;
  planApprovable: boolean;
  contextKnown: boolean;
  binding: string;
  approvalAction: string;
  availability: ModelAvailability;
  catalogVersion?: ChoiceVersion;
  context?: ConversationContext;
  draftModel: ModelSelector | null;
  proposal: WorkflowProposal | null | undefined;
  reference?: string;
  onReferenceUsed(): void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  imageLockReason?: string;
  refuse(text: string): void;
  clearError(): void;
}) {
  const { t, tx } = useT();

  // An exact phrase can also be ordinary discussion (including steering a
  // live reply). Never reinterpret a draft across these two input paths.
  const discussionPath = running
    ? liveRun && JSON.stringify([id, liveRun.commandId, liveRun.epoch])
    : nextCadence
      ? cadence
        ? undefined
        : "cadence"
      : "chat";
  const discussionSource = useMemo(
    () => (discussionPath ? Symbol(discussionPath) : undefined),
    [discussionPath],
  );
  const recoveredSource =
    discussionPath === "chat" || liveRun ? discussionSource : undefined;

  // File references and recovered messages are local discussion edits, never
  // plan confirmation. Appending cannot re-author older text.
  const appendDiscussion = useCallback(
    (text: string) => {
      setEntry((prior) => {
        if (!prior.text) return { text, source: recoveredSource };
        return {
          text: `${prior.text}\n${text}`,
          source:
            prior.source === recoveredSource ? recoveredSource : undefined,
        };
      });
    },
    [setEntry, recoveredSource],
  );

  useEffect(() => {
    if (reference) {
      appendDiscussion(`@${reference}`);
      onReferenceUsed();
      textarea.current?.focus();
    }
  }, [reference, onReferenceUsed, appendDiscussion, textarea]);

  const phraseSource =
    discussionSource ??
    (cadenceKnown && reviewed && planApprovable && contextKnown && !anchor
      ? canonicalJson([
          binding,
          approvalAction,
          availability,
          catalogVersion ?? null,
          context,
          draftModel,
        ])
      : undefined);

  const latestSource = useRef(phraseSource);
  latestSource.current = phraseSource;

  const hasImages = imageDraft.files.length > 0;
  const editDraft: ChatComposerProps["onDraft"] = useCallback(
    (text, origin = "edit") => {
      if (origin === "history") {
        // Up selects a message this tab actually sent. It may be discussed
        // again, never used as plan confirmation. Down/Escape return to the
        // separate draft, even when its spelling is identical.
        setEntry((prior) => ({
          text,
          source: recoveredSource,
          parked: prior.parked ?? prior,
        }));
      } else if (origin === "restore") {
        setEntry((prior) =>
          prior.parked?.text === text ? prior.parked : { text },
        );
      } else {
        setEntry((prior, origins) => {
          if (origin === "native-history")
            return {
              text,
              source:
                (origins.common ?? origins.short.get(text.trim())) ===
                recoveredSource
                  ? recoveredSource
                  : undefined,
            };
          const source =
            discussionSource ?? (!hasImages ? phraseSource : undefined);
          // The whole phrase (including intermediate keystrokes) must come
          // from this context. Editing its margins doesn't re-author the text.
          if (origin === "replace" || !prior.text.trim())
            return { text, source };
          return {
            text,
            source:
              prior.text.trim() === text.trim() || prior.source === source
                ? prior.source
                : undefined,
          };
        });
      }
    },
    [setEntry, recoveredSource, discussionSource, hasImages, phraseSource],
  );

  const phraseCurrent = useCallback(
    () =>
      !!entry.source &&
      entry.source === phraseSource &&
      phraseSource === latestSource.current,
    [entry.source, phraseSource],
  );

  const refusePhrase = useCallback(
    (exitingOrdinary = false) =>
      refuse(
        t(
          exitingOrdinary
            ? "This approval phrase was entered before turning Cadence off. Edit the message to send normally, or keep Cadence on to confirm the plan."
            : !proposal
              ? "No plan is awaiting approval."
              : approvalAction === "readonly"
                ? "This plan is read-only. A new proposal is required for implementation."
                : "This draft does not confirm the current plan. Review it from the conversation title and enter the approval phrase again.",
        ),
      ),
    [refuse, t, proposal, approvalAction],
  );

  const addImages = (files: File[]) => {
    if (imageLockReason) return refuse(imageLockReason);
    try {
      imageDraft.add(files);
      clearError();
    } catch (error) {
      refuse(tx(error instanceof Error ? error.message : "unavailable"));
    }
  };

  return {
    discussionSource,
    recoveredSource,
    phraseSource,
    latestSource,
    appendDiscussion,
    editDraft,
    phraseCurrent,
    refusePhrase,
    addImages,
  };
}
