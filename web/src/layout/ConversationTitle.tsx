import { createContext, type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";

/** Keep title actions with their conversation, even when the shell hosts them. */
export const ConversationTitleHost = createContext<HTMLElement | null>(null);

export function ConversationTitle({ children }: { children: ReactNode }) {
  const host = useContext(ConversationTitleHost);
  return host ? createPortal(children, host) : children;
}
