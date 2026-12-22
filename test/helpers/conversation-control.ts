import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { ConversationWorkflow } from "../../src/service/conversation-workflow.ts";
import { PrivateFiles } from "../../src/service/private-files.ts";

/** Real revision-checked control records, without launching a model or service. */
export function createControlFixture(options?: {
  branchContains?: (id: string, leaf: string | null, entry: string) => boolean;
}) {
  const namespace = mkdtempSync(join(tmpdir(), "cadence-shared-ctrl-"));
  const directory = join(namespace, "service-v1");
  const files = new PrivateFiles(namespace);
  const epoch = randomUUID();
  const owner = {
    state: "idle" as "idle" | "quarantined",
    lease: { assert() {}, registration: { epoch } },
    quarantine() {
      owner.state = "quarantined";
    },
  };
  const links = new Set<string>();
  const conversations = {
    bindControl(id: string) {
      links.add(id);
    },
    records: {
      assertSupported() {},
      controlBound: (id: string) => links.has(id),
      controlKey: (id: string) => (links.has(id) ? "bound" : "absent"),
      hasCommand: () => false,
      liveFor: () => undefined,
      ...(options?.branchContains
        ? { branchContains: options.branchContains }
        : {}),
    },
  };
  const workflows = {
    activeRuns: () => ({ kind: "workflow-active" as const, runs: [] }),
  };
  const cadence = new ConversationWorkflow({
    coordination: { directory, files } as never,
    owner: owner as never,
    choice: { snapshot: () => ({ version: {} }) } as never,
    conversations: conversations as never,
    workflows: workflows as never,
    cwd: namespace,
    files: { read: vi.fn(), dependencyEntry: vi.fn() } as never,
    secrets: () => [],
  });
  const caller = {
    authority: "local" as const,
    attachmentId: randomUUID(),
    accessGeneration: 1,
  };
  return { cadence, caller, links };
}
