import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ServiceClient } from "../../../src/service-client.ts";
import type {
  CachedConversationEntry,
  ConversationViewCache,
} from "./conversation-cache";
import {
  ConversationReader,
  type ConversationView,
  type ReadAttachment,
} from "./conversation-reader";
import type { WorkbenchStreamClient } from "./observer";

/** One conversation's observed turns. Pausing history reads keeps what
 * is shown; nothing is cleared while the owner is briefly unavailable. */
export function useConversation(
  client: Pick<ServiceClient, "workbenchRead">,
  id: string,
  readable: boolean,
  owner: ReadAttachment | null,
  initialLeaf: string | null = null,
  options?: {
    cache?: ConversationViewCache;
    initialTurns?: number;
    earlierTurns?: number;
    stream?: WorkbenchStreamClient;
  },
): ConversationView & {
  refresh(): void;
  loadEarlier(): void;
  showFrom(ordinal: number): void;
  choose(leaf: string | null, first?: number): void;
  initialEntry?: CachedConversationEntry;
} {
  const cache = options?.cache;
  const initialTurns = options?.initialTurns;
  const earlierTurns = options?.earlierTurns;
  const stream = options?.stream;
  const scope = useMemo(
    () => ({ client, id, initialLeaf, cache, initialTurns, earlierTurns }),
    [client, id, initialLeaf, cache, initialTurns, earlierTurns],
  );
  // Look up any cached display snapshot synchronously per scope so the first
  // paint renders immediately without blank/skeleton flash; never grants authority.
  const initialEntry = useMemo(
    () => cache?.get(id, initialLeaf),
    [cache, id, initialLeaf],
  );
  const epoch = owner?.epoch ?? null;
  const version = owner?.attachmentVersion ?? null;
  // Object identity distinguishes leaving and returning to the same owner IDs.
  const attachment = useMemo(
    () =>
      readable && epoch !== null && version !== null
        ? { epoch, attachmentVersion: version }
        : null,
    [readable, epoch, version],
  );
  const latest = useRef(scope);
  latest.current = scope;
  const active = useRef({ readable, attachment });
  active.current = { readable, attachment };
  const [state, setState] = useState<{
    scope: typeof scope;
    reader: ConversationReader;
    view: ConversationView;
  }>();
  // Start the reader in the very first commit so the initial head fetch leaves
  // immediately instead of waiting for a second render pass after paint.
  useLayoutEffect(() => {
    const next = new ConversationReader(
      client,
      id,
      () => {
        if (latest.current === scope)
          setState({ scope, reader: next, view: next.view() });
      },
      {
        initialTurns,
        earlierTurns,
        initial: initialEntry,
        onSynced: cache
          ? (synced) => {
              if (latest.current !== scope) return;
              const cacheLeaf = synced.pinned;
              const prior = cache.get(id, cacheLeaf);
              cache.put(id, cacheLeaf, {
                summary: synced.summary,
                leaf: synced.leaf,
                pinned: synced.pinned !== null,
                branches: synced.branches,
                runs: synced.runs,
                count: synced.count,
                first: synced.first,
                turns: synced.turns,
                ...(synced.context ? { context: synced.context } : {}),
                ...(synced.cache ? { cache: synced.cache } : {}),
                scrollTop: prior?.scrollTop ?? 0,
                stick: prior?.stick ?? true,
                measuredHeights: prior?.measuredHeights ?? new Map(),
              });
            }
          : undefined,
      },
    );
    if (
      !initialEntry ||
      (initialEntry.pinned ? initialEntry.leaf : null) !== initialLeaf
    )
      next.choose(initialLeaf);
    next.setActive(active.current.readable, active.current.attachment);
    setState({ scope, reader: next, view: next.view() });
    return () => next.close();
  }, [
    client,
    id,
    initialLeaf,
    scope,
    cache,
    initialTurns,
    earlierTurns,
    initialEntry,
  ]);
  // Navigation fences old data and actions during render, before effect cleanup.
  const current = state?.scope === scope ? state : undefined;
  const reader = current?.reader;
  const view = current?.view;
  useLayoutEffect(() => {
    reader?.setActive(readable, attachment);
  }, [reader, readable, attachment]);
  const streamConnected = !!stream?.connected;
  useLayoutEffect(() => {
    reader?.setStreamConnected(streamConnected);
  }, [reader, streamConnected]);
  const watchedLeaf = view?.pinned ? view.leaf : initialLeaf;
  useEffect(() => {
    if (!reader || !readable || !stream) return;
    const stopWatch = stream.watch(id, watchedLeaf, (selected) =>
      reader.setStreamConnected(selected && stream.connected),
    );
    const stopEvents = stream.onEvent((event) => {
      if (event.kind === "conversation-live") {
        if (event.conversationId === id) reader.applyLive(event);
        return;
      }
      if (
        event.topics.includes("conversation") &&
        (event.conversationId === undefined || event.conversationId === id)
      )
        reader.refresh();
    });
    return () => {
      stopEvents();
      stopWatch();
    };
  }, [reader, readable, stream, id, watchedLeaf]);
  return {
    ...(view ?? {
      summary: undefined,
      leaf: null,
      pinned: false,
      branches: 0,
      runs: [],
      attempt: null,
      pending: [],
      undelivered: [],
      commands: [],
      count: 0,
      turns: [],
      earlier: false,
      loadingEarlier: false,
      error: "",
    }),
    // Even the render before the reader's layout effect must not promote a
    // retained transcript to a runtime observation for the new attachment.
    observation: view?.observation === attachment ? attachment : null,
    refresh: reader?.refresh ?? noop,
    loadEarlier: reader?.loadEarlier ?? noop,
    showFrom: reader?.showFrom ?? noop,
    choose: reader?.choose ?? noop,
    initialEntry,
  };
}
function noop() {}
