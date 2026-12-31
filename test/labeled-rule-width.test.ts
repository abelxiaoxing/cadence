import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { labeledRule } from "../src/agent-browser/labeled-rule.ts";

it("labeledRule spans exactly width columns, including truncated fallbacks", () => {
  const paint = (rule: string) => rule;

  for (const width of [0, 1, 2, 3, 4]) {
    const rule = labeledRule(width, paint, ["Hello"]);
    if (width === 0) expect(rule).toBe("");
    else expect(visibleWidth(rule)).toBe(width);
  }

  // A styled rainbow-flag label followed by a combining mark. At width 7 the
  // label does not fit (lead 3 + label 3 + space + dash = 8), so the fallback
  // truncates it to width - 5 = 2 columns, but the truncated result still has
  // visibleWidth 3 and compose() floors the dash fill at one. The emitted row
  // must still span exactly 7 columns, not 8.
  const label = "\u{1F3F3}\uFE0F\u200D\u{1F308}\u001b[0m\u0301";
  for (const width of [1, 2, 3, 4, 5, 6, 7, 8]) {
    expect(visibleWidth(labeledRule(width, paint, [label]))).toBe(width);
  }
});
