/** Knowledge is an input to the Engineer and a deterministic check, not a role. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { diagnosticText } from "../../verification-diagnostics.ts";
import { KNOWLEDGE_STORE, lintKnowledge } from "../knowledge-store.ts";
import { AttemptFailure } from "../workflow-controller.ts";
import { gitRun, WorkflowRefusal } from "../workflow-git.ts";
import type { WorkflowStore } from "./store.ts";
import type { Live } from "./types.ts";

export class WorkflowKnowledge {
  private readonly store: WorkflowStore;
  constructor(store: WorkflowStore) {
    this.store = store;
  }
  async storeDeliverable(live: Live, cwd = this.store.cwd) {
    if (
      !existsSync(join(cwd, KNOWLEDGE_STORE.index)) &&
      !existsSync(join(cwd, KNOWLEDGE_STORE.topics))
    )
      return false;
    if (!live.delivery) return true;
    const ignored = await gitRun(cwd, [
      "check-ignore",
      "--",
      KNOWLEDGE_STORE.index,
      `${KNOWLEDGE_STORE.topics}/topic.md`,
    ]);
    if (ignored.code === 1) return true;
    if (ignored.code !== 0)
      throw new WorkflowRefusal(
        "unavailable",
        "Could not determine knowledge store deliverability",
      );
    live.notes.push("The managed knowledge store is ignored by Git.");
    return false;
  }
  assertKnowledge(cwd: string, changed: readonly string[]) {
    const blocking = lintKnowledge(cwd, changed).findings.filter(
      (f) => f.blocking,
    );
    if (blocking.length)
      throw new AttemptFailure(
        "Knowledge: " +
          diagnosticText(
            blocking.map((f) => `${f.path}: ${f.detail}`).join("; "),
            2048,
            this.store.secrets(),
          ),
        [],
      );
  }
}
