/* Adapted from pi-web-ui ProjectPicker/DirectoryBrowser: path input, up/browse
 * navigation and explicit open. MIT (c) 2026 xing-shuyin. No global set_cwd,
 * SSH/profile copying, implicit mkdir, or directory-selection side effect.
 * Cadence revision: breadcrumb location, Enter-to-go path entry, a folder
 * filter and a named Open target; a recent project opens on one click. */
import {
  Fragment,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  FiArrowUp,
  FiChevronRight,
  FiEdit2,
  FiFolder,
  FiHome,
  FiSearch,
} from "react-icons/fi";
import type { WorkbenchResult } from "../../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../../src/service-client.ts";
import {
  isComposingEvent,
  isPostCompositionEnter,
} from "../../app/use-app-shortcuts";
import { describeError, type MessageKey, useT } from "../../i18n/locale";
import { splitParentAndName } from "../../navigation/folder-labels";
import { ActionDialog } from "../actions/ActionDialog";

type Listing = Extract<WorkbenchResult, { kind: "files" | "directories" }>;
type Problem = { step: "read" | "open"; code: string };
const readProblems: Readonly<Record<string, MessageKey>> = {
  relative: "Enter a full path, for example ~/project.",
  invalid: "This folder does not exist. Check the path.",
  forbidden:
    "This location cannot be browsed: it belongs to another account, is protected, or is not a plain folder (for example a link).",
  unavailable:
    "This folder could not be read right now; it may lack read permission. Try again.",
};
/** A full service-host path, or `~` for the service account's home. */
const full = (path: string) =>
  /^(?:~(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(path);
/** Clickable ancestors of a canonical path; inside `home` they start below it. */
function crumbs(path: string, home?: string) {
  const sep = path.startsWith("/") ? "/" : "\\";
  const join = (head: string, part: string) =>
    head.endsWith(sep) ? head + part : head + sep + part;
  const inside = !!home && (path === home || path.startsWith(join(home, "")));
  const root = inside
    ? (home as string)
    : (/^(?:\\\\[^\\]+\\[^\\]+|[A-Za-z]:\\|\/)/.exec(path)?.[0] ?? "");
  if (!root) return { inside, trail: [{ name: path, path }] };
  const trail = inside
    ? []
    : [{ name: root === "/" ? "/" : root.replace(/\\$/, ""), path: root }];
  let at = root;
  for (const part of path.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    at = join(at, part);
    trail.push({ name: part, path: at });
  }
  return { inside, trail };
}
export function ProjectPicker({
  client,
  current,
  initial,
  home,
  epoch,
  onClose,
  onOpen,
  projects = [],
  selectOnly = false,
}: {
  client: Pick<ServiceClient, "workbenchRead"> &
    Partial<Pick<ServiceClient, "workbenchCommand">>;
  projects?: {
    path: string;
    current: boolean;
    activity?: "live" | "stale";
  }[];
  current: string;
  initial?: string;
  /** The service account's home, when known; the location trail starts there. */
  home?: string;
  epoch: string;
  onClose(): void;
  selectOnly?: boolean;
  onOpen?(path: string): Promise<void>;
}) {
  const { t } = useT();
  const listId = useId();
  const [listing, setListing] = useState<Listing>();
  const [draft, setDraft] = useState(initial ?? current),
    [editing, setEditing] = useState(false),
    [filter, setFilter] = useState(""),
    [activeRow, setActiveRow] = useState(-1);
  // The mount observation is outstanding until it settles: nothing to open yet.
  const [reading, setReading] = useState(true),
    [starting, setStarting] = useState(true),
    [busy, setBusy] = useState(false),
    [problem, setProblem] = useState<Problem | null>(null);
  const alive = useRef(true),
    reads = useRef<AbortController | undefined>(undefined),
    start = useRef(initial ?? current),
    input = useRef<HTMLInputElement>(null),
    trail = useRef<HTMLElement>(null),
    listRef = useRef<HTMLDivElement>(null);
  /** One fresh readonly observation; the latest wins and a failure keeps the
   * previous listing in view. It never opens or replays an Open. */
  const observe = async (path: string): Promise<Listing | undefined> => {
    reads.current?.abort();
    const abort = new AbortController();
    reads.current = abort;
    setReading(true);
    setProblem(null);
    const reply = await client
      .workbenchRead({ kind: "directories", path }, abort.signal)
      .catch(() => undefined);
    if (abort.signal.aborted || !alive.current) return undefined;
    reads.current = undefined;
    setReading(false);
    if (reply?.kind === "ok" && reply.value.kind === "directories") {
      setListing(reply.value);
      setDraft(reply.value.path);
      setEditing(false);
      setFilter("");
      return reply.value;
    }
    setProblem({
      step: "read",
      code: reply?.kind === "error" ? reply.error.code : "unavailable",
    });
    return undefined;
  };
  const first = useRef(observe);
  useEffect(() => {
    alive.current = true;
    void first.current(start.current).then(() => {
      if (alive.current) setStarting(false);
    });
    return () => {
      alive.current = false;
      reads.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  useEffect(() => {
    if (trail.current) trail.current.scrollLeft = trail.current.scrollWidth;
  });
  const navigate = (path: string) => {
    if (!busy) void observe(path);
  };
  const go = () => {
    const path = draft.trim();
    if (busy) return;
    if (full(path)) void observe(path);
    else setProblem({ step: "read", code: "relative" });
  };
  const target = ((editing || !listing) && draft.trim()) || listing?.path || "";
  const canOpen = !busy && !reading && !!target;
  const open = async (path: string) => {
    // A pending read may replace the listing named here; a typed or recent
    // path makes its own observation, which supersedes the pending one.
    if (busy || !path || (reading && path === listing?.path)) return;
    if (path !== listing?.path && !full(path)) {
      setProblem({ step: "read", code: "relative" });
      return;
    }
    setBusy(true);
    setProblem(null);
    // A typed or recent path is observed once, fresh, and only its canonical
    // folder opens; Open never targets a listing other than the one named.
    const folder =
      path === listing?.path ? listing.path : (await observe(path))?.path;
    if (!alive.current) return;
    if (!folder) {
      setBusy(false);
      return;
    }
    if (!onOpen && folder === current) {
      onClose();
      return;
    }
    if (onOpen) {
      try {
        await onOpen(folder);
        if (alive.current) onClose();
      } catch (error) {
        if (alive.current) {
          setProblem({
            step: "open",
            code: error instanceof Error ? error.message : "unavailable",
          });
          setBusy(false);
        }
      }
      return;
    }
    if (!client.workbenchCommand) {
      setProblem({ step: "open", code: "unavailable" });
      setBusy(false);
      return;
    }
    const reply = await client.workbenchCommand({
      kind: "open-project",
      commandId: crypto.randomUUID(),
      path: folder,
      epoch,
    });
    if (!alive.current) return;
    if (reply.kind === "ok" && reply.value.kind === "project") {
      const link = new URL(reply.value.link);
      if (
        (link.protocol === "http:" &&
          ["127.0.0.1", "[::1]"].includes(link.hostname)) ||
        link.protocol === "https:"
      )
        window.location.assign(link.href);
      else {
        setProblem({ step: "open", code: "unsupported-context" });
        setBusy(false);
      }
    } else {
      setProblem({
        step: "open",
        code: reply.kind === "error" ? reply.error.code : "unavailable",
      });
      setBusy(false);
    }
  };
  const location = listing ? crumbs(listing.path, home) : undefined;
  const needle = filter.trim().toLowerCase();
  const shown =
    listing?.entries.filter((entry) =>
      entry.name.toLowerCase().includes(needle),
    ) ?? [];
  const navigablePaths = [
    ...(listing?.parent ? [listing.parent] : []),
    ...shown.map((entry) => entry.path),
  ];
  const listingPath = listing?.path ?? "";
  useEffect(() => {
    void filter;
    void listingPath;
    setActiveRow(-1);
  }, [filter, listingPath]);
  useEffect(() => {
    if (activeRow < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-picker-index="${activeRow}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeRow]);
  const handleListKeyDown = (event: KeyboardEvent) => {
    if (
      busy ||
      !navigablePaths.length ||
      isComposingEvent(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveRow((prev) =>
        prev < 0
          ? event.key === "ArrowDown"
            ? 0
            : navigablePaths.length - 1
          : (prev + step + navigablePaths.length) % navigablePaths.length,
      );
      return;
    }
    if (event.key === "Enter" && !event.repeat) {
      const picked =
        activeRow >= 0 && activeRow < navigablePaths.length
          ? navigablePaths[activeRow]
          : needle && shown.length === 1
            ? shown[0].path
            : null;
      if (!picked) return;
      event.preventDefault();
      navigate(picked);
    }
  };
  const message =
    problem &&
    (problem.step === "read" && readProblems[problem.code]
      ? t(readProblems[problem.code])
      : describeError(t, problem.code));
  return (
    <ActionDialog
      title={t(selectOnly ? "Choose working folder" : "Open working folder")}
      onClose={onClose}
    >
      <p>
        {t(
          selectOnly
            ? "Choose a folder on the service host. Nothing starts until you send."
            : "Choose a folder on the service host. Opening starts that project's service if needed; current work keeps running.",
        )}
      </p>
      {projects.length > 0 && (
        <section className="cwd-recent" aria-label={t("Recent folders")}>
          <h3>{t("Recent folders")}</h3>
          <div className="cwd-recent-list">
            {projects.map((project) => {
              const { parent, name } = splitParentAndName(project.path);
              return (
                <button
                  type="button"
                  key={project.path}
                  title={t("Open {path}", { path: project.path })}
                  aria-current={project.current ? "true" : undefined}
                  disabled={busy}
                  onClick={() =>
                    project.current ? onClose() : void open(project.path)
                  }
                >
                  <FiFolder aria-hidden="true" />
                  <span className="cwd-recent-name">{name}</span>
                  {parent && (
                    <span className="cwd-recent-parent">{parent}</span>
                  )}
                  {project.activity && (
                    <span
                      className={`status-dot ${project.activity === "live" ? "live" : "busy"} cwd-recent-activity`}
                      role="img"
                      aria-label={
                        project.activity === "live"
                          ? t("Working")
                          : t("Status out of date")
                      }
                      title={
                        project.activity === "live"
                          ? t("Working")
                          : t("Status out of date")
                      }
                    />
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}
      <div className="cwd-location">
        {location && !editing ? (
          <nav
            ref={trail}
            className="cwd-crumbs"
            aria-label={t("Current location")}
          >
            <button
              type="button"
              aria-label={t("Home folder")}
              title={t("Home folder (~)")}
              aria-current={
                home && listing?.path === home ? "location" : undefined
              }
              disabled={busy}
              onClick={() => navigate("~")}
            >
              <FiHome aria-hidden="true" />
              {location.inside && <span aria-hidden="true">~</span>}
            </button>
            {location.trail.map((crumb, index) => (
              <Fragment key={crumb.path}>
                {(index > 0 || location.inside) && (
                  <FiChevronRight
                    aria-hidden="true"
                    className="cwd-crumb-sep"
                  />
                )}
                <button
                  type="button"
                  aria-current={
                    crumb.path === listing?.path ? "location" : undefined
                  }
                  disabled={busy}
                  onClick={() => navigate(crumb.path)}
                >
                  {crumb.name}
                </button>
              </Fragment>
            ))}
          </nav>
        ) : starting ? (
          <div className="cwd-crumbs" />
        ) : (
          <form
            className="cwd-input"
            onSubmit={(event) => {
              event.preventDefault();
              go();
            }}
          >
            <input
              ref={input}
              aria-label={t("Folder path")}
              placeholder={t("Type or paste a path, then press Enter")}
              value={draft}
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
              enterKeyHint="go"
              onChange={(event) => {
                setDraft(event.target.value);
                // A read refusal names the previous attempt, not this text.
                if (problem?.step === "read") setProblem(null);
              }}
              onKeyDown={(event) => {
                // Esc leaves path entry and keeps the dialog open.
                if (isComposingEvent(event)) {
                  if (isPostCompositionEnter(event)) event.preventDefault();
                  return;
                }
                if (event.key !== "Escape" || !listing) return;
                event.preventDefault();
                setEditing(false);
                setDraft(listing.path);
                setProblem(null);
              }}
            />
          </form>
        )}
        {listing && (
          <button
            type="button"
            className="ghost"
            aria-label={t("Edit path")}
            title={t("Edit path")}
            aria-pressed={editing}
            disabled={busy}
            onClick={() => {
              setDraft(listing.path);
              setEditing(!editing);
              setProblem(null);
            }}
          >
            <FiEdit2 aria-hidden="true" />
          </button>
        )}
      </div>
      {listing && (
        <label className="cwd-filter">
          <FiSearch aria-hidden="true" />
          <input
            aria-label={t("Filter folders")}
            aria-controls={listId}
            aria-activedescendant={
              activeRow >= 0 && activeRow < navigablePaths.length
                ? `${listId}-${activeRow}`
                : undefined
            }
            placeholder={t("Filter this folder…")}
            value={filter}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={handleListKeyDown}
          />
        </label>
      )}
      <div
        id={listId}
        ref={listRef}
        role="listbox"
        aria-label={t("Filter folders")}
        className="cwd-picker-list"
        aria-busy={reading || undefined}
      >
        {reading && (
          <p role="status" className="cwd-picker-note quiet-loading">
            <span className="working-spin" aria-hidden="true" />
            <span className="visually-hidden">{t("Reading folder…")}</span>
          </p>
        )}
        {listing?.parent && (
          <button
            type="button"
            id={`${listId}-0`}
            role="option"
            aria-selected={activeRow === 0}
            data-picker-index={0}
            className={activeRow === 0 ? "active" : undefined}
            disabled={busy}
            onMouseEnter={() => setActiveRow(0)}
            onKeyDown={handleListKeyDown}
            onClick={() => navigate(listing.parent as string)}
          >
            <FiArrowUp />
            {t("Parent folder")}
          </button>
        )}
        {shown.map((entry, idx) => {
          const rowIndex = (listing?.parent ? 1 : 0) + idx;
          return (
            <button
              type="button"
              key={entry.path}
              id={`${listId}-${rowIndex}`}
              role="option"
              aria-selected={activeRow === rowIndex}
              data-picker-index={rowIndex}
              className={activeRow === rowIndex ? "active" : undefined}
              disabled={busy}
              onMouseEnter={() => setActiveRow(rowIndex)}
              onKeyDown={handleListKeyDown}
              onClick={() => navigate(entry.path)}
            >
              <FiFolder />
              <span>{entry.name}</span>
            </button>
          );
        })}
        {listing && !reading && shown.length === 0 && (
          <p className="cwd-picker-note">
            {needle ? t("No matching folders.") : t("No subfolders.")}
          </p>
        )}
      </div>
      {listing?.limited && (
        <p className="inspector-note">
          {t("Bounded listing; narrow the directory to see more.")}
        </p>
      )}
      {message && (
        <p role="alert">
          {message}
          {problem?.code === "registry-locked" && (
            <>
              {" "}
              —{" "}
              {t(
                "Another Cadence process is updating the project registry. Wait a moment, then try again.",
              )}
            </>
          )}
        </p>
      )}
      <footer className="cwd-footer">
        {target && (
          <p className="cwd-target">
            <span>{t("Will open:")}</span> <code>{target}</code>
          </p>
        )}
        <button
          type="button"
          className="primary"
          disabled={!canOpen}
          aria-busy={busy || undefined}
          onClick={() => void open(target)}
        >
          {busy
            ? t(selectOnly ? "Selecting folder…" : "Opening folder…")
            : t(selectOnly ? "Use this folder" : "Open this folder")}
        </button>
      </footer>
    </ActionDialog>
  );
}
