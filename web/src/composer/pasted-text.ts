import { messageCharacters } from "../../../src/worker-public.ts";

/** Positional display spans, never a substitution language. A typed or
 * restored circled number is literal. Only full text reaches draft storage,
 * history, command detection and Send. */
export interface Paste {
  at: number;
  label: string;
  body: string;
  characters: number;
}
export interface PasteDraft {
  value: string;
  full: string;
  pastes: Paste[];
}
const FOLD_AFTER = 1000;

/** Moving a marker copies its count. Only replacing its body recounts it. */
export function pasteBody(body: string) {
  return { body, characters: messageCharacters(body) };
}

export function expandRange(
  value: string,
  pastes: Paste[],
  start = 0,
  end = value.length,
) {
  const parts: string[] = [];
  let cursor = start;
  for (const paste of pastes) {
    if (paste.at < start || paste.at >= end) continue;
    parts.push(value.slice(cursor, paste.at), paste.body);
    cursor = paste.at + 1;
  }
  parts.push(value.slice(cursor, end));
  return parts.join("");
}

/** One BMP character per folded span makes Backspace and range deletion
 * atomic in a plain textarea. Additional pastes stay visible when full. */
const labels = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
export function foldPaste(
  value: string,
  pastes: Paste[],
  start: number,
  end: number,
  body: string,
): PasteDraft | undefined {
  const paste = pasteBody(body);
  if (paste.characters <= FOLD_AFTER) return;
  const kept = pastes.filter((p) => p.at < start || p.at >= end);
  const label = [...labels].find(
    (mark) => !kept.some((p) => p.label === mark) && !value.includes(mark),
  );
  if (!label) return;
  const next = value.slice(0, start) + label + value.slice(end);
  const spans = kept.map((p) =>
    p.at < start ? p : { ...p, at: p.at + start + 1 - end },
  );
  spans.push({ at: start, label, ...paste });
  spans.sort((a, b) => a.at - b.at);
  return { value: next, pastes: spans, full: expandRange(next, spans) };
}

/** Locate the replaced range from the post-edit caret. Repeated characters
 * on either side of it should not move ownership to a different occurrence. */
export function editPastes(
  previous: PasteDraft,
  value: string,
  caret: number,
): PasteDraft {
  const delta = value.length - previous.value.length;
  let left = 0;
  while (
    left < caret &&
    left < previous.value.length &&
    previous.value[left] === value[left]
  )
    left++;
  let right = value.length;
  while (
    right > caret &&
    right - delta > left &&
    previous.value[right - delta - 1] === value[right - 1]
  )
    right--;
  const pastes: Paste[] = [];
  for (const p of previous.pastes) {
    if (p.at < left) pastes.push(p);
    else if (p.at >= right - delta) pastes.push({ ...p, at: p.at + delta });
  }
  return { value, pastes, full: expandRange(value, pastes) };
}
