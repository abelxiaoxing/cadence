import { useLayoutEffect, useRef, useState } from "react";
import type { ChatSummary } from "../../../../../src/service/contracts/workbench.ts";
import { unsettled } from "../../../client/conversation-reader";

// Pi session IDs follow the session across owner epochs. Never store the
// folder, title or transcript in browser preferences.
const key = "cadence:favorite-conversations";
function readFavorites() {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string"))
      return new Set<string>(ids);
  } catch {
    // Private browsing may disable storage.
  }
  return new Set<string>();
}

export function useFavorites() {
  const [favorites, setFavorites] = useState(readFavorites);
  const toggleFavorite = (id: string) => {
    const next = new Set(favorites);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setFavorites(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      // Keep the in-memory choice when persistent storage is unavailable.
    }
  };
  return { favorites, toggleFavorite };
}

/** Arrival is relative to this open history, not a timestamp heuristic.
 * A rename touches updatedAt but does not produce a new reply. */
export function useUnreadReplies(
  summaries: ReadonlyMap<string, ChatSummary>,
  replying: ReadonlySet<string>,
  selected?: string | null,
) {
  // The live roster may release a session before its history page updates.
  const observed = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    for (const [id, started] of observed.current) {
      if (replying.has(id)) continue;
      const chat = summaries.get(id);
      if (
        !chat ||
        (chat.updatedAt >= started &&
          !unsettled(chat.status) &&
          (id === selected || chat.status !== "completed"))
      )
        observed.current.delete(id);
    }
    for (const id of replying) {
      const chat = summaries.get(id);
      if (chat)
        observed.current.set(id, chat.live?.startedAt ?? chat.updatedAt);
    }
  });
  return (chat: ChatSummary) => {
    const started = observed.current.get(chat.id);
    return (
      started !== undefined &&
      chat.updatedAt >= started &&
      chat.id !== selected &&
      chat.status === "completed" &&
      !replying.has(chat.id)
    );
  };
}
