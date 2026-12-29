/** A native attachment is forgotten only when the registry proves its owner gone. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "undici";
import { afterEach, expect, it, vi } from "vitest";
import { NativeConnection, projectStopCommand } from "../src/native-client.ts";
import { ServiceCoordination } from "../src/service/coordination.ts";
import { deferred } from "./helpers/service-http-fixture.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Exercise the real transport and attachment header; only the two loopback
// owners are simulated. Gates control exactly which reply is still in flight.
function owners() {
  const stateHome = mkdtempSync(join(tmpdir(), "cadence-state-"));
  vi.stubEnv("XDG_STATE_HOME", stateHome);
  vi.stubEnv("LOCALAPPDATA", stateHome);
  const projects = [17423, 17424].map((port) => ({
    root: realpathSync(mkdtempSync(join(tmpdir(), "cadence-project-"))),
    endpoint: `http://127.0.0.1:${port}`,
    epoch: randomUUID(),
    storeId: randomUUID(),
    capability: "a".repeat(43),
  }));
  const access = vi
    .spyOn(ServiceCoordination.prototype, "localAccess")
    .mockImplementation(function (this: ServiceCoordination) {
      return projects.find((project) => project.root === this.store.root)!;
    });
  const close = vi.spyOn(Agent.prototype, "close");
  // Undici's promise overload calls its own callback overload. Count the
  // dispatchers released, not those two invocations of the same method.
  const closed = () => new Set(close.mock.contexts).size;
  const gate = vi.fn<() => Promise<void>>();
  const requests: { operation: string; epoch: string; id: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const { origin, pathname } = new URL(String(url));
    const owner = projects.find((project) => project.endpoint === origin)!;
    const id = new Headers(init?.headers).get("x-cadence-attachment")!;
    const operation = pathname.split("/").at(-1)!;
    requests.push({ operation, epoch: owner.epoch, id });
    await gate();
    if (operation === "detach")
      return Response.json({ kind: "ok", value: null });
    return Response.json(
      {
        kind: "ok",
        value: {
          protocol: 1,
          storeId: owner.storeId,
          epoch: owner.epoch,
          accessGeneration: 1,
          authority: "local",
          csrf: null,
          capabilities: { actions: false, manualChecks: false, history: true },
        },
      },
      { headers: { "x-cadence-attachment": id } },
    );
  });
  const [a, b] = projects;
  return {
    a,
    b,
    access,
    close,
    closed,
    gate,
    requests,
    connection: new NativeConnection(),
  };
}

it("forgets an attachment whose owner is no longer registered, without a detach request", async () => {
  const { connection, a, requests, closed } = owners();
  expect(connection.forgetSuperseded()).toBe(false);
  await connection.attach(a.root);
  expect(connection.forgetSuperseded()).toBe(true);
  expect(connection.client).toBeUndefined();
  expect(connection.session).toBeUndefined();
  expect(requests.map((request) => request.operation)).toEqual(["session"]);
  expect(closed()).toBe(1);
  // Nothing remains to detach, so a later attach is not blocked.
  await expect(connection.detach()).resolves.toBeUndefined();
});

it("joins simultaneous opens and drains a same-turn departure before reopening the same project", async () => {
  const { connection, a, requests, gate, closed } = owners();
  const entered = deferred(),
    release = deferred();
  gate.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  const first = connection.attach(a.root),
    second = connection.attach(a.root);
  const refresh = connection.refresh();
  const departure = connection.detach(),
    alsoLeaving = connection.detach();
  const next = connection.attach(a.root);
  await entered.promise;
  expect(requests).toHaveLength(1);
  expect(connection.forgetSuperseded()).toBe(false);
  release.resolve();
  const original = await first;
  expect(await second).toBe(original);
  expect((await refresh).epoch).toBe(a.epoch);
  await Promise.all([departure, alsoLeaving]);
  const reopened = await next;
  expect(reopened).not.toBe(original);
  expect(connection.client).toBe(reopened);
  expect(requests.map((request) => request.operation)).toEqual([
    "session",
    "detach",
    "session",
  ]);
  expect(requests[1].id).toBe(requests[0].id);
  expect(requests[2].id).not.toBe(requests[0].id);
  await connection.detach();
  expect(requests[3]).toEqual({ ...requests[2], operation: "detach" });
  expect(closed()).toBe(2);
});

it("does not contact the next cwd while the first owner's slot is still held", async () => {
  const { connection, a, b, access, requests, gate, close, closed } = owners();
  const detaching = deferred(),
    released = deferred();
  gate.mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
    detaching.resolve();
    return released.promise;
  });
  const first = connection.attach(a.root);
  const second = connection.attach(b.root);
  await detaching.promise;
  expect(requests[1]).toEqual({ ...requests[0], operation: "detach" });
  expect(access).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  released.resolve();
  expect(await second).not.toBe(await first);
  expect(connection.session?.epoch).toBe(b.epoch);
  expect(requests[2].id).not.toBe(requests[0].id);
  expect(closed()).toBe(1);
  await connection.detach();
});

it("releases a lost bootstrap on its original owner before opening a different cwd", async () => {
  const { connection, a, b, requests, gate, closed } = owners();
  gate.mockRejectedValueOnce(new Error("session response lost"));
  const first = connection.attach(a.root);
  const next = connection.attach(b.root);
  await expect(first).rejects.toThrow("unavailable");
  expect(await next).toBe(connection.client);
  expect(connection.session?.storeId).toBe(b.storeId);
  expect(requests).toEqual([
    { operation: "session", epoch: a.epoch, id: expect.any(String) },
    { operation: "detach", epoch: a.epoch, id: requests[0].id },
    { operation: "session", epoch: b.epoch, id: expect.any(String) },
  ]);
  expect(closed()).toBe(1);
  await connection.detach();
});

it("drains a refresh before changing owners and never refreshes a retiring slot", async () => {
  const { connection, a, b, requests, gate, closed } = owners();
  await connection.attach(a.root);
  const entered = deferred(),
    release = deferred();
  gate.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  const refresh = connection.refresh(),
    joined = connection.refresh();
  await entered.promise;
  const leaving = connection.detach();
  await expect(connection.refresh()).rejects.toThrow("unavailable");
  const next = connection.attach(b.root);
  expect(requests).toEqual([requests[0], requests[0]]);
  release.resolve();
  expect((await refresh).epoch).toBe(a.epoch);
  expect(await joined).toBe(await refresh);
  await leaving;
  expect(await next).toBe(connection.client);
  expect(connection.session?.epoch).toBe(b.epoch);
  expect(requests[2]).toEqual({ ...requests[0], operation: "detach" });
  expect(requests[3].epoch).toBe(b.epoch);
  await connection.detach();
  expect(connection.session).toBeUndefined();
  expect(closed()).toBe(2);
});

it("retains the original slot across a failed detach and never mistakes a new project's registry for its owner", async () => {
  const { connection, a, b, access, requests, gate, close } = owners();
  const original = await connection.attach(a.root);
  gate.mockRejectedValueOnce(new Error("detach lost"));
  const leaving = connection.detach();
  const next = connection.attach(b.root);
  await Promise.all([
    expect(leaving).rejects.toThrow("detach lost"),
    expect(next).rejects.toThrow("detach lost"),
  ]);
  expect(connection.client).toBe(original);
  expect(access).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  vi.spyOn(ServiceCoordination.prototype, "inspect").mockImplementation(
    function (this: ServiceCoordination) {
      return this.store.root === a.root
        ? { status: "unavailable", epoch: a.epoch }
        : { status: "absent" };
    },
  );
  expect(connection.forgetSuperseded()).toBe(false);
  await connection.attach(b.root);
  expect(requests[1]).toEqual({ ...requests[0], operation: "detach" });
  expect(requests[2]).toEqual(requests[1]);
  expect(requests[3].epoch).toBe(b.epoch);
  expect(connection.session?.epoch).toBe(b.epoch);
  await connection.detach();
});

it("retains the failed network close instead of replacing its dispatcher on re-entry", async () => {
  const { connection, a, b, close, access } = owners();
  await connection.attach(a.root);
  close.mockImplementationOnce(async () => {
    throw new Error("close failed");
  });
  await expect(connection.detach()).rejects.toThrow("close failed");
  expect(connection.forgetSuperseded()).toBe(false);
  await expect(connection.attach(b.root)).rejects.toThrow("close failed");
  expect(access).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});
it("names the explicit per-project stop command", () => {
  expect(projectStopCommand("/w")).toMatch(/ stop --workspace "\/w"$/);
});
