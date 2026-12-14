/** One batch of product decisions, shared by the terminal, browser and owner. */
import {
  bool,
  ContractError,
  canonicalJson,
  closed,
  decodeHash,
  decodeId,
  integer,
  list,
  oneOf,
  text,
} from "./core.ts";
import {
  type ChoiceVersion,
  decodeChoiceVersion,
  decodeSessionId,
} from "./models.ts";
import {
  type AcceptanceKind,
  decodeWorkflowPlan,
  entries,
  fields,
  isArchivedPlan,
  issue,
  readStoredPlan,
  type WorkflowPlan,
  words,
  workflowPlanInput,
} from "./workflow.ts";

export interface DesignQuestion {
  id: string;
  question: string;
  options: {
    id: string;
    label: string;
    cost: string;
    outcome?: { result: string; conditions: string[]; kind?: AcceptanceKind };
  }[];
  recommended: string;
  reason: string;
  acceptance: string;
  when?: { question: string; option: string };
}
export type DesignAnswer =
  | { question: string; option: string }
  | { question: string; other: string };
export interface DesignDraft {
  revision: number;
  id: string;
  /** Owner clock timestamp when this batch was published, used to anchor the
   * submitted summary line in conversation history. */
  at?: number;
  /** Host-owned snapshot from the send that published this batch; never a tool input. */
  investigations?: string[];
  /** Browser only: the original file and successful tool result. Older cards
   * without a file source remain readable, but cannot hand off evidence. */
  publication?: { session: string; entry: string; source?: string };
  /** The publishing Send could not be read at settlement. This identifies
   * only the original message to recheck; it is not proof of a tool result. */
  pendingPublication?: {
    source: string;
    command: string;
    user: string;
    inputs: string[];
  };
  /** Shared terms for choices whose effects can be composed without another turn. */
  agreement?: WorkflowPlan;
  /** Owner-only evidence of the completed, unmixed publishing turn. Never consent. */
  prepared?: {
    commandId: string;
    model: ChoiceVersion;
    leaf: string;
    fileSeal: string;
  };
  questions: DesignQuestion[];
  answers: DesignAnswer[];
  submitted: boolean;
}
const label = (v: unknown) => text(v, 1024, true);
const key = (v: unknown, path = "id") => {
  const s = words(path, v, 48, true);
  if (!/^[a-z][a-z0-9-]*$/u.test(s))
    return issue(
      path,
      "start with a lowercase letter; use lowercase letters, digits and hyphens",
    );
  return s;
};
function designQuestions(
  input: unknown,
  source: "tool" | "record",
): DesignQuestion[] {
  const { questions } = fields("design", input, ["questions"]);
  const seen = new Map<string, Set<string>>();
  const rows = entries("questions", questions, 12, (raw, path) => {
    const q = fields(
      path,
      raw,
      ["id", "question", "options", "recommended", "reason", "acceptance"],
      ["when"],
    );
    const id = key(q.id, `${path}.id`);
    if (seen.has(id)) return issue(`${path}.id`, "use a distinct question ID");
    const ids = new Set<string>();
    const options = entries(`${path}.options`, q.options, 6, (raw, path) => {
      const o = fields(path, raw, ["id", "label", "cost"], ["outcome"]);
      const row =
        o.outcome == null
          ? undefined
          : fields(
              `${path}.outcome`,
              o.outcome,
              ["result", "conditions"],
              ["kind"],
            );
      const line = (s: unknown, field: string) => {
        const value = words(field, s, 1024, true);
        if (/[\r\n]/u.test(value)) return issue(field, "use a single line");
        return value;
      };
      const id = key(o.id, `${path}.id`);
      if (ids.has(id)) return issue(`${path}.id`, "use a distinct option ID");
      ids.add(id);
      return {
        id,
        label: words(`${path}.label`, o.label, 1024, true),
        cost: words(`${path}.cost`, o.cost, 1024, true),
        ...(row
          ? {
              outcome: {
                result: line(row.result, `${path}.outcome.result`),
                conditions: entries(
                  `${path}.outcome.conditions`,
                  row.conditions,
                  16,
                  line,
                ),
                ...(row.kind == null
                  ? {}
                  : {
                      kind: oneOf(row.kind, [
                        "behavior",
                        "preserve",
                        "command",
                      ] as const),
                    }),
              },
            }
          : {}),
      };
    });
    if (options.length < 2)
      return issue(`${path}.options`, "supply at least two alternatives");
    const recommended = key(q.recommended, `${path}.recommended`);
    if (!ids.has(recommended))
      return issue(`${path}.recommended`, "name an option ID of this question");
    // Some providers populate optional objects even for independent questions.
    // Only an unambiguous no-dependency value may disappear at tool ingress.
    let when: DesignQuestion["when"];
    if (q.when !== undefined && !(source === "tool" && q.when === null)) {
      const dep = fields(`${path}.when`, q.when, ["question", "option"]);
      if (!(source === "tool" && dep.question === "" && dep.option === "")) {
        const question = key(dep.question, `${path}.when.question`);
        if (!seen.has(question))
          return issue(
            `${path}.when.question`,
            "name an earlier question, or omit when for an independent question",
          );
        const option = key(dep.option, `${path}.when.option`);
        if (!seen.get(question)?.has(option))
          return issue(
            `${path}.when.option`,
            "name an option ID of the earlier question",
          );
        when = { question, option };
      }
    }
    seen.set(id, ids);
    return {
      id,
      question: words(`${path}.question`, q.question, 1024, true),
      options,
      recommended,
      reason: words(`${path}.reason`, q.reason, 1024, true),
      acceptance: words(`${path}.acceptance`, q.acceptance, 1024, true),
      ...(when ? { when } : {}),
    };
  });
  if (!rows.length)
    throw new Error("questions: supply a material product decision");
  try {
    canonicalJson(rows, 24 * 1024);
  } catch (error) {
    if (!(error instanceof ContractError) || error.code !== "oversize")
      throw error;
    return issue(
      "questions",
      "the complete batch must fit in 24 KiB of encoded JSON",
    );
  }
  return rows;
}
export function designAnswers(v: unknown): DesignAnswer[] {
  return list(v, 12, (raw) => {
    const other = Object.hasOwn(raw ?? {}, "other");
    const a = closed(raw, ["question", other ? "other" : "option"]);
    const question = key(a.question);
    return other
      ? { question, other: label(a.other) }
      : { question, option: key(a.option) };
  });
}
export function available(q: DesignQuestion, answers: DesignAnswer[]) {
  const dep = q.when;
  return (
    !dep ||
    answers.some(
      (a) =>
        a.question === dep.question && "option" in a && a.option === dep.option,
    )
  );
}
/** Recompute in dependency order. Unrelated answers survive edits. */
export function selectDesign(
  questions: DesignQuestion[],
  choices: DesignAnswer[],
  fill = false,
) {
  const answers: DesignAnswer[] = [];
  const indexed = new Map(choices.map((a) => [a.question, a]));
  if (
    indexed.size !== choices.length ||
    choices.some((a) => !questions.some((q) => q.id === a.question))
  )
    throw new ContractError("invalid");
  for (const q of questions) {
    if (!available(q, answers)) continue;
    const a = indexed.get(q.id);
    if (a && "option" in a && !q.options.some((o) => o.id === a.option))
      throw new ContractError("invalid");
    if (a) answers.push(a);
    else if (fill) answers.push({ question: q.id, option: q.recommended });
  }
  return answers;
}
export function decodeDesign(v: unknown): DesignDraft {
  const hasAt = v !== null && typeof v === "object" && Object.hasOwn(v, "at");
  const o = closed(v, [
    "id",
    "revision",
    "questions",
    "answers",
    "submitted",
    ...(hasAt ? ["at"] : []),
    ...["agreement", "prepared"].filter((k) => Object.hasOwn(v ?? {}, k)),
    ...(Object.hasOwn(v ?? {}, "investigations") ? ["investigations"] : []),
    ...(Object.hasOwn(v ?? {}, "publication") ? ["publication"] : []),
    ...(Object.hasOwn(v ?? {}, "pendingPublication")
      ? ["pendingPublication"]
      : []),
  ]);
  const questions = designQuestions({ questions: o.questions }, "record");
  const submitted = bool(o.submitted);
  const prepared =
    o.prepared === undefined
      ? undefined
      : closed(o.prepared, ["commandId", "model", "leaf", "fileSeal"]);
  if (prepared && (!o.agreement || !o.publication))
    throw new ContractError("invalid");
  const answers = designAnswers(o.answers);
  if (
    canonicalJson(selectDesign(questions, answers, submitted)) !==
    canonicalJson(answers)
  )
    throw new ContractError("invalid");
  let publication: DesignDraft["publication"];
  if (o.publication !== undefined) {
    const hasSource = Object.hasOwn(o.publication ?? {}, "source");
    const p = closed(o.publication, [
      "session",
      "entry",
      ...(hasSource ? ["source"] : []),
    ]);
    publication = {
      session: decodeSessionId(p.session),
      entry: entryId(p.entry),
      ...(hasSource ? { source: decodeId(p.source) } : {}),
    };
  }
  let pendingPublication: DesignDraft["pendingPublication"];
  if (o.pendingPublication !== undefined) {
    if (publication) throw new ContractError("invalid");
    const p = closed(o.pendingPublication, [
      "source",
      "command",
      "user",
      "inputs",
    ]);
    pendingPublication = {
      source: decodeId(p.source),
      command: decodeId(p.command),
      user: entryId(p.user),
      inputs: idList(p.inputs),
    };
  }
  return {
    id: decodeId(o.id),
    ...(o.agreement === undefined
      ? {}
      : { agreement: readStoredPlan(o.agreement) }),
    ...(prepared
      ? {
          prepared: {
            commandId: decodeId(prepared.commandId),
            model: decodeChoiceVersion(prepared.model),
            leaf: entryId(prepared.leaf),
            fileSeal: decodeHash(prepared.fileSeal),
          },
        }
      : {}),
    ...(pendingPublication ? { pendingPublication } : {}),
    ...(publication ? { publication } : {}),
    revision: integer(o.revision, 1),
    ...(hasAt ? { at: integer(o.at, 0) } : {}),
    ...designInvestigations(o.investigations),
    questions,
    answers,
    submitted,
  };
}
function entryId(v: unknown) {
  const id = text(v, 64, true);
  if (!/^[A-Za-z0-9_-]+$/u.test(id)) throw new ContractError("invalid");
  return id;
}
// The enclosing record has a byte budget. The number of questions in one
// research run is not a limit on a design's snapshot across multiple runs.
function idList(ids: unknown) {
  return list(ids, Number.MAX_SAFE_INTEGER, decodeId);
}
function designInvestigations(
  ids: unknown,
): Pick<DesignDraft, "investigations"> {
  if (ids === undefined) return {};
  const investigations = idList(ids);
  if (new Set(investigations).size !== investigations.length)
    throw new ContractError("invalid");
  return investigations.length ? { investigations } : {};
}
/** Drop a consumed handoff without editing the user's decisions or revision. */
export function clearDesignInvestigations(d: DesignDraft): DesignDraft {
  const {
    investigations: _consumed,
    publication: _source,
    pendingPublication: _pending,
    prepared: _prepared,
    ...draft
  } = d;
  return draft;
}
export function newDesign(
  id: string,
  input: unknown,
  previous?: DesignDraft,
  at?: number,
  investigations?: readonly string[],
  projectChecks?: (extra: WorkflowPlan["checks"]) => WorkflowPlan["checks"],
): DesignDraft {
  const batch = fields("design", input, ["questions"], ["agreement"]);
  const questions = designQuestions({ questions: batch.questions }, "tool");
  const agreement =
    batch.agreement == null
      ? undefined
      : workflowPlanInput(batch.agreement, {
          projectChecks,
          current: [...(investigations ?? [])],
        });
  if (agreement && questions.some((q) => q.options.some((o) => !o.outcome)))
    issue(
      "questions",
      "provide each option.outcome for an agreement, or omit agreement for choices needing interpretation",
    );
  const retained =
    previous?.answers.filter((a) => {
      const before = previous.questions.find((q) => q.id === a.question);
      const after = questions.find((q) => q.id === a.question);
      return before && after && canonicalJson(before) === canonicalJson(after);
    }) ?? [];
  return {
    id,
    revision: 1,
    ...(at === undefined ? {} : { at: integer(at, 0) }),
    ...designInvestigations([...new Set(investigations)]),
    ...(agreement ? { agreement } : {}),
    questions,
    answers: selectDesign(questions, retained),
    submitted: false,
  };
}
export function answerText(q: DesignQuestion, a?: DesignAnswer) {
  return (
    a &&
    ("other" in a ? a.other : q.options.find((o) => o.id === a.option)?.label)
  );
}
export function submittedChoices(d: DesignDraft): Map<string, string> {
  return new Map(
    d.answers.map((a) => {
      const q = d.questions.find((q) => q.id === a.question)!;
      return [q.id, `${q.question} — ${answerText(q, a)}`];
    }),
  );
}
/** A partial or free-form choice can never infer a consequence or a grant. */
export function selectedAgreement(d: DesignDraft): WorkflowPlan | undefined {
  if (
    !d.agreement ||
    isArchivedPlan(d.agreement) ||
    d.answers.length !==
      d.questions.filter((q) => available(q, d.answers)).length
  )
    return;
  const outcomes = [...(d.agreement.outcomes ?? [])];
  const choices = submittedChoices(d);
  for (const a of d.answers) {
    if ("other" in a) return;
    const choice = d.questions
      .find((q) => q.id === a.question)
      ?.options.find((o) => o.id === a.option)?.outcome;
    if (!choice) return;
    outcomes.push({ ...choice, choices: [choices.get(a.question)!] });
  }
  return decodeWorkflowPlan({ ...d.agreement, outcomes });
}
export function designSummary(d: DesignDraft) {
  return d.questions
    .filter((q) => available(q, d.answers))
    .map(
      (q) =>
        `- ${q.question} — ${
          answerText(
            q,
            d.answers.find((a) => a.question === q.id),
          ) ?? "…"
        }\n  Acceptance: ${q.acceptance}`,
    )
    .join("\n");
}
/** The turn retains its visible decisions where they fit. The owner keeps
 * the full revision and exposes it to the coordinator in either case. */
export function designMessage(d: DesignDraft, maximum: number) {
  const summary = designSummary(d);
  return new TextEncoder().encode(summary).length <= maximum
    ? summary
    : `Submit design ${d.id}, revision ${d.revision}. Read the confirmed decisions in cadence_status and publish the implementation plan.`;
}
export const recommendsDesign = (s: string) =>
  /^(?:按你推荐的来|采用全部推荐|use (?:all |your )?recommendations)[。.!！]?$/iu.test(
    s.trim(),
  );

export function reviseDesign(
  d: DesignDraft,
  answers: DesignAnswer[],
  submit: boolean,
): DesignDraft {
  return {
    ...d,
    revision: d.revision + 1,
    answers: selectDesign(d.questions, answers, submit),
    submitted: submit,
  };
}
