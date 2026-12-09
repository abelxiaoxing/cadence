import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatCursor,
  ChatSummary,
  WorkbenchRead,
  WorkbenchResult,
} from "../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import { useWorkbench } from "./use-workbench";

type Page = Extract<WorkbenchResult, { kind: "conversations" }>;
/** An older page as it was read, behind the cursor the page before it ended
 * with at that time (the first page's, for the first of them). */
type Loaded = { after: ChatCursor; page: Page };
/** Older pages read one at a time, in order: `index` is read now and the next
 * one when it lands, up to `until`; a page past the loaded ones is appended. */
type Walk = { index: number; until: number };

const sameCursor = (a?: ChatCursor | null, b?: ChatCursor | null) =>
  a?.id === b?.id && a?.updatedAt === b?.updatedAt;

/** The first loaded page that was not read behind the cursor the page before
 * it ends with now, or -1. The first page moves on as sessions are written: a
 * Send lifts a session up to it and leaves its last one behind, between the
 * first page and the page appended behind the first page's old end. The
 * session left behind shows nowhere unless the pages behind are read again. */
function movedOn(older: Loaded[], head?: Page): number {
  return older.findIndex(
    (loaded, index) =>
      !sameCursor(
        loaded.after,
        index ? older[index - 1].page.next : head?.next,
      ),
  );
}

/**
 * The project's Pi sessions, most recently written first. The first page
 * follows sessions the terminal or a Send writes by re-reading quietly: a list
 * already shown stays in place until its next read replaces it, so only a
 * first page with nothing to show yet reports `loading`. Older pages are
 * appended in order by `loadMore`, each read once behind the cursor the page
 * before it ended with. Whenever the first page has moved on, the pages behind
 * it are read again in turn, each behind the cursor before it now, so the
 * list stays whole while it is shown; `refresh` reads the first page and every
 * loaded page again the same way, so a renamed or archived session shows as
 * recorded. A failed read keeps the rows shown and asks for nothing until the
 * next `refresh`. `archived` lists the conversations the history leaves out
 * instead; that list is read when shown and on `refresh`, never on a timer.
 */
export function useConversationHistory(
  client: Pick<ServiceClient, "workbenchRead">,
  enabled: boolean,
  archived = false,
) {
  const first = useWorkbench(
    client,
    enabled
      ? { kind: "conversations", ...(archived ? { archived } : {}) }
      : null,
    archived ? 0 : 2000,
  );
  const head: Page | undefined =
    first.value?.kind === "conversations" ? first.value : undefined;
  const [older, setOlder] = useState<Loaded[]>([]);
  const [walk, setWalk] = useState<Walk | null>(null);
  const [olderError, setOlderError] = useState<string>();
  const reading = useRef<AbortController | undefined>(undefined);
  const firstRefresh = first.refresh;
  const latest = useRef({
    enabled,
    head,
    older,
    walk,
    olderError,
    firstRefresh,
  });
  latest.current = {
    enabled,
    head,
    older,
    walk,
    olderError,
    firstRefresh,
  };
  useEffect(() => {
    if (!enabled) {
      // Nothing appended outlives a scope that is read again from its first page.
      setOlder((pages) => (pages.length ? [] : pages));
      setWalk((active) => (active ? null : active));
      setOlderError(undefined);
      return;
    }
    if (!walk) {
      const at = movedOn(older, head);
      if (at >= 0) setWalk({ index: at, until: older.length });
      return;
    }
    // The first page anchors every page behind it: its own read lands first.
    if (walk.index === 0 && first.loading) return;
    const index = walk.index;
    const after = index ? older[index - 1]?.page.next : head?.next;
    if (!after) {
      // The page before is the last one now; what followed it is gone.
      setOlder((pages) =>
        pages.length > index ? pages.slice(0, index) : pages,
      );
      setWalk(null);
      return;
    }
    // One static read at a time, in order; the next starts when this one lands.
    const abort = new AbortController();
    reading.current = abort;
    const request: WorkbenchRead = {
      kind: "conversations",
      after,
      ...(archived ? { archived: true } : {}),
    };
    void client.workbenchRead(request, abort.signal).then((reply) => {
      if (abort.signal.aborted) return;
      const page =
        reply.kind === "ok" && reply.value.kind === "conversations"
          ? reply.value
          : undefined;
      if (!page) {
        // Stays until the next refresh asks again; nothing retries on its own.
        setWalk(null);
        setOlderError(
          reply.kind === "error" ? reply.error.code : "unavailable",
        );
        return;
      }
      setOlder((pages) => {
        const loaded = { after, page };
        return index < pages.length
          ? pages.map((shown, at) => (at === index ? loaded : shown))
          : [...pages, loaded];
      });
      setWalk(
        index + 1 < walk.until ? { index: index + 1, until: walk.until } : null,
      );
    });
    return () => abort.abort();
  }, [client, enabled, archived, head, older, walk, first.loading]);
  const loadMore = useCallback(() => {
    const { enabled, head, older, walk, olderError } = latest.current;
    const next = (older.at(-1)?.page ?? head)?.next;
    if (!enabled || walk || olderError || !next) return;
    setWalk({ index: older.length, until: older.length + 1 });
  }, []);
  const refresh = useCallback(() => {
    const { enabled, older, walk, firstRefresh } = latest.current;
    if (!enabled) return;
    firstRefresh();
    // A read in flight belongs to the walk it was started for.
    reading.current?.abort();
    setOlderError(undefined);
    // Every loaded page again, from the first; an append still owed stays owed.
    const until = Math.max(walk?.until ?? 0, older.length);
    setWalk(until ? { index: 0, until } : null);
  }, []);
  const entries = useMemo(() => {
    if (!head) return undefined;
    // Pages overlap where a read lands mid-walk; each session shows once, at
    // its newest position.
    const seen = new Set<string>();
    const rows: ChatSummary[] = [];
    for (const chat of [
      ...head.entries,
      ...older.flatMap((loaded) => loaded.page.entries),
    ]) {
      if (seen.has(chat.id)) continue;
      seen.add(chat.id);
      rows.push(chat);
    }
    return rows;
  }, [head, older]);
  return {
    entries,
    error: first.error ?? olderError,
    loading: enabled && !head && !first.error,
    loadingMore: walk !== null,
    hasMore: !!(older.at(-1)?.page ?? head)?.next,
    loadMore,
    refresh,
  };
}
