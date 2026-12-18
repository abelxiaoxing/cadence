/** In-conversation full-text search bar backed by bounded server-side
 * `conversation-search` (never hijacks browser Ctrl/Cmd+F). */
import { useEffect, useRef, useState } from "react";
import { FiChevronDown, FiChevronUp, FiSearch, FiX } from "react-icons/fi";
import {
  type ChatSearchHit,
  CONVERSATION_SEARCH_QUERY_BYTES,
} from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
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

export function ChatSearchBar({
  client,
  conversationId,
  leaf,
  initialQuery = "",
  focusRequest = 0,
  onSelectHit,
  onClose,
}: {
  client: Pick<ServiceClient, "workbenchRead">;
  conversationId: string;
  leaf: string | null;
  initialQuery?: string;
  focusRequest?: number;
  onSelectHit(hit: ChatSearchHit, query: string): void;
  onClose(): void;
}) {
  const { t } = useT();
  const [query, setQuery] = useState(initialQuery);
  const [includeTools, setIncludeTools] = useState(true);
  const [hits, setHits] = useState<ChatSearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const selectRef = useRef(onSelectHit);
  selectRef.current = onSelectHit;

  useEffect(() => {
    void focusRequest;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [focusRequest]);

  const bounded = clampUtf8Query(query);
  useEffect(() => {
    if (!bounded) {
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
            setHits(reply.value.hits);
            setTruncated(reply.value.truncated);
            setActive(0);
            setLoading(false);
            if (reply.value.hits[0])
              selectRef.current(reply.value.hits[0], bounded);
          } else {
            setHits([]);
            setTruncated(false);
            setLoading(false);
            setError(reply.kind === "error" ? reply.error.code : "unavailable");
          }
        })
        .catch(() => {
          if (abort.signal.aborted) return;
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
  }, [client, conversationId, leaf, bounded, includeTools]);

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
    >
      <div className="chat-search-input-wrap">
        <FiSearch aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          placeholder={t("Find in this conversation…")}
          aria-label={t("Find in this conversation")}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            } else if (event.key === "Enter") {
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
          onChange={(event) => setIncludeTools(event.target.checked)}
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
