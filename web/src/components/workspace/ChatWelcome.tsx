/* Extracted from the pi-web-ui-adapted ChatWorkspace. MIT (c) 2026 xing-shuyin.
 * Presentation only, shared by folder setup and an empty conversation. */
import { type ReactNode, useRef } from "react";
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
 * On reopening the workspace its existing receipt is history, not a live event.
 * The message itself stands in the transcript, so the receipt is only
 * announced: nothing flashes over the conversation. */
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
