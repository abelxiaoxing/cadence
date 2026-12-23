import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertConversationDirectory } from "../src/service/conversation-contexts.ts";
import { DetailSanitizer, TextSanitizer } from "../src/worker-redaction.ts";
import { filterCadenceExtensionSettings } from "../src/worker-session.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("worker extension settings filter", () => {
  it("disables only Cadence's own extension for npm and local package sources while keeping skills and third-party entries", () => {
    const root = mkdtempSync(join(tmpdir(), "cadence-ext-filter-"));
    dirs.push(root);
    const localCadence = join(root, "cadence-local");
    const otherPkg = join(root, "other-pkg");
    mkdirSync(join(localCadence, "src"), { recursive: true });
    mkdirSync(join(otherPkg, "src"), { recursive: true });
    writeFileSync(
      join(localCadence, "package.json"),
      JSON.stringify({ name: "@abelxiaoxing/cadence" }),
    );
    writeFileSync(
      join(otherPkg, "package.json"),
      JSON.stringify({ name: "@example/other" }),
    );

    const input = JSON.stringify({
      packages: [
        "npm:@abelxiaoxing/cadence",
        { source: "npm:@abelxiaoxing/cadence@2.5.9", skills: ["./skills"] },
        "./cadence-local",
        "./other-pkg",
        "npm:@example/third-party",
      ],
      extensions: [
        "./cadence-local/src/index.ts",
        "./other-pkg/src/index.ts",
        "!builtin:mcp",
      ],
      defaultModel: "gemini-helium",
    });

    const filtered = JSON.parse(
      filterCadenceExtensionSettings(input, root) as string,
    );
    expect(filtered.packages).toEqual([
      { source: "npm:@abelxiaoxing/cadence", extensions: [] },
      {
        source: "npm:@abelxiaoxing/cadence@2.5.9",
        skills: ["./skills"],
        extensions: [],
      },
      { source: "./cadence-local", extensions: [] },
      "./other-pkg",
      "npm:@example/third-party",
    ]);
    expect(filtered.extensions).toEqual([
      "./other-pkg/src/index.ts",
      "!builtin:mcp",
    ]);
    expect(filtered.defaultModel).toBe("gemini-helium");
    expect(filterCadenceExtensionSettings("{invalid", root)).toBe("{invalid");
    expect(filterCadenceExtensionSettings(undefined, root)).toBeUndefined();
  });
});

describe("non-Git conversation directory fast path", () => {
  it("keeps rejecting subdirectories of a cached non-Git workspace root", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cadence-nongit-")));
    dirs.push(root);
    const sub = join(root, "nested");
    mkdirSync(sub);
    const verified: NonNullable<
      Parameters<typeof assertConversationDirectory>[3]
    > = { current: null };
    assertConversationDirectory(root, root, undefined, verified);
    expect(() =>
      assertConversationDirectory(root, sub, undefined, verified),
    ).toThrow("stale");
  });
});

describe("streaming TextSanitizer low-latency flushing", () => {
  it("streams short Chinese and English prose token-by-token through worker and owner sanitizers without 64-char holdback", () => {
    const worker = new TextSanitizer(["sk-super-secret"]);
    const owner = new DetailSanitizer("utf8", ["sk-super-secret"]);
    const emitted: string[] = [];
    const tokens = ["你好！", "有什么", "我可以", "帮你的？"];
    for (const token of tokens) {
      const w = worker.write(token);
      const o = w ? owner.write(w) : "";
      emitted.push(o);
    }
    const tail = owner.write(worker.end()) + owner.end();
    // Every single short Chinese token streams out immediately before end().
    expect(emitted).toEqual(tokens);
    expect(tail).toBe("");
  });

  it("still redacts split heuristic keywords and URL authorities at every 1-char boundary", () => {
    const cases = [
      ["x-y-api-key=secret-value end", "x-y-api-key=[redacted] end"],
      [
        "see https://user:pass@example.test/x ok",
        "see https://[redacted]@example.test/x ok",
      ],
      [
        "Authorization: Bearer tok123 done",
        "Authorization: Bearer [redacted] done",
      ],
      ["password   =hunter2!", "password   =[redacted]"],
      ["foo Bearer my-jwt-token\nnext", "foo Bearer [redacted]\nnext"],
    ] as const;
    for (const [input, expected] of cases) {
      for (const size of [1, 2, 3, 5]) {
        const w = new TextSanitizer([]);
        const o = new DetailSanitizer("utf8", []);
        let out = "";
        for (let i = 0; i < input.length; i += size)
          out += o.write(w.write(input.slice(i, i + size)));
        out += o.write(w.end()) + o.end();
        expect(out, `size=${size} input=${input}`).toBe(expected);
      }
    }
  });
});
