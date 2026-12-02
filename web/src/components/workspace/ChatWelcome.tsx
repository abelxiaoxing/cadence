/* Extracted from the pi-web-ui-adapted ChatWorkspace. MIT (c) 2026 xing-shuyin.
 * Presentation only, shared by folder setup and an empty conversation. */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/locale";
import { Crystal } from "../../optics/Crystal";
import { PrismStage } from "../../optics/PrismStage";

export function ChatWelcome({
  hint,
  prism,
  children,
}: {
  hint?: string;
  /** Desktop-only optical prism stage for an empty new conversation. */
  prism?: { active: boolean; cadence?: boolean };
  children?: ReactNode;
}) {
  return (
    <div className="empty-state chat-welcome">
      {prism ? (
        <PrismStage active={prism.active} cadence={prism.cadence} />
      ) : (
        <span className="empty-logo" aria-hidden="true">
          <Crystal />
        </span>
      )}
      {hint && <p>{hint}</p>}
      {children}
    </div>
  );
}

/** One displayed workspace, independent of which branch is currently readable.
 * On reopening the workspace its existing receipt is history, not a live event. */
export function OrdinarySendFeedback({ receipt }: { receipt?: string }) {
  const { t } = useT();
  const baseline = useRef(receipt);
  return (
    <span className="ordinary-send-feedback visually-hidden" role="status">
      {receipt && receipt !== baseline.current && (
        <span key={receipt}>{t("Message received")}</span>
      )}
    </span>
  );
}

/** Receipts belong to the displayed conversation. Following an accepted edit
 * may temporarily leave no readable branch on which to publish its receipt. */
export function ConversationFeedback({
  receipt,
  branch,
  readable,
  update,
}: {
  receipt: string;
  branch: string | null;
  readable: boolean;
  update: number;
}) {
  const { t } = useT();
  // On mount the current receipt is history. Only newly arrived IDs can wait.
  const receipts = useRef({ latest: receipt, pending: "" });
  const priorRead = useRef<{ branch: string | null; update: number } | null>(
    null,
  );
  const [published, setPublished] = useState<{
    branch: string | null;
    message: "Message received" | "Conversation updated";
    sequence: number;
    count: number;
  } | null>(null);
  const notice = readable && published?.branch === branch ? published : null;
  useEffect(() => {
    if (receipt && receipt !== receipts.current.latest)
      receipts.current = { latest: receipt, pending: receipt };

    const last = priorRead.current;
    priorRead.current = readable ? { branch, update } : null;
    if (!readable) {
      setPublished(null);
      return;
    }
    const accepted = receipts.current.pending;
    const sameBranch = last?.branch === branch;
    if (!accepted && !(sameBranch && last.update !== update)) {
      if (!sameBranch) setPublished(null);
      return;
    }
    receipts.current.pending = "";
    const message = accepted ? "Message received" : "Conversation updated";
    setPublished((previous) => {
      const visible = sameBranch ? previous : null;
      return {
        branch,
        message,
        sequence: (visible?.sequence ?? 0) + 1,
        count: visible?.message === message ? visible.count + 1 : 1,
      };
    });
  }, [receipt, branch, readable, update]);
  const span = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const app = span.current?.closest(".app") as HTMLElement | null;
    if (!app) return;
    if (notice) {
      app.dataset.feedbackEvent = notice.message;
      if (notice.sequence % 2 === 0) app.dataset.feedbackReplay = "";
      else delete app.dataset.feedbackReplay;
    } else {
      delete app.dataset.feedbackEvent;
      delete app.dataset.feedbackReplay;
    }
    return () => {
      delete app.dataset.feedbackEvent;
      delete app.dataset.feedbackReplay;
    };
  }, [notice]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      setPublished((visible) => (visible === notice ? null : visible));
    }, 1400);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!readable) return null;
  return (
    <span
      ref={span}
      role="status"
      className={
        notice
          ? "conversation-feedback"
          : "conversation-feedback visually-hidden"
      }
    >
      {notice &&
        (notice.count === 1
          ? t(notice.message)
          : t(
              notice.message === "Message received"
                ? "{count} messages received"
                : "Conversation updated {count} times",
              { count: notice.count },
            ))}
    </span>
  );
}
