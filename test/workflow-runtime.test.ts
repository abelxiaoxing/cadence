import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { canonicalJson } from "../src/service/contracts/core.ts";
import {
  type ChatTurn,
  decodeWorkbenchResult,
} from "../src/service/contracts/workbench.ts";
import type {
  WorkflowRun,
  WorkflowStep,
} from "../src/service/contracts/workflow.ts";
import {
  decodeRoutePlan,
  ROUTE_PLAN_BYTES,
} from "../src/service/workflow-controller.ts";
import {
  implementationReport,
  reviewReport,
  reviewVerdict,
  WorkflowTranscript,
} from "../src/service/workflow-report.ts";
import type { Live } from "../src/service/workflows/types.ts";
import { runProcess } from "../src/subagent-process.ts";
import { CaptureEmitter, SdkCapture } from "../src/worker-capture.ts";
import type { CaptureFrame } from "../src/worker-public.ts";
import { recordedTurn } from "../web/src/client/turn-source.ts";
import { frame, message, submission } from "./helpers/capture-frames.ts";
import { createWorkflowStack, livePhases } from "./helpers/workflow-stack.ts";

const turn = (): ChatTurn => ({
  id: randomUUID(),
  epoch: randomUUID(),
  status: "running",
  items: [],
  notice: "",
  omitted: { thinking: false, media: false, other: false },
});

it("review verdicts are read alone, fenced or inside prose; unreadable replies stay distinct", () => {
  expect(
    reviewVerdict('{"approved":true,"summary":"ok","blockingIssues":[]}'),
  ).toEqual({ approved: true, summary: "ok", blockingIssues: [] });
  expect(
    reviewVerdict(
      'Here is my verdict:\n```json\n{"approved":false,"summary":"gap {x}","blockingIssues":["missing \\"b\\" test"]}\n```\nThanks.',
    ),
  ).toEqual({
    approved: false,
    summary: "gap {x}",
    blockingIssues: ['missing "b" test'],
  });
  expect(
    reviewVerdict('{"approved":true,"blockingIssues":["one left"]}')?.approved,
  ).toBe(false);
  expect(reviewVerdict("Looks good to me!")).toBeNull();
  // An example next to a contrary answer is ambiguous, never an approval.
  expect(
    reviewVerdict(
      'Expected format {"approved":true,"summary":"","blockingIssues":[]}. Verdict: {"approved":false,"summary":"missing test","blockingIssues":["b.txt untested"]}',
    ),
  ).toBeNull();
  expect(
    reviewVerdict(
      'Draft {"approved":true,"blockingIssues":[]} then final {"approved":true,"summary":"ok","blockingIssues":[]}',
    )?.approved,
  ).toBe(true);
  expect(reviewVerdict('{"approved":true,"summary":"cut')).toBeNull();
});

it("binds a reporting clause to its frame independently of the decision it contains", () => {
  const decisions = [
    { approved: true },
    {
      approved: false,
      blockingIssues: [
        {
          id: "title",
          source: "S",
          evidence: "Missing title",
          verify: "Read title",
          writes: ["a.txt"],
        },
      ],
    },
    {
      approved: true,
      verifiedCases: [{ ref: "F01/x", evidence: "Read repaired x" }],
    },
  ];
  for (const decision of decisions) {
    const json = JSON.stringify(decision),
      verdict = reviewVerdict(json);
    expect(verdict).toMatchObject(decision);
    for (const block of [json, `\`\`\`json\n${json}\n\`\`\``]) {
      // The second member of a display series cannot submit by default.
      const series = `Two examples:\n\n${block}\n\n`;
      for (const [own, other] of [
        ["I report", "The implementer reports"],
        ["Submitted by me", "Submitted by the implementer"],
        [
          "I submit the following verdict",
          "The implementer submits the following verdict",
        ],
        [
          "For review, I submit the following verdict",
          "For review, the implementer submits the following verdict",
        ],
        [
          "For review by the implementer, I report",
          "For review by me, the implementer reports",
        ],
        [
          "For review of the report by the implementer, I submit",
          "For review of the report by me, the implementer submits",
        ],
        [
          "I report for review by the implementer",
          "The implementer reports for review by me",
        ],
        [
          "I report, for review by the implementer",
          "The implementer reports, for review by me",
        ],
        [
          "I submit the following verdict for review by the implementer",
          "The implementer submits the following verdict for review by me",
        ],
        [
          "I unconditionally submit the following verdict",
          "The implementer unconditionally submits the following verdict",
        ],
        [
          "I submit the following verdict respectfully and independently",
          "The implementer submits the following verdict respectfully and independently",
        ],
        [
          "I pragmatically and emphatically submit the following verdict",
          "The implementer pragmatically and emphatically submits the following verdict",
        ],
        [
          "The following was submitted by me for review by the implementer",
          "The following was submitted by the implementer for review by me",
        ],
        [
          "This is my submission for review by the implementer",
          "This is the implementer’s submission for review by me",
        ],
      ]) {
        const exhibit = `${other}:\n\n${block}`;
        expect(reviewVerdict(`${series}${own}:\n\n${block}`), own).toEqual(
          verdict,
        );
        expect(reviewVerdict(exhibit), other).toBeNull();
        expect(reviewVerdict(`${exhibit}\n\n${block}`), other).toEqual(verdict);
      }
      for (const disputed of [
        "Submitted for review by the implementer",
        "Submitted by me or the implementer",
        "I conditionally submit the following verdict",
        "I submit the following verdict conditionally",
        "I may submit the following verdict",
        "I might submit on request",
        "Should the checks pass, I report",
        "I do not submit the following verdict",
        "I allegedly submit the following verdict",
        "I submit the following verdict hypothetically",
        "If the repair holds, I report",
        "For review only if checks pass, I report",
        "For all I know, I report",
        "I submit the following for argument's sake",
        "If the implementer reports first, I submit",
        "If I report",
        "The implementer does not report",
        "I submit the verdict putatively",
        "I hopefully submit the verdict",
        "The following would be submitted by me",
        "For review, I submit the following if the implementer agrees",
        "I glorpily submit this verdict",
        "According to the implementer, I report",
        "I submit the following verdict if the checks pass",
      ]) {
        const message = `${disputed}:\n\n${block}`;
        expect(reviewVerdict(message), disputed).toBeNull();
        expect(reviewVerdict(`${message}\n\n${block}`), disputed).toBeNull();
      }
      for (const historical of [
        "Previously, I submitted the following",
        "Previously I submitted the following",
        "I previously submitted the following",
        "I submitted the following previously",
      ]) {
        expect(
          reviewVerdict(`${historical}:\n\n${block}`),
          historical,
        ).toBeNull();
        expect(
          reviewVerdict(`${historical}:\n\n${block}\n\n${block}`),
          historical,
        ).toEqual(verdict);
      }
      expect(
        reviewVerdict(
          `${block}\n\nThe implementer submitted the above.\n\n${block}`,
        ),
      ).toEqual(verdict);
      expect(
        reviewVerdict(`${block}\n\nThe implementer submitted the above.`),
      ).toBeNull();
      expect(
        reviewVerdict(`${series}I submitted the block above.\n\n${block}`),
      ).toBeNull();
      expect(reviewVerdict(`# The implementer reports\n\n${block}`)).toBeNull();
      expect(
        reviewVerdict(
          `# The implementer reports\n\n${block}\n\n# I report\n\n${block}`,
        ),
      ).toEqual(verdict);
      for (const narrative of [
        "I verified that I submit the report:",
        "I checked the report:",
        "I verified that I submitted the following verdict:",
        "Here is the JSON:",
        "The report:",
        "The format of the report:",
      ]) {
        expect(
          reviewVerdict(`${series}${narrative}\n\n${block}`),
          narrative,
        ).toBeNull();
      }
    }
  }
});

it("a malformed verdict in either position is not unrelated JSON context", () => {
  const ok =
    '{"approved":true,"verifiedCases":[{"ref":"F01/x","evidence":"Read title"}]}';
  for (const invalid of [
    '{"approved":null,"example":{"approved":true}}',
    '{"summary":"rejected","appro\\u0076ed":"false"}',
    '{"summary":"} still missing","approved":false',
    '{"approved":false,"blockingIssues":["missing title',
    '{"approved":false,"blockingIssues":["missing title"],}',
    '{"approved":true,"bounds":[0, n + 1)}',
    '{"blockingIssues":["missing title"]}',
    '{"verifiedCases":[]}',
    '{"evidence":"unit output"}',
    '{"evidence":["unit output"]}',
    '{"closedFamilies":["F01"]}',
    '{"pendingBrowser":["Read title"]}',
    '{"summary":"bad syntax","approved" = false}',
    '{approved:false, blockingIssues:["missing title"]}',
    '{caption: "draft", approved /* decision */: false}',
    "{approved = false}",
    "{note:'not a } boundary', 'verifiedCases':[]}",
  ]) {
    expect(reviewVerdict(`Draft: ${ok}\nFinal: ${invalid}`)).toBeNull();
    expect(reviewVerdict(`Draft: ${invalid}\nFinal: ${ok}`)).toBeNull();
  }
  const context = JSON.stringify({
    example: { approved: "false" },
    note: 'literal "approved":null and {code}',
  });
  expect(
    reviewVerdict(`Context: ${context}. Reviewed {title}. Verdict: ${ok}`),
  ).toEqual(reviewVerdict(ok));
  expect(reviewVerdict(context)).toBeNull();
  const historical = JSON.parse(ok);
  const current = '{"approved":true,"summary":"No current receipts"}';
  for (const wrapper of [
    JSON.stringify({ example: historical }),
    JSON.stringify([historical]),
    JSON.stringify([[historical]]),
    JSON.stringify([0, "a [bracket]", null, [historical]]),
    `{ example: ${ok} }`,
    `{ note: 'a } in a string', examples: [${ok}] }`,
    `{ /* sample } */ example: [${ok}] }`,
  ]) {
    const history = `Historical example: ${wrapper}`;
    expect(reviewVerdict(history)).toBeNull();
    expect(reviewVerdict(`${history}. Verdict: ${current}`)).toEqual(
      reviewVerdict(current),
    );
    expect(reviewVerdict(`Verdict: ${current}. ${history}`)).toEqual(
      reviewVerdict(current),
    );
  }
  for (const prose of [
    "Checked [0, 2).",
    "Checked [offset[i], max(n + 1, 2)).",
    "Checked (−∞, n / 2 + 1].",
    "See [1-based offsets].",
    "See [results](https://reviews.example/check//latest).",
    "See [results](//reviews.example/check//latest).",
    "See [results](../check//latest).",
    "The XPath //title still matches nothing.",
    "Findings: both selectors //article and //title still match nothing.",
    "The affected files match src/*.ts.",
    "Rendered {title}.",
  ]) {
    expect(reviewVerdict(`${prose} ${current}`)).toEqual(
      reviewVerdict(current),
    );
    expect(reviewVerdict(`${current} ${prose}`)).toEqual(
      reviewVerdict(current),
    );
  }
  expect(
    reviewVerdict(
      `Draft: ${ok}\nSee [results](//reviews.example). Final: {"approved":false`,
    ),
  ).toBeNull();
  // An invalid wrapper cannot make an embedded example independent.
  expect(reviewVerdict('{"sample":{"approved":true},"sample":0}')).toBeNull();
  expect(reviewVerdict(`{example: ${ok}`)).toBeNull();
  expect(reviewVerdict(`[0, ${ok}`)).toBeNull();
  expect(reviewVerdict(`[0 ${ok}`)).toBeNull();
  // A comma inside another group is not an interval separator; a record
  // masquerading as an endpoint does not license a mismatched delimiter.
  for (const broken of ["[max(n, 2))", "[0, )", `[0, ${ok})`, `[0, n + 1}`])
    expect(reviewVerdict(`${broken}\n${current}`)).toBeNull();
  expect(
    reviewVerdict(`${ok}\nFinal: {"blockingIssues":["unresolved"]`),
  ).toBeNull();
});

it("attributes a decision to the review that produced it, not the history it discusses", () => {
  const rejection = { approved: false, blockingIssues: ["Title still absent"] };
  const receipt = JSON.stringify({
    approved: true,
    verifiedCases: [{ ref: "F01/x", evidence: "Read repaired title" }],
  });
  const json = JSON.stringify(rejection);
  for (const frame of [
    ` ${json}`,
    `\n\n${json}`,
    `\n\n\`\`\`\n${json}\n\`\`\``,
    `\n\n~~~json\n${json}\n~~~`,
  ]) {
    for (const caption of [
      "Here is the previous candidate’s receipt:",
      "Verdict from the previous review:",
      "My previous verdict on the current change:",
      "From the previous review, here is the verdict:",
      "Here is the implementer’s current report:",
      "The implementer submitted this report:",
      "The implementer submits their report on the tests:",
      "This report was submitted by the implementer:",
      "实施者提交了这份报告：",
      "The build team has provided the following report:",
      "The build team has provided a browser test report:",
      "This unit test report was issued by the build team:",
      "I inspected the repair but the implementer submitted this test report:",
      "I inspected the repair but Alice submitted this test report:",
      "I verified that the implementer submitted the following test report:",
      "I verified that the following JSON is the implementer’s report.",
      "I verified the JSON below is the implementer’s report.",
      "I verified that the JSON below was submitted by the implementer.",
      "This is only an unsubmitted draft. I have not checked the repair.",
      "这是上次候选的回执。尚未审查本次修复。",
      "Report by the implementer:",
      "Here is a copy of the implementer's report:",
      "Example:",
      "Unit output:",
      "Here is the test output:",
      "Integration suite output:",
      "The runner returned the integration suite output.",
      "For example:",
      "Example verdict:",
      "**Test log:**\nHere is the JSON object:",
      "Draft only.\n\n# Here is the JSON:",
      "The implementer submitted this report. Here is the block:",
      "This is the author's current report:",
      "From the implementer, here is the report:",
      "这是实施者的报告：",
    ]) {
      const exhibit = caption + frame;
      expect(reviewVerdict(exhibit), exhibit).toBeNull();
      expect(reviewVerdict(`${exhibit}\n\n${receipt}`), exhibit).toEqual(
        reviewVerdict(receipt),
      );
    }
    for (const caption of [
      "Previous tests failed but here is my current verdict:",
      "Earlier attempts were inconclusive; this is my verdict:",
      "Here is my current verdict on the previous tests:",
      "Here is my current verdict about the earlier review:",
      "Here is my current verdict on the implementer’s report:",
      "I independently checked the implementer’s report. Here is my verdict:",
      "Here is my verdict:\n\nI independently checked the implementer’s report.",
      "Here is my verdict:\n\nRead Alice’s report.",
      "Here is my verdict:\n\nI verified that the implementer submitted the report.",
      "Here is my verdict:\n\nI verified that the JSON is the implementer’s report.",
      "Here is my verdict:\n\nI verified that the implementer submitted the report on the repair below.",
      "I verified that this is the implementer’s test report. Here is my verdict:",
      "Here is my verdict:\n\nI inspected the tests and the previous report.",
      "This verdict on the previous report was submitted by me:",
      "Here is my verdict on the result of the tests:",
      "Here is the JSON:",
      "Here is my verdict on unit output:",
      "以下是我对是否应当撤销，还是直接提交的本轮裁决：",
      "这是我对上次失败的测试的本轮裁决：",
      "以下是我对上次测试的本轮裁决：",
      "以下是我对实施者提供的报告或者开发者给出的记录的本轮裁决：",
      "这是我对实施者报告的本轮裁决：",
      "Here is my current verdict on the previous tests and benchmarks:",
      "Here is my current verdict on the previous tests, benchmarks, and the old fixtures:",
      "Here is my current review of the previous integration tests:",
      "This was the previous verdict but here is my current verdict:",
    ]) {
      const current = caption + frame;
      expect(reviewVerdict(current), current).toMatchObject(rejection);
      expect(
        reviewVerdict(`Draft: ${receipt}\n\n${current}`),
        current,
      ).toBeNull();
    }
    for (const caption of [
      "Here is my current verdict from the previous review:",
      "Verdict from the previous review or the current one:",
      "Previous or current verdict",
      "From the previous review, here is my current verdict:",
      "The verdict on the repair from the previous review:",
      "The verdict on the result of the repair from the previous reviewer:",
      "Previous verdict on the repair contradicts my current verdict:",
      "这是上次或本轮的裁决：",
      "以下是我对上次测试的报告或实施者提供的本轮裁决：",
      "这是实施者的裁决还是我的报告：",
      "以下是我或者实施者提供的本轮裁决：",
      "以下是我对上次测试的报告，或者实施者重新提交的本轮裁决：",
      "This is the implementer’s report or my verdict:",
      "The implementer submitted this report or my current verdict:",
    ]) {
      const disputed = caption + frame;
      expect(reviewVerdict(disputed), disputed).toBeNull();
      expect(
        reviewVerdict(`${disputed}\n\nDraft: ${receipt}`),
        disputed,
      ).toBeNull();
      expect(
        reviewVerdict(`Draft: ${receipt}\n\n${disputed}`),
        disputed,
      ).toBeNull();
    }
  }
});

it("a backward attribution is spent on the framed exhibit, not its neighbor", () => {
  const old =
    '{"approved":true,"verifiedCases":[{"ref":"F01/x","evidence":"Old bytes"}]}';
  const current = '{"approved":false,"blockingIssues":["Still missing"]}';
  for (const frame of [old, `~~~json\n${old}\n~~~`]) {
    const note = "The JSON above is the previous candidate’s receipt.";
    for (const owner of [
      note,
      "The receipt is the previous candidate’s decision.",
      "I verified that the JSON above is the implementer’s report.",
      "The JSON above is an unsubmitted draft.",
      "The test report is the previous candidate’s decision.",
      `I read “JSON”. ${note}`,
    ])
      expect(reviewVerdict(`${frame}\n\n${owner}`), owner).toBeNull();
    expect(reviewVerdict(`${frame}\n\n${note}\n\n${current}`)).toEqual(
      reviewVerdict(current),
    );
    expect(
      reviewVerdict(
        `${current}\n\nThe previous verdict is shown below.\n\n${frame}`,
      ),
    ).toEqual(reviewVerdict(current));
    expect(
      reviewVerdict(`${current}\n\nThis is the previous receipt.\n\n${frame}`),
    ).toBeNull();
    for (const heading of ["# Previous verdict", "Previous verdict\n---"]) {
      expect(
        reviewVerdict(
          `${heading}\n\nIt is included for reference.\n\n${frame}`,
        ),
      ).toBeNull();
    }
    for (const support of [
      "> Supporting excerpt.",
      "    Supporting note.",
      "```text\nA note, not a verdict.\n```",
      '```json\n{"note":"A note, not a verdict."}\n```',
      '<pre>{"note":1}</pre>',
      '> Test log: {"check":{"evidence":"unit output"}}',
      '> Test log: {"evidence":"unit output"}',
      'Test log: {"evidence":"unit output"}',
      'Unit output:\n\n```json\n{"evidence":"unit output"}\n```',
      'Unit output:\n\n```json\n{"evidence":["unit output"]}\n```',
      '**Unit output:**\n\n```json\n{"evidence":["unit output"]}\n```',
      '__Unit output:__ {"evidence":"unit output"}',
      '> Unit output: {"evidence":["unit output"]}',
      '```text\nOutput: {"evidence":"unit output"}\n```',
      '<pre>{"evidence":"unit output"}</pre>',
      '```json\n{"check":{"verifiedCases":[]}}\n```',
      '{"note":[{"approved":false}]}',
    ]) {
      expect(
        reviewVerdict(`${frame}\n\n${support}\n\n${note}`),
        support,
      ).toBeNull();
      expect(
        reviewVerdict(`Previous receipt:\n\n${support}\n\n${frame}`),
        support,
      ).toBeNull();
      expect(
        reviewVerdict(
          `${frame}\n\n${support}\n\n${note}\n\nCurrent verdict: ${current}`,
        ),
        support,
      ).toEqual(reviewVerdict(current));
    }
    // An undecodable object isn't a displayed verdict either. A backward
    // note cannot remove it to reveal an otherwise unsupported draft.
    expect(
      reviewVerdict(`${frame}\n\nFinal: {"approved":null}\n\n${note}`),
    ).toBeNull();
    // A separate, displayed decision is the referent of the backward note;
    // it doesn't make either neighboring independent submission historical.
    for (const shown of [
      `> Archived response: ${old}`,
      `> Archived response for range [0, 2): ${old}`,
      `> Archived response for range [offset[i], max(n, 2)): ${old}`,
      `> Archived response:\n> {\n> "approved": false\n> }`,
    ]) {
      expect(reviewVerdict(`${current}\n\n${shown}\n\n${note}`)).toEqual(
        reviewVerdict(current),
      );
      expect(reviewVerdict(`${shown}\n\n${note}\n\n${current}`)).toEqual(
        reviewVerdict(current),
      );
    }
    for (const sample of [
      `> ${note}`,
      `    ${note}`,
      `“${note}”`,
      `<!-- ${note} -->`,
    ]) {
      expect(reviewVerdict(`${frame}\n\n${sample}`), sample).toEqual(
        reviewVerdict(old),
      );
    }
  }
});

it("the same caption attribution distinguishes a quoted review from an elided date", () => {
  const frame = '{"approved":false,"blockingIssues":["Title still absent"]}';
  const passage = `'90s data.\n\n${frame}\n\nRead the reviewers' notes.`;
  const history = `Verdict from the previous review: ${passage}`;
  expect(reviewVerdict(history)).toBeNull();
  expect(reviewVerdict(`${history}\n\n${frame}`)).toEqual(reviewVerdict(frame));
  const current = `Here is my current verdict on the previous tests: ${passage}`;
  expect(reviewVerdict(current)).toEqual(reviewVerdict(frame));
  expect(reviewVerdict(`Draft: {"approved":true}\n\n${current}`)).toBeNull();
});

it("the outer frame, not a decision's spelling inside it, determines whether it can submit", () => {
  const evidence = `See [maintainers' notes](#notes): \`{title}\`, [0, 2), then \n> removed \"approved\" from the diff.`;
  const record = JSON.stringify({
    approved: true,
    verifiedCases: [{ ref: "F01/x", evidence }],
  });
  const current = '{"approved":true}';
  const selected = reviewVerdict(current);
  for (const display of [
    `const previous = '${record.replaceAll("'", "\\'")}';`,
    JSON.stringify(record),
    `Earlier quotation: "Decision on the 14-inch display:\n\n${record}\n\nend of quotation" in the report.`,
    `Earlier quotation: ‘The maintainers’\nearlier decision:\n\n${record}\n\nend of quotation’ in the report.`,
    ...[record, `\`\`\`\n${record}\n\`\`\``, `~~~json\n${record}\n~~~`].flatMap(
      (frame) => [
        `This is the previous candidate’s receipt:\n\n${frame}`,
        `Verdict from the previous review:\n${frame}`,
        `The archive contains ‘The teams’ report included the old review.\n\n${frame}\n\nEnd of notes’ in full.`,
        `The archive copied the string ‘Both teams’ report included the old review.\n\nFinal verdict: ${frame}\n\nEnd of notes’ verbatim.`,
      ],
    ),
    ...["Earlier quotation:", "The reviewer wrote,", "They wrote"].map(
      (lead) =>
        `${lead} '90s examples. Their decision:\n\n${record}\n\nend of notes' in the report.`,
    ),
    ...[
      "'90s examples",
      "'The 6' screen",
      "‘The users’ in-house tools",
    ].flatMap((lead) =>
      [record, `\`\`\`json\n${record}\n\`\`\``].map(
        (frame) =>
          `They wrote, ${lead}. Their review follows.\n\n${frame}\n\nend of notes${lead[0] === "‘" ? "’" : "'"} from the log.`,
      ),
    ),
    ...['14"', "14-inch"].map(
      (size) =>
        `Recorded: "Earlier review on the ${size} display:\n\n${record}\n\nSigned by reviewer 2" in the earlier report.`,
    ),
    `They wrote, '90s examples. Their review follows.\n\n${record}\n\nRead the reviewers' notes to the end of the quotation'.`,
    `Earlier quotation: '90s examples. Their review follows.\n\n${record}\n\nEnd of notes' yesterday.`,
    `They wrote '90s examples. Their decision:\n\n${record}\n\nEnd of notes' yesterday.`,
    ...["“”", "「」", "『』", "｢｣", "«»", "‹›"].map(
      ([open, close]) => `上一轮记录如下：${open}${record}${close}。`,
    ),
    `记录「旧『标题』：${record}」字段。`,
    `记录‘旧标题：${record}’字段。`,
    `记录‘旧‘标题’字段：${record}’示例。`,
    `Recorded: "Signed by reviewer 2" in the report. A "later" note.`,
    `In the fixture: “{\"approved\":” was a truncated example.`,
    `In the fixture: “{\"approved\":true}” was a complete example.`,
    `In the fixture: “{\"example\":${record},\"approved\":” was a truncated example.`,
    ...[
      '{"approved":"',
      '{"approved":"missing',
      '{"summary',
      '[{"example":',
    ].map(
      (sample) => `Checked the truncated prefix “${sample}” in the fixture.`,
    ),

    ...["''", "‘’"].flatMap(([open, close]) =>
      ["to do lists", "in-house tools"].flatMap((noun) =>
        ["end of quotation", "end of notes"].flatMap((end) =>
          ["in the report", "yesterday"].map(
            (after) =>
              `They wrote, ${open}The teams${close} ${noun} contained this:\n\n${record}\n\n${end}${close} ${after}.`,
          ),
        ),
      ),
    ),
    `const label = '90s ${record.replaceAll("'", "\\'")}';`,
    `const label = '90s \\\n${record.replaceAll("'", "\\'")}';`,
    ...["the maintainer's", "the maintainers'", "90s"].flatMap((subject) =>
      [".", " in the earlier report.", "\nin the earlier report."].map(
        (ending) =>
          `Earlier quotation: '${subject} earlier decision:\n\n${record}\n\nend of quotation'${ending}`,
      ),
    ),
    `read(\n  '90s ) earlier decision: ${record.replaceAll("'", "\\'")}'as const\n);`,
    `flag ? '90s ${record.replaceAll("'", "\\'")}'as const : fallback;`,
    ...["", " "].flatMap((space) => [
      `flag ? previous:${space}//prior: earlier candidate ${record}\n  fallback;`,
      `outer ? flag ? previous:${space}//prior: earlier candidate ${record}\n  fallback : null;`,
      `let previous:${space}//prior: earlier candidate ${record}\n  unknown;`,
    ]),
    `previous = ${record};`,
    `const previous = saved ?? ${record};`,
    `// ${record}`,
    `const previous = null;// prior: ${record}`,
    `show(previous) // prior: ${record}`,
    `show(previous)//prior: ${record}`,
    `previous\n  .read()//prior: ${record}`,
    `seen //prior: ${record}`,
    `return //prior: earlier candidate ${record}`,
    `const previous = 0; previous //prior: earlier candidate ${record}`,
    ...["", "earlier candidate "].flatMap((caption) =>
      [".valueOf()", "?.valueOf()", "[key]()", "(arg)"].map(
        (tail) => `previous //prior: ${caption}${record}\n  ${tail};`,
      ),
    ),
    ...[
      ".valueOf()",
      "?.[key]()",
      "in saved",
      "instanceof Number",
      "> 0",
      "* scale",
      "=== baseline",
      "?? fallback",
    ].map(
      (tail) =>
        `previous //prior: earlier candidate ${record}\n\n // more trivia\n\t\n  ${tail};`,
    ),
    ...["> 0", "* scale", "- offset"].flatMap((tail) =>
      ["", ";"].map(
        (punct) =>
          `const previous = 0\nprevious //prior: earlier candidate ${record}\n\n${tail}${punct}`,
      ),
    ),
    ...["> limit", "* scale"].map(
      (tail) => `previous //prior: earlier candidate ${record}\n\n${tail};`,
    ),
    ...[
      "",
      "previous++;\n",
      "\nprevious++;\n",
      "previous++;\n\n",
      "limit *= 2;\n\n",
    ].flatMap((update) =>
      ["", "\n\n> limit;", "\n\n* limit;"].map(
        (tail) =>
          `let previous = 1, limit = 2;\n${update}previous //prior: earlier candidate: ${record}${tail}`,
      ),
    ),
    `const limit = 2;\nprevious //prior: earlier candidate: ${record}\n\n> limit;`,
    `export default previous//prior: ${record}`,
    `enum Status //prior: ${record}\n{ Ready }`,
    `declare namespace Example//prior: ${record}\n{ }`,
    `export { previous } from //prior: ${record}\n"./fixture.js";`,
    `import previous\nfrom //prior: ${record}\n"./fixture.js";`,
    `Historical fixture (TypeScript): export /* value */ default\n${record};`,
    `Historical fixture: throw ${record};`,
    `handlers[index](//prior:) ${record}\n);`,
    `handlers[index](//reviews.example/check). Previous: ${record}\n1);`,
    `available ?\n\n${record}\n: undefined;`,
    `export default available ? { "\\x70rior": true, ...${record} } : null;`,
    `handlers [index](/*previous:) ${record} */);`,
    `Historical fixture: export default flag ? ${record} : null;`,
    `Historical fixture: export default flag ? null : ${record};`,
    `Earlier sample: show(previous)//prior: ${record}`,
    `handlers[index](//prior: ) ${record}\n);`,
    `The earlier note /*prior: ${record} */ is historical.`,
    `[previous](//reviews.example/check//latest);//prior: ${record}`,
    `let seen = 0; seen++/*prior: ${record} */;`,
    `seen /*prior: ${record} */;`,
    `seen/*prior: ${record} */;`,
    `[previous](https://reviews.example/check);// prior: ${record}`,
    `previous = // no operand yet\n${record};`,
    `const previous = null;/* prior: ${record} */`,
    ...["    ", " \t", "-     ", "  +     ", "1) -\t    "].map(
      (indent) => `Historical example:\n\n${indent}${record}`,
    ),
    `-     > still code, not a lazy quote:\n      ${record}`,
    `record | samples\\|unit\n:--- | ---:\n${record} | n=2\n`,
    `1. - | case | result |\n     | --- | :---: |\n     | old | ${record} |`,
    `Historical fixture: \`\`${record}\`\``,
    `\`\`\`previous ${record}\`\`\``,
    `> Previous review:\n\`\`\`label\`\`\`\n${record}\n`,
    `1. > \`\`\`\`previous\`\`\`\`\n   ${record}\n`,
    `Previous | Result\n--- | ---\n\`\`\`previous\`\`\` | sample\n${record}\n`,
    `10. Display: \`\`old verdict\n        ${record}\n    end\`\``,
    `> ${record}\n`, // The next unquoted paragraph needs a blank line.
    `> Maintainers' record:\ncontinued on another line:\n${record}\n`,
    ...["1.", "1. ", "1)\t", "+   ", "*"].map(
      (marker) => `> Previous review:\n> ${marker}\n${record}\n`,
    ),
    `| Previous review |\n| --- |\n1. \n| ${record} |\n`,
    `> ===\n${record}\n`,
    `> > ~~~\n> Previous review:\n${record}\n`,
    `- > - > ~~~\n  >   Previous review:\n${record}\n`,
    `> - ~~~\n> Previous review:\n${record}\n`,
    `> > Previous review:\n> ===\n${record}\n`,
    `> - Previous review:\n> ===\n${record}\n`,
    `> \tPrevious review:\n${record}\n`,
    `1. > Maintainers' record:\n   ${record}\n`,
    `(notes:\n> The previous review of ) was:\n${record}\n\n)`,
    `<PRE class="example" data-end=">">\n<code>${record}</code>\n</PRE>`,
    `<blockquote><blockquote>example</blockquote>\n${record}</blockquote>`,
    `Inline <code title='</code>'>${record}</code> sample.`,
    ...["del", "s", "strike"].map(
      (tag) => `<${tag} title='>'>withdrawn ${record}</${tag}>`,
    ),
    `~~${record}~~`,
    `~~${record} // old~~`,
    `~withdrawn on this candidate:\n${record}~`,
    `~~withdrawn \`~~\` and \\~\\~ ${record}~~`,
    `~~withdrawn ~~other draft~~ and ${record}~~`,
    `~~<!-- ~~ --><code>~~</code> ${record}~~`,
    ...["", "    ", "\t", " \t \n  "].map(
      (blank) => `previous =\n${blank}\n${record};`,
    ),
    `10. Historical examples:\n\n        ${record}`,
    `10. Historical examples:\n\n    > Previously:\n    ${record}\n`,
    `10. Historical examples:\n\n    \`\`\`js\n    ${record}\n    \`\`\``,
    `<table><tr><th>Previous review</th></tr><tr><td>${record}</td></tr></table>`,
    `<TABLE title='>'><tbody><tr><td><table><tr><td>nested</td></tr></table>\n\n${record}</td></tr></tbody></TABLE>`,
    `previous =\n    /* still awaiting the operand */\n${record};`,
    `previous =\n    saved ??\n${record};`,
    `previous =\n    saved; ${record}`,
    `previous =\n\n    saved;\n    ${record}`,
    `> Recorded reviews:\n10. ${record}\n`,
    `> 10. Recorded reviews:\n>\n>     Previous verdict:\n${record}\n`,
    `Examples follow:\n\n* * *\n\n      ${record}`,
    `Recorded samples (not a new list):\n10. Title\n\n    ${record}`,
    `const previous\n=\n${record};`,
    `previous.title\n=\n${record};`,
    `previous = saved\n===\n${record};`,
    `state[slot].previous = saved\n===\n${record};`,
    `new State().previous += saved\n===\n${record};`,
    `const previous = saved\n==\n\`\`\`json\n${record}\n\`\`\``,
    `- History:\n\n  ~~~ts\n  // saved\n\n  ${record}\n  ~~~`,
    `previous =\n-\n${record};`,
    `previous = saved *\n${record};`,
    `previous = saved |\n\n${record};`,
    `previous = saved\n\n?? ${record};`,
    `previous = saved*x*${record};`,
    `previous =\n\`\`\`json\n${record}\n\`\`\``,
    `previous =\n// a saved default\nflag ? saved : ${record};`,
    `\`\`\`javascript\n${record}\n\`\`\``,
    ...["-", "+", " "].map(
      (prefix) => `\`\`\`diff\n${prefix}${record}\n\`\`\``,
    ),
    JSON.stringify({ examples: [JSON.parse(record)] }),
  ]) {
    expect(reviewVerdict(display), display).toBeNull();
    expect(reviewVerdict(`${display}\n${current}`), display).toEqual(selected);
    expect(reviewVerdict(`${current}\n${display}`), display).toEqual(selected);
  }
  for (const marker of ["- ", "+    ", "1) - "])
    expect(reviewVerdict(`${marker}${record}`)).toEqual(reviewVerdict(record));
  // The same list paragraph can submit on the marker line or after a blank.
  // Nested items can end without ending their parent; tabs use physical columns.
  for (const [prefix, indent] of [
    ["10. ", "    "],
    ["10. Final verdict:\n    \n    ", "    "],
    ["- Parent:\n\n  2) Final verdict:\n\n     ", "     "],
    ["10. A paragraph\ncontinued without a marker\n\n    ", "    "],
    ["10. Parent:\n    - Nested item\n\n\t", "\t"],
  ]) {
    for (const frame of [
      record,
      `\`\`\`json\n${indent}${record}\n${indent}\`\`\``,
    ]) {
      expect(reviewVerdict(prefix + frame), prefix).toEqual(
        reviewVerdict(record),
      );
      expect(
        reviewVerdict(`${current}\n\n${prefix}${frame}`),
        prefix,
      ).toBeNull();
    }
  }
  // Indentation alone cannot interrupt the current paragraph, inside or
  // outside a list. Starting a new block at the same column displays code.
  for (const [paragraph, indent] of [
    ["Final verdict:", "    "],
    ["10. Final verdict:", "        "],
    ["- Parent:\n\n  3) Final verdict:", "\t\t "],
  ]) {
    expect(reviewVerdict(`${paragraph}\n${indent}${record}`)).toEqual(
      reviewVerdict(record),
    );
    expect(reviewVerdict(`${paragraph}\n\n${indent}${record}`)).toBeNull();
  }
  // Pipes alone don't establish a table or hide the following decision.
  expect(reviewVerdict(`Check | result\n| --- |\n${record}`)).toEqual(
    reviewVerdict(record),
  );
  expect(reviewVerdict(`> ${record}\n${current}`)).toBeNull();
  const fenced = `\`\`\`json\n${current}\n\`\`\``;
  expect(reviewVerdict(`> A historical review:\n${record}\n${fenced}`)).toEqual(
    selected,
  );
  expect(
    reviewVerdict(`> \`\`\`json\n> ${record}\n> \`\`\`\n${current}`),
  ).toEqual(selected);
  expect(reviewVerdict(`> History\n> ===\n${current}`)).toEqual(selected);
  // A lone dash has a second role: it underlines (and ends) the title.
  expect(reviewVerdict(`> History\n> - \t\n${current}`)).toEqual(selected);
  // A deeper marker in fenced content neither opens a quote nor closes the
  // fence. An unquoted line following the code is an independent submission.
  expect(
    reviewVerdict(`> ~~~\n> > ~~~\n> previous example\n${current}`),
  ).toEqual(selected);
  expect(reviewVerdict(`>\t  indented example\n${current}`)).toEqual(selected);
  // Outdenting can end a fence and its inner list without ending its parent.
  for (const close of ["", "    ~~~\n"])
    expect(
      reviewVerdict(
        `- Outer:\n  - Inner:\n\n    ~~~ts\n    ${record}\n${close}  ${current}`,
      ),
    ).toEqual(selected);
  for (const prefix of [
    "# Final verdict\n",
    "# Final verdict: n=2\n",
    "Final verdict: n=2\n===\n\n",
    "Final verdict: options.n=2\n=\n",
    "Verdict:\n=\n",
    "**Final verdict: n=2**\n===\n\n",
    "10. Final verdict: n=2\n    ===\n\n    ",
    "Final verdict\n===\n",
    "Final verdict\n=\n\n",
    "**Measured n=2**\n===\n\n",
    "Final verdict\n  ---\t\n\n",
    "10. Final verdict\n    ==\n\n    ",
  ]) {
    expect(reviewVerdict(prefix + current)).toEqual(selected);
    expect(reviewVerdict(`${record}\n\n${prefix}${current}`)).toBeNull();
  }
  expect(reviewVerdict(`~~old~~\n\n${record}`)).toEqual(reviewVerdict(record));
  // Escaped or paragraph-separated marks cannot hide a conflicting decision.
  for (const literal of [
    `\\~\\~${current}~~`,
    `~~old paragraph\n\n${current}~~`,
    `old \`paragraph\n\nCurrent: ${current}\n\nclosing \``,
    `old \`paragraph\n# Current: ${current}\nclosing \``,
    `old \`paragraph\n- Current: ${current}\nclosing \``,
    `old \\\` literal; current: ${current} another \\\` literal`,
  ])
    expect(reviewVerdict(`${record}\n${literal}`)).toBeNull();
  for (const prefix of [
    "**Verified n=2**\n\n",
    "*Verified n=2*\n",
    "**Measured *n=2***\n\n",
    "Checked n=2\n\n- ",
    "For n=2 the title renders correctly: ",
    "Checked with limit=2: ",
    "XPath //title still matches nothing. Final verdict: ",
    "XPath //title (0 matches). Final verdict: ",
    "XPath //title — no matches. Final verdict: ",
    "See https://reviews.example/check. Final verdict: ",
    "See (https://reviews.example/check). Final verdict: ",
    "Checked the '90s fixture. Final verdict: ",
    "Checked the 5'10\" fixture. Final verdict: ",
    'Checked the display (14.5"). Final verdict: ',
    "Checked the fixture ('90s). Final verdict: ",
    "Checked the fixtures [1990s, '80s]. Final verdict: ",
    "Checked the '90s fixture.\n\n",
    "已核查‘标题’字段。\n\n",
    "已核查“标题”字段。\n\n",
    "Paths //article and //title still match nothing. Final verdict: ",
    "The XPath //title still matches nothing. Final verdict: ",
    "The XPath //article//title still matches nothing. Final verdict: ",
    "Failing selector: //article//title returns no matches. ",
    "参见[结果](//host/path//latest)。\n\n",
    "The single literal mark is `\n\n",
    "Read the output of //article and //title. Final verdict: ",
  ]) {
    expect(reviewVerdict(`${prefix}${current}`)).toEqual(selected);
    expect(reviewVerdict(`${record}\n${prefix}${current}`)).toBeNull();
    expect(reviewVerdict(`${prefix}${current}\n${record}`)).toBeNull();
  }
  for (const prefix of [
    "‘XPath’\n",
    '"XPath"\n',
    'const label = "XPath";\n',
    "let previous = 1; previous++;\n\n",
    "const XPath = saved;\n\nThe expression is a path, not part of that example.\n\n",
  ]) {
    const text = `${prefix}XPath //title (0 matches). Final verdict: ${current}\n\n> Reproduced;`;
    expect(reviewVerdict(text), text).toEqual(selected);
    expect(reviewVerdict(`${record}\n\n${text}`), text).toBeNull();
  }
  for (const lead of [
    "See the 6' screen.",
    "We used the '90s data.",
    "The label ‘Results’ in French was correct.",
    "The label ‘Results’ appears twice.",
    "The label ‘Results’ appears twice. Both instances are correct.",
    "The name 'Check results' appears twice.",
    "I inspected ‘Results’ twice.",
    "I inspected the label ‘Results’ three times in both views.",
  ])
    for (const frame of [current, fenced]) {
      const text = `${lead}\n\nFinal verdict: ${frame === fenced ? "\n" : ""}${frame}\n\nWe read the owners’ in-house notes.`;
      expect(reviewVerdict(text), text).toEqual(selected);
      expect(reviewVerdict(`${record}\n\n${text}`), text).toBeNull();
    }
  const history = `They wrote, ‘The teams’ to do lists contained this:\n\n${record}\n\nend of notes’ yesterday.`;
  expect(
    reviewVerdict(
      `${history}\n\nFinal: ${current}.\n\nRead the reviewers’ notes.`,
    ),
  ).toEqual(selected);
  for (const outer of [
    record.replace('"approved":true', '"approved":false'),
    record.slice(0, -1),
    `A literal backtick: \`\n\n\`\`\`json\n${record.slice(0, -1)}\n\`\`\``,
    `\`\`\`json\n${record} suffix\n\`\`\``,
    record,
  ]) {
    expect(reviewVerdict(`${outer}\n${current}`)).toBeNull();
    expect(reviewVerdict(`${current}\n${outer}`)).toBeNull();
  }
  for (const outer of [record, `\`\`\`json\n${record}\n\`\`\``])
    expect(reviewVerdict(outer)?.verifiedCases).toEqual([
      { ref: "F01/x", evidence },
    ]);
});

it("drafts need a separate submission; exhibits cannot authorize them", () => {
  const approval = '{"approved":true}';
  const rejection = '{"approved":false,"blockingIssues":["Missing x"]}';
  const draft = `Draft: ${approval}`;
  expect(reviewVerdict(draft)).toBeNull();
  expect(
    reviewVerdict(`${approval}\n\nThe JSON above was a draft.`),
  ).toBeNull();
  expect(reviewVerdict(`${draft}\n\nDraft: ${approval}`)).toBeNull();
  expect(
    reviewVerdict(`${draft}\n\nUnsubmitted draft only:\n${rejection}`),
  ).toBeNull();
  expect(reviewVerdict(`${draft}\n\nFinal: ${approval}`)).toEqual(
    reviewVerdict(approval),
  );
  // The log label is spent on its value, not the next unlabeled record.
  const partial = '{"evidence":["unit output"]}';
  expect(
    reviewVerdict(
      `Unit output:\n${partial}\n\n${partial}\n\nFinal: ${approval}`,
    ),
  ).toBeNull();
  expect(
    reviewVerdict(`Final verdict on unit output: ${partial}\n\n${approval}`),
  ).toBeNull();
  // A backward caption isn't a label for the next unlabelled value.
  expect(
    reviewVerdict(
      `${rejection}\n\nThe JSON above is an example.\n\n${partial}\n\nFinal: ${approval}`,
    ),
  ).toBeNull();
  // A caption after an inline example can still label its own value.
  expect(
    reviewVerdict(
      `Inline <code>${rejection}</code> **Unit output:** ${approval}`,
    ),
  ).toBeNull();
  // The log label is not permission to discard an incomplete decision.
  for (const obligation of ["blockingIssues", "verifiedCases"]) {
    const partial = JSON.stringify({ evidence: ["log"], [obligation]: [] });
    expect(
      reviewVerdict(
        `Unit output:\n\n\`\`\`json\n${partial}\n\`\`\`\n\nFinal: ${approval}`,
      ),
    ).toBeNull();
  }
});

it("embedded verdicts must agree on obligations and evidence, not just approval", () => {
  const report = (draft: object, final: object) =>
    reviewReport(
      `Draft: ${JSON.stringify(draft)}. Final: ${JSON.stringify(final)}.`,
      [],
    ).verdict;
  const observation = { ref: "F01/x", evidence: "Title rendered" };
  const approved = { approved: true, verifiedCases: [observation] };
  for (const change of [
    { verifiedCases: [] },
    { verifiedCases: [{ ...observation, evidence: "Caption rendered" }] },
    { closedFamilies: ["F02"] },
    { pendingBrowser: ["Check title"] },
    {
      evidence: [
        {
          acceptance: "S",
          scope: "locator",
          summary: "Title renderer",
          refs: [{ path: "a.ts" }],
        },
      ],
    },
  ]) {
    const other = { ...approved, ...change };
    expect(reviewReport(JSON.stringify(other), []).verdict).not.toBeNull();
    expect(report(approved, other)).toBeNull();
    expect(report(other, approved)).toBeNull();
  }
  const caption = { ref: "F02/y", evidence: "Caption rendered" };
  const complete = {
    ...approved,
    closedFamilies: ["F01", "F02"],
    verifiedCases: [observation, caption],
  };
  const reordered = {
    ...complete,
    closedFamilies: ["F02", "F01"],
    verifiedCases: [caption, observation],
  };
  expect(report(complete, reordered)).toMatchObject(reordered);
  for (const change of [
    { closedFamilies: ["F02"] },
    { verifiedCases: [observation] },
    {
      verifiedCases: [
        { ...caption, evidence: observation.evidence },
        { ...observation, evidence: caption.evidence },
      ],
    },
    { verifiedCases: [caption, { ...observation, ref: "F01/z" }] },
  ]) {
    const other = { ...reordered, ...change };
    expect(report(complete, other)).toBeNull();
    expect(report(other, complete)).toBeNull();
  }
  const claim = {
    acceptance: "S",
    scope: "behavior",
    summary: "Renders the title and caption",
    refs: [{ path: "a.ts" }, { path: "b.ts" }],
    dependsOn: ["c.ts", "d.ts"],
  };
  const facts = {
    ...approved,
    evidence: [claim, { ...claim, summary: "Reads the heading" }],
  };
  const reversed = facts.evidence
    .map((c) => ({
      ...c,
      refs: [...c.refs].reverse(),
      dependsOn: [...c.dependsOn].reverse(),
    }))
    .reverse();
  expect(report(facts, { ...facts, evidence: reversed })).not.toBeNull();
  expect(
    report(facts, { ...facts, evidence: [reversed[0], reversed[0]] }),
  ).toBeNull();
  expect(
    report(facts, {
      ...facts,
      evidence: [reversed[0], { ...reversed[1], dependsOn: ["d.ts"] }],
    }),
  ).toBeNull();
  const pending = {
    approved: true,
    pendingBrowser: ["Read title", "Return focus"],
  };
  const reorderedPending = {
    ...pending,
    pendingBrowser: [...pending.pendingBrowser].reverse(),
  };
  expect(report(pending, reorderedPending)).toMatchObject(reorderedPending);
  for (const pendingBrowser of [["Read title"], ["Read title", "Read caption"]])
    expect(report(pending, { ...pending, pendingBrowser })).toBeNull();
  const issue = {
    id: "x",
    evidence: "Missing title",
    verify: "Read title",
    writes: ["a.ts", "b.ts"],
  };
  const rejected = { approved: false, blockingIssues: [issue] };
  const hints = {
    ...rejected,
    blockingIssues: [{ ...issue, writes: ["b.ts", "a.ts"] }],
  };
  expect(report(rejected, hints)).toMatchObject(hints);
  for (const change of [
    { writes: ["b.ts", "c.ts"] },
    { evidence: "Missing caption" },
  ])
    expect(
      report(rejected, {
        ...rejected,
        blockingIssues: [{ ...issue, ...change }],
      }),
    ).toBeNull();
  const blockers = [issue, { ...issue, id: "y" }];
  expect(
    report(
      { ...rejected, blockingIssues: blockers },
      { ...rejected, blockingIssues: [...blockers].reverse() },
    ),
  ).toBeNull();
  expect(
    report(rejected, {
      ...rejected,
      blockingIssues: [{ ...issue, verify: "Read description" }],
    }),
  ).toBeNull();
  expect(
    report(approved, {
      summary: "Final inspection",
      approved: true,
      closedFamilies: [],
      verifiedCases: [{ evidence: observation.evidence, ref: observation.ref }],
    }),
  ).toMatchObject(approved);
});

it.each([
  [
    '{"approved":true,"summary":"ok","blockingIssues":[]}',
    "completed",
    "approved",
  ],
  [
    '{"approved":false,"summary":"missing test","blockingIssues":["b.txt untested"]}',
    "rejected",
    "rejected",
  ],
  ["Not a verdict", "failed", "unparseable"],
])(
  "review keeps verdict status separate from native success: %s",
  async (text, status, verdict) => {
    const result = {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      text,
      output: "",
      signal: null,
      durationMs: 1,
      truncated: false,
    };
    const step = {
      id: "review",
      kind: "review",
      status: "running",
      text: "",
      exitCode: null,
    };
    const saved: string[] = [];
    const retained: unknown[] = [];
    const quarantine = vi.fn();
    const { store, runner, verifier } = createWorkflowStack({
      cwd: "unused",
      root: "unused",
      o: { secrets: () => [], owner: { quarantine } },
    });
    store.write = (_path: string, value: unknown) => {
      retained.push(value);
      return {} as never;
    };
    store.save = () => {
      saved.push(step.status);
    };
    runner.evidence = () => "";
    runner.worker = async () => {
      runner.finishStep(
        { run: { id: randomUUID() }, ...livePhases() } as unknown as Live,
        step as never,
        result as never,
      );
      return { result: result as never, step: step as never, report: null };
    };
    const review = () =>
      verifier.review(
        { run: { steps: [] }, ...livePhases() } as unknown as Live,
        "unused",
        { plan: { tasks: [] }, model: {} } as never,
        [],
      );
    await expect(review()).resolves.toMatchObject({ verdict, step });
    expect(step).toMatchObject({ status, exitCode: 0 });
    // No intermediate completed snapshot may end the panel's observation early.
    expect(saved).toEqual(["running", status]);
    expect(retained).toEqual([{ stepId: "review", result }]);
    // A plausible verdict cannot override failure, cancellation or uncertainty.
    for (const outcome of ["failed", "canceled", "timeout", "unknown"]) {
      result.outcome = outcome;
      result.closed = outcome !== "unknown";
      step.status = "running";
      await expect(review()).rejects.toThrow(`Operation ${outcome}`);
      expect(step.status).toBe(outcome);
      expect(retained.at(-1)).toEqual({ stepId: "review", result });
    }
    expect(quarantine).toHaveBeenCalledTimes(1);
  },
);

it("implementation reports distinguish blocked work from a complete assignment without interpreting prose", () => {
  expect(
    implementationReport('{"status":"completed","summary":"Built bundles"}'),
  ).toEqual({ status: "completed", summary: "Built bundles" });
  expect(
    implementationReport(
      '```json\n{"status":"blocked","summary":"Dependency missing"}\n```',
    ),
  ).toEqual({ status: "blocked", summary: "Dependency missing" });
  // Proposed lessons ride along; none is the usual case and is not a field.
  expect(
    implementationReport(
      '{"status":"completed","summary":"Built","lessons":["The bundler reads .ts first"]}',
    ),
  ).toEqual({
    status: "completed",
    summary: "Built",
    lessons: ["The bundler reads .ts first"],
  });
  expect(
    implementationReport('{"status":"blocked","summary":"Stuck","lessons":[]}'),
  ).toEqual({ status: "blocked", summary: "Stuck" });
  for (const reply of [
    '{"status":"completed","summary":"ok","lessons":"one"}',
    '{"status":"completed","summary":"ok","lessons":[1]}',
    '{"status":"completed","summary":"ok","lessons":[""]}',
    '{"status":"completed","summary":"ok","lessons":["a","b","c","d","e","f"]}',
    "Stopped without building anything.",
    "Completed everything!",
    '{"status":"completed","summary":""}',
    '{"status":"completed","summary":"ok","extra":true}',
    '{"status":"blocked","status":"completed","summary":"ambiguous"}',
    '{"status":"completed","summary":42}',
    JSON.stringify({ status: "completed", summary: "\u001b[0m" }),
    "null",
    '{"status":"failed","summary":"error"}',
    '{"status":"completed","summary":"cut',
    '{"status":"completed","summary":"draft"}\n{"status":"blocked","summary":"final"}',
  ])
    expect(implementationReport(reply), reply).toBeNull();
});

it("structured reports sanitize decoded fields without damaging delimiters or escaped credentials", () => {
  for (const summary of [
    "Implemented token: string",
    "Updated password=example",
    "Tested Bearer fixture-value",
  ]) {
    const report = implementationReport(
      JSON.stringify({ status: "completed", summary }),
    );
    expect(report?.status).toBe("completed");
    expect(report?.summary).toContain("[redacted]");
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  }
  const secret = 'fixture-"quoted"\\credential';
  const report = implementationReport(
    JSON.stringify({
      status: "completed",
      summary: `Unicode 😀, newline\n${secret}`,
    }),
    [secret],
  );
  expect(report).toEqual({
    status: "completed",
    summary: "Unicode 😀, newline\n[redacted]",
  });
  expect(
    implementationReport(
      JSON.stringify({ status: "completed", summary: "x".repeat(16384) }),
    ),
  ).toBeNull();
});

it("only complete selected reports authorize continuation; diagnostic clipping and native failure remain independent", async () => {
  // Real stderr clipping, then the independently selected complete report as
  // the worker boundary returns it; no model prose substitutes for native facts.
  const result = await runProcess({
    command: process.execPath,
    args: ["-e", 'process.stderr.write("w".repeat(90000))'],
    cwd: mkdtempSync(join(tmpdir(), "report-stderr-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
  });
  expect(result).toMatchObject({
    outcome: "completed",
    closed: true,
    exitCode: 0,
    truncated: true,
  });
  result.text = '{"status":"completed","summary":"Built file"}';
  let report = implementationReport(result.text);
  const step = { status: "completed", text: "", truncated: true };
  const { store, runner } = createWorkflowStack({
    cwd: "unused",
    root: "unused",
    o: { secrets: () => [] },
  });
  store.save = () => {};
  runner.worker = async () => ({
    result,
    step: step as never,
    report,
  });
  await expect(
    runner.implementation(
      { abort: new AbortController(), ...livePhases() } as unknown as Live,
      "unused",
      "build",
      "unused",
      {} as never,
    ),
  ).resolves.toBe(step);
  expect(step).toMatchObject({ status: "completed", truncated: true });
  // An unavailable or clipped selected message cannot fall back to the valid
  // looking native preview, regardless of the diagnostic flag.
  report = null;
  result.truncated = false;
  await expect(
    runner.implementation(
      { abort: new AbortController(), ...livePhases() } as unknown as Live,
      "unused",
      "build",
      "unused",
      {} as never,
    ),
  ).rejects.toThrow("structured completion report");
  report = implementationReport(result.text);
  result.outcome = "unknown";
  result.closed = false;
  await expect(
    runner.implementation(
      { abort: new AbortController(), ...livePhases() } as unknown as Live,
      "unused",
      "build",
      "unused",
      {} as never,
    ),
  ).rejects.toThrow("Operation unknown");
});

it("workflow process results retain diagnostic tails beyond the legacy preview and label actual clipping", async () => {
  const secret = "PRIVATE-FIXTURE-LITERAL";
  const spec = {
    command: process.execPath,
    args: [
      "-e",
      `process.stdout.write("BEGIN ${secret}\\n" + "漢".repeat(30000) + "\\nFAILURE_TAIL ${secret}\\n")`,
    ],
    cwd: mkdtempSync(join(tmpdir(), "workflow-output-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
    secrets: [secret],
  };
  const retained = await runProcess({ ...spec, retainOutput: true });
  expect(retained).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    closed: true,
    truncated: false,
  });
  expect(retained.output).toContain("FAILURE_TAIL [redacted]");
  expect(retained.output).not.toContain(secret);
  expect(retained.output).not.toContain("�");
  expect(Buffer.byteLength(retained.output)).toBeGreaterThan(65536);
  const preview = await runProcess(spec);
  expect(preview).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    truncated: true,
  });
  expect(Buffer.byteLength(preview.output)).toBeLessThanOrEqual(65536);
  expect(preview.output).toContain("[truncated]");
  const expanded = await runProcess({
    ...spec,
    retainOutput: true,
    secrets: ["x"],
    args: ["-e", 'process.stdout.write("x".repeat(40000))'],
  });
  expect(expanded).toMatchObject({
    outcome: "completed",
    exitCode: 0,
    truncated: true,
  });
  expect(Buffer.byteLength(expanded.output)).toBeLessThanOrEqual(256 * 1024);
});

/** Controlled retained bytes and parent status, not a running owner or service.
 * The real reader decodes a fresh copy on every read; it never sees live items. */
function transcriptReader(retained: ChatTurn, bytes: () => string | undefined) {
  const step: WorkflowStep = {
    id: "implementation",
    childRunId: retained.id,
    kind: "implementation",
    status: "running",
    text: "",
    exitCode: null,
    truncated: false,
  };
  const run: Pick<WorkflowRun, "id" | "epoch" | "status" | "steps"> = {
    id: randomUUID(),
    epoch: retained.epoch,
    status: "running",
    steps: [step],
  };
  const root = "unused";
  const { queries } = createWorkflowStack({
    cwd: root,
    root,
    o: {
      secrets: () => [],
      coordination: {
        files: {
          read(path: string) {
            expect(path).toBe(
              join(root, "runs", run.id, `transcripts/${retained.id}.json`),
            );
            const body = bytes();
            return body === undefined
              ? undefined
              : { bytes: Buffer.from(body) };
          },
        },
      },
    },
  });
  queries.view = (id: string) => {
    expect(id).toBe(run.id);
    return { kind: "workflow", response: { type: "run", run } } as never;
  };
  return {
    run,
    step,
    read() {
      const result = decodeWorkbenchResult(queries.transcript(run.id, step.id));
      expect(result).toMatchObject({
        kind: "workflow-transcript",
        runId: run.id,
        stepId: step.id,
      });
      if (result.kind !== "workflow-transcript")
        throw Error("transcript expected");
      return result.turn;
    },
  };
}

async function toolTranscriptFixture() {
  const retained = turn();
  const recorder = new WorkflowTranscript(retained, () => []);
  const frames: CaptureFrame[] = [];
  const saved: { event: CaptureFrame["event"]["kind"]; body: string }[] = [];
  const reader = transcriptReader(retained, () => saved.at(-1)?.body);
  const emitter = new CaptureEmitter(
    retained.id,
    new Writable({
      write(chunk, _encoding, done) {
        const frame = JSON.parse(String(chunk)) as CaptureFrame;
        frames.push(frame);
        // This is the production publication boundary, not a reference to the
        // mutable turn. Chunks that do not request a save remain unobservable.
        if (recorder.accept(frame))
          saved.push({
            event: frame.event.kind,
            body: canonicalJson(retained),
          });
        done();
      },
    }),
    () => {
      throw Error("capture failed");
    },
  );
  await emitter.emit({ kind: "ready", requestProtocol: 2 });
  const sdk = new SdkCapture(emitter);
  const call = { toolCallId: "raw-call", toolName: "read" };
  return { ...reader, retained, frames, saved, sdk, call };
}

it("workflow tool-start publishes running state without any subsequent message", async () => {
  const f = await toolTranscriptFixture();
  expect(f.read()).toBeNull();
  await f.sdk.event({
    type: "tool_execution_start",
    ...f.call,
    args: { path: "file" },
  });
  const event = f.frames.at(-1)!.event;
  if (event.kind !== "tool-start") throw Error("tool-start expected");
  expect(f.saved.map((snapshot) => snapshot.event)).toEqual(["tool-start"]);
  const observed = f.read()!;
  expect(observed.status).toBe("running");
  expect(observed.items).toEqual([
    {
      id: event.callId,
      role: "tool",
      name: "read",
      args: '{"path":"file"}',
      text: "",
      error: false,
      state: "running",
    },
  ]);
  expect(observed.items[0]).not.toBe(f.retained.items[0]);
  expect(f.frames.some(({ event }) => event.kind === "message-end")).toBe(
    false,
  );
});

it("workflow tool-update publishes complete replacement snapshots with equal parts before tool-end", async () => {
  const f = await toolTranscriptFixture();
  await f.sdk.event({ type: "tool_execution_start", ...f.call, args: {} });
  const observations: ChatTurn[] = [];
  for (const text of ["first", "later"].map(
    (prefix) => `${prefix} ${"x".repeat(5000)}`,
  )) {
    const partialResult = { content: [{ type: "text", text }] };
    await f.sdk.event({
      type: "tool_execution_update",
      ...f.call,
      partialResult,
    });
    const observed = f.read();
    expect(observed).not.toBeNull();
    observations.push(observed!);
    const source = recordedTurn(observed!);
    expect(source.steps).toHaveLength(1);
    expect(source.steps[0]).toMatchObject({
      parts: 1,
      state: "running",
      error: false,
    });
    const detail = await source.detail(0, 1, new AbortController().signal);
    expect(JSON.parse(detail.text)).toEqual(partialResult);
    expect(observed!.items[0].text).toBe(canonicalJson(partialResult));
  }
  expect(observations[0].items[0].id).toBe(observations[1].items[0].id);
  expect(JSON.parse(observations[0].items[0].text).content[0].text).toMatch(
    /^first /,
  );
  expect(JSON.parse(observations[1].items[0].text).content[0].text).toMatch(
    /^later /,
  );
  expect(JSON.parse(f.saved[0].body).items[0].text).toBe("");
  expect(f.saved.map((snapshot) => snapshot.event)).toEqual([
    "tool-start",
    "tool-update",
    "tool-update",
  ]);
  const updates = f.frames.filter(({ event }) => event.kind === "tool-update");
  expect(updates).toHaveLength(2);
  for (const { event } of updates) {
    if (event.kind !== "tool-update") throw Error("tool-update expected");
    expect(
      f.frames.filter(
        ({ event: part }) =>
          part.kind === "detail-chunk" && part.detailId === event.detailId,
      ).length,
    ).toBeGreaterThan(1);
  }
  expect(
    f.frames.some(
      ({ event }) => event.kind === "tool-end" || event.kind === "message-end",
    ),
  ).toBe(false);
});

it("workflow tool success and failure follow their own tool-end by callId, not the parent outcome", async () => {
  const f = await toolTranscriptFixture();
  const calls = [f.call, { ...f.call, toolCallId: "other-raw-call" }];
  for (const call of calls)
    await f.sdk.event({ type: "tool_execution_start", ...call, args: {} });
  const ids = f.frames.flatMap(({ event }) =>
    event.kind === "tool-start" ? [event.callId] : [],
  );
  expect(new Set(ids).size).toBe(2);
  // Same tool name, reverse settlement, and empty results: neither the name,
  // output text nor parent success may manufacture a tool outcome.
  await f.sdk.event({
    type: "tool_execution_end",
    ...calls[1],
    result: { content: [] },
    isError: true,
  });
  expect(
    f.read()!.items.map(({ id, state, error }) => ({ id, state, error })),
  ).toEqual([
    { id: ids[0], state: "running", error: false },
    { id: ids[1], state: "failed", error: true },
  ]);
  await f.sdk.event({
    type: "tool_execution_end",
    ...calls[0],
    result: { content: [] },
    isError: false,
  });
  const completed = f.read()!;
  expect(f.run.status).toBe("running");
  expect(completed.status).toBe("running");
  expect(
    completed.items.map(({ id, state, error }) => ({ id, state, error })),
  ).toEqual([
    { id: ids[0], state: "completed", error: false },
    { id: ids[1], state: "failed", error: true },
  ]);
  f.run.status = "failed";
  f.step.status = "failed";
  expect(f.read()).toMatchObject({ status: "unknown", items: completed.items });
  expect(f.saved.map((snapshot) => snapshot.event)).toEqual([
    "tool-start",
    "tool-start",
    "tool-end",
    "tool-end",
  ]);
});

it.each(["canceled", "unknown", "failed", "completed"] as const)(
  "a %s parent without tool-end does not publish tool success",
  async (status) => {
    const f = await toolTranscriptFixture();
    await f.sdk.event({ type: "tool_execution_start", ...f.call, args: {} });
    await f.sdk.event({
      type: "tool_execution_update",
      ...f.call,
      partialResult: {
        content: [{ type: "text", text: "Output is not completion" }],
      },
    });
    f.run.status = status;
    f.step.status = status;
    const observed = f.read();
    expect(observed).not.toBeNull();
    expect(observed!.status).toBe("unknown");
    expect(observed!.items[0]).toMatchObject({
      state: "running",
      error: false,
    });
    expect(observed!.items[0].text).toContain("Output is not completion");
    expect(f.frames.some(({ event }) => event.kind === "tool-end")).toBe(false);
  },
);

it("legacy workflow tools stay readable without inferred state or association and without rewriting bytes", () => {
  const retained = turn();
  retained.status = "completed";
  retained.items = ["old-call-a", "old-call-b"].map((id) => ({
    id,
    role: "tool",
    name: "read",
    args: "{}",
    text: "Identical retained result",
    error: false,
  }));
  const bytes = canonicalJson(retained);
  const f = transcriptReader(retained, () => bytes);
  f.run.status = "completed";
  f.step.status = "completed";
  expect(f.read()).toEqual(retained);
  f.run.status = "failed";
  expect(f.read()!.items).toEqual(retained.items);
  for (const item of f.read()!.items) {
    expect(item).not.toHaveProperty("state");
    expect(item).not.toHaveProperty("renderId");
    expect(item).not.toHaveProperty("version");
  }
  expect(canonicalJson(retained)).toBe(bytes);
});

it("transcript overflow keeps a labelled prefix and still selects the sanitized final message", () => {
  const retained = turn();
  const recorder = new WorkflowTranscript(retained, () => ["SECRET-LITERAL"]);
  const saves: number[] = [];
  const accept = (f: CaptureFrame) => {
    if (recorder.accept(f)) saves.push(retained.items.length);
  };
  for (const f of message(randomUUID(), ["Starting."])) accept(f);
  const callId = randomUUID(),
    detailId = randomUUID();
  accept(frame({ kind: "tool-start", callId, name: "read" }));
  accept(
    frame({
      kind: "detail-begin",
      detailId,
      descriptor: {
        owner: {
          kind: "tool",
          callId,
          blockId: randomUUID(),
          index: 0,
          stage: "result",
        },
        field: "tool-result",
        encoding: "utf8",
      },
    }),
  );
  for (let i = 0; i < 40; i++)
    expect(() =>
      accept(frame({ kind: "detail-chunk", detailId, text: "z".repeat(8192) })),
    ).not.toThrow();
  accept(frame({ kind: "detail-end", detailId }));
  accept(frame({ kind: "tool-end", callId, name: "read", isError: false }));
  expect(recorder.overflowed).toBe(true);
  expect(retained.items.length).toBeLessThanOrEqual(256);
  expect(retained.omitted.other).toBe(true);
  expect(retained.notice).toContain("not retained");
  const finalId = randomUUID();
  for (const f of message(finalId, ["Final answer SECRET-", "LITERAL done."]))
    accept(f);
  expect(recorder.selected(finalId)).toBe("Final answer [redacted] done.");
  expect(retained.items.some((i) => i.id === finalId)).toBe(false);
  expect(recorder.complete).toBe(false);
  expect(saves.length).toBeGreaterThan(0);
});

it("a final message beyond every bound is reported unavailable, never a raw preview", () => {
  const recorder = new WorkflowTranscript(turn(), () => []);
  const finalId = randomUUID();
  for (const f of message(
    finalId,
    Array.from({ length: 40 }, () => "y".repeat(8192)),
  ))
    expect(() => recorder.accept(f)).not.toThrow();
  expect(recorder.selected(finalId)).toBeUndefined();
  expect(recorder.complete).toBe(false);
});

it("coordinator bridge refuses one call without stopping the coordinator and redacts forwarded arguments", async () => {
  const seen: { name: string; args: unknown }[] = [];
  const script = `
    const calls = [
      { id: 1, name: "cadence_plan", args: { design: "Add a token: string field; SECRET-LITERAL" } },
      { id: 2, name: "cadence_plan", args: { design: "x".repeat(400000) } },
      ...Array.from({ length: 22 }, (_, i) => ({ id: i + 3, name: "cadence_status", args: {} })),
    ];
    const replies = [];
    process.on("message", (reply) => {
      replies.push(reply);
      const next = calls[replies.length];
      if (next) process.send(next);
      else {
        process.stdout.write(JSON.stringify(replies));
        process.disconnect();
      }
    });
    process.send(calls[0]);`;
  const result = await runProcess({
    command: process.execPath,
    args: ["-e", script],
    cwd: mkdtempSync(join(tmpdir(), "bridge-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
    secrets: ["SECRET-LITERAL"],
    onCoordinator: async (name, args) => {
      seen.push({ name, args });
      return { observed: name };
    },
  });
  expect(result.outcome, JSON.stringify(result)).toBe("completed");
  const replies = JSON.parse(result.output);
  expect(replies.map((r: { id: number; ok: boolean }) => [r.id, r.ok])).toEqual(
    [
      [1, true],
      [2, false],
      ...Array.from({ length: 22 }, (_, i) => [i + 3, true]),
    ],
  );
  // The refusal says why with a fixed code, never with exception text.
  expect(replies[1]).toEqual({ id: 2, ok: false, code: "oversize" });
  expect(seen.map((s) => s.name)).toEqual([
    "cadence_plan",
    ...Array(22).fill("cadence_status"),
  ]);
  expect(seen[0].args).toEqual({
    design: "Add a token: [redacted] field; [redacted]",
  });
});

it("both coordinator bridge ends permit more than sixteen calls and preserve cancellation", {
  tags: ["slow"],
}, async () => {
  const script = `
    import { createCoordinatorTools } from ${JSON.stringify(new URL("../src/coordinator-tools.ts", import.meta.url).href)};
    const tool = createCoordinatorTools().tools.find(t => t.name === "cadence_status");
    const abort = new AbortController();
    abort.abort();
    try { await tool.execute("canceled", {}, abort.signal); }
    catch (error) { process.stdout.write(error.message + "\\n"); }
    for (let i = 0; i < 24; i++) {
      const result = await tool.execute(String(i), {});
      if (!result.content[0].text.includes("observed")) throw new Error("Missing reply");
    }
    process.stdout.write("completed 24 calls\\n");
    const queuedAbort = new AbortController();
    const first = tool.execute("first", {});
    const queued = tool.execute("queued", {}, queuedAbort.signal);
    const observed = queued.then(() => "unexpected send", error => error.message);
    queuedAbort.abort();
    await first;
    process.stdout.write("queued: " + await observed);
    process.disconnect();`;
  let calls = 0;
  const result = await runProcess({
    command: process.execPath,
    args: ["--input-type=module", "-e", script],
    cwd: mkdtempSync(join(tmpdir(), "bridge-quota-")),
    timeoutMs: 15000,
    signal: new AbortController().signal,
    onCoordinator: async () => ({ observed: ++calls }),
  });
  expect(result.outcome, JSON.stringify(result)).toBe("completed");
  expect(calls).toBe(25);
  expect(result.output).toContain("Coordinator canceled");
  expect(result.output).toContain("completed 24 calls");
  expect(result.output).toContain("queued: Coordinator canceled");
});

it("an uninterruptible process is never signalled by timeout, cancellation or output bounds", {
  tags: ["slow"],
}, async () => {
  const late = new AbortController();
  const running = runProcess({
    command: process.execPath,
    args: [
      "-e",
      'process.stdout.write("x".repeat(400000)); setTimeout(() => process.exit(0), 300)',
    ],
    cwd: mkdtempSync(join(tmpdir(), "uninterruptible-")),
    timeoutMs: 20,
    signal: late.signal,
    uninterruptible: true,
  });
  late.abort();
  const result = await running;
  expect(result).toMatchObject({
    outcome: "completed",
    closed: true,
    exitCode: 0,
    truncated: true,
  });
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(256 * 1024);
  // The ordinary runner still honours its bound.
  const bounded = await runProcess({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    cwd: mkdtempSync(join(tmpdir(), "bounded-")),
    timeoutMs: 50,
    signal: new AbortController().signal,
  });
  expect(bounded.outcome).toBe("timeout");
});
it("structured assignment reports survive transcript overflow and inspection, but not later effects", () => {
  const retained = turn();
  retained.items = Array.from({ length: 256 }, () => ({
    id: randomUUID(),
    role: "assistant" as const,
    name: "",
    args: "",
    text: "retained prefix",
    error: false,
  }));
  const recorder = new WorkflowTranscript(retained, () => []);
  recorder.accept(
    frame({
      kind: "message-start",
      messageId: randomUUID(),
      role: "assistant",
    }),
  );
  expect(recorder.overflowed).toBe(true);
  const callId = randomUUID(),
    detailId = randomUUID();
  const report = { status: "completed", summary: "Implemented actual work" };
  for (const event of [
    { kind: "tool-start", callId, name: "cadence_report" },
    {
      kind: "detail-begin",
      detailId,
      descriptor: {
        owner: { kind: "tool", callId, stage: "result" },
        field: "tool-result",
        encoding: "canonical-json",
      },
    },
    {
      kind: "detail-chunk",
      detailId,
      text: canonicalJson({
        content: [{ type: "text", text: JSON.stringify(report) }],
      }),
    },
    { kind: "detail-end", detailId },
    { kind: "tool-end", callId, name: "cadence_report", isError: false },
  ])
    recorder.accept(frame(event));
  expect(implementationReport(recorder.submission("cadence_report")!)).toEqual(
    report,
  );
  // A submission belongs to the tool that made it; another role's tool sees none.
  expect(recorder.submission("cadence_route")).toBeUndefined();
  for (const name of ["read", "find", "grep", "ls"]) {
    recorder.accept(frame({ kind: "tool-start", callId: randomUUID(), name }));
    expect(
      implementationReport(recorder.submission("cadence_report")!),
    ).toEqual(report);
  }
  recorder.accept(
    frame({ kind: "tool-start", callId: randomUUID(), name: "edit" }),
  );
  expect(recorder.submission("cadence_report")).toBeUndefined();
});

it("a near-maximum route submission survives the escaping of its retained JSON envelope", () => {
  const recorder = new WorkflowTranscript(turn(), () => []);
  // Within the tool's 64KiB submission bound; its quote-dense instructions
  // are escaped again by the retained envelope, pushing that wrapper's bytes
  // past 64KiB even though the submission itself is within its bound.
  const plan = JSON.stringify({
    tasks: Array.from({ length: 4 }, (_, i) => ({
      id: `t${i}`,
      title: `Task ${i}`,
      instructions: '"q"'.repeat(2666),
      writes: [`f${i}.txt`],
    })),
  });
  expect(Buffer.byteLength(plan)).toBeLessThanOrEqual(ROUTE_PLAN_BYTES);
  expect(
    Buffer.byteLength(
      JSON.stringify({ content: [{ type: "text", text: plan }] }),
    ),
  ).toBeGreaterThan(65536);
  for (const event of submission("cadence_route", plan)) recorder.accept(event);
  const retained = recorder.submission("cadence_route");
  expect(retained).toBe(plan);
  expect(decodeRoutePlan(retained!).tasks).toHaveLength(4);
});

it("review never approves contradictory duplicate keys or an uninspected suffix", () => {
  expect(
    reviewVerdict('{"approved":false,"approved":true,"blockingIssues":[]}'),
  ).toBeNull();
  expect(
    reviewVerdict(
      'Verdict {"approved":false,"approved":true,"example":{"approved":true}}',
    ),
  ).toBeNull();
  const positive = '{"approved":true,"blockingIssues":[]}';
  const negative =
    '{"approved":false,"blockingIssues":["missing requirement"]}';
  const full = `${positive}\n${"context ".repeat(3000)}\n${negative}`;
  const result = reviewReport(full, []);
  expect(reviewVerdict(result.text)).toBeNull();
  expect(
    reviewVerdict(`${Array(64).fill(positive).join("\n")}\n${negative}`),
  ).toBeNull();
});
it("retains complete actionable findings within the result budget, but never dispatches a redacted path", () => {
  const issue = {
    id: "reading",
    source: "AC-1",
    evidence: "有条件的阻塞".repeat(40),
    verify: "the reading position stays put",
    writes: ["src/public.ts", "src/private-literal.ts"],
  };
  const reply = JSON.stringify({
    approved: true,
    summary: "one issue",
    blockingIssues: [issue],
  });
  const full = reviewReport(reply, []);
  expect(full.truncated).toBe(false);
  expect(reviewVerdict(full.text)).toMatchObject({
    approved: false,
    blockingIssues: [issue],
  });
  const safe = reviewReport(reply, ["private-literal"]);
  expect(safe.text).not.toContain("private-literal");
  expect(reviewVerdict(safe.text)?.blockingIssues[0]).toEqual({
    ...issue,
    writes: [],
  });
  expect(safe.verdict?.blockingIssues[0]).toEqual({ ...issue, writes: [] });
  for (const source of ["private-literal", "AC-[redacted]"]) {
    const sanitized = reviewReport(
      JSON.stringify({
        approved: false,
        blockingIssues: [{ ...issue, source, writes: ["a.txt"] }],
      }),
      ["private-literal"],
    );
    expect(typeof sanitized.verdict?.blockingIssues[0]).toBe("string");
    expect(JSON.stringify(sanitized)).not.toContain("private-literal");
  }
});
it("review uses complete sanitized findings even when two submissions have identical displays", async () => {
  const { store, runner, verifier } = createWorkflowStack({
    cwd: "unused",
    root: "unused",
    o: { secrets: () => [] },
  });
  store.save = () => {};
  runner.evidence = () => "";
  const displays: string[] = [];
  for (const suffix of ["A", "B"]) {
    const source = `AC-${"s".repeat(100)}${suffix}`;
    const evidence = `Mismatch: ${"e".repeat(800)}${suffix}`;
    const payload = {
      approved: false,
      summary: "blocked",
      blockingIssues: Array.from({ length: 18 }, (_, i) => ({
        id: `case-${i}`,
        source,
        evidence,
        verify: "recheck this input",
        writes: i === 17 ? [] : ["a.txt"],
      })),
    };
    const recorder = new WorkflowTranscript(turn(), () => []);
    const messageId = randomUUID();
    const frames =
      suffix === "A"
        ? submission("cadence_review", payload)
        : message(messageId, [JSON.stringify(payload)]);
    for (const frame of frames) recorder.accept(frame);
    const parsed = reviewReport(
      recorder.submission("cadence_review") ?? recorder.selected(messageId)!,
      [],
    );
    expect(parsed.truncated).toBe(true);
    displays.push(parsed.text);
    runner.worker = async () => ({
      result: {
        outcome: "completed",
        closed: true,
        exitCode: 0,
        text: parsed.text,
        truncated: true,
        output: "",
        durationMs: 1,
        signal: null,
      },
      review: parsed.verdict,
      step: { id: "review" } as never,
      report: null,
    });
    const review = await verifier.review(
      { run: { steps: [] }, ...livePhases() } as unknown as Live,
      "unused",
      { plan: { tasks: [] }, model: {} } as never,
      [],
    );
    expect(review.blockers).toEqual(payload.blockingIssues);
  }
  expect(displays[1]).toBe(displays[0]);
  expect(Buffer.byteLength(displays[0])).toBeLessThanOrEqual(16384);
});

it("large review fields are projected as valid JSON without changing their complete verdict", () => {
  const issues = Array.from({ length: 40 }, () =>
    "Concrete missing behavior. ".repeat(40),
  );
  const result = reviewReport(
    JSON.stringify({
      approved: true,
      summary: "Details ".repeat(8000),
      blockingIssues: issues,
    }),
    [],
  );
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(16384);
  expect(reviewVerdict(result.text)?.approved).toBe(false);
  const approved = reviewReport(
    JSON.stringify({
      approved: true,
      summary: "Inspected ".repeat(8000),
      blockingIssues: [],
    }),
    [],
  );
  expect(approved.truncated).toBe(true);
  expect(reviewVerdict(approved.text)?.approved).toBe(true);
});

it.each(["partial", "blocked"] as const)(
  "a settled %s report preserves progress but cannot satisfy an assignment",
  async (status) => {
    const report = implementationReport(
      JSON.stringify({ status, summary: "Output preserved; setup unresolved" }),
    );
    expect(report?.status).toBe(status);
    const result = {
      outcome: "completed",
      closed: true,
      exitCode: 0,
      text: "",
      output: "",
      durationMs: 1,
      truncated: false,
      signal: null,
    };
    const step = {
      id: "repair-step",
      kind: "implementation",
      status: "running",
      text: "",
      truncated: false,
    };
    const { store, runner } = createWorkflowStack({
      cwd: "unused",
      root: "unused",
      o: { secrets: () => [] },
    });
    store.save = () => {};
    runner.worker = async () => ({
      result: result as never,
      step: step as never,
      report,
    });
    await expect(
      runner.implementation(
        { abort: new AbortController(), ...livePhases() } as unknown as Live,
        "unused",
        "repair-1",
        "unused",
        {} as never,
      ),
    ).rejects.toThrow(`Assignment ${status}`);
    expect(step.status).toBe(status);
    expect(result.outcome).toBe("completed");
  },
);

it("timed-out POSIX shell checks confirm ESRCH after SIGKILLing surviving process-group descendants, while refused signaling stays unsettled", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "cadence-pgid-settle-"));
  let settled: boolean | undefined;
  // Direct sh exits on SIGTERM while background child (trapping TERM and
  // closing inherited stdio so sh's close event fires immediately) stays in
  // the same POSIX process group until post-close SIGKILL + ESRCH reaps it.
  const script =
    "trap '' TERM; sleep 60 >/dev/null 2>&1 & child=$!; trap 'exit 143' TERM; wait $child";
  const res = await runProcess({
    command: "/bin/sh",
    args: ["-c", script],
    cwd: dir,
    signal: new AbortController().signal,
    timeoutMs: 100,
    onGroupSettled: (ok) => {
      settled = ok;
    },
  });
  expect(res.outcome).toBe("timeout");
  expect(res.closed).toBe(true);
  expect(settled).toBe(true);

  // When maySignal refuses SIGKILL while a descendant remains in the PGID,
  // groupSettled must conservatively stay false (we reap the descendant ourselves).
  let refusedSettled: boolean | undefined;
  let allowSignal = true;
  const refused = await runProcess({
    command: "/bin/sh",
    args: ["-c", `echo $$; ${script}`],
    cwd: dir,
    signal: new AbortController().signal,
    timeoutMs: 100,
    maySignal: () => {
      const ok = allowSignal;
      // Allow initial SIGTERM so sh exits, then refuse post-close SIGKILL.
      allowSignal = false;
      return ok;
    },
    onGroupSettled: (ok) => {
      refusedSettled = ok;
    },
  });
  const spawnedPid = Number(refused.output.trim());
  try {
    expect(refused.outcome).toBe("timeout");
    expect(refused.closed).toBe(true);
    expect(refusedSettled).toBe(false);
  } finally {
    if (Number.isInteger(spawnedPid) && spawnedPid > 0) {
      try {
        process.kill(-spawnedPid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
});
