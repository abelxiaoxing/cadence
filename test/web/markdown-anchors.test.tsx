// findAnchorTarget against a stub container: the web vitest config runs in
// a node environment with no DOM, so headings are plain stubs distinguished
// only by identity and by their textContent / tagName.
import { expect, it } from "vitest";
import { findAnchorTarget } from "../../web/src/components/rich/markdown-anchors";

function containerFor(texts: readonly string[]): {
  headings: HTMLElement[];
  container: HTMLElement;
} {
  const headings = texts.map((textContent) => ({
    textContent,
    tagName: "H2",
  })) as unknown as HTMLElement[];
  const container = {
    querySelector: () => null,
    querySelectorAll: () => headings,
  };
  return { headings, container: container as unknown as HTMLElement };
}

it("#a-1 resolves to the natural A-1 heading, not the second A heading", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[2]);
});

it("#a resolves to the first A heading", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a")).toBe(headings[0]);
});

it("#a-2 resolves to the second A heading when a natural A-1 exists", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[1]);
});

it("#b-1 resolves to the natural B-1 heading, not the second B heading", () => {
  const { headings, container } = containerFor(["B", "B", "B-1"]);
  expect(findAnchorTarget(container, "#b-1")).toBe(headings[2]);
});

it("#hello-world-1 resolves to the natural Hello World 1 heading, not the duplicate", () => {
  const { headings, container } = containerFor([
    "Hello World",
    "Hello World",
    "Hello World 1",
  ]);
  expect(findAnchorTarget(container, "#hello-world-1")).toBe(headings[2]);
});

it("#hello-world-2 resolves to the second Hello World heading when a natural suffixed heading exists", () => {
  const { headings, container } = containerFor([
    "Hello World",
    "Hello World",
    "Hello World 1",
  ]);
  expect(findAnchorTarget(container, "#hello-world-2")).toBe(headings[1]);
});

it("a single A heading resolves #a to itself", () => {
  const { headings, container } = containerFor(["A"]);
  expect(findAnchorTarget(container, "#a")).toBe(headings[0]);
});

it("plain duplicate headings still deduplicate #a-1 to the second heading", () => {
  const { headings, container } = containerFor(["A", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[1]);
});

it("three A headings resolve #a-1 to the second heading", () => {
  const { headings, container } = containerFor(["A", "A", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[1]);
});

it("three A headings resolve #a-2 to the third heading", () => {
  const { headings, container } = containerFor(["A", "A", "A"]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[2]);
});

it("a leading natural A-1 heading keeps #a-1 on the first heading", () => {
  const { headings, container } = containerFor(["A-1", "A", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[0]);
});

it("a leading natural A-1 heading still resolves #a-2 to the second A heading", () => {
  const { headings, container } = containerFor(["A-1", "A", "A"]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[2]);
});

it("#a-1 resolves to the natural A-1 heading after three A headings", () => {
  const { headings, container } = containerFor(["A", "A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[3]);
});

it("an unknown fragment returns null", () => {
  const { container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#missing")).toBeNull();
});

it("an empty fragment returns null", () => {
  const { container } = containerFor(["A"]);
  expect(findAnchorTarget(container, "#")).toBeNull();
});

it("an uppercase fragment still resolves #A to the first A heading", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#A")).toBe(headings[0]);
});

it("an exact element id takes precedence over heading slugs", () => {
  const exact = {
    textContent: "Exact",
    tagName: "H2",
  } as unknown as HTMLElement;
  const headings = [
    { textContent: "A", tagName: "H2" },
  ] as unknown as HTMLElement[];
  const container = {
    querySelector: () => exact,
    querySelectorAll: () => headings,
  } as unknown as HTMLElement;
  expect(findAnchorTarget(container, "#a")).toBe(exact);
});
