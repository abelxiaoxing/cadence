// In-process gateway lifecycle regressions: token-rotate effect/retirement
// recovery and acquire-failure connection/server teardown.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HistoryFiles } from "../src/history/files.ts";
import { decodeProjectEntry } from "../src/service/contracts/gateway.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { createGateway } from "../src/service/gateway.ts";
import { GatewayStore } from "../src/service/gateway-store.ts";
import { hash } from "../src/service/private-files.ts";
import { ContractError } from "../src/service-contract.ts";
import { deferred, request } from "./helpers/service-http-fixture.ts";
import { sourceBuild } from "./helpers/source-build.ts";

vi.mock("../src/service/maintenance.ts", async (original) => {
  const orig = await original<typeof import("../src/service/maintenance.ts")>();
  return { ...orig, supervisingUnit: () => undefined };
});

const WEB_ASSETS = [
  "index.html",
  "assets/start.js",
  "assets/app.webmanifest",
  "assets/icon.svg",
  "assets/icon-192.png",
  "assets/icon-512.png",
  "assets/icon-maskable-512.png",
  "assets/apple-touch-icon.png",
  "assets/cadence.js",
  "assets/cadence.css",
  "assets/react.js",
  "assets/rolldown-runtime.js",
  "assets/markdown.js",
  "assets/katex.js",
  "assets/highlight-extra.js",
  "assets/prism.js",
  "assets/legacy-history.js",
  "assets/overlays.js",
  "assets/timeline-client.js",
  "assets/vis-timeline.js",
  "assets/vis-timeline.css",
  "assets/KaTeX_AMS-Regular.woff2",
  "assets/KaTeX_Caligraphic-Bold.woff2",
  "assets/KaTeX_Caligraphic-Regular.woff2",
  "assets/KaTeX_Fraktur-Bold.woff2",
  "assets/KaTeX_Fraktur-Regular.woff2",
  "assets/KaTeX_Main-Bold.woff2",
  "assets/KaTeX_Main-BoldItalic.woff2",
  "assets/KaTeX_Main-Italic.woff2",
  "assets/KaTeX_Main-Regular.woff2",
  "assets/KaTeX_Math-BoldItalic.woff2",
  "assets/KaTeX_Math-Italic.woff2",
  "assets/KaTeX_SansSerif-Bold.woff2",
  "assets/KaTeX_SansSerif-Italic.woff2",
  "assets/KaTeX_SansSerif-Regular.woff2",
  "assets/KaTeX_Script-Regular.woff2",
  "assets/KaTeX_Size1-Regular.woff2",
  "assets/KaTeX_Size2-Regular.woff2",
  "assets/KaTeX_Size3-Regular.woff2",
  "assets/KaTeX_Size4-Regular.woff2",
  "assets/KaTeX_Typewriter-Regular.woff2",
];

function writeWebAssets(directory: string, contractHash: string): void {
  const sourceHash = createHash("sha256")
    .update("fixture-source")
    .digest("hex");
  const buildId = createHash("sha256")
    .update(JSON.stringify({ sourceHash, contractHash }))
    .digest("hex");
  for (const name of WEB_ASSETS) {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `fixture-${name}\n`, { mode: 0o600 });
  }
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify({
      schema: "cadence-web-assets/1",
      sourceHash,
      contractHash,
      buildId,
      assets: WEB_ASSETS.map((name) => ({
        name,
        bytes: Buffer.byteLength(`fixture-${name}\n`),
        sha256: createHash("sha256").update(`fixture-${name}\n`).digest("hex"),
        references: [],
      })),
    }),
    { mode: 0o600 },
  );
}

async function reservePort(): Promise<number> {
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const address = reserve.address();
  if (!address || typeof address === "string") throw Error("fixture address");
  const { port } = address;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  return port;
}

function readEnvToken(serverConfig: string): string {
  const match = /^CADENCE_TOKEN=(.+)$/m.exec(
    readFileSync(serverConfig, "utf8"),
  );
  if (!match) throw Error("missing CADENCE_TOKEN");
  return match[1].trim();
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("token-rotate reports effect uncertain when viewer detachment fails and does not poison later rotations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-rotate-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    project = join(dir, "project"),
    web = join(dir, "web");
  for (const path of [stateHome, agentDir, project])
    mkdirSync(path, { mode: 0o700 });
  writeWebAssets(web, sourceBuild.contractHash);

  const c = new ServiceCoordination(project, stateHome);
  let capability = "",
    epoch = "",
    detachCalls = 0;
  const owner = createServer((req, res) => {
    res.setHeader("Connection", "close");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/local/v1/admin/token-link") {
      expect(req.headers["x-cadence-local"]).toBe(capability);
      return res.end(
        JSON.stringify({
          kind: "ok",
          value: { link: `${ownerEndpoint}/?token=fixture-owner-token` },
        }),
      );
    }
    if (req.url === "/?token=fixture-owner-token") {
      res.statusCode = 303;
      res.setHeader("Set-Cookie", "fixture-owner=authenticated; HttpOnly");
      return res.end("{}");
    }
    if (req.url === "/local/v1/admin/status") {
      expect(req.headers["x-cadence-local"]).toBe(capability);
      return res.end(
        JSON.stringify({ kind: "ok", value: { status: "alive", epoch } }),
      );
    }
    if (req.url === "/local/v1/admin/detach-viewers") {
      expect(req.headers["x-cadence-local"]).toBe(capability);
      detachCalls++;
      res.statusCode = 500;
      return res.end(
        JSON.stringify({
          kind: "error",
          error: { code: "unavailable", effect: "none" },
        }),
      );
    }
    if (req.url === "/api/v1/session") {
      res.setHeader("X-Cadence-Attachment", randomUUID());
      return res.end(
        JSON.stringify({
          kind: "ok",
          value: {
            protocol: 1,
            storeId: "0".repeat(64),
            epoch,
            accessGeneration: 1,
            authority: "browser",
            csrf: randomUUID(),
            capabilities: { actions: true, history: true, manualChecks: false },
          },
        }),
      );
    }
    res.statusCode = 404;
    res.end("{}");
  });
  owner.listen(0, "127.0.0.1");
  await once(owner, "listening");
  const ownerAddress = owner.address();
  if (!ownerAddress || typeof ownerAddress === "string")
    throw Error("owner address");
  const ownerEndpoint = `http://127.0.0.1:${ownerAddress.port}`;
  const lease = c.acquire({
    schema: "cadence-service-owner-config/1",
    endpoint: ownerEndpoint,
    policyIdentity: hash(`rotate-owner-${project}`),
  });
  HistoryFiles.initialize(lease);
  ({ capability, epoch } = c.localAccess());

  let leaseReleased = false;
  const releaseLease = () => {
    if (!leaseReleased) {
      leaseReleased = true;
      c.release(lease);
    }
  };
  let gateway: Awaited<ReturnType<typeof createGateway>> | undefined;
  try {
    const port = await reservePort();
    const serverConfig = join(dir, "server.env");
    writeFileSync(
      serverConfig,
      `CADENCE_PORT=${port}\nCADENCE_TOKEN=fixture-gateway-token\n`,
      { mode: 0o600 },
    );
    gateway = await createGateway(
      {
        kind: "workbench",
        serverConfig,
        stateHome,
        agentDir,
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port,
          proxy: null,
        },
      },
      new URL("../src/service-host.mjs", import.meta.url),
      { contractHash: sourceBuild.contractHash, webDirectory: web },
    );

    // Sign in and attach a viewer to the controlled owner.
    const entered = await request(
      gateway.endpoint,
      "/?token=fixture-gateway-token",
    );
    const cookie = String(entered.headers["set-cookie"]?.[0]).split(";")[0];
    const browserHeaders = { Cookie: cookie };
    const entry = JSON.parse(
      (
        await request(gateway.endpoint, "/workbench/v1", {
          headers: browserHeaders,
        })
      ).text,
    );
    const select = await request(gateway.endpoint, "/workbench/v1/select", {
      method: "POST",
      headers: {
        ...browserHeaders,
        Origin: gateway.endpoint,
        "Content-Type": "application/json",
        "X-Cadence-CSRF": entry.csrf,
      },
      body: JSON.stringify({ path: project, epoch: entry.epoch }),
    });
    expect(select.status, select.text).toBe(200);
    const selected = decodeProjectEntry(JSON.parse(select.text).project);
    gateway.store.saveProject({ ...selected, epoch });

    const session = await request(
      gateway.endpoint,
      `/projects/${selected.id}/api/v1/session`,
      { headers: browserHeaders },
    );
    expect(session.status, session.text).toBe(200);

    const local = gateway.store.localAccess();
    const rotate = () =>
      request(gateway!.endpoint, "/local/v1/admin/token-rotate", {
        method: "POST",
        headers: {
          "X-Cadence-Local": local.capability,
          "Content-Type": "application/json",
        },
        body: "{}",
      });

    // First rotation rotates the durable token, then fails on detach-viewers.
    const first = await rotate();
    expect(detachCalls).toBe(1);
    expect(first.status).toBe(400);
    expect(JSON.parse(first.text)).toMatchObject({
      kind: "error",
      error: { code: "unavailable", effect: "uncertain" },
    });
    const tokenAfterFirst = readEnvToken(serverConfig);
    expect(tokenAfterFirst).not.toBe("fixture-gateway-token");
    expect(gateway.access.generation).toBe(2);
    expect(
      (
        await request(gateway.endpoint, "/workbench/v1", {
          headers: browserHeaders,
        })
      ).status,
    ).toBe(401);

    // A subsequent rotation is not poisoned by the earlier failed retirement.
    const second = await rotate();
    expect(second.status, second.text).toBe(200);
    expect(JSON.parse(second.text)).toEqual({
      kind: "ok",
      value: { status: "rotated", epoch: gateway.epoch },
    });
    const tokenAfterSecond = readEnvToken(serverConfig);
    expect(tokenAfterSecond).not.toBe(tokenAfterFirst);
    expect(gateway.access.generation).toBe(3);

    // A pre-mutation pending .env edit still refuses with effect: "none".
    writeFileSync(
      serverConfig,
      `CADENCE_PORT=${port}\nCADENCE_TOKEN=pending-manual-edit-token-123456\n`,
      { mode: 0o600 },
    );
    const conflict = await rotate();
    expect(conflict.status).toBe(400);
    expect(JSON.parse(conflict.text)).toMatchObject({
      kind: "error",
      error: { code: "conflict", effect: "none" },
    });
    expect(gateway.access.available).toBe(true);
    expect(gateway.access.generation).toBe(3);
  } finally {
    releaseLease();
    owner.closeAllConnections();
    await new Promise<void>((resolve) => owner.close(() => resolve()));
    if (gateway) {
      gateway.stop();
      await vi.waitFor(() =>
        expect(gateway!.store.inspect().status).toBe("stopped"),
      );
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

it("createGateway destroys tracked keep-alive connections and closes the server when acquire fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-acquire-fail-"));
  const stateHome = join(dir, "state"),
    agentDir = join(dir, "agent"),
    web = join(dir, "web");
  for (const path of [stateHome, agentDir]) mkdirSync(path, { mode: 0o700 });
  writeWebAssets(web, sourceBuild.contractHash);

  const port = await reservePort();
  const serverConfig = join(dir, "server.env");
  writeFileSync(
    serverConfig,
    `CADENCE_PORT=${port}\nCADENCE_TOKEN=fixture-gateway-token\n`,
    { mode: 0o600 },
  );

  const acquireEntered = deferred();
  const releaseAcquire = deferred();
  vi.spyOn(GatewayStore.prototype, "acquire").mockImplementation(() => {
    acquireEntered.resolve();
    return releaseAcquire.promise.then(() => {
      throw new ContractError("conflict");
    }) as never;
  });

  const socket = {
    current: undefined as ReturnType<typeof createConnection> | undefined,
  };
  try {
    const startup = createGateway(
      {
        kind: "workbench",
        serverConfig,
        stateHome,
        agentDir,
        policy: {
          schema: "cadence-service-http/1",
          host: "127.0.0.1",
          port,
          proxy: null,
        },
      },
      new URL("../src/service-host.mjs", import.meta.url),
      { contractHash: sourceBuild.contractHash, webDirectory: web },
    );

    await acquireEntered.promise;

    // Open a real HTTP/1.1 keep-alive connection during the acquire window.
    const client = createConnection({ host: "127.0.0.1", port });
    socket.current = client;
    client.on("error", () => {});
    await once(client, "connect");
    const responseReceived = new Promise<string>((resolve) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\r\n\r\n")) {
          client.off("data", onData);
          resolve(buf);
        }
      };
      client.on("data", onData);
    });
    client.write(
      `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`,
    );
    expect(await responseReceived).toContain("HTTP/1.1 200");

    const clientClosed = once(client, "close");
    releaseAcquire.resolve();

    await expect(startup).rejects.toMatchObject({ code: "conflict" });
    await clientClosed;

    // Confirm the listening socket closed cleanly and released the port.
    const rebind = createServer();
    rebind.listen(port, "127.0.0.1");
    await once(rebind, "listening");
    await new Promise<void>((resolve) => rebind.close(() => resolve()));
  } finally {
    releaseAcquire.resolve();
    socket.current?.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
