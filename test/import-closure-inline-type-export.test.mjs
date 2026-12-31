import { expect, it } from "vitest";
import {
  assertImportClosure,
  runtimeImports,
} from "../scripts/import-closure.mjs";

it("erases inline type-only re-export specifiers from runtimeImports", () => {
  expect(
    runtimeImports(
      "src/index.ts",
      'export { type Foo } from "./unshipped-types.ts";',
    ),
  ).toEqual([]);
});

it("erases all-type inline re-export lists from runtimeImports", () => {
  expect(
    runtimeImports(
      "src/index.ts",
      'export { type Foo, type Bar } from "./unshipped-types.ts";',
    ),
  ).toEqual([]);
});

it("keeps mixed type and value re-exports as runtime imports", () => {
  expect(
    runtimeImports(
      "src/index.ts",
      'export { type Foo, value } from "./shipped.ts";',
    ),
  ).toEqual(["./shipped.ts"]);
});

it("does not require a module shipped only via inline type re-export", () => {
  const bodies = new Map([
    [
      "package/src/index.ts",
      Buffer.from('export { type Foo } from "./unshipped-types.ts";'),
    ],
  ]);
  expect(() => assertImportClosure(bodies)).not.toThrow();
});
