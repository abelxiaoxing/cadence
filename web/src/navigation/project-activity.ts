import type {
  Activity,
  ActivityProject,
} from "../../../src/service/contracts/activity.ts";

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
