import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const read = (p) => readFileSync(p, "utf8");

function walkTs(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(p));
    else if (entry.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

// Pi installs packages with peers omitted (npm --legacy-peer-deps, bun
// --omit=peer, pnpm auto-install-peers=false) and aliases only its own modules.
const PI_PROVIDED =
  /^(?:typebox|@earendil-works\/pi-(?:coding-agent|tui|ai|agent-core))(?:\/|$)/;
const IMPORT_SPEC =
  /\b(?:import|export)\s+(type\s+)?(?:[^"';]*?\sfrom\s*)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function extensionImports(entry) {
  const files = new Set();
  const bare = new Map();
  const visit = (file) => {
    if (files.has(file)) return;
    files.add(file);
    for (const m of read(file).matchAll(IMPORT_SPEC)) {
      const spec = m[2] ?? m[3];
      if (spec.startsWith(".")) {
        const next = path.resolve(path.dirname(file), spec);
        expect(existsSync(next), `${file} -> ${spec}`).toBe(true);
        visit(next);
      } else if (!spec.startsWith("node:")) {
        bare.set(spec, (bare.get(spec) ?? true) && Boolean(m[1]));
      }
    }
  };
  visit(entry);
  return { files, bare };
}

describe("@abelxiaoxing/cadence standalone package contract", () => {
  it("declares the standalone manifest without a workspace or reference dependency", () => {
    const pkg = JSON.parse(read(path.join(root, "package.json")));
    expect(pkg.name).toBe("@abelxiaoxing/cadence");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.type).toBe("module");
    expect(pkg.engines?.node).toBe(">=22.19.0");
    expect(pkg.license).toBe("MIT");
    expect(pkg.keywords).toContain("pi-package");
    expect(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"]).toBe(
      "^1.5.0",
    );
    expect(pkg.peerDependencies?.["@earendil-works/pi-tui"]).toBe("^1.5.0");
    expect(pkg.peerDependencies?.["@earendil-works/pi-ai"]).toBe("^1.5.0");
    expect(pkg.peerDependencies?.typebox).toBe("*");
    // Pi's managed install omits peers; Undici must ship as a dependency.
    expect(pkg.peerDependencies?.undici).toBeUndefined();
    expect(pkg.devDependencies?.undici).toBeUndefined();
    expect(pkg.dependencies).toEqual({ undici: "8.9.0", ws: "8.21.3" });
    // The standalone owner and workers import the SDK by bare name outside Pi,
    // so they load the exact tested copy from optional dependencies.
    expect(pkg.optionalDependencies).toEqual({
      "@earendil-works/pi-ai": "1.5.0",
      "@earendil-works/pi-coding-agent": "1.5.0",
      typebox: "1.3.7",
    });
    for (const name of Object.keys(pkg.optionalDependencies))
      expect(pkg.devDependencies?.[name]).toBeUndefined();
    // Distinct files: `bun pm pack` writes a file once per bin name.
    expect(pkg.bin).toEqual({
      cadence: "./src/service-cli.mjs",
      "cadence-service": "./src/cadence-service.mjs",
    });
    expect(pkg.workspaces).toBeUndefined();
    expect(pkg.exports).toBeUndefined();
    const all = JSON.stringify(pkg);
    expect(all).not.toMatch(/@gotgenes/);
    expect(all).not.toMatch(/pi-subagents/);
  });

  it("resolves every extension runtime import from Pi or a production dependency", () => {
    const pkg = JSON.parse(read(path.join(root, "package.json")));
    const { files, bare } = extensionImports(path.join(root, "src/index.ts"));
    expect(files).toContain(path.join(root, "src/native-client.ts"));
    expect(bare.size).toBeGreaterThan(0);
    for (const [spec, typeOnly] of bare) {
      if (typeOnly || PI_PROVIDED.test(spec)) continue;
      const name = spec
        .split("/")
        .slice(0, spec.startsWith("@") ? 2 : 1)
        .join("/");
      expect(pkg.dependencies?.[name], spec).toBeDefined();
    }
  });

  it("registers the sole task extension and independent skills without prompt aliases", () => {
    const pkg = JSON.parse(read(path.join(root, "package.json")));
    expect(pkg.pi?.extensions).toEqual(["./src/index.ts"]);
    expect(pkg.pi?.prompts).toBeUndefined();
    expect(pkg.files).not.toContain("prompts");
    expect(pkg.pi?.skills).toEqual(["./skills"]);
    expect(pkg.files).toEqual(
      expect.arrayContaining([
        "src/index.ts",
        "src/service-host.mjs",
        "src/service-cli.mjs",
        "web/dist",
        "docs",
        "agents",
        "skills",
        "config",
        "licenses",
        "THIRD_PARTY_NOTICES.md",
      ]),
    );
    expect(pkg.files).not.toEqual(
      expect.arrayContaining(["test", "scripts", "openspec", "AGENTS.md"]),
    );
  });

  it("ships MIT license, notices, and the subagents attribution", () => {
    expect(read(path.join(root, "LICENSE"))).toMatch(/MIT/);
    expect(existsSync(path.join(root, "THIRD_PARTY_NOTICES.md"))).toBe(true);
    expect(
      existsSync(path.join(root, "licenses", "pi-subagents-MIT.txt")),
    ).toBe(true);
  });

  it("documents loading without imposing a Pi version range", () => {
    const readme = read(path.join(root, "README.md"));
    expect(readme).toMatch(/local package|tarball|\.tgz|installed/i);
    expect(readme).toMatch(/\.\/|absolute|relative/i);
    expect(readme).toContain("requires Pi 1.5.0");
    // published as @abelxiaoxing/cadence only; no other @abel/ scope or bare scope installs
    expect(readme).not.toMatch(/npm install @abel(?![a-z]+\/)/i);
    expect(readme).not.toMatch(/@abel\/(?!xiaoxing)/i);
  });

  it("keeps protocol validation local and ships no host compatibility shim", () => {
    const srcFiles = walkTs(path.join(root, "src"));
    expect(srcFiles.length).toBeGreaterThan(0);
    expect(srcFiles.map((file) => path.basename(file))).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/compatib/i)]),
    );
    for (const file of srcFiles) {
      expect(read(file)).not.toMatch(
        /from ["'][^"']*compatib|checkHostVersion|supportedHostVersions|supportedPiVersions/i,
      );
    }
    expect(existsSync(path.join(root, "src/control-contracts.ts"))).toBe(false);
  });

  it("provides the standalone Bun commands and lockfile", () => {
    const pkg = JSON.parse(read(path.join(root, "package.json")));
    for (const s of ["check", "lint", "test", "test:target", "check:agents"]) {
      expect(typeof pkg.scripts?.[s]).toBe("string");
    }
    expect(existsSync(path.join(root, "bun.lock"))).toBe(true);
    const lock = read(path.join(root, "bun.lock"));
    expect(lock).not.toMatch(/@gotgenes/);
  });

  it("pins plain direct-edit and readonly roles without certified application promises", () => {
    const implementation = read(
      path.join(root, "agents/implementation-worker.md"),
    );
    expect(implementation).toMatch(/smallest complete change/i);
    expect(implementation).toMatch(/owner-selected working copy/i);
    expect(implementation).toContain(
      "The owner runs the fixed acceptance cases and repository gates",
    );
    expect(implementation).toContain("cadence_report");
    expect(implementation).toContain("service owns delegation and recovery");
    expect(implementation).toContain(
      "Judge completion against your own assignment",
    );
    expect(implementation).not.toMatch(
      /parent.*seals the candidate|supplied disposable proposal root/i,
    );
    const diagnosis = read(path.join(root, "agents/diagnosis-worker.md"));
    expect(diagnosis).toContain("expand its write scope inside the repository");
    expect(diagnosis).toContain("beyond the initial scope");
    expect(diagnosis).toContain("combined candidate readonly");
    expect(diagnosis).not.toContain("in-scope remaining assignments");
    for (const role of [
      "design-explorer",
      "diagnosis-worker",
      "route-planner",
    ]) {
      const body = read(path.join(root, `agents/${role}.md`));
      expect(body).toMatch(/readonly/i);
      expect(body).toMatch(/Do not/i);
      expect(body).toContain("There is no total runtime deadline");
      // Each readonly role names how it reports: evidence, human review, a
      // JSON object, or the structured submission tool that carries one.
      expect(body).toMatch(
        /supporting evidence|human review|JSON object|cadence_route`? tool/i,
      );
    }
  });
});
