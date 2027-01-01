/** Shared HTTP handler for `/workbench/v1/files/*`, mounted identically on
 * both the multi-project gateway and standalone owner servers.
 *
 * Uses strictly asynchronous I/O, FD-pinned streaming, abortable per-lane
 * concurrency gates, and end-to-end cancellation propagation. */
import { randomUUID } from "node:crypto";
import { constants, type WriteStream } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ContractError, parseWireJson } from "../service-contract.ts";
import { fixedHeaders } from "./http.ts";
import {
  copyUserEntry,
  createUserEntry,
  deleteUserEntry,
  listUserFiles,
  MAX_UPLOAD_BYTES,
  type OpenedRawFile,
  openRawFile,
  prepareUploadTarget,
  publishUploadFile,
  readUserFile,
  removeTempUploadFile,
  renameUserEntry,
  searchUserFiles,
  type UserFileAccessPolicy,
  UserFileError,
  writeUserFile,
} from "./user-files.ts";

/** Build the default browser file-manager access policy protecting Cadence's
 * active private state trees and Pi/Cadence credential files. */
export function cadenceFilePolicy(options: {
  stateHome: string;
  agentDir: string;
  serverConfig?: string;
  tokenFile?: string;
}): UserFileAccessPolicy {
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const blockedRoots = [
    join(options.stateHome, "cadence-assistant-v1"),
    join(options.stateHome, "service-registry-v1"),
    join(options.stateHome, "cadence-worktrees-v1"),
    join(options.stateHome, "cadence-workbench-v1"),
    join(options.agentDir, "cadence"),
  ];
  const blockedFiles = [
    join(options.agentDir, "auth.json"),
    join(options.agentDir, "cadence", ".env"),
    join(xdgConfig, "cadence", ".env"),
    join(xdgConfig, "cadence", "env"),
    join(xdgConfig, "cadence", "server.json"),
    "/etc/cadence/.env",
    "/etc/cadence/server.json",
    ...(options.serverConfig
      ? [options.serverConfig, join(dirname(options.serverConfig), ".env")]
      : []),
    ...(options.tokenFile ? [options.tokenFile] : []),
  ];
  return { blockedRoots, blockedFiles };
}

export const USER_FILES_PREFIX = "/workbench/v1/files/";
const MAX_JSON_BODY_BYTES = 3 * 1024 * 1024;
const MAX_CONTROL_JSON_BYTES = 64 * 1024;

export type UserFilesLane = "io" | "search" | "tree";

export interface UserFilesLaneLimits {
  maxActive: number;
  maxQueue: number;
}

export interface UserFilesLimiterConfig {
  io?: Partial<UserFilesLaneLimits>;
  search?: Partial<UserFilesLaneLimits>;
  tree?: Partial<UserFilesLaneLimits>;
}

const DEFAULT_LANE_LIMITS: Readonly<
  Record<UserFilesLane, UserFilesLaneLimits>
> = {
  io: { maxActive: 24, maxQueue: 32 },
  search: { maxActive: 4, maxQueue: 8 },
  tree: { maxActive: 2, maxQueue: 8 },
};

interface LaneState {
  active: number;
  readonly maxActive: number;
  readonly maxQueue: number;
  readonly waiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup: () => void;
  }>;
}

/** Per-server admission gate bounding concurrent file-manager I/O by workload
 * lane (`io`, `search`, `tree`) so bursts cannot starve the libuv threadpool.
 * Waiting callers leave the queue immediately if their `AbortSignal` fires. */
export class UserFilesLimiter {
  private readonly lanes: Record<UserFilesLane, LaneState>;

  constructor(config?: UserFilesLimiterConfig) {
    const makeLane = (lane: UserFilesLane): LaneState => ({
      active: 0,
      maxActive: Math.max(
        1,
        config?.[lane]?.maxActive ?? DEFAULT_LANE_LIMITS[lane].maxActive,
      ),
      maxQueue: Math.max(
        0,
        config?.[lane]?.maxQueue ?? DEFAULT_LANE_LIMITS[lane].maxQueue,
      ),
      waiters: [],
    });
    this.lanes = {
      io: makeLane("io"),
      search: makeLane("search"),
      tree: makeLane("tree"),
    };
  }

  async run<T>(
    lane: UserFilesLane,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new UserFileError("aborted", "Operation aborted", 499);
    }
    const state = this.lanes[lane];
    if (state.active < state.maxActive) {
      state.active++;
    } else {
      if (state.waiters.length >= state.maxQueue) {
        throw new UserFileError(
          "capacity",
          "Too many concurrent file operations",
          503,
        );
      }
      await new Promise<void>((resolveWait, rejectWait) => {
        const entry = {
          resolve: resolveWait,
          reject: rejectWait,
          cleanup: () => {
            signal?.removeEventListener("abort", onAbort);
          },
        };
        const onAbort = () => {
          const idx = state.waiters.indexOf(entry);
          if (idx >= 0) state.waiters.splice(idx, 1);
          entry.cleanup();
          rejectWait(new UserFileError("aborted", "Operation aborted", 499));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        state.waiters.push(entry);
      });
    }

    try {
      return await task();
    } finally {
      const next = state.waiters.shift();
      if (next) {
        next.cleanup();
        next.resolve();
      } else {
        state.active--;
      }
    }
  }
}

const defaultLimiter = new UserFilesLimiter();

function combineSignals(
  a?: AbortSignal,
  b?: AbortSignal,
): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
}

function jsonReply(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  if (res.destroyed || res.writableEnded) return;
  fixedHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function readJsonBody(
  req: IncomingMessage,
  limit: number,
  resetIdle?: () => void,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (err?: unknown, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (err) rejectBody(err);
      else resolveBody(value ?? {});
    };
    const onAbort = () =>
      done(new UserFileError("aborted", "Request aborted", 499));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      resetIdle?.();
      if (total > limit) {
        req.pause();
        done(new UserFileError("oversize", "Request body too large", 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = parseWireJson(raw, limit);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          throw new UserFileError("invalid", "Expected JSON object");
        done(undefined, parsed as Record<string, unknown>);
      } catch (err) {
        done(
          err instanceof UserFileError
            ? err
            : new UserFileError("invalid", "Invalid JSON body"),
        );
      }
    });
    req.on("close", () => {
      if (!req.complete)
        done(new UserFileError("aborted", "Request interrupted", 499));
    });
    req.on("error", (err) => done(new UserFileError("io", err.message, 500)));
  });
}

function strField(
  body: Record<string, unknown>,
  key: string,
  optional = false,
): string {
  const v = body[key];
  if (v === undefined && optional) return "";
  if (typeof v !== "string")
    throw new UserFileError("invalid", `Missing or invalid field: ${key}`);
  return v;
}

async function streamRawFile(
  res: ServerResponse,
  file: OpenedRawFile,
  download: boolean,
  resetIdle?: () => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || res.destroyed || res.writableEnded) {
    await file.handle.close().catch(() => {});
    return;
  }

  fixedHeaders(res);
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  res.statusCode = 200;
  res.setHeader("Content-Type", file.mimeType);
  res.setHeader("Content-Length", String(file.size));
  if (download) {
    const fallback = file.name
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
  }

  if (file.size === 0) {
    await file.handle.close().catch(() => {});
    res.end();
    return;
  }

  let stream: ReturnType<FileHandle["createReadStream"]>;
  try {
    stream = file.handle.createReadStream({
      start: 0,
      end: file.size - 1,
      autoClose: true,
    });
  } catch (err) {
    await file.handle.close().catch(() => {});
    res.destroy();
    throw new UserFileError(
      "io",
      (err as Error).message || "Failed to stream file",
      500,
    );
  }

  await new Promise<void>((resolveStream) => {
    let settled = false;
    const settleAfterClose = () => {
      if (stream.closed) {
        resolveStream();
      } else {
        stream.once("close", () => resolveStream());
        if (!stream.destroyed) stream.destroy();
      }
    };
    const finish = (destroyRes = false) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      res.off("finish", onResFinish);
      res.off("close", onResClose);
      if (destroyRes && !res.destroyed) res.destroy();
      settleAfterClose();
    };
    const onAbort = () => finish(!res.writableEnded);
    const onResFinish = () => finish(false);
    const onResClose = () => finish(false);

    signal?.addEventListener("abort", onAbort, { once: true });
    res.once("finish", onResFinish);
    res.once("close", onResClose);
    stream.on("data", () => resetIdle?.());
    stream.on("error", () => finish(true));
    stream.pipe(res);
  });
}

interface UploadRequestGuard {
  check(): void;
  detach(): void;
}

/** Captures early client disconnect or stream error while async target
 * preparation and `open()` run before `req.pipe(writer)` attaches. */
function guardUploadRequest(req: IncomingMessage): UploadRequestGuard {
  let reqError: Error | undefined;
  let interrupted = false;
  const onError = (err: Error) => {
    reqError = err;
  };
  const onClose = () => {
    if (!req.complete) interrupted = true;
  };
  req.on("error", onError);
  req.on("close", onClose);
  return {
    check() {
      if (reqError) {
        throw new UserFileError("io", reqError.message || "Upload failed", 500);
      }
      if (interrupted || (req.destroyed && !req.complete)) {
        throw new UserFileError("aborted", "Upload interrupted", 499);
      }
    },
    detach() {
      req.off("error", onError);
      req.off("close", onClose);
    },
  };
}

function assertUploadContentLength(req: IncomingMessage): void {
  const contentLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
    throw new UserFileError(
      "oversize",
      `File exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB upload limit`,
      413,
    );
  }
}

async function streamUploadFile(
  req: IncomingMessage,
  destAbs: string,
  guard: UploadRequestGuard,
  resetIdle?: () => void,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<number> {
  assertUploadContentLength(req);
  if (signal?.aborted) {
    throw new UserFileError("aborted", "Upload aborted", 499);
  }
  guard.check();

  const tempAbs = join(dirname(destAbs), `.cadence-upload-${randomUUID()}.tmp`);
  let handle: FileHandle;
  try {
    handle = await open(
      tempAbs,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o666,
    );
  } catch (err) {
    throw new UserFileError(
      "io",
      (err as Error).message || "Upload open failed",
      500,
    );
  }

  try {
    if (signal?.aborted) {
      throw new UserFileError("aborted", "Upload aborted", 499);
    }
    guard.check();
  } catch (err) {
    await handle.close().catch(() => {});
    await removeTempUploadFile(tempAbs);
    throw err;
  }

  let writer: WriteStream;
  try {
    writer = handle.createWriteStream({ autoClose: true });
  } catch (err) {
    await handle.close().catch(() => {});
    await removeTempUploadFile(tempAbs);
    throw new UserFileError(
      "io",
      (err as Error).message || "Upload stream failed",
      500,
    );
  }

  guard.detach();

  return new Promise<number>((resolveUpload, rejectUpload) => {
    let total = 0;
    let settled = false;
    let failed = false;

    const cleanupPartial = (err: unknown) => {
      void removeTempUploadFile(tempAbs).finally(() => rejectUpload(err));
    };

    const publish = () => {
      if (signal?.aborted) {
        cleanupPartial(new UserFileError("aborted", "Upload aborted", 499));
        return;
      }
      try {
        assertCurrent?.();
      } catch (err) {
        cleanupPartial(err);
        return;
      }
      void publishUploadFile(tempAbs, destAbs, signal)
        .then(() => resolveUpload(total))
        .catch((err) => cleanupPartial(err));
    };

    const done = (err?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (err) {
        failed = true;
        req.unpipe(writer);
        if (writer.closed) {
          cleanupPartial(err);
        } else {
          writer.once("close", () => cleanupPartial(err));
          writer.destroy();
        }
      } else if (writer.closed) {
        publish();
      } else {
        writer.once("close", publish);
      }
    };

    const onAbort = () =>
      done(new UserFileError("aborted", "Upload aborted", 499));
    signal?.addEventListener("abort", onAbort, { once: true });

    writer.on("error", (err) => {
      if (failed) return;
      done(new UserFileError("io", err.message || "Upload write failed", 500));
    });
    writer.on("finish", () => done());

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      resetIdle?.();
      if (total > MAX_UPLOAD_BYTES) {
        req.pause();
        done(
          new UserFileError(
            "oversize",
            `File exceeds ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB upload limit`,
            413,
          ),
        );
      }
    });
    req.on("close", () => {
      if (!req.complete)
        done(new UserFileError("aborted", "Upload interrupted", 499));
    });
    req.on("error", (err) =>
      done(new UserFileError("io", err.message || "Upload failed", 500)),
    );
    req.pipe(writer);
  });
}

export interface UserFilesHttpContext {
  csrf: string;
  assertCurrent(): void;
  resetIdle?: () => void;
  /** Per-request abort signal (client disconnect, revocation, idle timeout). */
  signal?: AbortSignal;
  /** Server-wide shutdown signal; cancels long tree mutations on service stop. */
  shutdownSignal?: AbortSignal;
  /** Per-server concurrency limiter; falls back to a process default if omitted. */
  limiter?: UserFilesLimiter;
  /** Optional policy blocking access to Cadence private state and credentials. */
  policy?: UserFileAccessPolicy;
}

/** Handles `/workbench/v1/files/<action>` after authentication has succeeded.
 * Returns true if the URL matched `/workbench/v1/files/*`. */
export async function handleUserFilesHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UserFilesHttpContext,
): Promise<boolean> {
  if (!url.pathname.startsWith(USER_FILES_PREFIX)) return false;
  const action = url.pathname.slice(USER_FILES_PREFIX.length);
  const method = req.method ?? "";
  const limiter = ctx.limiter ?? defaultLimiter;
  const requestSignal = combineSignals(ctx.signal, ctx.shutdownSignal);
  const op = {
    signal: requestSignal,
    onProgress: ctx.resetIdle,
    policy: ctx.policy,
  };

  try {
    if (action === "meta" && method === "GET") {
      ctx.assertCurrent();
      jsonReply(res, 200, {
        kind: "ok",
        value: {
          csrf: ctx.csrf,
          home: homedir(),
          platform: process.platform,
        },
      });
      return true;
    }
    if (action === "list" && method === "GET") {
      const cwd = url.searchParams.get("cwd") ?? "";
      const path = url.searchParams.get("path") ?? "";
      const listing = await limiter.run("io", requestSignal, () =>
        listUserFiles(cwd, path, op),
      );
      ctx.assertCurrent();
      jsonReply(res, 200, { kind: "ok", value: listing });
      return true;
    }
    if (action === "search" && method === "GET") {
      const cwd = url.searchParams.get("cwd") ?? "";
      const q = url.searchParams.get("q") ?? "";
      const scope = url.searchParams.get("scope") ?? "";
      const hidden = url.searchParams.get("hidden") === "1";
      const mode =
        url.searchParams.get("mode") === "fuzzy" ? "fuzzy" : "substring";
      const result = await limiter.run("search", requestSignal, () =>
        searchUserFiles(cwd, q, scope, hidden, { ...op, mode }),
      );
      ctx.assertCurrent();
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "read" && method === "GET") {
      const cwd = url.searchParams.get("cwd") ?? "";
      const path = url.searchParams.get("path") ?? "";
      const result = await limiter.run("io", requestSignal, () =>
        readUserFile(cwd, path, op),
      );
      ctx.assertCurrent();
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "raw" && method === "GET") {
      const cwd = url.searchParams.get("cwd") ?? "";
      const path = url.searchParams.get("path") ?? "";
      const download = url.searchParams.get("download") === "1";
      await limiter.run("io", requestSignal, async () => {
        const file = await openRawFile(cwd, path, op);
        try {
          ctx.assertCurrent();
        } catch (error) {
          await file.handle.close().catch(() => {});
          throw error;
        }
        await streamRawFile(res, file, download, ctx.resetIdle, requestSignal);
      });
      return true;
    }
    if (action === "write" && method === "POST") {
      const body = await readJsonBody(
        req,
        MAX_JSON_BODY_BYTES,
        ctx.resetIdle,
        requestSignal,
      );
      ctx.assertCurrent();
      const cwd = strField(body, "cwd", true);
      const path = strField(body, "path");
      const text = strField(body, "text");
      const result = await limiter.run("io", requestSignal, () =>
        writeUserFile(cwd, path, text, op),
      );
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "create" && method === "POST") {
      const body = await readJsonBody(
        req,
        MAX_CONTROL_JSON_BYTES,
        ctx.resetIdle,
        requestSignal,
      );
      ctx.assertCurrent();
      const kind = strField(body, "kind");
      if (kind !== "file" && kind !== "dir")
        throw new UserFileError("invalid", "Invalid kind");
      const cwd = strField(body, "cwd", true);
      const dir = strField(body, "dir", true);
      const name = strField(body, "name");
      const result = await limiter.run("io", requestSignal, () =>
        createUserEntry(cwd, dir, name, kind, op),
      );
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "rename" && method === "POST") {
      const body = await readJsonBody(
        req,
        MAX_CONTROL_JSON_BYTES,
        ctx.resetIdle,
        requestSignal,
      );
      ctx.assertCurrent();
      const cwd = strField(body, "cwd", true);
      const path = strField(body, "path");
      const newName = strField(body, "newName");
      const result = await limiter.run("io", requestSignal, () =>
        renameUserEntry(cwd, path, newName, op),
      );
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "copy" && method === "POST") {
      const body = await readJsonBody(
        req,
        MAX_CONTROL_JSON_BYTES,
        ctx.resetIdle,
        requestSignal,
      );
      ctx.assertCurrent();
      const move = body.move === true;
      const cwd = strField(body, "cwd", true);
      const src = strField(body, "src");
      const destDir = strField(body, "destDir", true);
      const result = await limiter.run("tree", requestSignal, () =>
        copyUserEntry(cwd, src, destDir, move, {
          signal: requestSignal,
          cleanupSignal: ctx.shutdownSignal,
          onProgress: ctx.resetIdle,
          policy: ctx.policy,
        }),
      );
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "delete" && method === "POST") {
      const body = await readJsonBody(
        req,
        MAX_CONTROL_JSON_BYTES,
        ctx.resetIdle,
        requestSignal,
      );
      ctx.assertCurrent();
      const cwd = strField(body, "cwd", true);
      const path = strField(body, "path");
      const result = await limiter.run("tree", requestSignal, () => {
        ctx.assertCurrent();
        // Once admitted, recursive deletion only unwinds on server shutdown so
        // closing a browser tab mid-delete does not leave half-deleted trees.
        return deleteUserEntry(cwd, path, {
          signal: ctx.shutdownSignal,
          onProgress: ctx.resetIdle,
          policy: ctx.policy,
        });
      });
      jsonReply(res, 200, { kind: "ok", value: result });
      return true;
    }
    if (action === "upload" && method === "POST") {
      assertUploadContentLength(req);
      const guard = guardUploadRequest(req);
      const cwd = url.searchParams.get("cwd") ?? "";
      const dir = url.searchParams.get("dir") ?? "";
      const name = url.searchParams.get("name") ?? "";
      try {
        const uploaded = await limiter.run("io", requestSignal, async () => {
          guard.check();
          const target = await prepareUploadTarget(cwd, dir, name, op);
          ctx.assertCurrent();
          const size = await streamUploadFile(
            req,
            target.destAbs,
            guard,
            ctx.resetIdle,
            requestSignal,
            ctx.assertCurrent,
          );
          return {
            path: target.wirePath,
            absPath: target.destAbs,
            name: target.name,
            size,
          };
        });
        jsonReply(res, 200, { kind: "ok", value: uploaded });
      } finally {
        guard.detach();
      }
      return true;
    }
    jsonReply(res, 404, {
      kind: "error",
      error: { code: "invalid", message: "Unknown file operation" },
    });
    return true;
  } catch (error) {
    if (error instanceof ContractError) throw error;
    if (res.headersSent) {
      res.destroy();
      return true;
    }
    if (error instanceof UserFileError) {
      jsonReply(res, error.status, {
        kind: "error",
        error: { code: error.code, message: error.message },
      });
      return true;
    }
    jsonReply(res, 500, {
      kind: "error",
      error: {
        code: "io",
        message:
          error instanceof Error ? error.message : "File operation failed",
      },
    });
    return true;
  }
}
