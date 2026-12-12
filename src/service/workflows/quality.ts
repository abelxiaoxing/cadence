import {
  chmodSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ContractError } from "../contracts/core.ts";
import {
  type WorkflowProposal,
  workflowBuildPaths,
  workflowCovers,
} from "../contracts/workflow.ts";
import {
  committedPaths,
  contentsIdentityAsync,
  snapshotChanges,
  workingSnapshot,
} from "../workflow-git.ts";
import type { WorkflowRunner } from "./runner.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";
import type { WorkflowVerifier } from "./verifier.ts";
export async function polish(
  store: WorkflowStore,
  runner: WorkflowRunner,
  verifier: WorkflowVerifier,
  live: Live,
  cwd: string,
  p: WorkflowProposal,
) {
  const checkpoint = live.delivery
    ? live.verification.c0Checks?.candidate
    : undefined;
  const fixed = live.routing.acceptance;
  if (!fixed) throw new ContractError("stale");
  const changed =
    checkpoint && live.delivery
      ? await committedPaths(cwd, live.delivery.candidateBase(), checkpoint)
      : [...live.delivered];
  const documents = [
    ...(p.plan.documents ?? []),
    ...(live.routing.planned?.documents ?? []),
  ];
  const scope = changed.filter(
    (path) =>
      !Object.hasOwn(fixed.inputs, path) &&
      !Object.hasOwn(fixed.runner.files, path) &&
      !workflowCovers(
        [...documents, ...workflowBuildPaths(p.plan.build ?? [])],
        path,
      ) &&
      !path.endsWith(".md") &&
      !path.startsWith(".cadence/"),
  );
  let paths: string[] = [];
  let step: string | undefined;
  const base = live.delivery?.candidateBase();
  const originals = new Map<string, { bytes: Buffer; mode: number }>();
  // Direct working copies can contain the user's uncommitted edits. Keep
  // their actual pre-cleanup bytes in memory, never restore them from HEAD.
  if (!live.delivery)
    for (const path of [...scope]) {
      const file = join(cwd, path),
        stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && realpathSync(file) === file)
        originals.set(path, { bytes: readFileSync(file), mode: stat.mode });
      else scope.splice(scope.indexOf(path), 1);
    }
  let cleaned: string | undefined;
  if (scope.length) {
    const before = await workingSnapshot(cwd, scope);
    const work = await verifier.editAttempt(
      live,
      cwd,
      p,
      "quality-cleanup",
      "Consider the complete integrated change from " +
        (live.delivery?.candidateBase() ?? "the starting working copy") +
        " through " +
        (checkpoint ?? "the current files") +
        ". Inspect the complete diff with the fixed-revision changes tool when available. Make one bounded maintainability pass: remove duplication across assignments, clarify interfaces and names, and remove superseded temporary code. Zero edits is a successful outcome. Preserve behavior, documents and acceptance inputs. Files you may edit: " +
        JSON.stringify(scope),
      scope,
      "quality",
    );
    step = work.id;
    const after = await workingSnapshot(cwd, scope);
    paths = snapshotChanges(before.paths, after.paths);
    if (paths.some((path) => !scope.includes(path)))
      throw new ContractError("forbidden");
    if (paths.length) cleaned = await contentsIdentityAsync(cwd, paths);
  }
  const record = (reverted: boolean) => {
    live.run.quality = { changed: paths.length, reverted };
    store.persist(store.path(live.run.id, "quality.json"), {
      checkpoint: checkpoint ?? null,
      step: step ?? null,
      paths,
      reverted,
    });
    store.save(live);
  };
  record(false);
  if (!paths.length) return;
  return async () => {
    store.assertRunning(live);
    if (
      base !== live.delivery?.candidateBase() ||
      cleaned !== (await contentsIdentityAsync(cwd, paths))
    )
      return false;
    if (checkpoint && live.delivery) {
      await live.delivery.assertTip();
      await runner.gitStep(live, cwd, "restore-quality-edits", async (git) => {
        await git([
          "restore",
          "--source",
          checkpoint,
          "--staged",
          "--worktree",
          "--",
          ...paths.map((path) => ":(literal)" + path),
        ]);
      });
    } else {
      for (const path of paths) {
        const file = join(cwd, path),
          stat = lstatSync(file, { throwIfNoEntry: false });
        if (
          realpathSync(dirname(file)) !== dirname(file) ||
          (stat && !stat.isFile())
        )
          return false;
      }
      for (const path of paths) {
        const original = originals.get(path)!;
        writeFileSync(join(cwd, path), original.bytes);
        chmodSync(join(cwd, path), original.mode);
      }
    }
    record(true);
    return true;
  };
}
