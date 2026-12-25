import { type TurnSource, unsettled } from "../../client/conversation-reader";
import { type IndexedStep, toolState } from "./ChatSteps";
import { stepActive } from "./turn-source";

interface TraceGroup {
  members: IndexedStep[];
  count: number;
  errors: number;
  reads: number;
  searches: number;
  commands: number;
  thinking: number;
}

/** Presentation only: a later Bash result and a final answer make an earlier
 * error part of the process, not evidence that its command was repaired. */
function intermediateBashErrors(turn: TurnSource): Set<number> {
  const errors = new Set<number>();
  const last = turn.steps.at(-1);
  if (
    turn.header.status !== "completed" ||
    last?.role !== "assistant" ||
    last.state !== "completed" ||
    last.error ||
    !last.text.trim()
  )
    return errors;

  let laterResult = false;
  for (let i = turn.steps.length - 2; i >= 0; i--) {
    const step = turn.steps[i];
    if (step.role === "user") break;
    if (step.role === "assistant" && step.text.trim()) laterResult = false;
    if (step.role !== "tool" || step.name !== "bash") continue;
    if (step.state === "completed" && !step.error) laterResult = true;
    else if (
      laterResult &&
      (step.state === "failed" || (step.state === "completed" && step.error))
    )
      errors.add(i);
  }
  return errors;
}

/** A view of one turn's reply. Keep the original keyed, indexed steps: neither
 * membership nor the number in a summary is a new step or read coordinate. */
export function traceGroups(turn: TurnSource, replies: readonly IndexedStep[]) {
  const entries: (IndexedStep | TraceGroup)[] = [];
  const intermediate = intermediateBashErrors(turn);
  let members: IndexedStep[] = [];
  let count = 0;
  let errors = 0;
  let afterProse = false;
  const flush = () => {
    if (errors || count >= (afterProse ? 2 : 3)) {
      let reads = 0,
        searches = 0,
        commands = 0,
        thinking = 0;
      for (const { step } of members) {
        if (step.role === "thinking" && step.parts > 0) {
          thinking++;
          continue;
        }
        if (step.role !== "tool") continue;
        if (step.name === "read" || step.name === "ls") reads++;
        else if (step.name === "find" || step.name === "grep") searches++;
        else if (step.name === "bash" || step.name === "powershell") commands++;
      }
      entries.push({
        members,
        count,
        errors,
        reads,
        searches,
        commands,
        thinking,
      });
    } else for (const part of members) entries.push(part);
    members = [];
    count = 0;
    errors = 0;
  };
  let nextIndex = 0;
  for (const part of replies) {
    // turnParts lists user entries separately. Don't join traces across a
    // second user message, even if a retained transcript shares one header.
    for (; nextIndex < part.index; nextIndex++) {
      if (turn.steps[nextIndex].role === "user") {
        flush();
        afterProse = false;
      }
    }
    nextIndex = part.index + 1;
    const { step } = part;
    if (
      step.role === "thinking" &&
      !step.error &&
      step.parts === 0 &&
      step.state !== "failed" &&
      !(stepActive(step) && unsettled(turn.header.status))
    ) {
      // An inactive body-free observation can travel with its neighbours,
      // but does not contribute a completed step (nor lower the threshold).
      members.push(part);
    } else if (intermediate.has(part.index)) {
      members.push(part);
      count++;
      errors++;
    } else if (
      (step.role === "tool" && toolState(turn, part.index) === "ok") ||
      (step.role === "thinking" && !step.error && step.state === "completed")
    ) {
      members.push(part);
      count++;
    } else {
      flush();
      entries.push(part);
      if (step.role === "assistant" && !step.error) afterProse = true;
    }
  }
  flush();
  return entries;
}
