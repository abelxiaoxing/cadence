/** Test-only fixture writer for constructing authentic retained history-v2 logs,
 * artifacts, admissions, commands and derived navigation indexes on disk.
 * Never shipped in production; production uses readonly readers + RetainedHistory. */
import { createHash, type Hash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { decodeRunAdmission } from "../../src/history/admission.ts";
import {
  HistoryFiles,
  type ScanState,
  type WriteObserver,
} from "../../src/history/files.ts";
import { HistoryNavigation } from "../../src/history/navigation.ts";
import {
  type CommitNotice,
  type HistoryCommitSource,
  inspectHistoryQuarantine,
  lookupCommandReceipt,
} from "../../src/history/retained.ts";
import { RunState, uncertainSettlement } from "../../src/history/run-state.ts";
import {
  type Artifact,
  COMPLETE,
  combineCoverage,
  decodeAdmissionIntent,
  decodeAuthIntent,
  decodeAuthSettlement,
  type JournalRow,
  type JournalValue,
  RECORD_BYTES,
  type RetainedDetail,
  type SavedEvent,
} from "../../src/history/types.ts";
import type { OwnerLease } from "../../src/service/coordination.ts";
import type {
  AdmissionCommit,
  AdmissionIntent,
  AuthAccountingPort,
  AuthPreparationIntent,
  CaptureSink,
  OwnerJournalPort,
  PersistenceResult,
  ProcessAccountingPort,
  StoredLookup,
} from "../../src/service/ports.ts";
import { encoded, hash } from "../../src/service/private-files.ts";
import {
  type CaptureCoverage,
  type CommittedBatch,
  type ContextVersion,
  ContractError,
  canonicalJson,
  type DetailDescriptor,
  decodeContext,
  decodeId,
  decodeOwnerRecordingInput,
  decodeRecordingInput,
  decodeRecordingLink,
  decodeStoredCommand,
  decodeWorkerCompletion,
  type Graph,
  LIMITS,
  type OwnerRecordingInput,
  type PublicRecordingInput,
  publicError,
  type RecordingLink,
  type RecordOwner,
  type RunIdentity,
  type SourceRange,
  type StoredCommand,
} from "../../src/service-contract.ts";

interface OpenDetail {
  detailId: string;
  origin: RetainedDetail["origin"];
  owner: RecordOwner;
  descriptor: DetailDescriptor | null;
  field: RetainedDetail["content"]["field"];
  recordId: string;
  version: number;
  bytes: number;
  hash: Hash;
  parts: number;
  ended: RetainedDetail | null;
}

interface ChildState {
  messages: Map<string, number>;
  tools: Map<string, number>;
  details: Map<string, OpenDetail>;
}

interface CommitObserver {
  callback: (notice: CommitNotice) => void;
  pending: CommitNotice | null;
  busy: boolean;
  active: boolean;
}

export interface HistoryFixtureWriterOptions {
  onOriginal?: (original: Promise<PersistenceResult>, safety: boolean) => void;
  observeWrite?: WriteObserver;
  onFence?: () => void;
}

const failure = (uncertain: boolean): PersistenceResult => ({
  status: "refused",
  durability: uncertain ? "uncertain" : "none",
  error: publicError("recording-exhausted", uncertain ? "uncertain" : "none"),
});

export class HistoryFixtureWriter implements HistoryCommitSource {
  readonly files: HistoryFiles;
  readonly auth: AuthAccountingPort;
  readonly processes: ProcessAccountingPort;
  private state: ScanState;
  private readonly writeGeneration: number;
  private readonly navigation: HistoryNavigation;
  private chain: Promise<void> = Promise.resolve();
  private readonly originals = new Set<Promise<PersistenceResult>>();
  private fenced: boolean;
  private readonly contexts = new Map<string, ContextVersion>();
  private readonly children = new Map<string, ChildState>();
  private readonly authOpen = new Map<string, AuthPreparationIntent>();
  private readonly runs = new Map<string, RunState>();
  private readonly ownerDetails = new Map<string, Map<string, OpenDetail>>();
  private readonly pendingParts = new Map<
    string,
    { artifact: Artifact; text: string[] }
  >();
  private partWrites: { artifact: Artifact; text: string[] }[] = [];
  private readonly observers = new Set<CommitObserver>();

  constructor(
    private readonly lease: OwnerLease,
    private readonly options: HistoryFixtureWriterOptions = {},
  ) {
    lease.assert();
    this.options = { ...options };
    this.files =
      HistoryFiles.open(lease.coordination) ??
      (() => {
        throw new ContractError("unavailable");
      })();
    this.files.assertWritable();
    this.navigation = new HistoryNavigation(this.files);
    this.writeGeneration = this.files.writeGeneration;
    const inspected = inspectHistoryQuarantine(this.files);
    this.state = inspected.state;
    this.fenced = inspected.fenced;
    this.auth = {
      lifetimeTracked: !!options.onOriginal,
      preparation: (input) => {
        const intent = decodeAuthIntent(input);
        return this.enqueue(() => ({ kind: "auth-preparation", intent }));
      },
      settlement: (input) => {
        const result = decodeAuthSettlement(input);
        return this.enqueue(() => ({ kind: "auth-settlement", result }), true);
      },
    };
    this.processes = {
      launchIntent: (input, operationId) => {
        const link = decodeRecordingLink(input);
        decodeId(operationId);
        return this.enqueue(() => ({ kind: "launch", link, operationId }));
      },
      settlement: (input, value) => {
        const link = decodeRecordingLink(input);
        const completion = decodeWorkerCompletion(value);
        return this.enqueue(
          () => ({ kind: "settlement", link, completion }),
          true,
        );
      },
    };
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
    const observer: CommitObserver = {
      callback,
      pending: null,
      busy: false,
      active: true,
    };
    this.observers.add(observer);
    return () => {
      observer.active = false;
      observer.pending = null;
      this.observers.delete(observer);
    };
  }

  private notify(notice: Omit<CommitNotice, "gap">): void {
    for (const observer of this.observers) {
      const tasks = [
        ...new Set([...(observer.pending?.tasks ?? []), ...notice.tasks]),
      ];
      const runs = [
        ...new Set([...(observer.pending?.runs ?? []), ...notice.runs]),
      ];
      const gap =
        observer.pending?.gap === true ||
        tasks.length + runs.length > LIMITS.maxPageEntries;
      observer.pending = {
        seq: notice.seq,
        tasks: gap ? [] : tasks,
        runs: gap ? [] : runs,
        gap,
      };
      if (!observer.busy) {
        observer.busy = true;
        setImmediate(() => {
          void this.deliverNotice(observer);
        });
      }
    }
  }

  private async deliverNotice(observer: CommitObserver): Promise<void> {
    const notice = observer.pending;
    observer.pending = null;
    try {
      if (observer.active && notice) await observer.callback(notice);
    } catch {
      observer.active = false;
      observer.pending = null;
      this.observers.delete(observer);
    }
    observer.busy = false;
    if (observer.active && observer.pending) {
      observer.busy = true;
      setImmediate(() => {
        void this.deliverNotice(observer);
      });
    }
  }

  supplyContext(input: ContextVersion): void {
    const v = decodeContext(input);
    this.contexts.set(v.task?.id ?? "workspace", v);
  }

  currentContext(taskId: string | null): ContextVersion | null {
    const v = this.contexts.get(taskId ?? "workspace");
    return v ? structuredClone(v) : null;
  }

  lookup(commandId: string): Promise<StoredLookup> {
    return Promise.resolve(lookupCommandReceipt(this.files, commandId));
  }

  async settled(): Promise<void> {
    await this.chain;
  }

  flush(): Promise<PersistenceResult> {
    return this.enqueue(
      () =>
        this.state.committedSeq === "0"
          ? { kind: "owner-epoch", epoch: this.lease.registration.epoch }
          : undefined,
      true,
    );
  }

  async commit(input: AdmissionIntent): Promise<AdmissionCommit> {
    const intent = decodeAdmissionIntent(input);
    let record: StoredCommand | undefined;
    const outcome = await this.enqueue(async (seq) => {
      record = decodeStoredCommand({
        identity: intent.identity,
        receipt: {
          commandId: intent.commandId,
          operationId: intent.operationId,
          runId: intent.runId,
          admission: "accepted",
          committedSeq: seq,
          execution: null,
          settlement: null,
          created: intent.createdTaskId
            ? { kind: "task", taskId: intent.createdTaskId, state: "reserved" }
            : null,
          publication: "pending",
        },
      });
      const path = join(
        this.files.directory,
        "commands",
        intent.commandId,
        "intent.json",
      );
      this.files.files.create(path, encoded(intent), RECORD_BYTES);
      this.files.syncParents(path);
      await this.options.observeWrite?.("intent");
      return { kind: "admission", intent, record };
    });
    if (outcome.status !== "committed" || !record)
      return { status: "uncertain" };
    return { status: "committed", record: decodeStoredCommand(record) };
  }

  admitRun(
    runId: string,
    identity: RunIdentity,
    graph: Graph | null = null,
    observedMs = 0,
  ): Promise<PersistenceResult> {
    const admission = decodeRunAdmission({
      schema: "cadence-run-admission/2",
      runId,
      identity,
      graph,
    });
    const task = admission.identity.context.task;
    if (!task) throw new ContractError("invalid");
    const input = decodeOwnerRecordingInput({
      link: {
        epoch: admission.identity.context.epoch,
        taskId: task.id,
        runId,
        operationId: admission.identity.operationId,
      },
      observedMs,
      events: [
        {
          kind: "fact",
          fact: {
            kind: "parent-admitted",
            runId,
            identity: admission.identity,
          },
        },
      ],
    });
    return this.enqueue(async () => {
      this.files.writeAdmission(this.lease, admission);
      await this.options.observeWrite?.("run-admission");
      return this.buildOwnerValue(input);
    });
  }

  capture(inputLink: RecordingLink): CaptureSink {
    const expected = decodeRecordingLink(inputLink);
    return {
      reserve: () => ({
        status: "reserved",
        reservation: {
          grow: () => ({ status: "reserved" }),
          release: () => {},
          commit: (raw) => {
            const input = decodeRecordingInput(raw);
            if (canonicalJson(input.link) !== canonicalJson(expected))
              return Promise.resolve(failure(false));
            return this.enqueue(() => this.buildCaptureValue(input));
          },
        },
      }),
    };
  }

  owner(): OwnerJournalPort {
    return {
      reserve: () => ({
        status: "reserved",
        reservation: {
          grow: () => ({ status: "reserved" }),
          release: () => {},
          commit: (raw) => {
            const input = decodeOwnerRecordingInput(raw);
            return this.enqueue(() => this.buildOwnerValue(input));
          },
        },
      }),
    };
  }

  private openDetail(
    detailId: string,
    origin: RetainedDetail["origin"],
    owner: RecordOwner,
    descriptor: DetailDescriptor | null,
    field: OpenDetail["field"],
  ): OpenDetail {
    return {
      detailId,
      origin,
      owner,
      descriptor,
      field,
      recordId: randomUUID(),
      version: 1,
      bytes: 0,
      hash: createHash("sha256"),
      parts: 0,
      ended: null,
    };
  }

  private chunk(
    detail: OpenDetail,
    text: string,
    source: SourceRange | null,
    runId: string,
  ): SavedEvent {
    const length = Buffer.byteLength(text);
    let part = this.pendingParts.get(detail.recordId);
    if (!part || part.artifact.bytes + length > LIMITS.artifactPartBytes) {
      part = {
        artifact: {
          runId,
          artifactId: detail.recordId,
          part: detail.parts++,
          bytes: 0,
          sha256: "0".repeat(64),
        },
        text: [],
      };
      this.pendingParts.set(detail.recordId, part);
      this.partWrites.push(part);
    }
    const start = part.artifact.bytes;
    part.artifact.bytes += length;
    part.text.push(text);
    const offset = detail.bytes;
    detail.bytes += length;
    detail.hash.update(text);
    return {
      kind: "chunk",
      detailId: detail.detailId,
      artifact: part.artifact,
      source,
      offset,
      start,
      length,
    };
  }

  private end(
    detail: OpenDetail,
    coverage: CaptureCoverage,
    source: SourceRange | null,
  ): SavedEvent {
    detail.ended = {
      detailId: detail.detailId,
      origin: detail.origin,
      owner: detail.owner,
      descriptor: detail.descriptor,
      content: {
        recordId: detail.recordId,
        version: detail.version,
        field: detail.field,
        bytes: detail.bytes,
        sha256: detail.hash.digest("hex"),
      },
      coverage,
    };
    return { kind: "end", detail: detail.ended, source };
  }

  private buildCaptureValue(input: PublicRecordingInput): JournalValue {
    let child = this.children.get(input.link.childRunId);
    if (!child) {
      child = { messages: new Map(), tools: new Map(), details: new Map() };
      this.children.set(input.link.childRunId, child);
    }
    const events: SavedEvent[] = [];
    for (const item of input.events) {
      const { event, source } = item;
      if (event.kind === "message-start")
        child.messages.set(event.messageId, 1);
      if (
        event.kind === "call-declaration" ||
        event.kind === "tool-start" ||
        event.kind === "tool-end"
      )
        child.tools.set(event.callId, (child.tools.get(event.callId) ?? 0) + 1);
      if (event.kind === "detail-begin") {
        const o = event.descriptor.owner;
        const entity: RecordOwner["entity"] =
          o.kind === "message" || o.kind === "message-final"
            ? {
                kind: "message",
                id: o.messageId,
                version: child.messages.get(o.messageId) ?? 1,
              }
            : o.kind === "tool"
              ? {
                  kind: "tool",
                  id: o.callId,
                  version: child.tools.get(o.callId) ?? 1,
                }
              : { kind: "child", id: input.link.childRunId, version: 1 };
        child.details.set(
          event.detailId,
          this.openDetail(
            event.detailId,
            { kind: "worker", id: input.link.childRunId },
            {
              taskId: input.link.taskId,
              runId: input.link.runId,
              childRunId: input.link.childRunId,
              entity,
            },
            event.descriptor,
            event.descriptor.field,
          ),
        );
      }
      if (event.kind === "stored-chunk" || event.kind === "stored-end") {
        const d = child.details.get(event.detailId);
        if (!d) throw new ContractError("invalid");
        if (event.kind === "stored-chunk") {
          if (event.text)
            events.push(this.chunk(d, event.text, source, input.link.runId));
        } else events.push(this.end(d, event.coverage, source));
        continue;
      }
      if (event.kind === "message-end")
        child.messages.set(
          event.messageId,
          (child.messages.get(event.messageId) ?? 0) + 1,
        );
      events.push({ kind: "capture", id: randomUUID(), value: item });
    }
    return { kind: "capture", link: input.link, source: input.source, events };
  }

  private buildOwnerValue(input: OwnerRecordingInput): JournalValue {
    let details = this.ownerDetails.get(input.link.operationId);
    if (!details) {
      details = new Map();
      this.ownerDetails.set(input.link.operationId, details);
    }
    const events: SavedEvent[] = [];
    for (const event of input.events) {
      if (event.kind === "content-begin") {
        details.set(
          event.detailId,
          this.openDetail(
            event.detailId,
            { kind: "owner", id: input.link.operationId },
            event.owner,
            null,
            event.field,
          ),
        );
      }
      if (event.kind === "content-chunk" || event.kind === "content-end") {
        const d = details.get(event.detailId);
        if (!d) throw new ContractError("invalid");
        if (event.kind === "content-chunk") {
          if (event.text)
            events.push(
              this.chunk(
                d,
                event.text,
                null,
                input.link.runId ?? input.link.taskId,
              ),
            );
        } else events.push(this.end(d, event.coverage, null));
        continue;
      }
      events.push({ kind: "owner", id: randomUUID(), value: event });
    }
    return {
      kind: "owner",
      link: input.link,
      observedMs: input.observedMs,
      events,
    };
  }

  private rowRunId(v: JournalValue): string | null {
    return v.kind === "admission"
      ? v.intent.identity.kind === "action"
        ? v.intent.runId
        : null
      : v.kind === "auth-preparation"
        ? v.intent.runId
        : v.kind === "auth-settlement"
          ? (this.authOpen.get(v.result.operationId)?.runId ?? null)
          : v.kind === "launch" ||
              v.kind === "settlement" ||
              v.kind === "owner" ||
              v.kind === "capture"
            ? v.link.runId
            : null;
  }

  private enqueue(
    build: (
      seq: string,
    ) => JournalValue | undefined | Promise<JournalValue | undefined>,
    safety = false,
  ): Promise<PersistenceResult> {
    let release: () => void;
    try {
      release = this.files.retainOriginal(this.writeGeneration);
    } catch {
      this.fenced = true;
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
      this.options.onOriginal?.(original, safety);
    } catch {
      this.fenced = true;
      resolve(failure(false));
      return original;
    }
    this.chain = this.chain.then(async () => {
      try {
        this.files.assertWriteGeneration(this.writeGeneration);
        this.lease.assert();
        this.files.assertWritable();
        const seq = String(BigInt(this.state.committedSeq) + 1n);
        const value = await build(seq);
        const rows: JournalRow[] = value
          ? [{ kind: "record", seq, id: randomUUID(), value }]
          : [];
        const batch: CommittedBatch = {
          committedSeq: this.state.committedSeq,
          details: [],
          ownerDetails: [],
          coverage: { ...COMPLETE, omissions: [] },
        };
        if (rows.length) {
          for (const part of this.partWrites) {
            const text = part.text.join("");
            part.artifact.sha256 = hash(text);
            this.files.writeArtifact(this.lease, part.artifact, text);
          }
          this.pendingParts.clear();
          this.partWrites = [];
          await this.options.observeWrite?.("artifacts");
          const candidateRuns = new Map<string, RunState>();
          for (const row of rows) {
            const v = row.value;
            const runId = v.kind === "capture" ? null : this.rowRunId(v);
            if (!runId) continue;
            const run =
              candidateRuns.get(runId) ??
              this.runs.get(runId)?.copy() ??
              new RunState(runId);
            run.apply(row, seq);
            candidateRuns.set(runId, run);
          }
          const activeCandidates = new Map(this.runs);
          for (const [id, run] of candidateRuns) {
            if (run.drained && run.admission) activeCandidates.delete(id);
            else activeCandidates.set(id, run);
          }
          const activeRows = [...activeCandidates.values()].flatMap((r) =>
            r.admission?.context.task
              ? [{ runId: r.runId, taskId: r.admission.context.task.id }]
              : [],
          );
          const preparedIndex = this.navigation.prepare(
            this.lease,
            this.state,
            rows,
            activeRows,
            () => {},
          );
          const before = this.state;
          this.state = await this.files.append(
            this.lease,
            this.state,
            rows,
            this.options.observeWrite,
            preparedIndex?.root,
          );
          const offset =
            before.segment === this.state.segment ? before.bytes : 0;
          this.navigation.publish(
            this.lease,
            {
              segment: this.state.segment,
              offset,
              bytes: this.state.bytes - offset,
              seq: this.state.committedSeq,
            },
            rows,
            () => {},
            preparedIndex,
          );
          batch.committedSeq = this.state.committedSeq;
          for (const row of rows) {
            const v = row.value;
            if (v.kind === "admission" && v.intent.identity.kind === "action") {
              const e = v.intent.identity.expected;
              this.contexts.set(e.task?.id ?? "workspace", {
                ...e,
                controlRev: e.controlRev + 1,
              });
            }
            if (v.kind === "auth-preparation")
              this.authOpen.set(v.intent.operationId, v.intent);
            if (v.kind === "auth-settlement")
              this.authOpen.delete(v.result.operationId);
            if (v.kind === "launch")
              this.children.set(v.link.childRunId, {
                messages: new Map(),
                tools: new Map(),
                details: new Map(),
              });
            if (v.kind === "settlement") {
              if (uncertainSettlement(v.completion)) this.fenced = true;
              this.children.delete(v.link.childRunId);
            }
            if (v.kind === "capture" || v.kind === "owner") {
              for (const event of v.events) {
                if (event.kind === "end") {
                  const d = event.detail;
                  batch.coverage = combineCoverage(batch.coverage, d.coverage);
                  if (d.origin.kind === "worker")
                    batch.details.push({
                      childRunId: d.origin.id,
                      detailId: d.detailId,
                      content: { ...d.content },
                      committedSeq: this.state.committedSeq,
                    });
                  else
                    batch.ownerDetails.push({
                      operationId: d.origin.id,
                      detailId: d.detailId,
                      content: { ...d.content },
                      committedSeq: this.state.committedSeq,
                    });
                }
              }
            }
          }
          for (const [id, run] of candidateRuns) {
            if (run.drained && run.admission) this.runs.delete(id);
            else this.runs.set(id, run);
          }
          this.navigation.publishActive(
            this.lease,
            this.state.committedSeq,
            [...this.runs.values()].flatMap((r) =>
              r.admission?.context.task
                ? [{ runId: r.runId, taskId: r.admission.context.task.id }]
                : [],
            ),
            () => {},
          );
          const tasks = new Set<string>();
          const runs = new Set<string>(candidateRuns.keys());
          for (const run of candidateRuns.values())
            if (run.admission?.context.task)
              tasks.add(run.admission.context.task.id);
          for (const row of rows) {
            const v = row.value;
            const run = this.rowRunId(v);
            if (run) runs.add(run);
            if (
              v.kind === "owner" ||
              v.kind === "capture" ||
              v.kind === "launch" ||
              v.kind === "settlement"
            )
              tasks.add(v.link.taskId);
            if (v.kind === "admission" && v.intent.identity.kind === "action") {
              const id =
                v.intent.createdTaskId ?? v.intent.identity.expected.task?.id;
              if (id) tasks.add(id);
            }
          }
          this.notify({
            seq: batch.committedSeq,
            tasks: [...tasks],
            runs: [...runs],
          });
        }
        resolve({ status: "committed", batch });
      } catch {
        this.pendingParts.clear();
        this.partWrites = [];
        this.fenced = true;
        this.options.onFence?.();
        resolve(failure(true));
      }
    });
    return original;
  }
}
