/** Compact tool and timeline labels. Round the total before splitting minutes
 * so a carry never produces a 60-second field. */
export function formatCompactDuration(
  ms: number | null | undefined,
  style: "step" | "timeline" = "step",
): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms < 0)
    return style === "timeline" ? "—" : "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  // The timeline retains tenths up to the first minute; steps only below 10s.
  if (ms < 10_000 || (style === "timeline" && ms < 59_950))
    return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}
