/** Readonly Git branch and dirty summary for the composer status line. */
import type { ConversationLocation } from "../../../src/service/contracts/models.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import { useWorkbench } from "./use-workbench";

export type WorkspaceGit = Extract<
  NonNullable<ReturnType<typeof useWorkbench>["value"]>,
  { kind: "workspace-git" }
>;

export function useWorkspaceGit(
  client: Pick<ServiceClient, "workbenchRead">,
  location: ConversationLocation | null,
  interval = 5000,
): WorkspaceGit | undefined {
  const read = useWorkbench(
    client,
    location ? { kind: "workspace-git", location } : null,
    interval,
  );
  return read.value?.kind === "workspace-git" && read.value.available
    ? read.value
    : undefined;
}
