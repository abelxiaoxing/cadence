/** In-conversation full-text search bar backed by bounded server-side
 * `conversation-search` (never hijacks browser Ctrl/Cmd+F). */
import { useEffect, useRef, useState } from "react";
import { FiChevronDown, FiChevronUp, FiSearch, FiX } from "react-icons/fi";
import {
  type ChatSearchHit,
  CONVERSATION_SEARCH_QUERY_BYTES,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { isComposingEvent } from "../../../app/use-app-shortcuts";
import { describeError, useT } from "../../../i18n/locale";

const encoder = new TextEncoder();

export function clampUtf8Query(raw: string): string {
  const trimmed = raw.trim();
  if (encoder.encode(trimmed).length <= CONVERSATION_SEARCH_QUERY_BYTES)
    return trimmed;
  let out = "";
  let bytes = 0;
  for (const ch of trimmed) {
    const n = encoder.encode(ch).length;
    if (bytes + n > CONVERSATION_SEARCH_QUERY_BYTES) break;
    out += ch;
    bytes += n;
  }
  return out.trim();
}

export interface ExternalSearchJump {
  ticket: number;
  query: string;
  hit: ChatSearchHit;
}

function findMatchingHitIndex(
  hits: readonly ChatSearchHit[],
  target: ChatSearchHit,
): number {
  const exact = hits.findIndex(
    (h) =>
      h.turnId === target.turnId &&
      h.ordinal === target.ordinal &&
      h.role === target.role &&
      (h.stepId ?? "") === (target.stepId ?? "") &&
      (h.toolName ?? "") === (target.toolName ?? ""),
  );
  if (exact >= 0) return exact;
  return hits.findIndex(
    (h) => h.turnId === target.turnId && h.ordinal === target.ordinal,
  );
}

export function ChatSearchBar({
  client,
  conversationId,
  leaf,
  initialQuery = "",
  externalJump = null,
  focusRequest = 0,
  onSelectHit,
  onClose,
}: {
  client: Pick<ServiceClient, "workbenchRead">;
  conversationId: string;
  leaf: string | null;
  initialQuery?: string;
  externalJump?: ExternalSearchJump | null;
  focusRequest?: number;
  onSelectHit(hit: ChatSearchHit, query: string): void;
  onClose(): void;
}) {
  const { t } = useT();
  const [query, setQuery] = useState(externalJump?.query ?? initialQuery);
  const [includeTools, setIncludeTools] = useState(true);
  const [hits, setHits] = useState<ChatSearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const [searchNonce, setSearchNonce] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectRef = useRef(onSelectHit);
  selectRef.current = onSelectHit;
  const pendingExternalRef = useRef<ExternalSearchJump | null>(
    externalJump ? { ...externalJump } : null,
  );
  const handledTicketRef = useRef(externalJump?.ticket ?? 0);
  const hitsRef = useRef(hits);
  hitsRef.current = hits;
  const boundedRef = useRef("");
  const includeToolsRef = useRef(includeTools);
  includeToolsRef.current = includeTools;

  useEffect(() => {
    void focusRequest;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [focusRequest]);

  const bounded = clampUtf8Query(query);
  boundedRef.current = bounded;

  useEffect(() => {
    if (!externalJump || externalJump.ticket === handledTicketRef.current)
      return;
    handledTicketRef.current = externalJump.ticket;
    const nextBounded = clampUtf8Query(externalJump.query);
    if (
      nextBounded === boundedRef.current &&
      includeToolsRef.current &&
      hitsRef.current.length > 0
    ) {
      const idx = findMatchingHitIndex(hitsRef.current, externalJump.hit);
      if (idx >= 0) {
        pendingExternalRef.current = null;
        setActive(idx);
        return;
      }
    }
    pendingExternalRef.current = { ...externalJump };
    const sameInputs =
      nextBounded === boundedRef.current && includeToolsRef.current;
    setQuery(externalJump.query);
    setIncludeTools(true);
    if (sameInputs) setSearchNonce((n) => n + 1);
  }, [externalJump]);

  useEffect(() => {
    void searchNonce;
    if (!bounded) {
      pendingExternalRef.current = null;
      setHits([]);
      setActive(0);
      setLoading(false);
      setTruncated(false);
      setError("");
      return;
    }
    const abort = new AbortController();
    setLoading(true);
    setError("");
    const timer = setTimeout(() => {
      void client
        .workbenchRead(
          {
            kind: "conversation-search",
            query: bounded,
            conversationId,
            leaf,
            includeTools,
          },
          abort.signal,
        )
        .then((reply) => {
          if (abort.signal.aborted) return;
          if (
            reply.kind === "ok" &&
            reply.value.kind === "conversation-search"
          ) {
            const nextHits = reply.value.hits;
            setHits(nextHits);
            setTruncated(reply.value.truncated);
            setLoading(false);
            const pending = pendingExternalRef.current;
            if (pending && clampUtf8Query(pending.query) === bounded) {
              pendingExternalRef.current = null;
              const matched = findMatchingHitIndex(nextHits, pending.hit);
              setActive(matched >= 0 ? matched : 0);
            } else {
              setActive(0);
              if (nextHits[0]) selectRef.current(nextHits[0], bounded);
            }
          } else {
            pendingExternalRef.current = null;
            setHits([]);
            setTruncated(false);
            setLoading(false);
            setError(reply.kind === "error" ? reply.error.code : "unavailable");
          }
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          pendingExternalRef.current = null;
          setHits([]);
          setTruncated(false);
          setLoading(false);
          setError("unavailable");
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [client, conversationId, leaf, bounded, includeTools, searchNonce]);

  const step = (delta: number) => {
    if (!hits.length) return;
    const next = (active + delta + hits.length) % hits.length;
    setActive(next);
    selectRef.current(hits[next], bounded);
  };

  return (
    <search
      className="chat-search-bar"
      aria-label={t("Find in this conversation")}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isComposingEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="chat-search-input-wrap">
        <FiSearch aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          placeholder={t("Find in this conversation…")}
          aria-label={t("Find in this conversation")}
          onChange={(event) => {
            pendingExternalRef.current = null;
            setQuery(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isComposingEvent(event)) {
              event.preventDefault();
              step(event.shiftKey ? -1 : 1);
            }
          }}
        />
      </div>
      <label className="chat-search-toggle">
        <input
          type="checkbox"
          checked={includeTools}
          onChange={(event) => {
            pendingExternalRef.current = null;
            setIncludeTools(event.target.checked);
          }}
        />
        <span>{t("Tools")}</span>
      </label>
      <span className="chat-search-count" role="status">
        {loading
          ? t("Searching…")
          : error
            ? describeError(t, error)
            : bounded
              ? hits.length
                ? `${active + 1} / ${hits.length}${truncated ? "+" : ""}`
                : t("No matches")
              : null}
      </span>
      <button
        type="button"
        className="ghost icon"
        disabled={!hits.length}
        aria-label={t("Previous match")}
        title={t("Previous match")}
        onClick={() => step(-1)}
      >
        <FiChevronUp aria-hidden="true" />
      </button>
      <button
        type="button"
        className="ghost icon"
        disabled={!hits.length}
        aria-label={t("Next match")}
        title={t("Next match")}
        onClick={() => step(1)}
      >
        <FiChevronDown aria-hidden="true" />
      </button>
      <button
        type="button"
        className="ghost icon"
        aria-label={t("Close search")}
        title={t("Close search")}
        onClick={onClose}
      >
        <FiX aria-hidden="true" />
      </button>
    </search>
  );
}
