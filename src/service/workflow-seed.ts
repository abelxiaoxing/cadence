/** Evidence about a settled local delivery. No grants, Git writes, task
 * selection or execution are inherited from it. */
import {
  chmodSync,
  lstatSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { diagnosticText } from "../verification-diagnostics.ts";
import { sanitizeData, sanitizeText } from "../worker-redaction.ts";
import { readBounded, safeDirectory } from "../workspace.ts";
import {
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  list,
  parseWireJson,
} from "./contracts/core.ts";
import {
  type ContinuationInput,
  type DeliveryPlacement,
  decodeFrozenTestDefect,
  decodeWorkflowRun,
  deliveryOutcomes,
  effectiveVerificationMode,
  type FrozenTestDefect,
  isArchivedPlan,
  WORKFLOW_LIMITS,
  type WorkflowContinuation,
  type WorkflowPlan,
  workflowBoundary,
} from "./contracts/workflow.ts";
import { hash } from "./private-files.ts";
import { worktreeIdentity } from "./repository-coordination.ts";
import {
  AcceptanceInputError,
  amendedTest,
  fixturePath,
  proposalDigest,
  type RecordedBaseline,
  recordBaseline,
  runnerInputs,
  testPath,
} from "./workflow-acceptance.ts";
import {
  gitAnswer,
  gitRead,
  overlapping,
  repositoryIdentity,
  retainedDelta,
  retainedDeltaAsync,
  safeWorkflowFile,
  WorkflowRefusal,
} from "./workflow-git.ts";
import { readAcceptedWorkflow } from "./workflows/reader.ts";
import type { WorkflowStore } from "./workflows/store.ts";
import { type Live, RECORD_BYTES } from "./workflows/types.ts";

// Admission is synchronous. Bound the bytes read and the complete list shown
// to the approver, rather than accepting an undisclosed tail or partial file.
const SEED_BYTES = 64 * 1024 * 1024;
const PATH_BYTES = 32 * 1024;
interface SeedEntry {
  path: string;
  change: "added" | "changed" | "deleted";
  sha256: string | null;
  executable: boolean;
  amended?: string;
}
export interface ObservedSeed {
  source: string;
  projection: WorkflowContinuation;
  baseline: RecordedBaseline;
  original: WorkflowPlan;
  files: SeedEntry[];
}
function refuse(reason: string): never {
  throw new WorkflowRefusal("invalid", `continueFrom: ${reason}`);
}
function read(store: WorkflowStore, id: string, name: string) {
  const snap = store.files.read(store.path(id, name), RECORD_BYTES);
  return snap && parseWireJson(snap.bytes.toString("utf8"), RECORD_BYTES);
}

/** This lookup only identifies the signed-off terms, never a usable grant. */
export function sourceAgreement(store: WorkflowStore, id: string) {
  let accepted: ReturnType<typeof readAcceptedWorkflow>;
  try {
    accepted = readAcceptedWorkflow(store.files, store.root, id);
  } catch {
    refuse("no accepted delivery in this project for that run");
  }
  if (!accepted) refuse("no accepted delivery in this project for that run");
  if (accepted.kind !== "delivery" || !accepted.proposalId || !accepted.digest)
    return refuse("expected a code delivery");
  const p = store.readProposal(accepted.proposalId);
  if (
    isArchivedPlan(p.plan) ||
    p.id !== accepted.proposalId ||
    p.epoch !== accepted.epoch ||
    p.digest !== accepted.digest ||
    p.digest !==
      proposalDigest(p.plan, p.delivery, p.roleModels, p.continuation) ||
    p.plan.delivery !== "local-merge" ||
    p.plan.parallel ||
    p.roleModels?.planning ||
    !p.delivery
  )
    refuse("requires a current single-Engineer local delivery agreement");
  return p;
}

function verifySource(
  store: WorkflowStore,
  id: string,
  target: DeliveryPlacement["target"],
  cwd: string,
) {
  if (store.active.has(id))
    throw new WorkflowRefusal(
      "conflict",
      "continueFrom: source run is still active",
    );
  const run = decodeWorkflowRun(read(store, id, "state.json"));
  const d = run.delivery;
  if (
    run.id !== id ||
    run.phase !== "finished" ||
    !["failed", "canceled"].includes(run.status)
  )
    refuse("only failed or canceled settled deliveries can be continued");
  if (
    !d ||
    !d.workspace ||
    d.workspace.state !== "retained" ||
    d.workspace.mode !== "detached" ||
    d.preparation !== "ready" ||
    d.cleanup.status !== "retained" ||
    !["pending", "blocked"].includes(d.integration.status) ||
    d.integration.after !== null ||
    run.mergedCommit !== null ||
    d.acceptance ||
    run.tasks?.length ||
    d.artifacts?.length ||
    run.deviations?.length ||
    run.steps.some((s) => s.status === "unknown" || s.status === "running") ||
    read(store, id, "landing.json")
  )
    return refuse(
      "requires an unmerged retained integration with confirmed settlement",
    );
  const { head: initial, ...originalTarget } = d.binding.target;
  if (
    canonicalJson(target) !== canonicalJson(originalTarget) ||
    run.execution?.cwd !== cwd ||
    run.execution.checkoutRoot !== store.cwd
  )
    refuse("source project, folder or target branch differs");
  const source = join(store.worktreeRoot, id, "integration");
  if (d.worktreeRoot !== source || !safeDirectory(source))
    refuse("missing or misplaced worktree");
  const identity = worktreeIdentity(source);
  if (
    repositoryIdentity(source).repositoryIdentity !==
      target.repositoryIdentity ||
    realpathSync(gitRead(source, ["rev-parse", "--show-toplevel"]).trim()) !==
      realpathSync(source)
  )
    refuse("retained checkout does not belong to this repository");
  const ownership = store.path(id, "ownership");
  if (
    !store.files.directory(ownership) ||
    !readdirSync(ownership).some((name) => {
      if (!name.endsWith(".json")) return false;
      const token = decodeId(name.slice(0, -5));
      const row = read(store, id, `ownership/${name}`) as Record<
        string,
        unknown
      >;
      return (
        row?.schema === "cadence-workspace-observation/1" &&
        row.kind === "workspace" &&
        row.token === token &&
        row.resource === source &&
        row.epoch === run.epoch &&
        row.run === id &&
        row.root === store.cwd &&
        row.identity === identity
      );
    })
  )
    refuse("worktree ownership changed or cannot be proven");
  const { head, candidateBase } = d.workspace;
  // 2.5.8 records have no replay base. Only an untouched original HEAD is unambiguous.
  if (!candidateBase && initial !== head)
    refuse("the retained candidate's actual base was not recorded");
  const base = candidateBase ?? initial;
  if (
    gitAnswer(source, ["symbolic-ref", "-q", "HEAD"]) !== null ||
    gitRead(source, ["rev-parse", "--verify", "HEAD"]).trim() !== head ||
    (base !== head &&
      gitAnswer(source, ["merge-base", "--is-ancestor", base, head]) === null)
  )
    throw new WorkflowRefusal(
      "stale",
      "continueFrom: retained worktree HEAD or recorded base changed",
    );
  return { run, source, identity, base, head, candidateBase };
}

/** Invalid runner inputs are actionable proposal refusals. Read failures and
 * ownership errors keep their original meaning. */
function seedRunner(...args: Parameters<typeof runnerInputs>) {
  try {
    return runnerInputs(...args);
  } catch (error) {
    if (error instanceof AcceptanceInputError) refuse(error.message);
    throw error;
  }
}

function sourceBaseline(
  store: WorkflowStore,
  id: string,
  digest: string,
  redGreen: boolean,
  runner: RecordedBaseline["runner"],
) {
  const record = read(store, id, "acceptance-baseline.json");
  if (!record) refuse("no recorded acceptance baseline");
  const b = closed(record, [
    "digest",
    "runner",
    "frozenFiles",
    "tests",
    "redExcerpt",
  ]);
  // Multiple verify-green reports can add tests within the same delivery scope.
  const tests = list(b.tests, redGreen ? 32 : WORKFLOW_LIMITS.scope, (path) => {
    if (typeof path !== "string" || !workflowBoundary(path) || !testPath(path))
      return refuse("invalid retained test");
    return path;
  });
  if (
    (redGreen && !tests.length) ||
    new Set(tests).size !== tests.length ||
    !b.frozenFiles ||
    typeof b.frozenFiles !== "object" ||
    Array.isArray(b.frozenFiles)
  )
    return refuse("missing original test obligations");
  const frozenFiles = Object.fromEntries(
    Object.entries(b.frozenFiles).map(([path, value]) => {
      if (
        !workflowBoundary(path) ||
        !(tests.includes(path) || fixturePath(path))
      )
        refuse("invalid original frozen input");
      return [path, decodeHash(value)];
    }),
  );
  if (canonicalJson(b.runner) !== canonicalJson(runner))
    refuse("pinned runner/link path or package script changed");
  const fixed = recordBaseline(digest, runner, tests, frozenFiles, "");
  if (
    fixed.digest !== b.digest ||
    // A failed verify-green candidate releases all pins while retaining paths.
    ((redGreen || Object.keys(frozenFiles).length > 0) &&
      tests.some((path) => !Object.hasOwn(frozenFiles, path)))
  )
    refuse("original acceptance baseline does not match the agreement");
  return fixed;
}

function bytesAt(source: string, path: string, remaining: number) {
  const file = safeWorkflowFile(source, path);
  const st = lstatSync(file);
  if (st.size > remaining) refuse("preserved work exceeds the seed byte limit");
  const bytes = readBounded(file, st.size);
  if (!bytes || bytes.length !== st.size) throw new ContractError("stale");
  return {
    bytes,
    executable: process.platform !== "win32" && !!(st.mode & 0o111),
  };
}
function manifest(
  source: string,
  delta: ReturnType<typeof retainedDelta>,
  secrets: readonly string[],
): SeedEntry[] {
  const paths = [...delta.keys()].sort();
  if (!paths.length) refuse("empty worktree delta");
  if (
    paths.length > WORKFLOW_LIMITS.scope ||
    Buffer.byteLength(JSON.stringify(paths)) > PATH_BYTES
  )
    refuse("preserved path list exceeds the seed limit");
  // A file and its descendant cannot coexist in a seed. Detect both directions
  // of a type change before probing either path through a non-directory.
  for (const path of paths) {
    if (!workflowBoundary(path) || sanitizeText(path, secrets) !== path)
      refuse("protected or invalid preserved path");
    for (
      let parent = posix.dirname(path);
      parent !== ".";
      parent = posix.dirname(parent)
    )
      if (delta.has(parent))
        refuse("cannot safely restore a file/directory replacement");
  }
  let remaining = SEED_BYTES;
  return paths.map((path) => {
    const change = delta.get(path)!;
    if (change === "deleted") {
      if (lstatSync(safeWorkflowFile(source, path), { throwIfNoEntry: false }))
        refuse("ambiguous deleted file");
      return { path, change, sha256: null, executable: false };
    }
    const { bytes, executable } = bytesAt(source, path, remaining);
    remaining -= bytes.length;
    return { path, change, sha256: hash(bytes), executable };
  });
}

function settlementDigest(
  base: string,
  baseline: RecordedBaseline,
  files: SeedEntry[],
) {
  return hash(canonicalJson({ base, baseline: baseline.digest, files }));
}

/** Only publication may default to a saved suggestion. Subsequent observations
 * receive the exact decision, including the absence of any amendment. */
export function selectAmendment(
  store: WorkflowStore,
  id: string,
  choice: ContinuationInput["amendment"],
) {
  if (choice === "unchanged") return;
  const value =
    choice === undefined ? read(store, decodeId(id), "defect.json") : choice;
  return value === undefined ? undefined : decodeFrozenTestDefect(value);
}

/** Classify the same delta at settlement and publication. A verify-green,
 * command, or preserve agreement has no red stage; its tests are ordinary work,
 * not frozen inputs. */
function classifySeed(
  files: SeedEntry[],
  baseline: RecordedBaseline,
  managed: string[],
  redGreen: boolean,
) {
  const frozen = redGreen ? Object.keys(baseline.frozenFiles).sort() : [];
  const all = files.map((f) => f.path);
  if (frozen.some((path) => !all.includes(path)))
    refuse("missing original frozen tests or fixtures");
  if (overlapping([...baseline.runner.protected, ...managed], all).length)
    refuse("pinned runner/link path or package script changed");
  for (const { path, sha256 } of files) {
    if (frozen.includes(path)) {
      if (baseline.frozenFiles[path] !== sha256)
        refuse("frozen input changed: " + path);
    } else if (
      redGreen &&
      baseline.tests.length &&
      (testPath(path) || fixturePath(path))
    )
      refuse("unclassified test or fixture: " + path);
  }
  return { all, frozen };
}

/** Compute, but never write, the exact amended hashes against the original bytes. */
function amendedHashes(
  source: string,
  baseline: RecordedBaseline,
  amendment: FrozenTestDefect,
  secrets: readonly string[],
) {
  if (
    sanitizeData(amendment, secrets) !== canonicalJson(amendment) ||
    amendment.changes.some((c) => !Object.hasOwn(baseline.frozenFiles, c.path))
  )
    refuse(
      "amendment must contain only public text for original frozen inputs",
    );
  const hashes = new Map<string, string>();
  for (const path of new Set(amendment.changes.map((c) => c.path))) {
    const { bytes } = bytesAt(source, path, SEED_BYTES);
    if (hash(bytes) !== baseline.frozenFiles[path])
      throw new ContractError("stale");
    try {
      hashes.set(
        path,
        hash(
          amendedTest(
            bytes,
            amendment.changes.filter((c) => c.path === path),
          ),
        ),
      );
    } catch (e) {
      refuse(
        `amendment for ${path}: ${e instanceof Error ? e.message : "invalid"}`,
      );
    }
  }
  return hashes;
}

/** Settlement evidence is advisory for diagnostics, but a new run must not
 * adopt edits made to a current-format source after it settled. */
export async function recordRetainedDelta(store: WorkflowStore, live: Live) {
  const delivery = live.delivery;
  if (!delivery) return;
  const root = delivery.view.worktreeRoot;
  await delivery.assertTip(root);
  const base = delivery.candidateBase();
  const links = store.confirmedLinks(live, root);
  const delta = await retainedDeltaAsync(root, base, links);
  delivery.assertWorkspace(root);
  const secrets = store.secrets();
  const paths = [...delta.keys()]
    .filter(
      (path) => workflowBoundary(path) && sanitizeText(path, secrets) === path,
    )
    .sort();
  store.recordDelivered(live, paths);
  const observation = {
    added: [] as string[],
    changed: [] as string[],
    deleted: [] as string[],
  };
  for (const path of paths) observation[delta.get(path)!].push(path);
  store.keep(store.path(live.run.id, "changes.json"), observation);
  if (
    !live.routing.acceptance ||
    live.run.tasks?.length ||
    live.landing.merging ||
    !delta.size
  )
    return;
  const files = manifest(root, delta, secrets);
  const { acceptance, suggestion } = live.routing;
  const redGreen =
    !!live.proposal &&
    effectiveVerificationMode(live.proposal.plan) === "red-green" &&
    deliveryOutcomes(live.proposal.plan).some((o) => o.kind === "behavior");
  const { frozen } = classifySeed(files, acceptance, links, redGreen);
  if (
    !live.proposal ||
    canonicalJson(
      seedRunner(root, store.cwdRelative(live), live.proposal.plan, links),
    ) !== canonicalJson(acceptance.runner)
  )
    refuse("pinned runner/link path or package script changed");
  live.run.retained = {
    digest: settlementDigest(base, acceptance, files),
    files: files.length,
    frozen: frozen.length,
    changes: {
      added: observation.added.length,
      changed: observation.changed.length,
      deleted: observation.deleted.length,
    },
  };
  if (!suggestion) return;
  try {
    amendedHashes(root, acceptance, suggestion, secrets);
    if (store.keep(store.path(live.run.id, "defect.json"), suggestion)) {
      live.run.retained.suggestion = {
        reason: diagnosticText(suggestion.reason, 512, secrets),
        replacements: suggestion.changes.length,
      };
      live.notes.push(
        "Frozen test defect reported. Review the proposed replacements in a new continuation agreement; no change was applied.",
      );
      return;
    }
  } catch (error) {
    if (error instanceof WorkflowRefusal) live.notes.push(error.detail);
  }
  live.notes.push(
    "The test suggestion was not saved. Continue with the original frozen inputs or propose exact corrections.",
  );
}

export function observeContinuationSeed(
  store: WorkflowStore,
  plan: WorkflowPlan,
  placement: DeliveryPlacement,
  cwd: string,
  amendment?: FrozenTestDefect,
): ObservedSeed {
  const id = decodeId(plan.continueFrom);
  const { run, source, identity, base, head, candidateBase } = verifySource(
    store,
    id,
    placement.target,
    cwd,
  );
  const prior = sourceAgreement(store, id);
  if (
    prior.epoch !== run.epoch ||
    prior.cwd !== cwd ||
    canonicalJson(prior.delivery) !== canonicalJson(placement)
  )
    refuse("original agreement context differs");
  const original = prior.plan;
  // Only additive checks are allowed. This also binds exact choices, conditions,
  // setup, installation policy, runner templates and pre-edit checks on every hop.
  if (
    canonicalJson({ ...original, continueFrom: id, checks: plan.checks }) !==
      canonicalJson(plan) ||
    original.checks.some(
      (c, i) =>
        !plan.checks[i] || canonicalJson(c) !== canonicalJson(plan.checks[i]),
    )
  )
    refuse(
      "keep all original agreement terms and checks; use only continueFrom for the original plan",
    );
  const redGreen =
    effectiveVerificationMode(original) === "red-green" &&
    deliveryOutcomes(original).some((o) => o.kind === "behavior");
  const links = store.retainedLinks(id, source);
  const managed = (plan.links ?? []).map((l) => l.path).sort();
  if (canonicalJson(links.sort()) !== canonicalJson(managed))
    refuse("retained dependency link identity changed");
  const secrets = store.secrets();
  const files = manifest(source, retainedDelta(source, base, links), secrets);
  const project = relative(store.cwd, cwd).split(sep).join("/");
  const runner = seedRunner(source, project, original, links);
  const baseline = sourceBaseline(store, id, prior.digest, redGreen, runner);
  if (
    candidateBase &&
    run.retained?.digest !== settlementDigest(base, baseline, files)
  )
    throw new WorkflowRefusal(
      "stale",
      "continueFrom: retained work or baseline changed after settlement",
    );
  const { all, frozen } = classifySeed(files, baseline, managed, redGreen);
  if (amendment && !redGreen)
    refuse("amendment applies only to frozen red-green tests");
  if (plan.checks.length > original.checks.length) {
    const effective = seedRunner(source, project, plan, links);
    if (overlapping(effective.protected, all).length)
      refuse("additional check runner overlaps preserved work");
    // package.json is mixed-purpose. Compare only the scripts reached by
    // this agreement (including nested and pre/post scripts) with its real base.
    const manifestPath = posix.join(project, "package.json");
    const pkg = files.find((f) => f.path === manifestPath);
    if (pkg) {
      const before = seedRunner(source, project, plan, links, () =>
        pkg.change === "added"
          ? undefined
          : gitRead(source, ["cat-file", "blob", `${base}:${manifestPath}`]),
      );
      if (canonicalJson(before.scripts) !== canonicalJson(effective.scripts))
        refuse("additional check runner package script changed");
    }
  }
  if (amendment) {
    const hashes = amendedHashes(source, baseline, amendment, secrets);
    for (const entry of files) {
      const amended = hashes.get(entry.path);
      if (amended) entry.amended = amended;
    }
  }
  const digest = hash(canonicalJson({ id, identity, base, head, files }));
  const projection = {
    runId: id,
    base,
    digest,
    files: all,
    deleted: files.filter((f) => f.sha256 === null).map((f) => f.path),
    frozen,
    agreement: prior.digest,
    baseline: baseline.digest,
    ...(amendment ? { amendment } : {}),
  };
  return { source, projection, baseline, original, files };
}

export function applySeedStage(
  cwd: string,
  seed: ObservedSeed,
  stage: "tests" | "implementation",
) {
  for (const { path, sha256, change, amended, executable } of seed.files) {
    if (seed.projection.frozen.includes(path) !== (stage === "tests")) continue;
    const dst = safeWorkflowFile(cwd, path);
    const present = lstatSync(dst, { throwIfNoEntry: false });
    if (change === "added" ? present : !present)
      throw new ContractError("stale");
    if (sha256 === null) {
      if (
        lstatSync(safeWorkflowFile(seed.source, path), {
          throwIfNoEntry: false,
        })
      )
        throw new ContractError("stale");
      unlinkSync(dst);
      continue;
    }
    const file = bytesAt(seed.source, path, SEED_BYTES);
    if (hash(file.bytes) !== sha256 || file.executable !== executable)
      throw new ContractError("stale");
    const contents = amended
      ? amendedTest(
          file.bytes,
          seed.projection.amendment!.changes.filter((c) => c.path === path),
        )
      : file.bytes;
    if (hash(contents) !== (amended ?? sha256))
      throw new ContractError("stale");
    if (!safeDirectory(dirname(dst), true))
      throw new ContractError("forbidden");
    // Never write through a replaced link or hardlinked target.
    if (present) unlinkSync(safeWorkflowFile(cwd, path));
    writeFileSync(dst, contents, { flag: "wx" });
    if (process.platform !== "win32")
      chmodSync(dst, executable ? 0o755 : 0o644);
  }
}

/** The checked-out bytes (including the approved amendments and mode) must
 * be exactly the approved manifest when the Engineer takes over. */
export function assertRestoredSeed(cwd: string, seed: ObservedSeed) {
  for (const f of seed.files) {
    if (f.sha256 === null) {
      if (lstatSync(safeWorkflowFile(cwd, f.path), { throwIfNoEntry: false }))
        throw new ContractError("stale");
      continue;
    }
    const { bytes, executable } = bytesAt(cwd, f.path, SEED_BYTES);
    if (hash(bytes) !== (f.amended ?? f.sha256) || executable !== f.executable)
      throw new ContractError("stale");
  }
}
