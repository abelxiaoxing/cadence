import type {
  WorkflowPlan,
  WorkflowTask,
} from "../../src/service/contracts/workflow.ts";

export const sampleTasks = (): WorkflowTask[] => [
  {
    id: "a",
    title: "A",
    instructions: "Create a.txt",
    writes: ["a.txt"],
    after: [],
  },
  {
    id: "b",
    title: "B",
    instructions: "Create b.txt",
    writes: ["b.txt"],
    after: [],
  },
];

/** Agreement only; assignments belong to the owner route. */
export const plan = (): WorkflowPlan => ({
  goal: "Two independent outputs",
  design: "Implement two files without touching existing files.",
  decisions: "No remote push or installation.",
  acceptance: "Both files contain their expected text.",
  assumptions: "",
  investigations: [],
  areas: [],
  documents: [],
  policy: { installs: false },
  build: [],
  links: [],
  checks: [
    {
      name: "outputs",
      command:
        "node -e \"const f=require('fs');for(const n of ['a','b'])if(f.readFileSync(n+'.txt','utf8')!=='implemented '+n+'.txt\\n')process.exit(1)\"",
      timeoutMs: 3000,
    },
  ],
  setup: [],
  baselineChecks: [],
  delivery: "local-merge",
});

export const designPlan = () => ({
  ...plan(),
  goal: "Apply the selected surface and motion",
  design: "Update the workspace theme.",
  outcomes: [
    {
      result: "Apply the selected glass treatment",
      conditions: ["Local checkout only"],
      forQuestions: ["surface", "motion"],
    },
  ],
});

/** Read-only saved proposal for history and consent regressions. */
export const recordedPlan = () => {
  const { areas: _areas, investigations: _investigations, ...terms } = plan();
  return {
    ...terms,
    version: 4,
    reviewReads: [],
    tasks: sampleTasks().map((task) => ({ ...task, reads: [] })),
  };
};

/** Historical examples shared by the storage and client consent tests. */
export function archivedPlans() {
  const saved = recordedPlan();
  const {
    version: _version,
    assumptions,
    documents,
    reviewReads,
    policy,
    build: _build,
    links: _links,
    tasks,
    ...body
  } = saved;
  const earlier = {
    ...body,
    tasks: tasks.map(({ reads: _reads, ...task }) => task),
  };
  return [
    {
      ...earlier,
      projectContext: "Original planning notes",
      repairAttempts: 2,
    },
    { ...earlier, version: 2, knowledge: ["docs/guide.md"] },
    { ...body, tasks, version: 3, assumptions, documents, reviewReads, policy },
    saved,
    ...[5, 6, 7].map((version) => ({ ...plan(), version, tasks: [] })),
  ];
}
