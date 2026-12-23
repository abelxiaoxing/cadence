/** Which worker processes an owner epoch started, so that after a crash on the
 * same boot its successor can find and stop the orphans by exact identity.
 * Lives outside the selected service directory: older releases ignore it. */
import { rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  closed,
  decodeId,
  integer,
  list,
  literal,
  text,
} from "./contracts/core.ts";
import { bootId, machineId, processStart } from "./liveness.ts";
import {
  encoded,
  type FileSnapshot,
  json,
  type PrivateFiles,
} from "./private-files.ts";

const LEDGER_BYTES = 64 * 1024;
/** Workers one epoch can track at once (their own bound is far lower). */
const LEDGER_WORKERS = 512;
export interface LedgerWorker {
  pid: number;
  started: string | null;
}
interface LedgerFile {
  schema: "cadence-process-ledger/1";
  epoch: string;
  boot: string | null;
  /** Recorded host/machine of the ledger writer (absent in older ledgers). */
  host?: string;
  machine?: string | null;
  restart: boolean;
  workers: { pid: number; started: string | null }[];
}
export type LedgerInspection =
  | { kind: "absent" }
  | {
      kind: "ok";
      epoch: string;
      boot: string | null;
      host?: string;
      machine?: string | null;
      restart: boolean;
      workers: LedgerWorker[];
      snapshot: FileSnapshot;
    }
  | { kind: "corrupt"; path: string };

function decode(value: unknown): LedgerFile {
  const has = (key: string) =>
    !!value && typeof value === "object" && Object.hasOwn(value, key);
  const o = closed(value, [
    "schema",
    "epoch",
    "boot",
    "restart",
    "workers",
    ...(has("host") ? ["host"] : []),
    ...(has("machine") ? ["machine"] : []),
  ]);
  return {
    schema: literal(o.schema, "cadence-process-ledger/1"),
    epoch: decodeId(o.epoch),
    boot: o.boot === null ? null : text(o.boot, 128, true),
    ...(has("host") ? { host: text(o.host, 255, true) } : {}),
    ...(has("machine")
      ? { machine: o.machine === null ? null : text(o.machine, 128, true) }
      : {}),
    restart: o.restart === true,
    workers: list(o.workers, LEDGER_WORKERS, (w) => {
      const row = closed(w, ["pid", "started"]);
      return {
        pid: integer(row.pid, 1, 2147483647),
        started: row.started === null ? null : text(row.started, 128, true),
      };
    }),
  };
}
export class ProcessLedger {
  readonly directory: string;
  constructor(readonly files: PrivateFiles) {
    this.directory = join(files.namespace, "process-ledger-v1");
  }
  path(epoch: string): string {
    return join(this.directory, `${decodeId(epoch)}.json`);
  }
  /** Three-state inspection: distinguishes genuinely absent ledgers from
   * corrupt, unreadable or wrong-epoch files so callers never treat damaged
   * evidence as "zero workers". */
  inspect(epoch: string): LedgerInspection {
    const filePath = this.path(epoch);
    let snapshot: FileSnapshot | undefined;
    try {
      snapshot = this.files.read(filePath, LEDGER_BYTES);
    } catch {
      return { kind: "corrupt", path: filePath };
    }
    if (!snapshot) return { kind: "absent" };
    try {
      const file = decode(json(snapshot, LEDGER_BYTES));
      if (file.epoch !== epoch) return { kind: "corrupt", path: filePath };
      return {
        kind: "ok",
        epoch: file.epoch,
        boot: file.boot,
        ...(file.host !== undefined ? { host: file.host } : {}),
        ...(file.machine !== undefined ? { machine: file.machine } : {}),
        restart: file.restart,
        workers: file.workers,
        snapshot,
      };
    } catch {
      return { kind: "corrupt", path: filePath };
    }
  }
  remove(epoch: string): void {
    try {
      rmSync(this.path(epoch), { force: true });
    } catch {
      /* evidence only */
    }
  }
  /** The running owner's own ledger. Supply `onFault` so persistent write
   * failures quarantine the live owner instead of silently running untracked
   * workers. */
  open(epoch: string, onFault?: () => void): LiveLedger {
    return new LiveLedger(this, epoch, onFault);
  }
}
export class LiveLedger {
  private snapshot: FileSnapshot | undefined;
  private value: LedgerFile;
  private faulted = false;
  constructor(
    private readonly ledger: ProcessLedger,
    readonly epoch: string,
    private readonly onFault?: () => void,
  ) {
    this.value = {
      schema: "cadence-process-ledger/1",
      epoch: decodeId(epoch),
      boot: bootId(),
      host: hostname(),
      machine: machineId(),
      restart: false,
      workers: [],
    };
    this.write();
  }
  get uncertain(): boolean {
    return this.faulted;
  }
  private write(): void {
    try {
      const path = this.ledger.path(this.epoch);
      const bytes = encoded(this.value);
      this.snapshot = this.snapshot
        ? this.ledger.files.replace(path, this.snapshot, bytes, LEDGER_BYTES)
        : this.ledger.files.create(path, bytes, LEDGER_BYTES);
    } catch {
      this.snapshot = undefined;
      try {
        const path = this.ledger.path(this.epoch);
        const current = this.ledger.files.read(path, LEDGER_BYTES);
        this.snapshot = current
          ? this.ledger.files.replace(
              path,
              current,
              encoded(this.value),
              LEDGER_BYTES,
            )
          : this.ledger.files.create(path, encoded(this.value), LEDGER_BYTES);
      } catch {
        this.snapshot = undefined;
        this.faulted = true;
        try {
          this.onFault?.();
        } catch {
          /* fault handler already holds fence */
        }
      }
    }
  }
  get workers(): readonly { pid: number; started: string | null }[] {
    return this.value.workers;
  }
  add(pid: number): void {
    if (this.value.workers.length >= LEDGER_WORKERS) return;
    this.value.workers = [
      ...this.value.workers.filter((w) => w.pid !== pid),
      { pid, started: processStart(pid) },
    ];
    this.write();
  }
  remove(pid: number): void {
    const before = this.value.workers.length;
    this.value.workers = this.value.workers.filter((w) => w.pid !== pid);
    if (this.value.workers.length !== before) this.write();
  }
  /** Mark that this owner is ending itself to recover from a runtime fault. */
  requestRestart(): void {
    this.value.restart = true;
    this.write();
  }
  /** Orderly release: remove only when recording stayed healthy; an uncertain
   * ledger preserves evidence on disk rather than pretending zero workers. */
  close(): void {
    if (this.faulted) return;
    this.ledger.remove(this.epoch);
    this.snapshot = undefined;
  }
}
