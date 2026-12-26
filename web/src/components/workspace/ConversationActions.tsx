/* Adapted from pi-web-ui LeftPanel. MIT (c) 2026 xing-shuyin.
 * Shared conversation entry. Opening never sends or starts work. */
import { useT } from "../../i18n/locale";

export function NewConversationIcon() {
  return (
    <svg
      width="1em"
      height="1em"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M11 5H9a8 8 0 0 0 0 16h3a8 8 0 0 0 8-8" />
      <path d="m9 14 1-4 8-8a2.12 2.12 0 0 1 3 3l-8 8-4 1Z" />
    </svg>
  );
}
export function ConversationActions({
  onConversation,
  disabled = false,
}: {
  onConversation?: () => void;
  disabled?: boolean;
}) {
  const { t } = useT();
  return (
    <div className="lp-new">
      <button
        type="button"
        className="new-conversation"
        disabled={disabled || !onConversation}
        onClick={onConversation}
      >
        <NewConversationIcon />
        <span>{t("New conversation")}</span>
      </button>
    </div>
  );
}
