/** Display snapshots are not process evidence. The active turn is visible
 * immediately; a single trailing flush coalesces bursts of SDK updates. */
import { ContractError } from "../contracts/core.ts";
import type { ChatTurn } from "../contracts/workbench.ts";
import type { FileSnapshot } from "../private-files.ts";
import { TRANSCRIPT_PAGE_BYTES } from "../workflow-report.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";

const FLUSH_MS = 1500;
export class TranscriptWriter {
  private timer?: ReturnType<typeof setTimeout>;
  private head?: FileSnapshot;
  private closed = false;
  private disabled = false;
  private readonly archives = new Map<number, FileSnapshot>();
  constructor(
    private readonly store: WorkflowStore,
    private readonly live: Live,
    private readonly turn: ChatTurn,
  ) {
    live.transcripts ??= new Map();
    live.transcripts.set(turn.id, turn);
  }
  private path(page?: number) {
    return this.store.path(
      this.live.run.id,
      `transcripts/${this.turn.id}${page === undefined ? ".json" : `/pages/${page}.json`}`,
    );
  }
  private assertOwner() {
    try {
      this.store.o.owner.lease.assert();
    } catch {
      throw new ContractError("quarantine");
    }
  }
  private save(value: ChatTurn, page?: number) {
    const file = this.store.write(
      this.path(page),
      value,
      page === undefined ? this.head : undefined,
      TRANSCRIPT_PAGE_BYTES,
      "preview",
    );
    if (this.live.metrics) this.live.metrics.transcriptWrites++;
    return file;
  }
  private failed(error: unknown) {
    // Dropped previews are tolerable. Loss of a lease or private-file
    // identity is not, including on the trailing timer and during eviction.
    if (error instanceof ContractError && error.code !== "oversize")
      this.store.o.owner.quarantine();
    this.disabled = true;
    this.turn.omitted.other = true;
    this.turn.notice =
      "Transcript storage interrupted; retained history may be incomplete.";
    if (!this.live.notes.includes(this.turn.notice))
      this.live.notes.push(this.turn.notice);
  }
  archive(page: ChatTurn) {
    const number = page.transcript?.page;
    if (this.closed || !number) return;
    if (!this.disabled) {
      try {
        this.archives.set(number, this.save(page, number));
      } catch (error) {
        this.failed(error);
      }
    }
    if (this.disabled && this.turn.transcript)
      this.turn.transcript.omitted = number;
  }
  refresh(immediate = false) {
    if (this.closed || this.disabled) return;
    if (immediate || !this.head) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }
  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed || this.disabled) return;
    try {
      this.head = this.save(this.turn);
      // Publish the new readable range before expiring any exact old file.
      for (const [index, snapshot] of this.archives) {
        if (index > (this.turn.transcript?.omitted ?? 0)) break;
        this.assertOwner();
        this.store.files.remove(
          this.path(index),
          snapshot,
          TRANSCRIPT_PAGE_BYTES,
        );
        this.archives.delete(index);
      }
    } catch (error) {
      this.failed(error);
    }
  }
  close() {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    this.live.transcripts?.delete(this.turn.id);
  }
}
