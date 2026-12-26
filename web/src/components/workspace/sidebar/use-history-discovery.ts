import { useLayoutEffect, useMemo, useRef } from "react";
import type { Activity } from "../../../../../src/service/contracts/activity.ts";
import { refusedAccess } from "../../../client/observation-read";
import {
  activityKey,
  groupProjectActivity,
} from "../../../navigation/project-activity";
import type { ActivityListProps } from "../ActivityList";

/** History keeps its last local session and unattributed work across incomplete reads.
 * Only this display projection is extended, never the gateway feed or a roster
 * that supplies actions. Its lifetime spans the sidebar's loading/loaded views. */
export function useHistoryDiscovery(
  discovery?: ActivityListProps,
  allowed = true,
) {
  const path = discovery?.project,
    value = discovery?.value,
    error = discovery?.error;
  const previous = useRef<{ path: string; epoch: string; reports: Activity[] }>(
    null,
  );
  const projection = useMemo(() => {
    if (
      !allowed ||
      !path ||
      !value ||
      refusedAccess(error) ||
      error === "stale"
    )
      return;
    const local = value.projects.find((p) => p.path === path);
    const activities = local?.activities ?? [];
    const incomplete = !!error || value.completeness !== "complete";
    const last = previous.current;
    const seen = new Set(activities.map((a) => activityKey(path, a)));
    const missing =
      incomplete && last?.path === path && last.epoch === value.epoch
        ? last.reports
            .filter((a) => !seen.has(activityKey(path, a)))
            .map((a) => ({ ...a, freshness: "stale" as const }))
        : [];
    const reports = [...activities, ...missing];
    const selected = { path, activities: reports };
    // Retain what both local surfaces can display. Incompatible terminals
    // remain discovery-only; the history grouping still excludes them.
    const groups = groupProjectActivity(selected, new Set(), "discovery");
    return {
      retained: error
        ? last?.path === path && last.epoch === value.epoch
          ? last
          : null
        : {
            path,
            epoch: value.epoch,
            reports: [...groups.sessions.values(), groups.unlinked].flat(),
          },
      value: missing.length
        ? {
            ...value,
            projects: local
              ? value.projects.map((p) => (p === local ? selected : p))
              : [...value.projects, selected],
          }
        : value,
    };
  }, [allowed, path, value, error]);
  useLayoutEffect(() => {
    previous.current = projection?.retained ?? null;
  }, [projection]);
  return useMemo(() => {
    if (!discovery || !path || !value) return discovery;
    if (refusedAccess(error)) return { ...discovery, value: undefined };
    // Changing observation identity retires the local prefix, not another
    // directory's independent (already freshness-bounded) discovery rows.
    return {
      ...discovery,
      value: projection?.value ?? {
        ...value,
        projects: value.projects.filter((p) => p.path !== path),
      },
    };
  }, [discovery, path, value, error, projection]);
}
