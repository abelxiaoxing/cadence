import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { newDesign, reviseDesign } from "../../src/service/contracts/design.ts";
import { DesignCard } from "../../web/src/components/workspace/DesignCard";
import { designQuestionsFixture } from "../helpers/design-questions.ts";

it("marks only a saved option as chosen, and displays a custom answer without clipping it", () => {
  const base = newDesign(randomUUID(), {
    questions: [designQuestionsFixture[0]],
  });
  const render = (answers: typeof base.answers) =>
    renderToStaticMarkup(
      <DesignCard
        draft={reviseDesign(base, answers, false)}
        disabled={false}
        onReview={() => {}}
        onEdit={async () => ({ kind: "saved", draft: base })}
      />,
    );
  expect(render([])).not.toContain('aria-pressed="true"');
  expect(render([])).toContain("Recommended");
  const selected = render([{ question: "surface", option: "everywhere" }]);
  expect(selected).toContain('aria-pressed="true">Everywhere');
  const idea = "Still surfaces ".repeat(40).trim();
  const custom = render([{ question: "surface", other: idea }]);
  expect(custom).toContain('aria-pressed="true">Other idea');
  expect(custom).not.toContain('aria-pressed="true">Everywhere');
  expect(custom).toContain(idea);
  expect(custom).not.toContain("Implement this plan");
});
