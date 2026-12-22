/** `@` file mention (directory browsing + debounced fuzzy lookup) and leading
 * `/` Cadence directive popup state for `ChatComposer`. */
import { type RefObject, useEffect, useState } from "react";
import type { ConversationLocation } from "../../../../../src/service/contracts/models.ts";
import type { FileEntry } from "../../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../../src/service-client.ts";
import { useWorkbench } from "../../../client/use-workbench";
import {
  applyMention,
  matchAtToken,
  matchSlashToken,
  mentionEntries,
  mentionQuery,
  mentionReadable,
} from "../../../composer/at-mention";
import { editPastes, type PasteDraft } from "../../../composer/pasted-text";
import { useT } from "../../../i18n/locale";

export interface ComposerSlashCommand {
  id: "cadence" | "cadence-exit";
  command: string;
  description: string;
  visible: boolean;
}

export function useComposerMenus({
  listId,
  value,
  caret,
  focused,
  locked,
  typed,
  setTyped,
  caretTo,
  folded,
  commit,
  onDraft,
  cadence,
  files,
}: {
  listId: string;
  value: string;
  caret: number;
  focused: boolean;
  locked: boolean;
  typed: string | null;
  setTyped(next: string | null): void;
  caretTo: RefObject<number | null>;
  folded?: PasteDraft;
  commit(next: PasteDraft): void;
  onDraft(text: string): void;
  cadence: {
    active: boolean;
    armed: boolean;
    disabled: boolean;
    onClick(): void;
  };
  files: {
    client: Pick<ServiceClient, "workbenchRead">;
    location?: ConversationLocation;
    search?(
      query: string,
      signal: AbortSignal,
    ): Promise<{ entries: FileEntry[]; limited: boolean }>;
  };
}) {
  const { t } = useT();
  const [dismissed, setDismissed] = useState(-1);
  const { location, search: searchFiles } = files;
  const token =
    location && focused && !locked && typed === value
      ? matchAtToken(value, caret)
      : null;
  const query = mentionQuery(token?.query ?? "");
  const open =
    token !== null &&
    token.start !== dismissed &&
    mentionReadable(query.folder);
  const useFuzzySearch = Boolean(
    open &&
      searchFiles &&
      token &&
      token.query.length > 0 &&
      !token.query.endsWith("/") &&
      !token.query.endsWith("\\"),
  );
  const listing = useWorkbench(
    files.client,
    open && !useFuzzySearch && location
      ? { kind: "files", path: query.folder, location }
      : null,
  );
  const [fuzzyState, setFuzzyState] = useState<{
    query: string;
    entries: FileEntry[];
    limited: boolean;
    loading: boolean;
    error?: string;
  }>({ query: "", entries: [], limited: false, loading: false });
  const fuzzyQuery = useFuzzySearch && token ? token.query : "";
  useEffect(() => {
    if (!fuzzyQuery || !searchFiles) {
      setFuzzyState((prev) =>
        prev.query || prev.entries.length || prev.loading || prev.error
          ? { query: "", entries: [], limited: false, loading: false }
          : prev,
      );
      return;
    }
    const abort = new AbortController();
    setFuzzyState((prev) => ({
      ...prev,
      query: fuzzyQuery,
      loading: true,
      error: undefined,
    }));
    const timer = setTimeout(() => {
      void searchFiles(fuzzyQuery, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          setFuzzyState({
            query: fuzzyQuery,
            entries: res.entries,
            limited: res.limited,
            loading: false,
          });
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          setFuzzyState({
            query: fuzzyQuery,
            entries: [],
            limited: false,
            loading: false,
            error: "unavailable",
          });
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [fuzzyQuery, searchFiles]);

  const listed = listing.value?.kind === "files" ? listing.value : undefined;
  const entries = useFuzzySearch
    ? fuzzyState.query === fuzzyQuery
      ? fuzzyState.entries
      : []
    : listed
      ? mentionEntries(listed.entries, query.name)
      : [];
  const mentionLoading = useFuzzySearch ? fuzzyState.loading : !listed;
  const mentionError = useFuzzySearch ? fuzzyState.error : listing.error;
  const mentionLimited = useFuzzySearch
    ? fuzzyState.limited
    : !!listed?.limited;
  const [picked, setPicked] = useState(0);
  const tokenKey = token ? `${token.start}:${token.query}` : "";
  useEffect(() => {
    void tokenKey;
    setPicked(0);
    if (!tokenKey) setDismissed(-1);
  }, [tokenKey]);
  const at = Math.min(picked, entries.length - 1);
  const row: FileEntry | undefined = entries[at];
  const rowId = row ? `${listId}-${at}` : undefined;
  useEffect(() => {
    if (rowId)
      document.getElementById(rowId)?.scrollIntoView({ block: "nearest" });
  }, [rowId]);
  const accept = (entry: FileEntry) => {
    if (!token) return;
    const next = applyMention(value, token, caret, entry);
    caretTo.current = next.cursor;
    setTyped(next.text);
    if (folded) commit(editPastes(folded, next.text, next.cursor));
    else onDraft(next.text);
  };

  // ---- `/` popup: explicit Cadence composer directives only. ----
  const [slashDismissed, setSlashDismissed] = useState(-1);
  const slashToken =
    !open && focused && !locked && typed === value
      ? matchSlashToken(value, caret)
      : null;
  const slashCommands: ComposerSlashCommand[] = [
    {
      id: "cadence" as const,
      command: "/cadence",
      description: t(
        "Turn on Cadence mode on your next message for coordinated development and isolated delivery.",
      ),
      visible: !cadence.active,
    },
    {
      id: "cadence-exit" as const,
      command: "/cadence exit",
      description: t("Exit Cadence mode on your next message."),
      visible: cadence.active && !cadence.disabled,
    },
  ].filter(
    (item) =>
      item.visible &&
      (!slashToken?.query ||
        item.command.slice(1).toLowerCase().includes(slashToken.query)),
  );
  const slashOpen =
    slashToken !== null &&
    slashToken.start !== slashDismissed &&
    slashCommands.length > 0;
  const [slashPicked, setSlashPicked] = useState(0);
  const slashKey = slashToken ? `${slashToken.start}:${slashToken.query}` : "";
  useEffect(() => {
    void slashKey;
    setSlashPicked(0);
    if (!slashKey) setSlashDismissed(-1);
  }, [slashKey]);
  const slashListId = `${listId}-slash`;
  const slashAt = Math.min(slashPicked, slashCommands.length - 1);
  const slashRow = slashCommands[slashAt];
  const slashRowId = slashRow ? `${slashListId}-${slashAt}` : undefined;
  const acceptSlash = (item: ComposerSlashCommand) => {
    if (!slashToken) return;
    const rest = value.slice(caret);
    if (item.id === "cadence") {
      const inserted = "/cadence ";
      const nextText =
        value.slice(0, slashToken.start) + inserted + rest.replace(/^ /, "");
      const nextCursor = slashToken.start + inserted.length;
      caretTo.current = nextCursor;
      setTyped(nextText);
      if (folded) commit(editPastes(folded, nextText, nextCursor));
      else onDraft(nextText);
      return;
    }
    // Toggle Cadence mode off for the next message and clear the typed slash token.
    const nextText = value.slice(0, slashToken.start) + rest.replace(/^ /, "");
    caretTo.current = slashToken.start;
    setTyped(nextText);
    if (folded) commit(editPastes(folded, nextText, slashToken.start));
    else onDraft(nextText);
    if (cadence.active && cadence.armed && !cadence.disabled) cadence.onClick();
  };

  return {
    mention: {
      token,
      query,
      open,
      useFuzzySearch,
      entries,
      loading: mentionLoading,
      error: mentionError,
      limited: mentionLimited,
      at,
      row,
      rowId,
      setPicked,
      dismiss: () => {
        if (token) setDismissed(token.start);
      },
      accept,
    },
    slash: {
      token: slashToken,
      listId: slashListId,
      open: slashOpen,
      commands: slashCommands,
      at: slashAt,
      row: slashRow,
      rowId: slashRowId,
      setPicked: setSlashPicked,
      dismiss: () => {
        if (slashToken) setSlashDismissed(slashToken.start);
      },
      accept: acceptSlash,
    },
  };
}
