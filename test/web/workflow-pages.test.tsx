import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { WorkbenchRead } from "../../src/service/contracts/workbench.ts";
import type { WorkflowRun } from "../../src/service/contracts/workflow.ts";
import { deliveryObservation } from "../../src/service/workflow-delivery.ts";
import { ServiceClient } from "../../src/service-client.ts";
import { WorkflowCard } from "../../web/src/components/workspace/WorkflowPanel";
import { transport } from "./fixtures";

const fixture = vi.hoisted(() => ({
  before: 128 as number | undefined,
  current: null as WorkflowRun | null,
  historical: null as WorkflowRun | null,
  reads: [] as { request: WorkbenchRead | null; interval: number }[],
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (value: unknown) =>
      react.useState(value === undefined ? fixture.before : value),
  };
});
vi.mock("../../web/src/client/use-workbench", () => ({
  useWorkbench: (
    _client: unknown,
    request: WorkbenchRead | null,
    interval = 0,
  ) => {
    fixture.reads.push({ request, interval });
    const run =
      request?.kind === "workflow"
        ? request.before === undefined
          ? fixture.current
          : fixture.historical
        : null;
    return {
      value: run
        ? { kind: "workflow", response: { type: "run", run } }
        : undefined,
      refresh() {},
    };
  },
}));
it("browsing archived steps keeps polling current run status and does not expose stale Cancel", () => {
  const id = randomUUID();
  fixture.current = {
    id,
    epoch: randomUUID(),
    goal: "Current delivery",
    status: "completed",
    phase: "finished",
    notice: "Current outcome",
    stepsBefore: 256,
    steps: [
      {
        id: "parallel",
        kind: "check",
        status: "completed",
        text: "New result",
        truncated: false,
        exitCode: 0,
      },
    ],
    mergedCommit: null,
    humanReviewed: false,
  };
  fixture.current.delivery = deliveryObservation(
    {
      target: {
        checkoutRoot: "/project",
        repository: "/project/.git",
        repositoryIdentity: "a".repeat(64),
        branch: "refs/heads/feature",
        head: "b".repeat(40),
      },
    },
    "/worktrees",
    id,
    "delivery",
  );
  fixture.historical = {
    ...fixture.current,
    status: "running",
    phase: "recovering",
    notice: "Old notice",
    stepsBefore: 0,
    steps: [
      { ...fixture.current.steps[0], status: "running", text: "stale result" },
      {
        id: "archived-step",
        kind: "check",
        status: "completed",
        text: "Retained old evidence",
        truncated: false,
        exitCode: 0,
      },
    ],
  };
  if (fixture.historical.delivery)
    fixture.historical.delivery = {
      ...fixture.historical.delivery,
      taskBranch: "refs/heads/cadence/stale",
    };
  fixture.reads = [];
  const client = new ServiceClient(transport());
  const html = renderToStaticMarkup(<WorkflowCard client={client} id={id} />);
  expect(fixture.reads).toContainEqual({
    request: { kind: "workflow", id },
    interval: 1000,
  });
  expect(fixture.reads).toContainEqual({
    request: { kind: "workflow", id, before: 128 },
    interval: 0,
  });
  expect(html).not.toContain("Retained old evidence");
  expect(html).toContain("archived-step");
  expect(html.match(/parallel/g)).toHaveLength(1);
  expect(html).not.toContain("stale result");
  expect(html).toContain("Current outcome");
  expect(html).not.toContain("Old notice");
  expect(html).not.toContain("Cancel workflow");
  expect(html).not.toContain("Latest workflow steps");
  expect(html).not.toContain(">Refresh</button>");
  expect(html).toContain("Git delivery");
  expect(html).not.toContain(fixture.current.delivery.worktreeRoot);
  expect(html).toContain("refs/heads/feature");
  expect(html).not.toContain("refs/heads/cadence/stale");
});
it("changing run identity remounts page selection, detail and polling state", () => {
  const client = new ServiceClient(transport());
  const first = randomUUID(),
    next = randomUUID();
  expect(WorkflowCard({ client, id: first }).key).toBe(first);
  expect(WorkflowCard({ client, id: next }).key).toBe(next);
});
