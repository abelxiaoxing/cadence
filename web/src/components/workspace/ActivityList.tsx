import { type ReactNode, useState } from "react";
import {
  FiChevronDown,
  FiChevronRight,
  FiCpu,
  FiFolder,
  FiMessageSquare,
  FiTerminal,
} from "react-icons/fi";
import type {
  Activity,
  ActivityDiscovery,
  ActivityProject,
} from "../../../../src/service/contracts/activity.ts";
import { useT } from "../../i18n/locale";
import {
  canonicalPathKey,
  shortestUniqueFolderLabel,
} from "../../navigation/folder-labels";
import { ConversationRow } from "./ConversationRow";

export interface ActivityListProps {
  value?: ActivityDiscovery;
  project?: string;
  knownPaths?: readonly string[];
  error: string;
  opening: boolean;
  onOpen(path: string, activity: Activity): void;
}

interface FolderLabel {
  prefix: string;
  name: string;
  separator: string;
}

function relativeSubpath(root: string, target: string): string | null {
  const rootKey = canonicalPathKey(root);
  const targetKey = canonicalPathKey(target);
  if (rootKey === targetKey) return null;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  if (targetKey.startsWith(prefix)) {
    const raw = target.replace(/[\\/]+$/, "");
    const cleanRoot = root.replace(/[\\/]+$/, "");
    return raw.slice(cleanRoot.length).replace(/^[\\/]+/, "") || null;
  }
  return target;
}

/** Session IDs group display rows. Only the producer and work identity can
 * remove a particular observation from discovery. */
export function activityKey(
  path: string,
  a: Activity | { source: "turn" | "workflow"; epoch: string; id: string },
) {
  return JSON.stringify([
    path,
    a.source,
    a.source === "terminal" ? a.instance : a.epoch,
    a.id,
  ]);
}

/** Take only the selected project's attributable reports (and its unattributed
 * owner work) out of discovery, whether or not its history has loaded. The
 * viewer's exact roster identities, when available, already occupy `seen`. */
export function groupProjectActivity(
  project: ActivityProject | undefined,
  seen: Set<string>,
  surface: "history" | "discovery" = "history",
) {
  const sessions = new Map<string, Activity[]>();
  const unlinked: Activity[] = [];
  if (project) {
    for (const a of project.activities) {
      const key = activityKey(project.path, a);
      if (seen.has(key)) continue;
      // An incompatible reader scope belongs to discovery, even when the
      // local history has a session of exactly the same name.
      if (
        a.source === "terminal" &&
        a.instance &&
        a.history === "unavailable"
      ) {
        if (surface !== "discovery") continue;
        unlinked.push(a);
      } else if (a.source !== "terminal" && a.sessionId === null)
        unlinked.push(a);
      else if (
        a.sessionId &&
        a.history === "shared" &&
        (a.source === "terminal" ? a.instance : a.epoch)
      ) {
        const group = sessions.get(a.sessionId) ?? [];
        group.push(a);
        sessions.set(a.sessionId, group);
      } else continue;
      seen.add(key);
    }
    for (const reports of [...sessions.values(), unlinked])
      reports.sort((a, b) =>
        activityKey(project.path, a).localeCompare(
          activityKey(project.path, b),
        ),
      );
  }
  return { sessions, unlinked };
}

export function SessionWorkDetails({
  label,
  title,
  count,
  children,
}: {
  label: string;
  title: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <details className="history-workflows">
      <summary title={label} aria-label={`${label} · ${title} (${count})`}>
        <span>{count}</span>
        <FiChevronRight aria-hidden="true" />
      </summary>
      {children}
    </details>
  );
}

function renderSourceIcon(source: Activity["source"]) {
  if (source === "terminal") return <FiTerminal aria-hidden="true" />;
  if (source === "workflow") return <FiCpu aria-hidden="true" />;
  return <FiMessageSquare aria-hidden="true" />;
}

export function ActivityRow({
  path,
  activity,
  opening,
  onOpen,
  grouped = false,
  projectLabel,
  disambiguate = false,
  stale = false,
}: Pick<ActivityListProps, "onOpen" | "opening"> & {
  path: string;
  activity: Activity;
  grouped?: boolean;
  /** When set, this row represents the whole project (single-activity card). */
  projectLabel?: FolderLabel;
  /** Show a short session suffix when multiple untitled rows share one project. */
  disambiguate?: boolean;
  /** True when the discovery read failed so cached freshness is degraded. */
  stale?: boolean;
}) {
  const { t, tx } = useT();
  const source =
    activity.source === "terminal"
      ? t("Terminal turn (read-only)")
      : activity.source === "turn"
        ? t("Cadence turn")
        : t("Cadence workflow");
  const fresh =
    activity.freshness === "current"
      ? t("Status up to date")
      : activity.freshness === "stale"
        ? t("Status out of date")
        : t("Unknown activity");
  const live = !stale && activity.freshness === "current";
  const badgeText =
    stale || activity.freshness === "stale"
      ? t("Status out of date")
      : activity.freshness === "unknown"
        ? t("Unknown activity")
        : activity.source === "terminal"
          ? t("Terminal")
          : tx(activity.phase);
  // Already under the session title: identify the particular work and its
  // producer, not just the session (or a terminal leaf shared by two turns).
  const producer =
    activity.source === "terminal" ? activity.instance : activity.epoch;
  const subLocation = relativeSubpath(path, activity.cwd);
  const executionNote = activity.executionCwd
    ? `→ ${relativeSubpath(path, activity.executionCwd) ?? activity.executionCwd}`
    : null;
  const locationHint = [subLocation, executionNote].filter(Boolean).join(" ");
  const fullLocation = `${activity.cwd}${activity.executionCwd ? ` → ${activity.executionCwd}` : ""}`;
  const titleText = activity.title?.trim() || "";
  const disabled =
    opening || !activity.sessionId || activity.history !== "shared";

  if (grouped) {
    const item =
      activity.source === "terminal" && activity.history === "unavailable" ? (
        <p className="panel-hint" style={{ overflowWrap: "anywhere" }}>
          {source} · {tx(activity.phase)} · {fresh}
          <br />
          {activity.cwd}
          {activity.sessionId && ` · ${activity.sessionId}`}
          <br />
          <code>instance: {activity.instance}</code>
          <br />
          <code>id: {activity.id}</code>
          {activity.leaf && (
            <>
              <br />
              <code>leaf: {activity.leaf}</code>
            </>
          )}
          <br />
          {t("History configuration differs; this activity is read-only.")}
        </p>
      ) : !activity.sessionId ? (
        <p className="panel-hint">
          {source} · <code>{activity.id}</code>
          <br />
          {tx(activity.phase)} · {fresh} · {fullLocation}
        </p>
      ) : (
        <button
          type="button"
          className="session-item"
          disabled={disabled}
          title={`${source} · ${fullLocation} · ${activity.leaf ?? activity.sessionId} · ${producer} · ${activity.id}`}
          onClick={() => onOpen(path, activity)}
        >
          <span className="session-info">
            <span className="session-title">
              {[activity.leaf, source].filter(Boolean).join(" · ")}
            </span>
            <span className="session-sub">
              {`${live ? tx(activity.phase) : fresh} · ${producer?.slice(0, 8)} · ${activity.id.slice(0, 8)}`}
            </span>
            {locationHint && (
              <span className="session-sub">{locationHint}</span>
            )}
          </span>
        </button>
      );
    return (
      <div
        className={
          activity.source === "terminal"
            ? "history-run history-terminal"
            : "history-run"
        }
      >
        {item}
      </div>
    );
  }

  const tooltip = [
    titleText,
    source,
    tx(activity.phase),
    fresh,
    fullLocation,
    activity.sessionId,
  ]
    .filter(Boolean)
    .join(" · ");

  const untitledFallback = !activity.sessionId
    ? t("Unattributed work")
    : disambiguate
      ? `${activity.source === "terminal" ? t("Terminal") : source} · ${activity.sessionId.slice(0, 6)}`
      : activity.source === "terminal"
        ? t("Terminal")
        : source;

  const secondaryLine = projectLabel
    ? titleText || (!activity.sessionId ? t("Unattributed work") : locationHint)
    : locationHint;
  const extraLocationLine =
    projectLabel && titleText && locationHint ? locationHint : "";

  return (
    <button
      type="button"
      className={`session-item activity-row ${live ? "running" : "stale-running"}`}
      disabled={disabled}
      title={tooltip}
      onClick={() => onOpen(path, activity)}
    >
      <span className="session-icon" aria-hidden="true">
        {renderSourceIcon(activity.source)}
      </span>
      <span className="session-info">
        <span className="activity-row-head">
          <span className="session-title">
            {projectLabel ? (
              <>
                {projectLabel.prefix && (
                  <span className="activity-project-prefix">
                    {projectLabel.prefix}
                    {projectLabel.separator}
                  </span>
                )}
                <span className="activity-project-name">
                  {projectLabel.name}
                </span>
              </>
            ) : (
              titleText || untitledFallback
            )}
          </span>
          <span className={`activity-badge${live ? "" : " stale"}`}>
            <span
              className={`status-dot ${live ? "live" : "busy"}`}
              aria-hidden="true"
            />
            <span>{badgeText}</span>
          </span>
        </span>
        {secondaryLine && <span className="session-sub">{secondaryLine}</span>}
        {extraLocationLine && (
          <span className="session-sub">{extraLocationLine}</span>
        )}
        {activity.history === "unavailable" && (
          <span className="session-sub">
            {t("History configuration differs; this activity is read-only.")}
          </span>
        )}
      </span>
    </button>
  );
}

/** Compact docked list of active Pi folders/sessions, never an execution control surface. */
export function ActivityList({
  value,
  project,
  knownPaths,
  error,
  opening,
  onOpen,
  represented,
  awaitingHistory,
  setup = false,
}: ActivityListProps & {
  represented?: ReadonlySet<string>;
  awaitingHistory?: boolean;
  setup?: boolean;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(true);
  const seen = new Set(represented);
  const projectKey = project ? canonicalPathKey(project) : undefined;
  const isCurrentProject = (path: string) =>
    projectKey !== undefined && canonicalPathKey(path) === projectKey;

  const visible = value?.projects
    .map((p) => {
      const { sessions, unlinked } = groupProjectActivity(
        isCurrentProject(p.path) ? p : undefined,
        seen,
        "discovery",
      );
      const rows = p.activities.filter(
        (a) => !seen.has(activityKey(p.path, a)),
      );
      return { path: p.path, rows, sessions, unlinked };
    })
    .filter((p) => p.rows.length || p.sessions.size || p.unlinked.length);
  // Independent project observations may arrive in a different order on
  // every poll. Keep the selected history prefix in place above other paths.
  if (awaitingHistory)
    visible?.sort(
      (a, b) =>
        Number(isCurrentProject(b.path)) - Number(isCurrentProject(a.path)),
    );
  const partial = !!error || value?.completeness === "partial";
  if (!visible?.length && !partial) return null;

  const allPaths = [
    ...(knownPaths ?? []),
    ...(project ? [project] : []),
    ...(visible?.map((p) => p.path) ?? []),
  ];
  let totalActivities = 0;
  let allCurrent = !partial;
  for (const item of visible ?? []) {
    const reports = [
      ...item.rows,
      ...[...item.sessions.values()].flat(),
      ...item.unlinked,
    ];
    totalActivities += reports.length;
    if (reports.some((a) => a.freshness !== "current")) allCurrent = false;
  }

  const includesCurrent =
    !project ||
    awaitingHistory ||
    Boolean(visible?.some((p) => isCurrentProject(p.path)));
  const heading =
    setup || includesCurrent ? t("Active folders") : t("Other folders");

  const row = (
    path: string,
    activity: Activity,
    grouped = false,
    projectLabel?: FolderLabel,
    disambiguate = false,
  ) => (
    <ActivityRow
      key={activityKey(path, activity)}
      path={path}
      activity={activity}
      opening={opening}
      onOpen={onOpen}
      grouped={grouped}
      projectLabel={projectLabel}
      disambiguate={disambiguate}
      stale={!!error}
    />
  );

  return (
    <section
      className={`lp-section activity-dock${open ? "" : " collapsed"}${setup ? " activity-dock-setup" : ""}`}
      aria-label={t("Active Pi work")}
    >
      <header className="lp-section-header activity-dock-header">
        <button
          type="button"
          className="lp-section-heading"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? (
            <FiChevronDown aria-hidden="true" />
          ) : (
            <FiChevronRight aria-hidden="true" />
          )}
          <span className="lp-section-title">{heading}</span>
          {totalActivities > 0 ? (
            <span
              className={`lp-live-pill${allCurrent ? "" : " stale"}`}
              aria-hidden="true"
            >
              <span className={`status-dot ${allCurrent ? "live" : "busy"}`} />
              {totalActivities}
            </span>
          ) : (
            partial && <span className="status-dot busy" aria-hidden="true" />
          )}
        </button>
      </header>
      <div className="lp-section-body activity-dock-body" hidden={!open}>
        {partial && (
          <p role="status" className="activity-dock-warning">
            <span className="status-dot busy" aria-hidden="true" />
            <span>
              {t(
                "Activity list may be incomplete; work not shown here may still be running.",
              )}
              {error ? ` (${error})` : ""}
            </span>
          </p>
        )}
        {visible?.map(({ path, rows, sessions, unlinked }) => {
          const label = shortestUniqueFolderLabel(path, allPaths);
          const singleCard =
            rows.length === 1 && sessions.size === 0 && unlinked.length === 0;
          if (singleCard) {
            return (
              <div key={path} className="activity-project-single">
                {row(path, rows[0], false, label, false)}
              </div>
            );
          }
          const projectTotal =
            rows.length +
            [...sessions.values()].reduce((n, list) => n + list.length, 0) +
            unlinked.length;
          const untitledRows = rows.filter(
            (a) => !a.title?.trim() && a.sessionId,
          ).length;
          return (
            <div key={path} className="activity-project-group">
              <div className="activity-project-header" title={path}>
                <FiFolder aria-hidden="true" />
                <span className="activity-project-label">
                  {label.prefix && (
                    <span className="activity-project-prefix">
                      {label.prefix}
                      {label.separator}
                    </span>
                  )}
                  <span className="activity-project-name">{label.name}</span>
                </span>
                <span className="activity-project-count">{projectTotal}</span>
              </div>
              {[...sessions]
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([id, reports]) => {
                  const title =
                    reports.find((a) => a.title?.trim())?.title?.trim() ||
                    t("Conversation {id}", { id });
                  return (
                    <div key={id} className="history-entry has-workflows">
                      <ConversationRow
                        chat={{ id, title }}
                        selected={false}
                        activityLabel={
                          !error &&
                          reports.some((a) => a.freshness === "current")
                            ? t("Working")
                            : t("Status out of date")
                        }
                        activityState={
                          !error &&
                          reports.some((a) => a.freshness === "current")
                            ? "live"
                            : "stale"
                        }
                        onOpen={() => {
                          if (!opening) onOpen(path, reports[0]);
                        }}
                      />
                      <SessionWorkDetails
                        label={t("Details")}
                        title={title}
                        count={reports.length}
                      >
                        {reports.map((a) => row(path, a, true))}
                      </SessionWorkDetails>
                    </div>
                  );
                })}
              {unlinked.length > 0 && (
                <details className="history-unlinked">
                  <summary>
                    <span
                      className="status-dot busy"
                      role="img"
                      aria-label={
                        !error &&
                        unlinked.some((a) => a.freshness === "current")
                          ? t("Working")
                          : t("Status out of date")
                      }
                    />
                    {t("Unattributed work")} · {unlinked.length}
                  </summary>
                  {unlinked.map((a) => row(path, a, true))}
                </details>
              )}
              {rows.map((a) =>
                row(path, a, false, undefined, untitledRows > 1),
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
