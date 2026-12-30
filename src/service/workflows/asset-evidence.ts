/** Owner observations only. Never read a previous checkout, ask Git to filter or
 * add a file, or infer generation, approval or durability from a worker report. */
import { createHash } from "node:crypto";
import { constants, lstatSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { epicCheckpointRef, isEpicLedgerV2 } from "../contracts/epic.ts";
import {
  committedPaths,
  gitRun,
  gitText,
  overlapping,
  safeWorkflowFile,
  WorkflowRefusal,
} from "../workflow-git.ts";
import { declaredAssets } from "./asset-declarations.ts";
import type { WorkflowStore } from "./store.ts";
import { type GitCommand, type Live, OBJECT } from "./types.ts";
import { matchesScopePattern } from "./write-scope-guard.ts";

function contractOf(live: Live) {
  return (
    live.activeAgreement?.contract ??
    (live.epic && !isEpicLedgerV2(live.epic)
      ? live.epic.contract
      : undefined) ??
    live.proposal?.plan.contract
  );
}

export function protectedAssets(live: Live) {
  return declaredAssets(contractOf(live)).assets;
}

/** Even a non-forced checkout can overwrite ignored or filter-hidden bytes. */
export async function detachedCheckout(
  live: Live,
  cwd: string,
  store: Pick<WorkflowStore, "secrets">,
  commit: string,
  git: GitCommand,
) {
  const args = ["checkout"];
  const paths = protectedAssets(live);
  if (paths.length) {
    await guardAssets(live, cwd, store, paths, { overwriteWith: commit });
    args.push("--no-overwrite-ignore");
  }
  await git([...args, "--detach", commit]);
}

/** A tree entry alone (or Git's stat cache, an LFS pointer or a clean filter)
 * is not proof the actual bytes on disk can be recovered. -l asks Git for
 * object sizes too: a missing blob has BAD size and cannot be a witness. */
async function blobs(cwd: string, commit: string, paths: readonly string[]) {
  if (!OBJECT.test(commit)) throw new Error("Unverified commit");
  const result = new Map<string, string>();
  const tree = await gitText(cwd, [
    "--literal-pathspecs",
    "ls-tree",
    "-lz",
    commit,
    "--",
    ...paths,
  ]);
  for (const row of tree.split("\0")) {
    const entry = /^100(?:644|755) blob ([a-f0-9]+) +\d+\t(.+)$/u.exec(row);
    if (entry && OBJECT.test(entry[1])) result.set(entry[2], entry[1]);
  }
  return result;
}

async function matchesBlob(file: string, stat: Stats, oid: string) {
  const same = (s: Stats) =>
    s.isFile() &&
    s.nlink === 1 &&
    s.ino === stat.ino &&
    s.dev === stat.dev &&
    s.size === stat.size &&
    s.ctimeMs === stat.ctimeMs &&
    s.mtimeMs === stat.mtimeMs;
  const handle = await open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!same(await handle.stat())) return false;
    const hash = createHash(oid.length === 64 ? "sha256" : "sha1");
    hash.update(`blob ${stat.size}\0`);
    const buffer = Buffer.alloc(Math.min(stat.size, 256 * 1024));
    let left = stat.size;
    while (left) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(left, buffer.length),
        null,
      );
      if (!bytesRead) return false;
      hash.update(buffer.subarray(0, bytesRead));
      left -= bytesRead;
    }
    return (
      hash.digest("hex") === oid &&
      same(await handle.stat()) &&
      same(lstatSync(file))
    );
  } finally {
    await handle.close();
  }
}

async function observed(cwd: string, path: string, blob?: string, git = true) {
  try {
    const file = safeWorkflowFile(cwd, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (!stat.isFile() || stat.nlink !== 1) return "unsafe";
    if (blob)
      return (await matchesBlob(file, stat, blob))
        ? "saved, committed"
        : "saved, changed vs HEAD";
    if (!git) return "saved, no Git evidence";
    const ignored = await gitRun(cwd, ["check-ignore", "--", path]);
    if (ignored.code === 0) return "saved, ignored";
    if (ignored.code === 1) return "saved, not committed (untracked or staged)";
  } catch {
    // Never echo raw filesystem errors or treat failed observations as absence.
  }
  return "unsafe or unreadable";
}

/** Re-resolve on each fresh launch, including resumed slices. The authority is
 * the exact checkpoint ref and commit, not a path or a copied evidence string. */
export async function assetEvidence(
  live: Live,
  cwd: string,
  store: Pick<WorkflowStore, "secrets">,
  integrated?: string,
  assignmentScope?: readonly string[],
) {
  const contract = contractOf(live);
  const declarations = declaredAssets(contract).assets;
  if (!declarations.length) return "";
  const ledger = live.epic;
  const waves = ledger?.waves.filter(
    (w) =>
      w.index === ledger.currentWave ||
      w.status === "done" ||
      w.status === "merged",
  );
  const paths = new Set<string>();
  const sources = new Map<string, { index: number; commit: string }>();
  if (waves && ledger) {
    for (const wave of waves.reverse()) {
      const ids =
        "milestoneIds" in wave ? wave.milestoneIds : [wave.milestoneId];
      for (const path of declaredAssets(contract, ids).assets) {
        paths.add(path);
        if (
          wave.index < ledger.currentWave &&
          wave.checkpointCommit &&
          wave.checkpointRef === epicCheckpointRef(ledger.epicId, wave.index) &&
          !sources.has(path)
        )
          sources.set(path, {
            index: wave.index,
            commit: wave.checkpointCommit,
          });
      }
    }
  } else {
    for (const path of declarations) paths.add(path);
  }
  if (assignmentScope) {
    for (const path of paths)
      if (!assignmentScope.some((allow) => matchesScopePattern(allow, path)))
        paths.delete(path);
  }
  if (!paths.size) return "";
  const shown = [...paths].slice(0, 8);
  const lines = [
    "Declared assets (checkout-relative observations, not generation, review or approval):",
  ];
  try {
    const ownerHead = await live.delivery?.assertTip(cwd);
    const head =
      ownerHead ??
      (await gitRun(cwd, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
    const current = head ? await blobs(cwd, head, shown) : undefined;
    if (head) lines.push(`HEAD ${head}`);
    const picked =
      integrated && integrated !== head
        ? await blobs(cwd, integrated, shown)
        : current;
    const prior = new Map<number, Map<string, string> | undefined>();
    let bytes = Buffer.byteLength(lines.join("\n"));
    let omitted = paths.size;
    for (const path of shown) {
      const blob = current?.get(path);
      const status = await observed(cwd, path, blob, !!head);
      let line = `${JSON.stringify(path)}: ${status}${blob ? `; HEAD blob=${blob}` : ""}`;
      if (integrated)
        line +=
          status === "saved, committed" && blob && blob === picked?.get(path)
            ? `; HEAD blob integrated at ${integrated}`
            : "; matching integration not confirmed";
      const source = sources.get(path);
      if (source && ledger) {
        const { index, commit } = source;
        if (!prior.has(index)) {
          const ref = epicCheckpointRef(ledger.epicId, index);
          // rev-parse can substitute refs/heads/<ref> for a missing pin.
          const pin = await gitRun(cwd, [
            "show-ref",
            "--verify",
            "--hash",
            ref,
          ]);
          prior.set(
            index,
            pin.code === 0 && pin.stdout.trim() === commit
              ? commit === head
                ? current
                : await blobs(cwd, commit, shown)
              : undefined,
          );
        }
        const original = prior.get(index)?.get(path);
        line += original
          ? `; Wave ${index} recoverable at ${commit} blob=${original}${original === blob ? " (matches HEAD)" : " (HEAD changed or missing)"}`
          : `; Wave ${index} recovery unconfirmed`;
      }
      bytes += 1 + Buffer.byteLength(line);
      if (bytes > 1950) break;
      lines.push(line);
      omitted--;
    }
    if (omitted)
      lines.push(`${omitted} more declarations; consult the agreement.`);
  } catch {
    lines.push(
      "Asset availability unconfirmed; inspect this checkout before reuse.",
    );
  }
  return diagnosticText(lines.join("\n"), 2048, store.secrets());
}

export class AssetRetention extends WorkflowRefusal {}

type Destination =
  | string
  | { checkpointRef: string; oid: string }
  | { overwriteWith: string };

export function guardAssetCleanup(
  live: Live,
  cwd: string,
  store: Pick<WorkflowStore, "secrets">,
  destination?: Destination,
) {
  return guardAssets(live, cwd, store, protectedAssets(live), destination);
}

/** Called inside the mutation lease before a destructive operation. A missing
 * file alone has no bytes to discard. Preserve even index-only new content and
 * raw bytes hidden by ignore rules, index flags or Git clean filters. */
async function guardAssets(
  live: Live,
  cwd: string,
  store: Pick<WorkflowStore, "secrets">,
  paths: string[],
  destination?: Destination,
) {
  const delivery = live.delivery;
  if (!delivery || !paths.length) return;
  delivery.assertWorkspace(cwd);
  let risk = "";
  try {
    const head = await delivery.assertTip(cwd);
    let target: string;
    if (typeof destination === "string") target = destination;
    else if (destination && "overwriteWith" in destination) {
      // A pick or non-forced checkout intentionally changes tracked files.
      // Only guard paths it can replace, against the owner's current commit.
      const changed = await committedPaths(
        cwd,
        head,
        destination.overwriteWith,
      );
      paths = overlapping(changed, paths);
      target = head;
    } else {
      target = (
        await gitText(cwd, [
          "show-ref",
          "--verify",
          "--hash",
          destination?.checkpointRef ?? delivery.view.binding.target.branch,
        ])
      ).trim();
      if (destination && target !== destination.oid)
        throw new Error("Unverified seal");
    }
    // Never truncate the protection set to the evidence/prompt preview limit.
    for (let i = 0; i < paths.length && !risk; i += 48) {
      const batch = paths.slice(i, i + 48);
      const current = await blobs(cwd, head, batch);
      const kept = head === target ? current : await blobs(cwd, target, batch);
      const index = await gitText(cwd, [
        "--literal-pathspecs",
        "ls-files",
        "--stage",
        "-z",
        "--",
        ...batch,
      ]);
      for (const row of index.split("\0")) {
        const entry = /^\d+ ([0-9a-f]+) \d\t(.+)$/u.exec(row);
        if (
          entry &&
          batch.includes(entry[2]) &&
          entry[1] !== current.get(entry[2])
        ) {
          risk = `${entry[2]} has staged or conflicted changes`;
          break;
        }
      }
      if (risk) break;
      for (const path of batch) {
        const blob = current.get(path);
        const status = await observed(cwd, path, blob);
        if (status === "missing" && (!blob || kept.get(path) === blob))
          continue;
        if (status !== "saved, committed" || !blob || kept.get(path) !== blob) {
          risk = `${path} (${status}); identical recoverable bytes not confirmed`;
          break;
        }
      }
    }
  } catch {
    risk = "declared asset identity could not be verified";
  }
  delivery.assertWorkspace(cwd);
  if (!risk) return;
  const detail = diagnosticText(
    `Declared asset retained in ${cwd}: ${risk}.`,
    1024,
    store.secrets(),
  );
  if (!live.notes.includes(detail)) live.notes.push(detail);
  if (cwd === delivery.view.worktreeRoot)
    delivery.view.cleanup = { status: "retained", reason: detail };
  throw new AssetRetention("conflict", detail);
}
