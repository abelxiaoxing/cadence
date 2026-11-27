/** Short repository mutation leases and exact managed-worktree ownership.
 * Never reclaims by age/PID here: only the existing owner healer may settle a
 * dead epoch, AFTER its process ledger has stopped the original children.
 * Waiting for the lease has no deadline: inside one process callers take
 * turns in arrival order, and another process is waited for only while it is
 * provably running. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, opendirSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readBounded } from "../workspace.ts";
import {
  ContractError,
  closed,
  decodeHash,
  decodeId,
  text,
} from "./contracts/core.ts";
import type { ServiceCoordination } from "./coordination.ts";
import { type Holder, holderState, selfMark, stampTime } from "./liveness.ts";
import {
  encoded,
  type FileSnapshot,
  hash,
  json,
  type PrivateFiles,
} from "./private-files.ts";
import { WorkflowRefusal } from "./workflow-git.ts";

/** How often another process's lease is looked at again, growing to the cap. */
const POLL_MS = 50;
const POLL_MAX_MS = 500;
/** Callers of this process waiting for one repository, in arrival order. A
 * lease file can only say that somebody holds it, not who is next. */
const turns = new Map<string, Promise<void>>();
async function localTurn(
  repository: string,
  signal: AbortSignal,
): Promise<() => void> {
  const previous = turns.get(repository) ?? Promise.resolve();
  let leave!: () => void;
  const mine = new Promise<void>((resolve) => {
    leave = resolve;
  });
  const tail = previous.then(() => mine);
  turns.set(repository, tail);
  void tail.then(() => {
    if (turns.get(repository) === tail) turns.delete(repository);
  });
  let abort!: () => void;
  const aborted = new Promise<"aborted">((resolve) => {
    abort = () => resolve("aborted");
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    if ((await Promise.race([previous, aborted])) === "aborted") {
      // Give the turn up without breaking the order of those behind.
      void previous.then(leave);
      throw new ContractError("stale");
    }
  } finally {
    signal.removeEventListener("abort", abort);
  }
  return leave;
}
interface Resource {
  schema: "cadence-delivery-resource/1";
  kind: "mutation" | "workspace";
  resource: string;
  root: string;
  epoch: string;
  run: string;
  token: string;
  identity: string | null;
  holder: ReturnType<typeof selfMark>;
}
function decode(value: unknown): Resource {
  const o = closed(value, [
    "schema",
    "kind",
    "resource",
    "root",
    "epoch",
    "run",
    "token",
    "identity",
    "holder",
  ]);
  if (
    o.schema !== "cadence-delivery-resource/1" ||
    !["mutation", "workspace"].includes(String(o.kind))
  )
    throw new ContractError("corrupt-selected");
  for (const path of [o.resource, o.root])
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
      throw new ContractError("corrupt-selected");
  const h = closed(o.holder, ["pid", "host", "boot", "started"]);
  if (
    !Number.isSafeInteger(h.pid) ||
    Number(h.pid) < 1 ||
    typeof h.host !== "string" ||
    ![h.boot, h.started].every((x) => x === null || typeof x === "string")
  )
    throw new ContractError("corrupt-selected");
  return {
    schema: "cadence-delivery-resource/1",
    kind: o.kind as Resource["kind"],
    resource: text(o.resource, 4096, true),
    root: text(o.root, 4096, true),
    epoch: decodeId(o.epoch),
    run: decodeId(o.run),
    token: decodeId(o.token),
    identity: o.identity === null ? null : decodeHash(o.identity),
    holder: h as unknown as Resource["holder"],
  };
}
const directory = (files: PrivateFiles) =>
  join(files.namespace, "delivery-resources-v1");
const resourcePath = (
  files: PrivateFiles,
  row: Pick<Resource, "kind" | "resource">,
) => join(directory(files), row.kind, `${hash(row.resource)}.json`);
const ownerDirectory = (files: PrivateFiles, root: string, epoch: string) =>
  join(directory(files), "owners", hash(root), decodeId(epoch));
const indexPath = (files: PrivateFiles, row: Resource) =>
  join(
    ownerDirectory(files, row.root, row.epoch),
    `${row.kind}-${hash(row.resource)}.json`,
  );
export function worktreeIdentity(path: string): string {
  const root = lstatSync(path),
    marker = lstatSync(join(path, ".git"));
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    !marker.isFile() ||
    marker.nlink !== 1 ||
    marker.size > 8192
  )
    throw new ContractError("stale");
  const body = readBounded(join(path, ".git"), 8192);
  const after = lstatSync(join(path, ".git")),
    afterRoot = lstatSync(path);
  if (
    !body ||
    after.dev !== marker.dev ||
    after.ino !== marker.ino ||
    after.ctimeMs !== marker.ctimeMs ||
    after.size !== marker.size ||
    afterRoot.dev !== root.dev ||
    afterRoot.ino !== root.ino
  )
    throw new ContractError("stale");
  return hash(
    encoded([
      root.dev,
      root.ino,
      marker.dev,
      marker.ino,
      body.toString("utf8"),
    ]),
  );
}
export class RepositoryCoordination {
  private owned = new Map<
    string,
    { row: Resource; file: FileSnapshot; index: FileSnapshot }
  >();
  constructor(
    private readonly c: ServiceCoordination,
    private readonly root: string,
    private readonly epoch: string,
    private readonly run: string,
    private readonly assertOwner: () => void,
    private readonly fault: () => void,
  ) {}
  private write<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      this.fault();
      throw error;
    }
  }
  private reserve(kind: Resource["kind"], resource: string) {
    this.assertOwner();
    const row: Resource = {
      schema: "cadence-delivery-resource/1",
      kind,
      resource,
      root: this.root,
      epoch: this.epoch,
      run: this.run,
      token: randomUUID(),
      identity: null,
      holder: selfMark(),
    };
    const target = resourcePath(this.c.files, row);
    try {
      if (this.c.files.read(target)) return null;
    } catch (error) {
      if (error instanceof ContractError && error.code === "corrupt-selected")
        return null;
      throw error;
    }
    // Intent first: a crash cannot create an unindexed active reservation.
    const index = this.write(() =>
      this.c.files.create(indexPath(this.c.files, row), encoded(row)),
    );
    let file: FileSnapshot;
    try {
      file = this.c.files.create(target, encoded(row));
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ) {
        const idxPath = indexPath(this.c.files, row);
        this.write(() => this.c.files.remove(idxPath, index));
        pruneEmpty(dirname(idxPath));
        return null;
      }
      this.fault();
      throw error; // Partial writes retain the intent for recovery, never adopt.
    }
    const held = { row, file, index };
    this.owned.set(row.token, held);
    return held;
  }
  async mutate<T>(
    repository: string,
    signal: AbortSignal,
    operation: () => Promise<T>,
    settled: () => boolean,
  ): Promise<T> {
    this.assertOwner();
    if (signal.aborted) throw new ContractError("stale");
    const leave = await localTurn(repository, signal);
    try {
      let held: ReturnType<RepositoryCoordination["reserve"]>;
      let unreadable = 0;
      for (let wait = POLL_MS; ; wait = Math.min(wait * 2, POLL_MAX_MS)) {
        this.assertOwner();
        if (signal.aborted) throw new ContractError("stale");
        held = this.reserve("mutation", repository);
        if (held) break;
        unreadable = this.assertWaitable(repository, unreadable);
        await delay(wait, undefined, { signal });
      }
      try {
        return await operation();
      } finally {
        // The owner supplies actual native/auth/storage settlement, not a timeout.
        if (settled()) this.release(held.row.token);
      }
    } finally {
      leave();
    }
  }
  /** Another process holding the lease is worth waiting for only while it is
   * provably running. Anything else is named and refused: a dead epoch is
   * settled by its own owner's healer, never by a waiter. */
  private assertWaitable(repository: string, unreadable: number): number {
    let snapshot: FileSnapshot | null | undefined;
    let holder: Resource["holder"];
    try {
      snapshot = this.c.files.read(
        resourcePath(this.c.files, { kind: "mutation", resource: repository }),
      );
      // Released between the attempt and this look: simply try again.
      if (!snapshot) return 0;
      holder = decode(json(snapshot)).holder;
    } catch {
      // Concurrent open("wx")+write or unlink on the lock file can briefly
      // look empty or changed; tolerate up to 3 transient polls before refusing.
      if (unreadable < 3) return unreadable + 1;
      throw new WorkflowRefusal(
        "conflict",
        "The repository's Git lease is held by a record that cannot be read. Run `cadence doctor`; nothing was changed.",
      );
    }
    const who = `process ${holder.pid} on ${holder.host}`;
    const state = holderState(holder, stampTime(snapshot.stamp)).state;
    const self = selfMark();
    if (
      state === "live" &&
      holder.pid === self.pid &&
      (holder.started ?? null) === (self.started ?? null)
    )
      // Callers of this process take turns above, so this is a lease an
      // earlier operation here kept because its settlement was not confirmed.
      throw new WorkflowRefusal(
        "conflict",
        "An earlier Git operation of this owner did not settle, so its repository lease is kept until the owner restarts. Nothing was changed.",
      );
    if (state !== "live")
      throw new WorkflowRefusal(
        "conflict",
        `The repository's Git lease belongs to ${who}, which is ${state === "dead" ? "no longer running" : "not observable from here"}. Start that project's Cadence owner so it can settle its own state, or run \`cadence doctor --fix\`; nothing was changed.`,
      );
    return 0;
  }
  reserveWorkspace(path: string): string {
    const held = this.reserve("workspace", path);
    if (!held) throw new ContractError("conflict");
    return held.row.token;
  }
  confirmWorkspace(token: string): void {
    const held = this.require(token);
    held.row = { ...held.row, identity: worktreeIdentity(held.row.resource) };
    // Immutable creation evidence belongs to the run. Shared records remain
    // active-only, so completed history never grows the account's lease index.
    this.write(() =>
      this.c.files.create(
        join(
          this.c.directory,
          "workflows-v1",
          "runs",
          this.run,
          "ownership",
          `${token}.json`,
        ),
        encoded({ ...held.row, schema: "cadence-workspace-observation/1" }),
      ),
    );
  }
  assertWorkspace(token: string): void {
    this.assertOwner();
    const held = this.require(token);
    this.c.files.assert(resourcePath(this.c.files, held.row), held.file);
    if (
      !held.row.identity ||
      worktreeIdentity(held.row.resource) !== held.row.identity
    )
      throw new ContractError("stale");
  }
  private require(token: string) {
    const held = this.owned.get(token);
    if (!held) throw new ContractError("stale");
    return held;
  }
  release(token: string): void {
    const held = this.require(token);
    const index = indexPath(this.c.files, held.row);
    this.write(() => {
      this.assertOwner();
      this.c.files.remove(resourcePath(this.c.files, held.row), held.file);
      this.c.files.remove(index, held.index);
    });
    this.owned.delete(token);
    // Only prune the epoch directory on live release; leaving owners/<rootHash>
    // avoids racing concurrent mkdir/opendir from other starts or doctor runs.
    pruneEmpty(dirname(index));
  }
  finish(): void {
    for (const held of [...this.owned.values()])
      if (held.row.kind === "workspace") this.release(held.row.token);
  }
}
/** Called only by healProjectAt after exact epoch/children closure proof. Never
 * touches a Git ref, checkout, profile or consumer file; retained ownership
 * evidence stays in the original run, not the account's active lease index. */
export function recoverDeliveryResources(
  files: PrivateFiles,
  root: string,
  epoch: string,
  options: {
    inspect?: boolean;
    takeOver?: boolean;
    archive?: (path: string) => void;
    expectedOwner?: Partial<ReturnType<typeof selfMark>>;
  } = {},
): number {
  const home = ownerDirectory(files, root, epoch);
  if (!files.directory(home)) return 0;
  const dir = openDirIfPresent(home);
  if (!dir) return 0;
  const actions: (() => void)[] = [];
  let count = 0;
  const read = (path: string) => {
    try {
      const snapshot = files.read(path);
      if (!snapshot) return { snapshot, row: undefined, broken: false };
      try {
        return { snapshot, row: decode(json(snapshot)), broken: false };
      } catch {
        return { snapshot, row: undefined, broken: true };
      }
    } catch {
      return { snapshot: undefined, row: undefined, broken: true };
    }
  };
  const archive = (path: string) => {
    if (!options.archive) throw new ContractError("corrupt-selected");
    options.archive(path);
  };
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      count++;
      const match = /^(mutation|workspace)-([a-f0-9]{64})\.json$/u.exec(
        entry.name,
      );
      const path = join(home, entry.name);
      if (!match) {
        if (!options.takeOver) throw new ContractError("corrupt-selected");
        actions.push(() => archive(path));
        continue;
      }
      const [, kind, key] = match;
      const index = read(path),
        target = join(directory(files), kind, `${key}.json`),
        shared = read(target);
      const matches = (row: Resource) =>
        row.kind === kind &&
        hash(row.resource) === key &&
        row.root === root &&
        row.epoch === epoch;
      const ownerMatches = (row: Resource) =>
        !options.expectedOwner ||
        Object.entries(options.expectedOwner).every(
          ([key, value]) =>
            value == null ||
            row.holder[key as keyof Resource["holder"]] === value,
        );
      const badIndex =
        index.broken ||
        !index.row ||
        !matches(index.row) ||
        !ownerMatches(index.row);
      // When the index cannot vouch for the shared lock (badIndex without an
      // explicit expectedOwner), require proof that shared.row's own holder is
      // dead before touching it without takeOver.
      const unverifiedShared =
        !options.expectedOwner &&
        badIndex &&
        !!shared.row &&
        !!shared.snapshot &&
        matches(shared.row) &&
        holderState(shared.row.holder, stampTime(shared.snapshot.stamp))
          .state !== "dead";
      const badShared =
        shared.broken ||
        unverifiedShared ||
        (shared.row &&
          (shared.row.kind !== kind ||
            hash(shared.row.resource) !== key ||
            (matches(shared.row) &&
              (!ownerMatches(shared.row) ||
                (index.row &&
                  !badIndex &&
                  index.row.token === shared.row.token &&
                  encoded(index.row.holder) !== encoded(shared.row.holder))))));
      // A shared unidentifiable holder requires the existing explicit doctor
      // confirmation. A corrupt index alone cannot authorize touching it.
      if (badShared && !options.takeOver)
        throw new ContractError("corrupt-selected");
      actions.push(() => {
        if (badShared) archive(target);
        else if (
          shared.row &&
          shared.snapshot &&
          matches(shared.row) &&
          (!index.row || badIndex || index.row.token === shared.row.token)
        ) {
          files.remove(target, shared.snapshot);
        }
        // A replacement owner's valid resource is always left alone.
        if (badIndex) archive(path);
        else if (index.snapshot) files.remove(path, index.snapshot);
      });
    }
  } finally {
    dir.closeSync();
  }
  if (!options.inspect) {
    for (const action of actions) action();
    pruneEmpty(home);
    pruneEmpty(dirname(home));
  }
  return count;
}

function openDirIfPresent(path: string): ReturnType<typeof opendirSync> | null {
  try {
    return opendirSync(path);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return null;
    throw error;
  }
}

function pruneEmpty(path: string): void {
  try {
    rmdirSync(path);
  } catch {
    /* Only remove an already empty directory. */
  }
}

export interface ProjectDeliveryEpoch {
  epoch: string;
  holders: Holder[];
  pids: number[];
  marks: Resource["holder"][];
  corrupt: boolean;
  count: number;
}

/** Non-empty delivery-resource owner epochs left on disk for one project root.
 * Readonly: classifies every recorded holder without modifying state. */
export function projectDeliveryResourceEpochs(
  files: PrivateFiles,
  root: string,
): ProjectDeliveryEpoch[] {
  const projectOwners = join(directory(files), "owners", hash(root));
  if (!files.directory(projectOwners)) return [];
  const out: ProjectDeliveryEpoch[] = [];
  const dir = openDirIfPresent(projectOwners);
  if (!dir) return [];
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      const epochDir = join(projectOwners, entry.name);
      if (!files.directory(epochDir)) continue;
      let epoch: string;
      try {
        epoch = decodeId(entry.name);
      } catch {
        continue;
      }
      const holders: Holder[] = [];
      const pids: number[] = [];
      const marks: Resource["holder"][] = [];
      let corrupt = false;
      let count = 0;
      const sub = openDirIfPresent(epochDir);
      if (!sub) continue;
      try {
        for (let file = sub.readSync(); file; file = sub.readSync()) {
          const full = join(epochDir, file.name);
          const match = /^(mutation|workspace)-([a-f0-9]{64})\.json$/u.exec(
            file.name,
          );
          if (!match) {
            count++;
            corrupt = true;
            continue;
          }
          const [, kind, key] = match;
          try {
            const snapshot = files.read(full);
            // Vanished concurrently while a live owner released its lease:
            // never count a disappeared entry as a dead epoch.
            if (!snapshot) continue;
            count++;
            const row = decode(json(snapshot));
            if (
              row.kind !== kind ||
              hash(row.resource) !== key ||
              row.root !== root ||
              row.epoch !== epoch
            ) {
              corrupt = true;
              continue;
            }
            holders.push(holderState(row.holder, stampTime(snapshot.stamp)));
            marks.push(row.holder);
            if (!pids.includes(row.holder.pid)) pids.push(row.holder.pid);
          } catch (error) {
            // A refused selection whose file is already gone is the same
            // concurrent release as the undefined read above: never corrupt.
            if (
              error instanceof ContractError &&
              error.code === "corrupt-selected" &&
              !existsSync(full)
            )
              continue;
            count++;
            corrupt = true;
          }
        }
      } finally {
        sub.closeSync();
      }
      if (count > 0) out.push({ epoch, holders, pids, marks, corrupt, count });
    }
  } finally {
    dir.closeSync();
  }
  return out;
}

/** Distinct project roots that still have delivery resources indexed on disk. */
export function deliveryResourceRoots(files: PrivateFiles): string[] {
  const ownersRoot = join(directory(files), "owners");
  if (!files.directory(ownersRoot)) return [];
  const roots = new Set<string>();
  const top = openDirIfPresent(ownersRoot);
  if (!top) return [];
  try {
    for (let proj = top.readSync(); proj; proj = top.readSync()) {
      if (!/^[a-f0-9]{64}$/u.test(proj.name)) continue;
      const projDir = join(ownersRoot, proj.name);
      if (!files.directory(projDir)) continue;
      const epochs = openDirIfPresent(projDir);
      if (!epochs) continue;
      try {
        for (let ep = epochs.readSync(); ep; ep = epochs.readSync()) {
          const epDir = join(projDir, ep.name);
          if (!files.directory(epDir)) continue;
          const entries = openDirIfPresent(epDir);
          if (!entries) continue;
          try {
            for (let f = entries.readSync(); f; f = entries.readSync()) {
              try {
                const snapshot = files.read(join(epDir, f.name));
                if (!snapshot) continue;
                const row = decode(json(snapshot));
                if (hash(row.root) === proj.name) roots.add(row.root);
              } catch {
                /* Damaged entries are handled when that project heals. */
              }
            }
          } finally {
            entries.closeSync();
          }
        }
      } finally {
        epochs.closeSync();
      }
    }
  } finally {
    top.closeSync();
  }
  return [...roots];
}
