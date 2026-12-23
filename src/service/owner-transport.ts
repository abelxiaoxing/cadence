/** SDK-free local management transport. Only an authenticated, exact-epoch
 * acceptance can start a Stop join; polling never issues another request.
 * Conservative protocol classification ensures bare HTTP 503, disconnects,
 * timeouts or malformed replies are never downgraded to a confirmed refusal. */
import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import {
  ContractError,
  decodeId,
  decodePublicError,
  LIMITS,
  parseWireJson,
} from "../service-contract.ts";
import type { OwnerDiagnosis } from "./autostart.ts";
import { closed } from "./contracts/core.ts";
import type { RegistryLockDiagnostic } from "./coordination.ts";

/** Precise Stop transport classification separating definite pre-acceptance
 * refusal from uncertain delivery and accepted-but-still-closing shutdowns. */
export type StopTransportResult =
  | { status: "stopped"; epoch: string }
  | { status: "stale"; epoch?: string }
  | { status: "quarantined"; epoch: string }
  /** Protocol-verified refusal with `effect: "none"` or pre-connect ECONNREFUSED. */
  | { status: "stop-refused"; epoch?: string }
  /** Request may have been sent; disconnect, timeout, bare HTTP 503, malformed
   * or `effect: "uncertain"` reply could not prove acceptance or non-acceptance. */
  | { status: "stop-ack-lost"; epoch?: string }
  /** Authenticated HTTP 200 `{ status: "accepted", epoch }` received, but the
   * owner had not finished releasing its registration within `LIMITS.stopWaitMs`. */
  | { status: "stop-accepted-pending"; epoch: string }
  /** Gateway accepted Stop and closed itself, leaving associated projects unsettled. */
  | {
      status: "gateway-stopped-partial";
      epoch: string;
      gateway: "stopped";
      diagnosis: OwnerDiagnosis;
    };

export interface ControlTarget {
  localAccess(): { endpoint: string; epoch: string; capability: string };
  inspect(): {
    status: string;
    epoch?: string | null;
    diagnosis?: OwnerDiagnosis;
  };
  registryLockDiagnostic?(): RegistryLockDiagnostic | undefined;
}

type LocalHttpReply =
  | { kind: "response"; statusCode: number; body: string }
  | { kind: "connect-refused" }
  | { kind: "transport-error" };

/** Bounded local-admin HTTP request shared by `nativeCall` and `postStopRequest`.
 * Tracks pre-connect socket state so only pre-connect `ECONNREFUSED` is reported
 * as `connect-refused`; all post-connect disconnects, timeouts or oversized/non-UTF8
 * replies report `transport-error`. */
function httpLocalRequest(opts: {
  url: URL;
  method: "GET" | "POST";
  capability: string;
  body?: string;
  maximum: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<LocalHttpReply> {
  if (opts.signal?.aborted) return Promise.resolve({ kind: "transport-error" });
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeAbort = () => {};
    const finish = (reply: LocalHttpReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeAbort();
      resolve(reply);
    };
    const req = request(
      opts.url,
      {
        method: opts.method,
        agent: false,
        headers: {
          "X-Cadence-Local": opts.capability,
          Connection: "close",
          ...(opts.body !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(opts.body),
              }
            : {}),
        },
      },
      (res) => {
        req.off("close", onClose);
        res.once("close", onClose);
        let bytes = 0;
        const chunks: Buffer[] = [];
        res.on("error", () => finish({ kind: "transport-error" }));
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > opts.maximum) {
            res.destroy();
            finish({ kind: "transport-error" });
          } else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const text = new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(chunks),
            );
            finish({
              kind: "response",
              statusCode: res.statusCode ?? 0,
              body: text,
            });
          } catch {
            finish({ kind: "transport-error" });
          }
        });
      },
    );
    req.on("socket", (socket) => {
      socket.once("connect", () => {
        connected = true;
      });
    });
    const onClose = () => finish({ kind: "transport-error" });
    const cancel = () => {
      finish({ kind: "transport-error" });
      req.destroy();
    };
    timer = setTimeout(cancel, opts.timeoutMs);
    opts.signal?.addEventListener("abort", cancel, { once: true });
    removeAbort = () => opts.signal?.removeEventListener("abort", cancel);
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (!connected && err.code === "ECONNREFUSED") {
        finish({ kind: "connect-refused" });
        return;
      }
      finish({ kind: "transport-error" });
    });
    req.on("close", onClose);
    if (opts.signal?.aborted) cancel();
    else req.end(opts.body);
  });
}

export async function nativeCall(
  c: ControlTarget,
  operation: string,
  reveal = false,
  controlBody?: { attachments: string[] } | { confirmedWork: string },
  signal?: AbortSignal,
  expectedEpoch?: string,
): Promise<unknown> {
  if (signal?.aborted) throw new ContractError("unavailable");
  const access = c.localAccess();
  if (expectedEpoch !== undefined && access.epoch !== expectedEpoch)
    throw new ContractError("stale");
  const write = !["status", "activity"].includes(operation);
  const maximum = operation === "activity" ? 256 * 1024 : 16384;
  const reply = await httpLocalRequest({
    url: new URL(`${access.endpoint}/local/v1/admin/${operation}`),
    method: write ? "POST" : "GET",
    capability: access.capability,
    body: write
      ? JSON.stringify(controlBody ?? (reveal ? { reveal: true } : {}))
      : undefined,
    maximum,
    timeoutMs: 2000,
    signal,
  });
  if (reply.kind !== "response" || reply.statusCode !== 200)
    throw new ContractError("unavailable");
  try {
    const envelope = closed(parseWireJson(reply.body, maximum), [
      "kind",
      "value",
    ]);
    if (envelope.kind !== "ok") throw new ContractError("unavailable");
    if (["status", "stop", "activity"].includes(operation)) {
      if (
        !envelope.value ||
        typeof envelope.value !== "object" ||
        !("epoch" in envelope.value) ||
        envelope.value.epoch !== access.epoch
      )
        throw new ContractError("unavailable");
    }
    return envelope.value;
  } catch (error) {
    throw error instanceof ContractError
      ? error
      : new ContractError("unavailable");
  }
}

type StopPostWire =
  | { kind: "accepted"; epoch: string }
  | { kind: "stale"; epoch?: string }
  | { kind: "refused"; epoch: string }
  | { kind: "unknown"; epoch?: string };

/** Low-level Stop POST that distinguishes protocol-verified `effect: "none"`
 * refusals and pre-connect ECONNREFUSED from bare non-200 replies, disconnects,
 * timeouts or malformed payloads (all conservatively classified as `unknown`). */
async function postStopRequest(
  c: ControlTarget,
  confirmedWork?: string,
  expectedEpoch?: string,
  requestTimeoutMs = 2000,
): Promise<StopPostWire> {
  let access: ReturnType<ControlTarget["localAccess"]>;
  try {
    access = c.localAccess();
  } catch {
    return { kind: "unknown", epoch: expectedEpoch };
  }
  if (expectedEpoch !== undefined && access.epoch !== expectedEpoch)
    return { kind: "stale", epoch: expectedEpoch };
  const maximum = 16384;
  const reply = await httpLocalRequest({
    url: new URL(`${access.endpoint}/local/v1/admin/stop`),
    method: "POST",
    capability: access.capability,
    body: JSON.stringify(confirmedWork ? { confirmedWork } : {}),
    maximum,
    timeoutMs: requestTimeoutMs,
  });
  if (reply.kind === "connect-refused")
    return { kind: "refused", epoch: access.epoch };
  if (reply.kind !== "response")
    return { kind: "unknown", epoch: access.epoch };
  let raw: unknown;
  try {
    raw = parseWireJson(reply.body, maximum);
  } catch {
    // Bare HTTP 503 / empty / truncated / invalid JSON is NEVER a proven refusal.
    return { kind: "unknown", epoch: access.epoch };
  }
  if (reply.statusCode === 200) {
    try {
      const envelope = closed(raw, ["kind", "value"]);
      if (envelope.kind !== "ok")
        return { kind: "unknown", epoch: access.epoch };
      const value = closed(envelope.value, ["status", "epoch"]);
      if (value.status !== "accepted")
        return { kind: "unknown", epoch: access.epoch };
      const epoch = decodeId(value.epoch);
      if (
        epoch !== access.epoch ||
        (expectedEpoch !== undefined && epoch !== expectedEpoch)
      ) {
        // HTTP 200 with mismatched epoch is an untrustworthy/wrong-epoch
        // reply (never proof of a successor or acceptance).
        return { kind: "unknown", epoch: expectedEpoch ?? access.epoch };
      }
      return { kind: "accepted", epoch };
    } catch {
      return { kind: "unknown", epoch: access.epoch };
    }
  }
  // Non-200: ONLY a valid Cadence protocol error explicitly asserting
  // `effect: "none"` proves the request was refused before acceptance.
  try {
    const envelope = closed(raw, ["kind", "error"]);
    if (
      envelope.kind === "error" &&
      decodePublicError(envelope.error).effect === "none"
    )
      return { kind: "refused", epoch: access.epoch };
  } catch {
    /* fall through to conservative unknown */
  }
  return { kind: "unknown", epoch: access.epoch };
}

export async function serviceStatus(c: ControlTarget): Promise<unknown> {
  const registryLock = c.registryLockDiagnostic?.();
  if (registryLock)
    return {
      status: "unavailable",
      ...registryLock,
    };
  const observed = c.inspect();
  if (observed.status === "absent" || observed.status === "stopped")
    return observed;
  try {
    return await nativeCall(c, "status");
  } catch {
    return {
      status: observed.status === "quarantined" ? "quarantined" : "unavailable",
    };
  }
}

export async function stopService(
  c: ControlTarget,
  confirmedWork?: string,
  expectedEpoch?: string,
  timeouts?: { waitMs?: number; requestTimeoutMs?: number },
): Promise<StopTransportResult> {
  // A disconnected/missing ack or bare non-200 is never a successful stop or a
  // proven refusal, even if a later file looks stopped. Only an authenticated
  // exact-epoch accepted request is joined.
  const posted = await postStopRequest(
    c,
    confirmedWork,
    expectedEpoch,
    timeouts?.requestTimeoutMs,
  );
  if (posted.kind === "stale") return { status: "stale", epoch: posted.epoch };
  if (posted.kind === "refused")
    return { status: "stop-refused", epoch: posted.epoch };
  if (posted.kind === "unknown")
    return { status: "stop-ack-lost", epoch: posted.epoch };

  const epoch = posted.epoch;
  const deadline = performance.now() + (timeouts?.waitMs ?? LIMITS.stopWaitMs);
  while (performance.now() < deadline) {
    let observed: ReturnType<ControlTarget["inspect"]>;
    try {
      observed = c.inspect();
    } catch {
      observed = { status: "unavailable" };
    }
    if (
      "epoch" in observed &&
      observed.epoch === epoch &&
      observed.status === "stopped"
    )
      return observed.diagnosis
        ? {
            status: "gateway-stopped-partial",
            epoch,
            gateway: "stopped",
            diagnosis: observed.diagnosis,
          }
        : { status: "stopped", epoch };
    if (observed.status === "quarantined")
      return { status: "quarantined", epoch };
    if (
      "epoch" in observed &&
      observed.epoch !== null &&
      observed.epoch !== epoch
    )
      return { status: "stop-accepted-pending", epoch };
    await pause(25);
  }
  return { status: "stop-accepted-pending", epoch };
}

/** Answers on the owner's authenticated status route, retried briefly so a
 * busy owner is not mistaken for a stuck one. */
export async function ownerResponsive(
  c: ControlTarget,
  retryMs = 500,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await nativeCall(c, "status");
      return true;
    } catch {
      if (attempt < 2) await pause(retryMs);
    }
  }
  return false;
}
