/** Legacy readonly task-history workspace observation and seed derivation.
 * Keeps sidebar legacy task discovery active even while viewing modern chat
 * routes, while short-circuiting task-only seeds/runs to stable constants. */
import { useMemo } from "react";
import type { ProjectEntry } from "../../../src/service/contracts/gateway.ts";
import {
  compareSequence,
  type RunProjection,
} from "../../../src/service-contract.ts";
import type { BrowserClient } from "../client/browser";
import type { ObservationAccess } from "../client/observer";
import type { useProjectObservation } from "../client/use-project-observation";
import { useRetainedTaskWorkspace } from "../client/use-retained-task-workspace";
import type { useWorkspace } from "../client/use-workspace";
import { useT } from "../i18n/locale";
import type { ListRequest, ReadCursor } from "../types";
import type { ViewSelection } from "./use-app-navigation";

export const EMPTY_RUNS: readonly RunProjection[] = Object.freeze([]);

export function useLegacyTaskConnection({
  api,
  project,
  access,
  nav,
  execution,
  workspace,
  independent,
  executionEpoch,
  observeExecution,
  wrongWorkspace,
  signInRequired,
  executionStopped,
  entryError,
  projectError,
  viewerError,
}: {
  api: BrowserClient;
  project?: ProjectEntry;
  access: ObservationAccess;
  nav: Pick<ViewSelection, "taskId" | "scope" | "selectedSnapshot" | "detail">;
  execution: ReturnType<typeof useProjectObservation>;
  workspace: ReturnType<typeof useWorkspace>;
  independent: boolean;
  executionEpoch: string | null;
  observeExecution: boolean;
  wrongWorkspace: boolean;
  signInRequired: boolean;
  executionStopped: boolean;
  entryError?: string;
  projectError?: string;
  viewerError?: string;
}) {
  const { t, tx } = useT();

  const retained = useRetainedTaskWorkspace(
    independent && !signInRequired ? project?.id : undefined,
    nav.taskId,
    execution.value?.workspaceId,
    execution.value?.epoch,
    access,
  );
  const viewerHistoryWorkspace =
    observeExecution &&
    !wrongWorkspace &&
    !signInRequired &&
    (!project || workspace.workspace?.epoch === executionEpoch)
      ? workspace.workspace
      : undefined;
  const historyWorkspace = independent
    ? retained.history?.workspace
    : viewerHistoryWorkspace;
  const historyClient = retained.history?.client ?? api.client;
  const historyKey = `${independent ? "retained" : "viewer"}:${project?.id ?? "direct"}:${historyWorkspace?.epoch ?? ""}:${historyWorkspace?.storeId ?? ""}`;

  const isLegacyTask = nav.taskId !== null;

  // Scope/epoch selection can change before the previous observer's cleanup.
  // Never borrow another task's snapshot (including just its watermark).
  const candidate = workspace.observation?.snapshot;
  const taskObservation =
    isLegacyTask &&
    candidate?.scope.kind === "task" &&
    candidate.scope.id === nav.taskId &&
    candidate.storeId === viewerHistoryWorkspace?.storeId &&
    candidate.epoch === workspace.epoch &&
    (!project || candidate.epoch === executionEpoch)
      ? workspace.observation
      : undefined;

  // A deep link may pin an older commit but cannot invent a watermark or
  // borrow an anchor from a different store/scope.
  const historical = retained.history?.workspace;
  const anchorMismatch =
    isLegacyTask &&
    !!historical &&
    ((!!nav.selectedSnapshot &&
      compareSequence(nav.selectedSnapshot, historical.committedSeq) > 0) ||
      (!!nav.detail &&
        (nav.detail.storeId !== historical.storeId ||
          nav.detail.scope.kind !== nav.scope?.kind ||
          nav.detail.scope.id !== nav.scope?.id ||
          compareSequence(nav.detail.snapshotSeq, historical.committedSeq) >
            0)));
  const historyError =
    retained.error ??
    (anchorMismatch
      ? "History anchor does not match the selected workspace"
      : undefined);
  const snapshotSeq =
    isLegacyTask && historyWorkspace && !anchorMismatch
      ? (nav.selectedSnapshot ??
        taskObservation?.snapshot.committedSeq ??
        historyWorkspace.committedSeq)
      : undefined;
  const storeId = historyWorkspace?.storeId;
  const unavailableReason =
    historyError ??
    entryError ??
    projectError ??
    viewerError ??
    (signInRequired
      ? "Sign-in required"
      : executionStopped
        ? execution.readiness === "stopped"
          ? "Execution stopped"
          : "Execution not started"
        : undefined);
  const historyPlaceholder = unavailableReason
    ? t("History unavailable: {reason}.", {
        reason: tx(unavailableReason),
      })
    : t("Reading history…");

  const scope = nav.scope;
  const seed = useMemo<ListRequest | null>(
    () =>
      isLegacyTask && scope && storeId && snapshotSeq
        ? {
            storeId,
            scope,
            snapshotSeq,
            reader: "messages",
            after: null,
            limit: 50,
          }
        : null,
    [isLegacyTask, scope, storeId, snapshotSeq],
  );
  const searchSeed = useMemo<ReadCursor | null>(
    () =>
      isLegacyTask && scope && storeId && snapshotSeq
        ? {
            storeId,
            scope,
            snapshotSeq,
            query: null,
            recordId: null,
            recordVersion: null,
            field: null,
            offset: 0,
          }
        : null,
    [isLegacyTask, scope, storeId, snapshotSeq],
  );
  const runs: readonly RunProjection[] = isLegacyTask
    ? (taskObservation?.snapshot.runs ?? EMPTY_RUNS)
    : EMPTY_RUNS;

  return {
    retained,
    viewerHistoryWorkspace,
    historyClient,
    historyKey,
    taskObservation,
    historyError,
    snapshotSeq,
    historyPlaceholder,
    seed,
    searchSeed,
    runs,
  };
}
