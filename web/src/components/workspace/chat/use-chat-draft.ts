/** Draft persistence, image attachments, and send-anchor parking. */
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  decodeModelSelector,
  type ModelSelector,
} from "../../../../../src/service-contract.ts";
import type { FolderDraft } from "../../../client/folder-draft";
import { useT } from "../../../i18n/locale";
import type { ChatComposerProps } from "../ChatComposer";
import { useImageDraft } from "../ChatImages";
import { type ComposerDraft, useSendAnchor } from "../use-send-anchor";
import { stored } from "./types";

export type DraftEntry = ComposerDraft & { parked?: ComposerDraft };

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
  const [entry, setEntry] = useState<DraftEntry>(() => ({
    text: stored(draftKey, initialDraft?.text),
  }));
  const draft = entry.text;
  const setDraft = useCallback(
    (update: string | ((text: string) => string)) => {
      setEntry((previous) => {
        if (typeof update === "string") return { text: update };
        const text = update(previous.text);
        return text === previous.text ? previous : { text };
      });
    },
    [],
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
  setEntry,
  imageDraft,
  reference,
  onReferenceUsed,
  textarea,
  imageLockReason,
  refuse,
  clearError,
}: {
  setEntry(edit: (prior: DraftEntry) => DraftEntry): void;
  imageDraft: ReturnType<typeof useImageDraft>;
  reference?: string;
  onReferenceUsed(): void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  imageLockReason?: string;
  refuse(text: string): void;
  clearError(): void;
}) {
  const { tx } = useT();

  const appendDiscussion = useCallback(
    (text: string) => {
      setEntry((prior) => ({
        text: prior.text ? `${prior.text}\n${text}` : text,
      }));
    },
    [setEntry],
  );

  useEffect(() => {
    if (reference) {
      appendDiscussion(`@${reference}`);
      onReferenceUsed();
      textarea.current?.focus();
    }
  }, [reference, onReferenceUsed, appendDiscussion, textarea]);

  const editDraft: ChatComposerProps["onDraft"] = useCallback(
    (text, origin = "edit") => {
      if (origin === "history") {
        // Up selects a message this tab actually sent; Down/Escape return to
        // the parked draft, even when its spelling is identical.
        setEntry((prior) => ({
          text,
          parked: prior.parked ?? prior,
        }));
      } else if (origin === "restore") {
        setEntry((prior) =>
          prior.parked?.text === text ? prior.parked : { text },
        );
      } else {
        setEntry(() => ({ text }));
      }
    },
    [setEntry],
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
    appendDiscussion,
    editDraft,
    addImages,
  };
}
