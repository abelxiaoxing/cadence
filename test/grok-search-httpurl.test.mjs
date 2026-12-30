import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runGrokSearch } from "../skills/grok-search/grok-search.mjs";

const roots = [];

const makeConfig = () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-abel-grok-httpurl-"));
  roots.push(root);
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  const configPath = path.join(cwd, ".pi", "cadence", ".env");
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    [
      "GROK_API_URL=https://grok.example/v1",
      "GROK_API_KEY=grok-secret",
      "TAVILY_ENABLED=true",
      "TAVILY_API_URL=https://tavily.example",
      "TAVILY_API_KEY=tavily-secret",
    ].join("\n"),
  );
  return { cwd, home };
};

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const credentialUrls = [
  "https://user:secret@example.com/page",
  "https://user@example.com/page",
];

describe("httpUrl credentials and normalization", () => {
  it("rejects web_fetch URLs with embedded credentials before fetch", async () => {
    for (const url of credentialUrls) {
      const { cwd, home } = makeConfig();
      let attempts = 0;
      await expect(
        runGrokSearch({
          argv: ["web_fetch", "--url", url],
          cwd,
          home,
          fetchImpl: async () => {
            attempts += 1;
            return Response.json({
              results: [{ raw_content: "# Page" }],
            });
          },
          sleep: async () => {},
          warn: () => {},
        }),
      ).rejects.toThrow(/URL|credential/i);
      expect(attempts).toBe(0);
    }
  });

  it("rejects web_map URLs with embedded credentials before fetch", async () => {
    for (const url of credentialUrls) {
      const { cwd, home } = makeConfig();
      let attempts = 0;
      await expect(
        runGrokSearch({
          argv: ["web_map", "--url", url],
          cwd,
          home,
          fetchImpl: async () => {
            attempts += 1;
            return Response.json({ results: [] });
          },
          sleep: async () => {},
        }),
      ).rejects.toThrow(/URL|credential/i);
      expect(attempts).toBe(0);
    }
  });

  it("rejects search result URLs with embedded credentials", async () => {
    const { cwd, home } = makeConfig();
    await expect(
      runGrokSearch({
        argv: ["web_search", "--query", "q"],
        cwd,
        home,
        fetchImpl: async () =>
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    {
                      title: "One",
                      url: "https://user:secret@example.com/a",
                      description: "first",
                    },
                  ]),
                },
              },
            ],
          }),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/URL|credential/i);
  });

  it("forwards the parsed href for web_fetch URLs with stripped control characters", async () => {
    const { cwd, home } = makeConfig();
    let body;
    const result = await runGrokSearch({
      argv: ["web_fetch", "--url", "https://exa\tmple.com/pa\nth"],
      cwd,
      home,
      fetchImpl: async (_url, init) => {
        body = JSON.parse(init.body);
        return Response.json({
          results: [{ raw_content: "# Page" }],
        });
      },
      sleep: async () => {},
      warn: () => {},
    });
    expect(result).toBe("# Page");
    expect(body).toEqual({
      urls: ["https://example.com/path"],
      format: "markdown",
    });
    expect(JSON.stringify(body)).not.toMatch(/[\t\n]/);
  });

  it("normalizes search result URLs containing stripped control characters", async () => {
    const { cwd, home } = makeConfig();
    const result = await runGrokSearch({
      argv: ["web_search", "--query", "q"],
      cwd,
      home,
      fetchImpl: async () =>
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  {
                    title: "One",
                    url: "https://exa\tmple.com/a",
                    description: "first",
                  },
                ]),
              },
            },
          ],
        }),
      sleep: async () => {},
    });
    expect(result).toEqual([
      { title: "One", url: "https://example.com/a", description: "first" },
    ]);
  });
});
