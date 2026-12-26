/** Readonly Git branch and dirty summary for the composer status line. */
import { useMemo } from "react";
import type { ConversationLocation } from "../../../src/service/contracts/models.ts";
import type { WorkbenchResult } from "../../../src/service/contracts/workbench.ts";
import type { ServiceClient } from "../../../src/service-client.ts";
import { useWorkbench } from "./use-workbench";

export type WorkspaceGit = {
  status: Extract<WorkbenchResult, { kind: "workspace-git" }>;
  client: Pick<ServiceClient, "workbenchRead">;
  location: ConversationLocation;
};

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
  const { id, cwd } = location ?? {};
  const status = read.value;
  return useMemo(
    () =>
      id && cwd && status?.kind === "workspace-git" && status.available
        ? { status, client, location: { id, cwd } }
        : undefined,
    [id, cwd, status, client],
  );
}
