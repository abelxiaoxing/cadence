// Source checks for known workspace selectors, not a browser cascade or a
// substitute for checking the shipped stylesheet. Contrast helpers adapted
// from pi-web-ui tests/helpers/theme-contrast.ts @ b627452c; MIT (c) 2026 xing-shuyin.
import { readFileSync } from "node:fs";
import { type Container, parse } from "postcss";

export type Scheme = "light" | "dark";
export type Rgba = readonly [number, number, number, number];

export const source = (name: string) =>
  readFileSync(new URL(`../../web/src/${name}`, import.meta.url), "utf8");
function expandImports(name: string, seen = new Set<string>()): string[] {
  if (seen.has(name)) return [];
  seen.add(name);
  const css = source(name);
  const sheets: string[] = [];
  for (const match of css.matchAll(/^@import\s+"\.\/([^"]+)";/gm)) {
    sheets.push(...expandImports(match[1], seen));
  }
  sheets.push(css);
  return sheets;
}
export const SHEETS = [
  ...expandImports("styles.css"),
  source("timeline/timeline.css"),
  source("components/rich/reading.css"),
];
export const withoutComments = (css: string) =>
  css.replace(/\/\*[\s\S]*?\*\//g, "");

/** The :root declarations in source order, later ones winning. */
function rootTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const css of SHEETS.map(withoutComments))
    for (const block of css.matchAll(/^:root \{\n([\s\S]*?)\n\}/gm))
      for (const declaration of block[1].matchAll(
        /^ {2}(--[a-z0-9-]+):\s*([^;]+);/gm,
      ))
        tokens.set(declaration[1], declaration[2].replace(/\s+/g, " ").trim());
  return tokens;
}
export const TOKENS = rootTokens();

export const selectorKey = (s: string) =>
  s
    .trim()
    .replace(/\s+/g, " ")
    .replace(/="([a-z-]+)"\]/g, "=$1]")
    .replace(/\( | \)/g, (s) => s.trim())
    .replace(/\s*([,>])\s*/g, "$1");

/** Pass the ordered sheets the component loads. Query media/supports by
 * prefix and literal CSS nesting by path: `@media … / .parent / & > child`. */
export function declarationsFor(sheets: readonly string[]) {
  const result = new Map<string, string>();
  function collect(sheet: Container, scope: string, parents: string[]) {
    for (const node of sheet.nodes ?? []) {
      if (node.type === "atrule")
        collect(node, `${scope}@${node.name} ${node.params} / `, parents);
      else if (node.type === "rule") {
        const selectors = new Set([node.selector, ...node.selectors]);
        const paths = parents.flatMap((parent) =>
          [...selectors].map((child) =>
            parent ? `${parent} / ${child}` : child,
          ),
        );
        collect(node, scope, paths);
      } else if (node.type === "decl") {
        for (const parent of parents)
          result.set(
            `${selectorKey(scope + parent)} { ${node.prop} }`,
            node.value.replace(/\s+/g, " ").trim(),
          );
      }
    }
  }
  for (const css of sheets) collect(parse(css), "", [""]);
  return result;
}
export const declarations = declarationsFor(SHEETS);
export function declaration(
  selector: string,
  property: string,
  rules = declarations,
): string {
  const key = `${selectorKey(selector)} { ${property} }`;
  const value = rules.get(key);
  if (value === undefined) throw new Error(`Missing ${key}`);
  return value;
}
function resolveToken(token: string): string {
  const value = TOKENS.get(token);
  if (value === undefined) throw new Error(`${token} is not defined on :root`);
  return resolveValue(value);
}
/** Resolve a role's root aliases, leaving units intact (16px is not 16em). */
function resolveValue(value: string): string {
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  return alias ? resolveToken(alias[1]) : value;
}
export function ruleValue(
  selector: string,
  property: string,
  rules = declarations,
): string {
  return resolveValue(declaration(selector, property, rules));
}
function parseColor(value: string): Rgba | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba =
    /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(value) ??
    /^rgb\((\d+), (\d+), (\d+)\)$/.exec(value);
  return rgba
    ? [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4] ?? 1)]
    : null;
}
/** A token's colour in one scheme; a single value serves both. */
export function color(token: string, scheme: Scheme): Rgba {
  const value = resolveToken(token);
  const pair = /^light-dark\( ?(.+?), (#[0-9a-f]{6}|rgba?\([^)]*\)) ?\)$/i.exec(
    value,
  );
  const parsed = parseColor(
    pair ? (scheme === "light" ? pair[1] : pair[2]) : value,
  );
  if (!parsed) throw new Error(`${token}: unreadable colour ${value}`);
  return parsed;
}
export function ruleColor(
  selector: string,
  property: string,
  scheme: Scheme,
  rules = declarations,
): Rgba {
  const value = declaration(selector, property, rules);
  const token = /^var\((--[\w-]+)\)$/.exec(value);
  if (!token) throw new Error(`${selector} { ${property}: ${value} }`);
  return color(token[1], scheme);
}
/** Composite one translucent layer over an opaque backing. */
export const over = (top: Rgba, under: Rgba): Rgba => [
  top[0] * top[3] + under[0] * (1 - top[3]),
  top[1] * top[3] + under[1] * (1 - top[3]),
  top[2] * top[3] + under[2] * (1 - top[3]),
  1,
];
function luminance([r, g, b]: Rgba): number {
  const [x, y, z] = [r, g, b]
    .map((v) => v / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * x + 0.7152 * y + 0.0722 * z;
}
export function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export const AA = 4.5;
/** Glyphs, borders and bold headings: WCAG 1.4.11's 3:1. */
export const GRAPHIC = 3;
