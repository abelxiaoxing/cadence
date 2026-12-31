// findAnchorTarget against a DOM-free stub container, matching the node
// environment of the web suite without typing DOM globals in the root config.
import { expect, it } from "vitest";
import { findAnchorTarget } from "../web/src/components/rich/markdown-anchors.ts";

function containerFor(texts) {
  const headings = texts.map((textContent) => ({
    textContent,
    tagName: "H2",
  }));
  const container = {
    querySelector: () => null,
    querySelectorAll: () => headings,
  };
  return { headings, container };
}

it("resolves #a-1 to the natural A-1 heading after a duplicate A", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[2]);
});

it("keeps #a on the first A heading when later headings collide", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a")).toBe(headings[0]);
});

it("assigns the duplicate A heading the next free suffix a-2", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[1]);
});

it("resolves #b-1 to the natural B-1 heading, not the second B", () => {
  const { headings, container } = containerFor(["B", "B", "B-1"]);
  expect(findAnchorTarget(container, "#b-1")).toBe(headings[2]);
});

it("resolves #hello-world-1 to the natural Hello World 1 heading", () => {
  const { headings, container } = containerFor([
    "Hello World",
    "Hello World",
    "Hello World 1",
  ]);
  expect(findAnchorTarget(container, "#hello-world-1")).toBe(headings[2]);
});

it("assigns the duplicate Hello World heading the next free slug", () => {
  const { headings, container } = containerFor([
    "Hello World",
    "Hello World",
    "Hello World 1",
  ]);
  expect(findAnchorTarget(container, "#hello-world-2")).toBe(headings[1]);
});

it("keeps #a-1 on a leading natural A-1 heading before repeated A headings", () => {
  const { headings, container } = containerFor(["A-1", "A", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[0]);
});

it("skips the reserved leading natural A-1 slug for the second A heading", () => {
  const { headings, container } = containerFor(["A-1", "A", "A"]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[2]);
});

it("resolves #a-1 to the natural A-1 heading after three A headings", () => {
  const { headings, container } = containerFor(["A", "A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[3]);
});

it("assigns the second of three A headings #a-2 when A-1 is natural", () => {
  const { headings, container } = containerFor(["A", "A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[1]);
});

it("reserves multiple natural suffix slugs across repeated headings", () => {
  const { headings, container } = containerFor(["A", "A", "A-1", "A-2", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[2]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[3]);
});

it("gives the first repeated A heading the next free suffix after A-2", () => {
  const { headings, container } = containerFor(["A", "A", "A-1", "A-2", "A"]);
  expect(findAnchorTarget(container, "#a-3")).toBe(headings[1]);
});

it("gives the last repeated A heading the following free suffix", () => {
  const { headings, container } = containerFor(["A", "A", "A-1", "A-2", "A"]);
  expect(findAnchorTarget(container, "#a-4")).toBe(headings[4]);
});

it("advances duplicate suffixes past leading natural A-1 and A-2 headings", () => {
  const { headings, container } = containerFor(["A-1", "A-2", "A", "A", "A"]);
  expect(findAnchorTarget(container, "#a-3")).toBe(headings[3]);
  expect(findAnchorTarget(container, "#a-4")).toBe(headings[4]);
});

it("deduplicates plain repeated headings starting at -1", () => {
  const { headings, container } = containerFor(["A", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[1]);
});

it("resolves three repeated A headings to #a-1 and #a-2", () => {
  const { headings, container } = containerFor(["A", "A", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[1]);
  expect(findAnchorTarget(container, "#a-2")).toBe(headings[2]);
});

it("deduplicates repeated headings with an interleaved natural suffix", () => {
  const { headings, container } = containerFor(["A", "B", "A", "B-1", "B"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[2]);
  expect(findAnchorTarget(container, "#b-1")).toBe(headings[3]);
  expect(findAnchorTarget(container, "#b-2")).toBe(headings[4]);
});

it("deduplicates a repeated already-suffixed natural heading", () => {
  const { headings, container } = containerFor(["A-1", "A-1", "A"]);
  expect(findAnchorTarget(container, "#a-1")).toBe(headings[0]);
  expect(findAnchorTarget(container, "#a-1-1")).toBe(headings[1]);
});

it("matches fragments case-insensitively against GFM slugs", () => {
  const { headings, container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#A")).toBe(headings[0]);
});

it("preserves GFM punctuation and space slug rules", () => {
  const { headings, container } = containerFor(["Port & Token"]);
  expect(findAnchorTarget(container, "#port--token")).toBe(headings[0]);
});

it("decodes percent-encoded fragments before slug matching", () => {
  const { headings, container } = containerFor(["Hello World"]);
  expect(findAnchorTarget(container, "#Hello%20World")).toBe(headings[0]);
});

it("prefers an exact element id over heading slugs", () => {
  const exact = { textContent: "Exact", tagName: "H2" };
  const headings = [{ textContent: "A", tagName: "H2" }];
  const container = {
    querySelector: () => exact,
    querySelectorAll: () => headings,
  };
  expect(findAnchorTarget(container, "#a")).toBe(exact);
});

it("returns null for an unknown or empty fragment", () => {
  const { container } = containerFor(["A", "A", "A-1"]);
  expect(findAnchorTarget(container, "#missing")).toBeNull();
  expect(findAnchorTarget(container, "#")).toBeNull();
});
