// Asserts the built browser bundle, so this file needs web/dist
// (node scripts/build-web.mjs) and therefore runs in `bun run verify` after
// its "web build" stage, like startup-script.test.tsx and assets.test.tsx.
// A targeted Vitest run does not build: the same cases over the stylesheet
// sources, which need no bundle, live in theme.test.tsx.
import { readFileSync } from "node:fs";
import { parse } from "postcss";
import { expect, it } from "vitest";
import {
  declaration,
  expectWorkspaceReadingSizes,
} from "./workspace-style-checks";

const browserStylesheet = () =>
  readFileSync(
    new URL("../../web/dist/assets/cadence.css", import.meta.url),
    "utf8",
  );

it("ships the design input's resting border in the canonical browser stylesheet", () => {
  const selector = ".design-custom textarea:not(:focus)";
  const css = browserStylesheet();
  const borders: string[] = [];
  parse(css).walkRules((rule) => {
    if (rule.selectors.includes(selector))
      rule.walkDecls("border-color", (decl) => {
        borders.push(decl.value);
      });
  });
  expect(borders).toContain(declaration(selector, "border-color"));
  expect(css).not.toContain("--tw-");
  expect(css).toContain(".sr-only");
  expect(css).toContain("@layer base");
});

it("canonical browser stylesheet: workspace reading sizes reach component, compact and inherited text", () =>
  expectWorkspaceReadingSizes(browserStylesheet()));
