/** Owner-only preparation in the normal integration worktree, before the
 * Engineer starts. A failing preparation never opens an editing session. */
import { ContractError, canonicalJson } from "../contracts/core.ts";
import {
  scopeEncodedBytes,
  WORKFLOW_LIMITS,
  type WorkflowProposal,
} from "../contracts/workflow.ts";
import { recordBaseline, runnerInputs } from "../workflow-acceptance.ts";
import {
  assertWorkflowScope,
  overlapping,
  WorkflowRefusal,
} from "../workflow-git.ts";
import {
  applySeed,
  assertRestoredSeed,
  observeContinuationSeed,
} from "../workflow-seed.ts";
import { assertBaseline, observeRunner } from "./acceptance.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";

export function assertSeedCurrent(
  store: WorkflowStore,
  live: Live,
  p: WorkflowProposal,
) {
  if (!live.seed || !p.delivery || !p.continuation)
    throw new ContractError("stale");
  const current = observeContinuationSeed(store, p.plan, p.delivery, p.cwd);
  if (
    canonicalJson(current.projection) !== canonicalJson(p.continuation) ||
    canonicalJson(live.seed.projection) !== canonicalJson(p.continuation)
  )
    throw new WorkflowRefusal(
      "stale",
      "continueFrom: source changed since approval",
    );
}

export async function restoreContinuation(
  store: WorkflowStore,
  runner: WorkflowRunner,
  live: Live,
  p: WorkflowProposal,
) {
  const { delivery, seed } = live;
  if (!delivery || !seed || p.plan.parallel || live.run.roleModels?.planning)
    throw new ContractError("stale");
  const cwd = delivery.view.worktreeRoot;
  const { base, files, runId } = seed.projection;
  const links = () => store.confirmedLinks(live, cwd);
  const bindings = async () => {
    if ((await delivery.assertTip()) !== base) throw new ContractError("stale");
    store.assertRunning(live);
  };
  await bindings();
  // Setup cannot leave product changes for the owner to overwrite or adopt.
  await assertWorkflowScope(cwd, [], links());
  const inputs = observeRunner(store, live, live, cwd, p);
  const protectedPaths = [
    ...inputs.protected,
    ...(p.plan.links ?? []).map((l) => l.path),
  ];
  if (
    overlapping(protectedPaths, files).length ||
    canonicalJson(
      runnerInputs(cwd, store.cwdRelative(live), seed.original, links()),
    ) !== canonicalJson(seed.baseline.runner)
  )
    throw new WorkflowRefusal(
      "forbidden",
      "continueFrom: acceptance runner differs from the source agreement",
    );
  const fixed = recordBaseline(p.digest, inputs, seed.baseline.tests, {});
  assertBaseline(store, live, cwd, p, live, fixed);
  assertSeedCurrent(store, live, p);
  delivery.assertWorkspace(cwd);
  store.assertRunning(live);
  store.write(store.path(live.run.id, "acceptance-baseline.json"), fixed);
  applySeed(cwd, seed);
  await bindings();
  const restored = await assertWorkflowScope(cwd, files, links());
  if (canonicalJson(restored.sort()) !== canonicalJson(files))
    throw new ContractError("stale");
  assertBaseline(store, live, cwd, p, live, fixed);
  assertRestoredSeed(cwd, seed);
  store.write(store.path(live.run.id, "continuation.json"), {
    manifest: seed.files,
    ...seed.projection,
    approved: p.digest,
    restoredBaseline: fixed.digest,
  });
  const restoredScopeBytes = scopeEncodedBytes(files);
  if (
    files.length > WORKFLOW_LIMITS.scope ||
    restoredScopeBytes > WORKFLOW_LIMITS.scopeBytes
  )
    throw new WorkflowRefusal(
      "invalid",
      `Restored continuation scope (${files.length} files, ${restoredScopeBytes} bytes) exceeds delivery scope limit (${WORKFLOW_LIMITS.scope} files / ${WORKFLOW_LIMITS.scopeBytes} bytes).`,
    );
  live.routing.acceptance = fixed;
  live.run.scope = files.slice();
  store.recordDelivered(live, files);
  runner.checkpoint(
    live,
    "seed-continuation",
    `Restored ${files.length} files from ${runId} without editing the original worktree.`,
  );
}
