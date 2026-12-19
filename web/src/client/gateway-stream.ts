/** Gateway-level readonly WebSocket acceleration client (`/workbench/v1/events`).
 *
 * Pure dirty signaling (`pong` + `gateway-dirty`): never carries auth grants or
 * mutates activity `observedAt` clocks. Clients keep authoritative HTTP GET
 * reads with 30s fallback while connected and seamless fallback on disconnect. */
import { useEffect, useRef } from "react";
import { LIMITS } from "../../../src/worker-public.ts";
import { onPageVisible } from "./visibility";

const INITIAL_PROBE_DELAYS_MS = [5_000, 15_000, 30_000] as const;

export type GatewayTopic = "activity" | "project";

export interface GatewayDirtyEvent {
  readonly kind: "gateway-dirty";
  readonly epoch: string;
  readonly topics: readonly GatewayTopic[];
  readonly projectId?: string;
}

export interface GatewayStreamClient {
  readonly connected: boolean;
  watch(projectId: string | null): () => void;
  onDirty(listener: (event: GatewayDirtyEvent) => void): () => void;
  onStatusChange(listener: (connected: boolean) => void): () => void;
}

const GATEWAY_WS_PATH = "/workbench/v1/events";

function gatewayWsUrl(): string | null {
  if (typeof window === "undefined" || typeof WebSocket === "undefined")
    return null;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${GATEWAY_WS_PATH}`;
}

function parseGatewayMessage(
  raw: string,
): { kind: "pong"; epoch: string; watch?: boolean } | GatewayDirtyEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.epoch !== "string" || !record.epoch) return null;
  if (record.kind === "pong") {
    return {
      kind: "pong",
      epoch: record.epoch,
      ...(typeof record.watch === "boolean" ? { watch: record.watch } : {}),
    };
  }
  if (record.kind === "gateway-dirty" && Array.isArray(record.topics)) {
    const topics = record.topics.filter(
      (item): item is GatewayTopic => item === "activity" || item === "project",
    );
    if (!topics.length) return null;
    const projectId =
      typeof record.projectId === "string" && record.projectId
        ? record.projectId
        : undefined;
    return {
      kind: "gateway-dirty",
      epoch: record.epoch,
      topics,
      ...(projectId ? { projectId } : {}),
    };
  }
  return null;
}

/** One shared gateway WebSocket for the mounted Workbench. Survives project
 * switches and updates its watched `projectId` in-place via `{ kind: "watch" }`.
 * Returns a referentially stable handle so connection flaps never remount
 * downstream observation hooks. */
export function useGatewayStream(
  epoch: string | undefined,
  revoked: boolean,
  onStaleEpoch: () => void,
): GatewayStreamClient | undefined {
  const connectedRef = useRef(false);
  const dirtyListenersRef = useRef(
    new Set<(event: GatewayDirtyEvent) => void>(),
  );
  const statusListenersRef = useRef(new Set<(connected: boolean) => void>());
  const watchTargetRef = useRef<{ projectId: string | null }>({
    projectId: null,
  });
  const sendWatchRef = useRef<(projectId: string | null) => void>(() => {});
  const onStaleRef = useRef(onStaleEpoch);
  onStaleRef.current = onStaleEpoch;
  const clientRef = useRef<GatewayStreamClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = {
      get connected() {
        return connectedRef.current;
      },
      watch: (projectId: string | null) => {
        const token = { projectId };
        watchTargetRef.current = token;
        sendWatchRef.current(projectId);
        return () => {
          if (watchTargetRef.current === token) {
            watchTargetRef.current = { projectId: null };
            sendWatchRef.current(null);
          }
        };
      },
      onDirty: (listener: (event: GatewayDirtyEvent) => void) => {
        dirtyListenersRef.current.add(listener);
        return () => {
          dirtyListenersRef.current.delete(listener);
        };
      },
      onStatusChange: (listener: (connected: boolean) => void) => {
        statusListenersRef.current.add(listener);
        return () => {
          statusListenersRef.current.delete(listener);
        };
      },
    };
  }

  useEffect(() => {
    const publishConnected = (next: boolean) => {
      if (connectedRef.current === next) return;
      connectedRef.current = next;
      for (const listener of statusListenersRef.current) {
        try {
          listener(next);
        } catch {
          /* View callback is not execution authority. */
        }
      }
    };
    publishConnected(false);
    if (!epoch || revoked) return;
    const url = gatewayWsUrl();
    if (!url) return;

    let disposed = false;
    let socket: WebSocket | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoff = 2000;
    let everConfirmed = false;
    let initialProbesFailed = 0;
    let unsupported = false;
    let probePaused = false;
    let lastReply = 0;

    const sendWatch = (projectId: string | null) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ kind: "watch", projectId }));
        } catch {
          /* Ignore transient socket write failures. */
        }
      }
    };
    sendWatchRef.current = sendWatch;

    const stopSocket = () => {
      clearInterval(pingTimer);
      pingTimer = undefined;
      if (socket) {
        const current = socket;
        socket = undefined;
        try {
          current.close();
        } catch {
          /* Already closed. */
        }
      }
    };

    const connect = () => {
      if (disposed || unsupported || socket) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      let sawPong = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        unsupported = true;
        return;
      }
      socket = ws;
      lastReply = Date.now();
      ws.addEventListener("open", () => {
        if (disposed || socket !== ws) return;
        lastReply = Date.now();
        sendWatch(watchTargetRef.current.projectId);
        clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (disposed || socket !== ws) return;
          if (Date.now() - lastReply >= LIMITS.staleMs) {
            publishConnected(false);
            stopSocket();
            scheduleReconnect();
            return;
          }
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ kind: "ping" }));
            } catch {
              /* Close handler drives recovery. */
            }
          }
        }, LIMITS.heartbeatMs);
      });
      ws.addEventListener("message", (event) => {
        if (disposed || socket !== ws || typeof event.data !== "string") return;
        const message = parseGatewayMessage(event.data);
        if (!message) return;
        if (message.epoch !== epoch) {
          publishConnected(false);
          stopSocket();
          onStaleRef.current();
          return;
        }
        lastReply = Date.now();
        if (message.kind === "pong") {
          sawPong = true;
          everConfirmed = true;
          initialProbesFailed = 0;
          probePaused = false;
          backoff = 2000;
          publishConnected(true);
          return;
        }
        for (const listener of dirtyListenersRef.current) {
          try {
            listener(message);
          } catch {
            /* View callback is not execution authority. */
          }
        }
      });
      const onClosed = () => {
        if (socket !== ws) return;
        stopSocket();
        if (disposed) return;
        publishConnected(false);
        if (!sawPong && !everConfirmed) {
          // Transient outage / restart / proxy 502 on initial handshake: probe
          // a bounded number of times with slow backoff, then rest until the
          // tab becomes visible again so older gateways are never hammered.
          const delay = INITIAL_PROBE_DELAYS_MS[initialProbesFailed];
          initialProbesFailed++;
          if (delay !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = setTimeout(connect, delay);
          } else {
            probePaused = true;
          }
          return;
        }
        scheduleReconnect();
      };
      ws.addEventListener("close", onClosed);
      ws.addEventListener("error", () => {
        if (socket === ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.close();
          } catch {
            /* Ignore close error. */
          }
        }
      });
    };

    const scheduleReconnect = () => {
      if (disposed || unsupported) return;
      clearTimeout(retryTimer);
      const delay = backoff;
      backoff = Math.min(backoff * 2, 10_000);
      retryTimer = setTimeout(connect, delay);
    };

    const stopVisible = onPageVisible(() => {
      if (disposed || unsupported || socket || !probePaused) return;
      probePaused = false;
      initialProbesFailed = INITIAL_PROBE_DELAYS_MS.length;
      connect();
    });

    connect();
    return () => {
      disposed = true;
      stopVisible();
      sendWatchRef.current = () => {};
      clearTimeout(retryTimer);
      stopSocket();
      publishConnected(false);
    };
  }, [epoch, revoked]);

  return epoch && !revoked ? clientRef.current : undefined;
}
