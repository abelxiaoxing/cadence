/** Direct HTTP coverage for gateway `/workbench/v1/settings` and
 * `/workbench/v1/models?refresh=1`: named server settings.json isolation,
 * legacy .env seed migration, Pi secret redaction without locking on corrupt
 * models.json, and strict query allowlisting. */
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CadencePreferences } from "../src/cadence-preferences.ts";
import { createGateway } from "../src/service/gateway.ts";
import { ModelPreviewProcesses } from "../src/service/model-preview-process.ts";
import { readRoleSettings } from "../src/service/server-config.ts";
import { root as repoRoot, sourceContract } from "./helpers/source-build.ts";

afterEach(() => vi.restoreAllMocks());

const alpha = {
  provider: "fixture",
  model: "alpha",
  api: "openai-completions",
  thinking: "medium",
} as const;
const beta = {
  provider: "fixture",
  model: "beta",
  api: "openai-completions",
  thinking: "high",
} as const;

async function freePort(): Promise<number> {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const addr = s.address();
  if (!addr || typeof addr === "string") throw new Error("port");
  await new Promise<void>((r) => s.close(() => r()));
  return addr.port;
}

it("serves GET/POST /workbench/v1/settings into named settings.json, tolerates broken models.json, redacts Pi secrets, and supports ?refresh=1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cadence-gw-settings-"));
  const stateHome = join(dir, "state");
  const agentDir = join(dir, "agent");
  const serversDir = join(agentDir, "cadence", "servers");
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  mkdirSync(serversDir, { recursive: true, mode: 0o700 });
  const token = "gateway-settings-token-".repeat(2);
  const port = await freePort();
  const serverConfig = join(serversDir, "work.env");
  writeFileSync(
    serverConfig,
    `CADENCE_PORT=${port}\nCADENCE_TOKEN=${token}\nCADENCE_MODEL_PLANNING=${JSON.stringify(alpha)}\n`,
    { mode: 0o600 },
  );
  const piSecret = "pi-auth-secret-canary-987654";
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      fixture: { type: "api_key", key: piSecret },
    }),
    { mode: 0o600 },
  );
  // Intentionally broken models.json schema (unknown field) to verify settings remain accessible.
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          apiKey: "models-raw-secret-canary-123",
          unsupportedExtraField: true,
        },
      },
    }),
    { mode: 0o600 },
  );

  let previewReads = 0;
  vi.spyOn(ModelPreviewProcesses.prototype, "read").mockImplementation(
    async () => {
      previewReads++;
      return {
        status: "complete",
        entries: [alpha, beta].map((m) => ({
          ...m,
          thinking: [
            { level: "medium", selectable: true },
            { level: "high", selectable: true },
          ],
          eligibility: "candidate",
        })),
        withheld: 0,
        remembered: null,
      };
    },
  );

  const gw = await createGateway(
    {
      kind: "workbench",
      stateHome,
      serverConfig,
      agentDir,
      policy: {
        schema: "cadence-service-http/1",
        host: "127.0.0.1",
        port,
        proxy: null,
      },
    },
    new URL("../src/service-host.mjs", import.meta.url),
    { contractHash: sourceContract, webDirectory: join(repoRoot, "web/dist") },
  );

  try {
    // Authenticate browser session cookie via bootstrap token link.
    const boot = await fetch(
      `${gw.endpoint}/?token=${encodeURIComponent(token)}`,
      { redirect: "manual" },
    );
    expect(boot.status).toBe(303);
    const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0];
    expect(cookie).toContain("cadence_");

    const entryRes = await fetch(`${gw.endpoint}/workbench/v1`, {
      headers: { Cookie: cookie },
    });
    const entry = (await entryRes.json()) as { epoch: string; csrf: string };

    // 1. GET /workbench/v1/settings and favorite-only POST succeed even with
    //    schema-invalid models.json, reading legacy .env role until v2 migration.
    const get1 = await fetch(`${gw.endpoint}/workbench/v1/settings`, {
      headers: { Cookie: cookie },
    });
    expect(get1.status).toBe(200);
    expect(await get1.json()).toEqual({
      kind: "workbench-settings",
      epoch: entry.epoch,
      roles: { planning: alpha },
      defaultModel: null,
      favoriteModels: [],
    });
    const postFavBrokenModels = await fetch(
      `${gw.endpoint}/workbench/v1/settings`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: gw.endpoint,
          "Content-Type": "application/json",
          "X-Cadence-CSRF": entry.csrf,
        },
        body: JSON.stringify({
          action: "preferences",
          epoch: entry.epoch,
          favoriteModels: ["fixture/alpha"],
        }),
      },
    );
    expect(postFavBrokenModels.status).toBe(200);
    expect(await postFavBrokenModels.json()).toEqual({
      kind: "workbench-settings",
      epoch: entry.epoch,
      roles: { planning: alpha },
      defaultModel: null,
      favoriteModels: ["fixture/alpha"],
    });
    // Raw models.json secret is still redacted/refused even when models.json is schema-invalid.
    const postModelsSecret = await fetch(
      `${gw.endpoint}/workbench/v1/settings`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: gw.endpoint,
          "Content-Type": "application/json",
          "X-Cadence-CSRF": entry.csrf,
        },
        body: JSON.stringify({
          action: "preferences",
          epoch: entry.epoch,
          favoriteModels: ["fixture/models-raw-secret-canary-123"],
        }),
      },
    );
    expect(postModelsSecret.status).toBe(403);

    // Fix models.json so catalog-verified defaultModel / role assignments can validate cleanly.
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: {} }),
      { mode: 0o600 },
    );

    // 2. POST preferences saves to servers/work.settings.json (preserving migrated planning role)
    //    without touching work.env or default cadence/settings.json.
    const postPref = await fetch(`${gw.endpoint}/workbench/v1/settings`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: gw.endpoint,
        "Content-Type": "application/json",
        "X-Cadence-CSRF": entry.csrf,
      },
      body: JSON.stringify({
        action: "preferences",
        epoch: entry.epoch,
        defaultModel: beta,
        favoriteModels: ["fixture/alpha", "fixture/beta"],
      }),
    });
    expect(postPref.status).toBe(200);
    expect(await postPref.json()).toEqual({
      kind: "workbench-settings",
      epoch: entry.epoch,
      roles: { planning: alpha },
      defaultModel: beta,
      favoriteModels: ["fixture/alpha", "fixture/beta"],
    });
    expect(CadencePreferences.forConfig(serverConfig).read()).toEqual(beta);
    expect(new CadencePreferences(agentDir).read()).toBeNull();
    expect(readRoleSettings(serverConfig)).toEqual({ planning: alpha });

    // 3. Pi auth.json secret literals are rejected on POST input (forbidden).
    const postSecret = await fetch(`${gw.endpoint}/workbench/v1/settings`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: gw.endpoint,
        "Content-Type": "application/json",
        "X-Cadence-CSRF": entry.csrf,
      },
      body: JSON.stringify({
        action: "preferences",
        epoch: entry.epoch,
        favoriteModels: [`fixture/${piSecret}`],
      }),
    });
    expect(postSecret.status).toBe(403);

    // 4. POST role updates coordinator role with optimistic expected check.
    const postRole = await fetch(`${gw.endpoint}/workbench/v1/settings`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: gw.endpoint,
        "Content-Type": "application/json",
        "X-Cadence-CSRF": entry.csrf,
      },
      body: JSON.stringify({
        action: "role",
        epoch: entry.epoch,
        role: "coordinator",
        expected: null,
        choice: alpha,
      }),
    });
    expect(postRole.status).toBe(200);
    expect(
      ((await postRole.json()) as { roles: Record<string, unknown> }).roles,
    ).toEqual({
      planning: alpha,
      coordinator: alpha,
    });

    // 5. /workbench/v1/models supports ?refresh=1 to bypass cache and refuses unknown/bad query params.
    previewReads = 0;
    const m1 = await fetch(`${gw.endpoint}/workbench/v1/models`, {
      headers: { Cookie: cookie },
    });
    expect(m1.status).toBe(200);
    expect(previewReads).toBe(1);
    // Cached hit
    const m2 = await fetch(`${gw.endpoint}/workbench/v1/models`, {
      headers: { Cookie: cookie },
    });
    expect(m2.status).toBe(200);
    expect(previewReads).toBe(1);
    // Explicit ?refresh=1 bypasses cache and reruns readonly preview child
    const m3 = await fetch(`${gw.endpoint}/workbench/v1/models?refresh=1`, {
      headers: { Cookie: cookie },
    });
    expect(m3.status).toBe(200);
    expect(previewReads).toBe(2);
    // Invalid query parameters are refused
    for (const bad of ["?refresh=2", "?refresh=1&refresh=1", "?unknown=1"]) {
      const badRes = await fetch(`${gw.endpoint}/workbench/v1/models${bad}`, {
        headers: { Cookie: cookie },
      });
      expect(badRes.status).toBe(400);
    }
  } finally {
    gw.stop();
  }
});
