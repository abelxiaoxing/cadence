/** Fixed-revision, readonly Git evidence. Suspended pipes retain real stream
 * positions under backpressure, never replay prefixes or spill source copies. */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { gitArguments, gitEnvironment } from "./git-environment.ts";

// Only fixed-revision evidence retains a cursor protocol. Inactive fields have
// a legal wire value even if a provider requires every declared property.
const optional = (schema: TSchema): TSchema => {
  const shape = schema as { type?: unknown; enum?: unknown[] };
  return Type.Optional({
    ...schema,
    type: [shape.type, "null"],
    ...(Array.isArray(shape.enum) ? { enum: [...shape.enum, null] } : {}),
  } as unknown as TSchema);
};

const parameters = Type.Object(
  {
    mode: optional(
      Type.String({ enum: ["paths", "diff", "base", "candidate"] }),
    ),
    scope: optional(Type.String({ enum: ["full", "delta", "frontier"] })),
    path: optional(Type.String({ maxLength: 1024 })),
    cursor: optional(Type.String({ maxLength: 128 })),
    close: optional(Type.Boolean({ enum: [true] })),
  },
  { additionalProperties: false },
);

export const CHANGE_LIMITS = Object.freeze({
  scans: 4,
  /** Target raw text bytes per page before serialized-response bounding. */
  pageBytes: 8192,
  /** Hard UTF-8 byte ceiling on the serialized JSON tool response envelope. */
  responseBytes: 12288,
  idleMs: 120000,
  operationMs: 30000,
});

export interface ChangeBinding {
  root: string;
  base: string;
  candidate: string;
  deltaBase?: string;
  frontierBase?: string;
}

interface ChangeScan {
  child: ChildProcessByStdio<null, Readable, null>;
  closed: Promise<{ code: number | null; error: boolean }>;
  iterator: AsyncIterableIterator<Buffer | Uint8Array>;
  buffer: Buffer;
  eof: boolean;
  bytes: number;
  base: string;
  revision: string;
  scope: "full" | "delta" | "frontier";
  active: Promise<ChangeRenderResult> | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  stopped: boolean;
}

interface ChangeRenderResult {
  content: { type: "text"; text: string }[];
  details: { state: "done" | "more" | "closed"; nextCursor: string | null };
}

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Length of the longest complete UTF-8 prefix within `buf.subarray(0, limit)`.
 * Trailing incomplete multi-byte sequences stay buffered for the next page
 * instead of corrupting decoding or losing bytes across response-size shrinking. */
function completeUtf8Prefix(
  buf: Buffer,
  limit: number,
  final: boolean,
): number {
  const n = Math.min(buf.length, limit);
  if (final || n === 0) return n;
  // Walk back at most 3 bytes to see if the tail is a truncated UTF-8 sequence.
  let i = n - 1;
  while (i >= Math.max(0, n - 4) && (buf[i] & 0xc0) === 0x80) i--;
  const lead = buf[i];
  const expected =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  return i + expected <= n ? n : i;
}

export function createChangeTools(binding: ChangeBinding): {
  tools: ToolDefinition[];
  close(): Promise<void>;
} {
  const frozen = Object.freeze({ ...binding });
  if (
    typeof frozen.root !== "string" ||
    ![frozen.base, frozen.candidate].every(
      (oid) => typeof oid === "string" && OID.test(oid),
    ) ||
    [frozen.deltaBase, frozen.frontierBase].some(
      (oid) => oid !== undefined && (typeof oid !== "string" || !OID.test(oid)),
    )
  )
    throw new Error("Invalid fixed Git evidence binding");
  const scans = new Set<ChangeScan>(),
    cursors = new Map<string, ChangeScan>();
  let closing = false,
    closeOriginal: Promise<void> | undefined;
  const stop = (scan: ChangeScan) => {
    clearTimeout(scan.timer);
    if (
      !scan.child.killed &&
      scan.child.exitCode === null &&
      scan.child.signalCode === null
    )
      scan.child.kill("SIGKILL");
    scan.child.stdout.destroy();
  };
  const finish = async (scan: ChangeScan) => {
    stop(scan);
    await scan.closed;
    scans.delete(scan);
  };
  const execute = async (
    _id: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<ChangeRenderResult> => {
    if (closing) throw new Error("Change observations closed");
    if (signal?.aborted) throw new Error("Change observation canceled");
    if (
      !rawArgs ||
      typeof rawArgs !== "object" ||
      Array.isArray(rawArgs) ||
      Object.keys(rawArgs).some(
        (key) => !Object.hasOwn(parameters.properties, key),
      )
    )
      throw new Error(
        "Invalid change arguments: use only declared fields; omit unused fields or set them to null",
      );
    const args = Object.fromEntries(
      Object.entries(rawArgs as Record<string, unknown>).filter(
        ([, value]) => value !== null,
      ),
    );
    let scan: ChangeScan | undefined;
    if (args.cursor !== undefined) {
      if (
        Object.keys(args).some((k) => !["cursor", "close"].includes(k)) ||
        (args.close !== undefined && args.close !== true) ||
        typeof args.cursor !== "string"
      )
        throw new Error(
          "A change cursor request accepts only cursor and optional close:true; omit mode/scope/path or set them to null. For a new query, omit cursor/close or set them to null",
        );
      scan = cursors.get(args.cursor);
      if (!scan)
        throw new Error(
          "Change cursor expired, consumed or foreign; start explicitly",
        );
      cursors.delete(args.cursor);
      clearTimeout(scan.timer);
    } else {
      if (args.close !== undefined)
        throw new Error(
          "Invalid change arguments: close:true requires a returned cursor; omit close and cursor or set them to null for a new query",
        );
      const mode = (args.mode ?? "paths") as string,
        scope = (args.scope ?? "full") as "full" | "delta" | "frontier",
        path = args.path;
      if (!["paths", "diff", "base", "candidate"].includes(mode))
        throw new Error("Invalid change mode");
      if (!["full", "delta", "frontier"].includes(scope))
        throw new Error("Invalid change scope");
      if (scope !== "full" && !["paths", "diff"].includes(mode))
        throw new Error(
          "Delta and frontier scopes apply only to paths and diff modes; use scope full or omit scope for base/candidate file reads",
        );
      if (scope === "delta" && !frozen.deltaBase)
        throw new Error(
          "Delta scope is unavailable on the first review round; use scope full or omit scope",
        );
      if (scope === "frontier" && !frozen.frontierBase)
        throw new Error(
          "Frontier scope is unavailable: the target branch did not move while this delivery worked; use scope full or omit scope",
        );
      if (
        path !== undefined &&
        (typeof path !== "string" ||
          !path ||
          path.length > 1024 ||
          path.includes("\\") ||
          path.includes("\0") ||
          path
            .split("/")
            .some(
              (p) =>
                !p || p === "." || p === ".." || p.toLowerCase() === ".git",
            ))
      )
        throw new Error("Select a checkout-relative path");
      if (["base", "candidate"].includes(mode) && !path)
        throw new Error("Select a file");
      if (scans.size >= CHANGE_LIMITS.scans)
        throw new Error(
          "Change cursor capacity reached; close an unused cursor",
        );
      // The frontier is what the target branch gained while the delivery
      // worked: from where the delivery started to the candidate's own base.
      const [effectiveBase, revision]: [string, string] =
        scope === "frontier"
          ? [frozen.frontierBase as string, frozen.base]
          : [
              scope === "delta" ? (frozen.deltaBase as string) : frozen.base,
              frozen.candidate,
            ];
      const command =
        mode === "paths" || mode === "diff"
          ? [
              "diff",
              ...(mode === "paths"
                ? ["--name-status"]
                : ["--no-color", "--unified=3"]),
              "--no-renames",
              "--no-ext-diff",
              "--no-textconv",
              effectiveBase,
              revision,
              "--",
              ...(typeof path === "string" ? [path] : []),
            ]
          : [
              "show",
              "--no-ext-diff",
              "--no-textconv",
              `${mode === "base" ? effectiveBase : revision}:${path as string}`,
            ];
      const child = spawn(
        "git",
        gitArguments([
          "--no-pager",
          "--no-lazy-fetch",
          "--literal-pathspecs",
          "-c",
          "core.fsmonitor=false",
          ...command,
        ]),
        {
          cwd: frozen.root,
          env: gitEnvironment(),
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        },
      ) as ChildProcessByStdio<null, Readable, null>;
      const closed = new Promise<{ code: number | null; error: boolean }>(
        (resolve) => {
          let error = false;
          child.once("error", () => {
            error = true;
          });
          child.once("close", (code) => resolve({ code, error }));
        },
      );
      scan = {
        child,
        closed,
        iterator: child.stdout[Symbol.asyncIterator](),
        buffer: Buffer.alloc(0),
        eof: false,
        bytes: 0,
        base: effectiveBase,
        revision,
        scope,
        active: undefined,
        timer: undefined,
        stopped: false,
      };
      scans.add(scan);
    }
    const selected = scan;
    const original = (async (): Promise<ChangeRenderResult> => {
      if (args.close) {
        await finish(selected);
        return render(selected, "", "closed", null, selected.bytes);
      }
      const abort = () => {
        selected.stopped = true;
        stop(selected);
      };
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, CHANGE_LIMITS.operationMs);
      timer.unref();
      try {
        if (signal?.aborted || closing) abort();
        while (
          selected.buffer.length < CHANGE_LIMITS.pageBytes &&
          !selected.eof &&
          !selected.stopped
        ) {
          const next = await selected.iterator.next();
          if (next.done === true) selected.eof = true;
          else
            selected.buffer = selected.buffer.length
              ? Buffer.concat([selected.buffer, Buffer.from(next.value)])
              : Buffer.from(next.value);
        }
        if (selected.stopped || closing)
          throw new Error(
            "Change observation stopped; original Git closure joined",
          );
        const decoder = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        });
        const maxTake = Math.min(
          selected.buffer.length,
          CHANGE_LIMITS.pageBytes,
        );
        let take = completeUtf8Prefix(
          selected.buffer,
          maxTake,
          selected.eof && maxTake === selected.buffer.length,
        );
        // Shrink raw byte count when JSON escaping inflates the serialized envelope
        // beyond responseBytes (always guaranteeing forward progress >= 1 codepoint).
        let part = selected.buffer.subarray(0, take);
        if (part.includes(0))
          throw new Error("Binary Git object omitted; not text evidence");
        let text = decoder.decode(part);
        const envelopeBytes = (n: number, value: string) => {
          const st: "done" | "more" =
            selected.eof && n === selected.buffer.length ? "done" : "more";
          const cur =
            st === "more" ? "00000000-0000-4000-8000-000000000000" : null;
          return Buffer.byteLength(
            JSON.stringify(
              render(selected, value, st, cur, selected.bytes + n),
            ),
          );
        };
        while (
          take > 4 &&
          envelopeBytes(take, text) > CHANGE_LIMITS.responseBytes
        ) {
          const nextTake = completeUtf8Prefix(
            selected.buffer,
            Math.max(4, Math.floor(take * 0.7)),
            false,
          );
          if (nextTake <= 0 || nextTake >= take) break;
          take = nextTake;
          part = selected.buffer.subarray(0, take);
          text = decoder.decode(part);
        }
        selected.buffer = selected.buffer.subarray(take);
        selected.bytes += take;
        const done = selected.eof && selected.buffer.length === 0;
        if (done) {
          const native = await selected.closed;
          if (native.error || native.code !== 0)
            throw new Error("Git evidence unavailable; no complete coverage");
          await finish(selected);
          return render(selected, text, "done", null, selected.bytes);
        }
        const cursor = randomUUID();
        cursors.set(cursor, selected);
        selected.timer = setTimeout(() => {
          cursors.delete(cursor);
          void finish(selected);
        }, CHANGE_LIMITS.idleMs);
        selected.timer.unref();
        return render(selected, text, "more", cursor, selected.bytes);
      } catch (error) {
        await finish(selected);
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
    })();
    selected.active = original;
    try {
      return await original;
    } finally {
      if (selected.active === original) selected.active = undefined;
    }
  };
  function renderPayload(
    scan: ChangeScan,
    text: string,
    state: "done" | "more" | "closed",
    nextCursor: string | null,
    bytes: number,
  ): string {
    return JSON.stringify({
      text,
      state,
      nextCursor,
      bytes,
      scope: scan.scope,
      base: scan.base,
      candidate: scan.revision,
      ...(frozen.deltaBase ? { deltaBase: frozen.deltaBase } : {}),
      ...(frozen.frontierBase ? { frontierBase: frozen.frontierBase } : {}),
      coverage: {
        complete: state === "done",
        consistency: "fixed-git-objects",
      },
    });
  }
  function render(
    scan: ChangeScan,
    text: string,
    state: "done" | "more" | "closed",
    nextCursor: string | null,
    bytes: number,
  ): ChangeRenderResult {
    return {
      content: [
        {
          type: "text",
          text: renderPayload(scan, text, state, nextCursor, bytes),
        },
      ],
      details: { state, nextCursor },
    };
  }
  return {
    tools: [
      {
        name: "changes",
        label: "changes",
        description:
          "Readonly evidence for the owner's fixed base/candidate commits (and optional deltaBase from the prior review round). mode paths lists changed paths (Git-quoted), diff reads patches, base/candidate reads one file at that revision. scope defaults to full (candidateBase..candidate); scope delta reads deltaBase..candidate when available while full remains always readable; scope frontier, when the target branch moved while the delivery worked, reads what the branch gained (frontierBase..candidateBase). Optional checkout-relative path narrows a diff. Text may split across pages bounded by serialized response bytes: continue exclusively with {cursor}; {cursor,close:true} releases it. more is incomplete, including empty progress. No arbitrary refs, Git commands, shell or writes. Omit unused parameters or set them to null; never invent a cursor or mix query and cursor fields.",
        parameters,
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        execute,
      } as ToolDefinition,
    ],
    close() {
      if (closeOriginal) return closeOriginal;
      closing = true;
      cursors.clear();
      for (const scan of scans) {
        scan.stopped = true;
        stop(scan);
      }
      closeOriginal = Promise.all(
        [...scans].map(async (scan) => {
          await scan.active?.catch(() => {});
          await finish(scan);
        }),
      ).then(() => {});
      return closeOriginal;
    },
  };
}
