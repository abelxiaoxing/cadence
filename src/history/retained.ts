/** Readonly retained-history inspection, receipt lookup and owner-epoch anchor.
 * Legacy task execution writing is retired; retained history stays readable and
 * damaged or unsettled historical logs remain fenced until bridged or archived. */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { OwnerLease } from "../service/coordination.ts";
import type {
  AuthPreparationIntent,
  PersistenceResult,
  StoredLookup,
} from "../service/ports.ts";
import { json } from "../service/private-files.ts";
import {
  ContractError,
  canonicalJson,
  decodeId,
  decodeStoredCommand,
  LIMITS,
  publicError,
  type StoredCommand,
} from "../service-contract.ts";
import {
  emptyScan,
  HistoryFiles,
  HistoryReadBudget,
  type ScanState,
  type WriteObserver,
} from "./files.ts";
import { OperationState, RunState, uncertainSettlement } from "./run-state.ts";
import {
  COMPLETE,
  decodeAdmissionIntent,
  type JournalRow,
  type JournalValue,
  RECORD_BYTES,
} from "./types.ts";

export interface CommitNotice {
  seq: string;
  tasks: string[];
  runs: string[];
  gap: boolean;
}

export interface HistoryCommitSource {
  readonly files: HistoryFiles;
  readonly committedSeq: string;
  subscribeCommitted(callback: (notice: CommitNotice) => void): () => void;
}

export interface RetainedHistoryOptions {
  /** Synchronous lifetime registration before scheduling/effects. */
  onOriginal?: (original: Promise<PersistenceResult>, safety: boolean) => void;
  /** Scheduling/fault observation for fixtures; actual fs writes stay real. */
  observeWrite?: WriteObserver;
  onFence?: () => void;
}

const failure = (uncertain: boolean): PersistenceResult => ({
  status: "refused",
  durability: uncertain ? "uncertain" : "none",
  error: publicError("recording-exhausted", uncertain ? "uncertain" : "none"),
});

function rowRunId(
  value: JournalValue,
  authOpen: ReadonlyMap<string, AuthPreparationIntent>,
): string | null {
  return value.kind === "admission"
    ? value.intent.identity.kind === "action"
      ? value.intent.runId
      : null
    : value.kind === "auth-preparation"
      ? value.intent.runId
      : value.kind === "auth-settlement"
        ? (authOpen.get(value.result.operationId)?.runId ?? null)
        : value.kind === "launch" ||
            value.kind === "settlement" ||
            value.kind === "owner" ||
            value.kind === "capture"
          ? value.link.runId
          : null;
}

/** Readonly scan deciding whether retained history has any torn tail,
 * unresolved historical run, open auth/detail/publication/metadata record, or
 * uncertain settlement that requires a recovery bridge before writing. */
export function inspectHistoryQuarantine(files: HistoryFiles): {
  state: ScanState;
  fenced: boolean;
} {
  const state = files.inspect();
  let fenced = state.tail;
  const unresolved = new Map<string, RunState>();
  const authOpen = new Map<string, AuthPreparationIntent>();
  const unfinished = new Set<string>();
  const publications = new Set<string>();
  const metadata = new Set<string>();
  for (const batch of files.scan()) {
    for (const row of batch.rows) {
      const value = row.value;
      if (value.kind === "recovery") {
        unresolved.clear();
        authOpen.clear();
        unfinished.clear();
        publications.clear();
        metadata.clear();
        fenced = false;
      }
      if (
        value.kind === "admission" &&
        value.intent.identity.kind === "action"
      ) {
        if (value.intent.runId === null) metadata.add(value.intent.operationId);
        if (value.intent.runId) {
          if (
            unresolved.has(value.intent.runId) ||
            unresolved.size >= LIMITS.episodes
          )
            throw new ContractError("corrupt-selected");
          unresolved.set(value.intent.runId, new RunState(value.intent.runId));
        }
      }
      const runId = rowRunId(value, authOpen);
      if (runId) unresolved.get(runId)?.apply(row, batch.marker.last);
      if (value.kind === "capture" || value.kind === "owner") {
        for (const e of value.events) {
          if (e.kind === "owner" && e.value.kind === "fact") {
            if (e.value.fact.kind === "publication-intent")
              publications.add(e.value.fact.publicationId);
            if (e.value.fact.kind === "publication-settled") {
              publications.delete(e.value.fact.publicationId);
              if (e.value.fact.status === "published" && value.kind === "owner")
                metadata.delete(value.link.operationId);
            }
          }
          if (
            e.kind === "owner" &&
            e.value.kind === "fact" &&
            e.value.fact.kind === "publication-settled" &&
            ["conflict", "uncertain"].includes(e.value.fact.status)
          )
            fenced = true;
          if (e.kind === "capture" && e.value.event.kind === "detail-begin")
            unfinished.add(
              `worker/${value.kind === "capture" ? value.link.childRunId : ""}/${e.value.event.detailId}`,
            );
          if (e.kind === "owner" && e.value.kind === "content-begin")
            unfinished.add(
              `owner/${value.kind === "owner" ? value.link.operationId : ""}/${e.value.detailId}`,
            );
          if (e.kind === "end")
            unfinished.delete(
              `${e.detail.origin.kind}/${e.detail.origin.id}/${e.detail.detailId}`,
            );
        }
        if (unfinished.size > LIMITS.dataFrames)
          throw new ContractError("capacity");
      }
      if (value.kind === "auth-preparation")
        authOpen.set(value.intent.operationId, value.intent);
      if (value.kind === "auth-settlement")
        authOpen.delete(value.result.operationId);
      if (value.kind === "settlement" && uncertainSettlement(value.completion))
        fenced = true;
    }
    for (const [runId, run] of unresolved)
      if (run.drained) unresolved.delete(runId);
  }
  if (
    state.tail ||
    unresolved.size ||
    authOpen.size ||
    unfinished.size ||
    publications.size ||
    metadata.size
  )
    fenced = true;
  return { state, fenced };
}

/** Readonly lookup of a retained historical command receipt. */
export function lookupCommandReceipt(
  files: HistoryFiles,
  commandId: string,
): StoredLookup {
  decodeId(commandId);
  try {
    const budget = HistoryReadBudget.authority();
    const intent = files.readCommand(commandId, budget);
    const directoryExists = files.files.directory(
      join(files.directory, "commands", commandId),
    );
    const wanted = intent
      ? decodeAdmissionIntent(json(intent, RECORD_BYTES))
      : null;
    let found: StoredCommand | null = null;
    let run: RunState | null = null;
    let operation: OperationState | null = null;
    const scan = emptyScan();
    for (const batch of files.scan(scan, false, budget)) {
      for (const row of batch.rows)
        if (
          row.value.kind === "admission" &&
          row.value.intent.commandId === commandId
        ) {
          if (
            !wanted ||
            canonicalJson(wanted) !== canonicalJson(row.value.intent) ||
            found
          )
            return { status: "inconclusive" };
          found = row.value.record;
          if (
            row.value.intent.identity.kind === "action" &&
            row.value.intent.runId
          )
            run = new RunState(row.value.intent.runId);
          else if (row.value.intent.identity.kind === "action")
            operation = new OperationState(row.value.intent.operationId);
        }
      for (const row of batch.rows) {
        run?.apply(row, batch.marker.last);
        operation?.apply(row, batch.marker.last);
      }
    }
    if (found)
      return {
        status: "found",
        record: decodeStoredCommand(
          run?.receipt() ?? operation?.receipt() ?? found,
        ),
      };
    if (wanted || directoryExists || scan.tail)
      return { status: "inconclusive" };
    return { status: "absent", committedSeq: scan.committedSeq };
  } catch {
    return { status: "inconclusive" };
  }
}

/** Minimal production handle for retained history: quarantine detection,
 * readonly receipt lookup, HistoryLive watermark source, and owner-epoch flush. */
export class RetainedHistory implements HistoryCommitSource {
  readonly files: HistoryFiles;
  private state: ScanState;
  private readonly writeGeneration: number;
  private fenced: boolean;
  private chain: Promise<void> = Promise.resolve();
  private readonly originals = new Set<Promise<PersistenceResult>>();
  private readonly observers = new Set<(notice: CommitNotice) => void>();

  constructor(
    private readonly lease: OwnerLease,
    private readonly options: RetainedHistoryOptions = {},
  ) {
    lease.assert();
    this.options = { ...options };
    this.files =
      HistoryFiles.open(lease.coordination) ??
      (() => {
        throw new ContractError("unavailable");
      })();
    this.files.assertWritable();
    this.writeGeneration = this.files.writeGeneration;
    const inspected = inspectHistoryQuarantine(this.files);
    this.state = inspected.state;
    this.fenced = inspected.fenced;
  }

  get committedSeq(): string {
    return this.state.committedSeq;
  }

  get quarantined(): boolean {
    return this.fenced;
  }

  get pendingWrites(): number {
    return this.originals.size;
  }

  subscribeCommitted(callback: (notice: CommitNotice) => void): () => void {
    if (this.observers.size >= LIMITS.viewers)
      throw new ContractError("capacity");
    this.observers.add(callback);
    return () => {
      this.observers.delete(callback);
    };
  }

  lookup(commandId: string): Promise<StoredLookup> {
    return Promise.resolve(lookupCommandReceipt(this.files, commandId));
  }

  async settled(): Promise<void> {
    await this.chain;
  }

  flush(): Promise<PersistenceResult> {
    let release: () => void;
    try {
      release = this.files.retainOriginal(this.writeGeneration);
    } catch {
      this.fence();
      return Promise.resolve(failure(false));
    }
    let resolve!: (result: PersistenceResult) => void;
    const original = new Promise<PersistenceResult>((yes) => {
      resolve = yes;
    });
    this.originals.add(original);
    void original.then(() => {
      this.originals.delete(original);
      release();
    });
    try {
      this.options.onOriginal?.(original, true);
    } catch {
      this.fence();
      resolve(failure(false));
      return original;
    }
    this.chain = this.chain.then(async () => {
      try {
        this.files.assertWriteGeneration(this.writeGeneration);
        this.lease.assert();
        this.files.assertWritable();
        if (this.state.committedSeq === "0") {
          const seq = "1";
          const row: JournalRow = {
            kind: "record",
            seq,
            id: randomUUID(),
            value: {
              kind: "owner-epoch",
              epoch: this.lease.registration.epoch,
            },
          };
          const encodedBatch = this.files.encodeBatch(this.state, [row]);
          const bytes = Buffer.byteLength(
            encodedBatch.body + encodedBatch.trailer,
          );
          if (this.files.freeBytes() < LIMITS.freeSpaceFloorBytes + bytes)
            throw new ContractError("recording-exhausted");
          this.state = await this.files.append(
            this.lease,
            this.state,
            [row],
            this.options.observeWrite,
          );
        }
        resolve({
          status: "committed",
          batch: {
            committedSeq: this.state.committedSeq,
            details: [],
            ownerDetails: [],
            coverage: { ...COMPLETE, omissions: [] },
          },
        });
      } catch (error) {
        this.fence();
        const uncertain =
          !(error instanceof ContractError) ||
          error.code === "corrupt-selected" ||
          error.code === "quarantine";
        resolve(failure(uncertain));
      }
    });
    return original;
  }

  private fence(): void {
    const first = !this.fenced;
    this.fenced = true;
    if (first) {
      try {
        this.options.onFence?.();
      } catch {
        /* quarantine callback cannot clear fence */
      }
    }
  }
}
