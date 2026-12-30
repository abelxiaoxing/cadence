import { sanitizeText } from "../../worker-redaction.ts";
import type { GoalContract } from "../contracts/epic.ts";
import { workflowBoundary } from "../contracts/workflow.ts";
import { WorkflowRefusal } from "../workflow-git.ts";

export function validAssetPath(path: unknown, visual: boolean): path is string {
  return (
    typeof path === "string" &&
    !!path &&
    path === path.trim() &&
    Buffer.byteLength(path) <= 256 &&
    workflowBoundary(path) &&
    sanitizeText(path) === path &&
    !/[<>"|?*[\]]|(?:^|\/)(?:\.cadence|node_modules)(?:\/|$)|[. ](?:\/|$)/iu.test(
      path,
    ) &&
    (!visual || /\.(?:png|jpe?g|webp)$/iu.test(path))
  );
}

/** Only literal declarations in the admitted milestone acceptance count. Neither
 * a diff, a tool result nor a worker's report can enrol another file. */
export function declaredAssets(
  contract: GoalContract | undefined,
  milestoneIds?: readonly string[],
) {
  const visual = new Set<string>();
  const assets = new Set<string>();
  for (const { id, acceptance } of contract?.milestones ?? []) {
    if (milestoneIds && !milestoneIds.includes(id)) continue;
    if (!acceptance.includes("[")) continue;
    const required = new Set<string>();
    for (const match of acceptance.matchAll(
      /\[(visual-local|preserve-asset):([^[\]\r\n]*)(\]?)/gu,
    )) {
      const [, kind, path, end] = match;
      if (!end || !validAssetPath(path, kind === "visual-local"))
        throw new WorkflowRefusal(
          "invalid",
          `milestones.${id}.acceptance: ${kind} requires a plain checkout-relative file (visuals: PNG, JPEG or WebP).`,
        );
      if (kind === "visual-local") {
        required.add(path);
        if (required.size > 64)
          throw new WorkflowRefusal(
            "invalid",
            `milestones.${id}.acceptance: split visual evidence across milestones to fit the 64 verifier findings.`,
          );
        visual.add(path);
      }
      assets.add(path);
    }
  }
  return { visual: [...visual], assets: [...assets] };
}
