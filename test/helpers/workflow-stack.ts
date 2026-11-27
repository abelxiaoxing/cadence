/** Typed test-only assembly of the real workflow collaborator DAG for unit tests
 * that stub storage, workers, or Git without starting a real owner or filesystem root. */
import { join } from "node:path";
import type { HostCapacity } from "../../src/service/host-capacity.ts";
import type { LandingLog, MergeQueue } from "../../src/service/merge-queue.ts";
import { WorkflowStore } from "../../src/service/workflows/store.ts";
import type {
  KnowledgeState,
  Landed,
  LandingState,
  Live,
  Offer,
  RoutingState,
  Taken,
  VerificationState,
} from "../../src/service/workflows/types.ts";
import {
  assembleWorkflowCollaborators,
  Workflows,
} from "../../src/service/workflows.ts";

export interface WorkflowStackInit {
  cwd: string;
  root: string;
  o: Record<string, unknown>;
  active?: Map<string, Live>;
  hostCapacity?: HostCapacity;
  queue?: MergeQueue<Offer, Taken>;
  landings?: LandingLog<Landed>;
}

export function livePhases(overrides?: {
  routing?: RoutingState;
  verification?: VerificationState;
  knowledge?: KnowledgeState;
  landing?: LandingState;
}) {
  return {
    routing: { ...overrides?.routing } as RoutingState,
    verification: { ...overrides?.verification } as VerificationState,
    knowledge: { ...overrides?.knowledge } as KnowledgeState,
    landing: { ...overrides?.landing } as LandingState,
  };
}

export function createWorkflowStack(init: WorkflowStackInit) {
  const store = Object.create(WorkflowStore.prototype) as WorkflowStore;
  Object.assign(store, {
    cwd: init.cwd,
    root: init.root,
    o: init.o,
    active: init.active ?? new Map<string, Live>(),
    worktreeRoot: join(init.root, "worktrees"),
  });
  const workflows = Object.create(Workflows.prototype) as Workflows;
  const stack = assembleWorkflowCollaborators(
    store,
    (live, req) => workflows.execute(live, req),
    {
      hostCapacity: init.hostCapacity,
      queue: init.queue,
      landings: init.landings,
    },
  );
  Object.assign(workflows, { o: init.o, ...stack });
  return { workflows, ...stack };
}
