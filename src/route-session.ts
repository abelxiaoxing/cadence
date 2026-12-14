/** One readonly planning worker lifetime. Only failed submissions spend a correction;
 * source inspection and SDK model-request retries are not planning attempts. */
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { diagnosticText } from "./verification-diagnostics.ts";
import { text } from "./worker-public.ts";

export const ROUTE_REFUSALS = { consecutive: 3, total: 8 } as const;
export const ROUTE_INPUT_BYTES = 65536;
export const ROUTE_ASSERTION_BYTES = 512;

/** Strict tool providers can require placeholders for optional text fields.
 * Normalize before SDK coercion and at the owner; preserve nonblank bytes. */
function optionalRouteText(value: unknown, limit: number) {
  if (value == null) return;
  const raw = text(value, limit);
  return raw.trim() ? raw : undefined;
}
export function routeConfig(value: unknown, path: string) {
  try {
    return optionalRouteText(value, 1024);
  } catch {
    throw new Error(
      `${path}: give the Vitest config path or null (node:test has no runner config)`,
    );
  }
}
export function routeAssertion(
  value: unknown,
  path: string,
): string | undefined {
  try {
    return optionalRouteText(value, ROUTE_ASSERTION_BYTES);
  } catch {
    throw new Error(
      `${path}: give an expected assertion substring (at most ${ROUTE_ASSERTION_BYTES} bytes), or null for an initially passing case`,
    );
  }
}

export class RouteSession {
  private failures = 0;
  private repeated = 0;
  private previous = "";
  private remindedAt = -1;
  private args: unknown;
  private accepted = false;
  private last = "";
  stop = "";

  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[]) {
    this.secrets = secrets;
  }

  observe(event: AgentEvent): void {
    if (
      event.type === "tool_execution_start" &&
      event.toolName === "cadence_route"
    ) {
      this.args = event.args;
      this.accepted = false; // A replacement invalidates the preceding submission.
    }
    if (
      event.type !== "tool_execution_end" ||
      event.toolName !== "cadence_route"
    )
      return;
    this.accepted = !event.isError;
    if (!event.isError) {
      this.previous = "";
      this.repeated = 0;
    } else {
      const first = event.result?.content?.[0];
      // SDK validation errors append the entire input after the field diagnostics.
      // Never keep it in a correction prompt, fingerprint or worker diagnostic.
      const reason =
        typeof first?.text === "string"
          ? first.text.split("\n\nReceived arguments:", 1)[0]
          : "Route submission refused";
      this.last = diagnosticText(reason, 512, this.secrets);
      const tasks = (this.args as { tasks?: { id?: unknown }[] } | null)?.tasks;
      // Use the first violated field/rule, not the rest of an SDK error list or
      // the current size of an over-budget value. A changed task is distinct.
      const issue =
        this.last.match(
          /^Validation failed for tool [^\n]+:\n\s*- ([^\n]+)/u,
        )?.[1] ?? this.last;
      const key = issue
        .replace(/\bis \d+ bytes; at most /gu, "exceeds byte limit ")
        .replace(/tasks(?:\[(\d+)\]|\.(\d+))(?=[.\s:]|$)/gu, (path, a, b) => {
          const id = Array.isArray(tasks) && tasks[Number(a ?? b)]?.id;
          return typeof id === "string" && /^[a-z][a-z0-9-]{0,47}$/u.test(id)
            ? `task(${id})`
            : path;
        });
      this.repeated = key === this.previous ? this.repeated + 1 : 1;
      this.previous = key;
      this.failures++;
      if (
        this.repeated >= ROUTE_REFUSALS.consecutive ||
        this.failures >= ROUTE_REFUSALS.total
      )
        this.stop = `Route planning stopped after ${this.failures} refused submissions (${this.repeated} consecutive matching refusals). ${this.last}`;
    }
    this.args = undefined;
  }

  /** After a normally settled prompt only. Never resend the original question. */
  correction(): string | undefined {
    if (this.accepted || this.stop) return;
    if (this.remindedAt === this.failures) {
      this.stop = this.failures
        ? `No corrected route submitted. ${this.last}`
        : "No cadence_route call arrived after the submission reminder.";
      return;
    }
    this.remindedAt = this.failures;
    return this.failures
      ? `Correct the refused cadence_route call using the work already done: ${this.last}`
      : "Use cadence_route to submit the complete route you have planned; the final prose is not a submission.";
  }
}

/** The owner can keep a submission pending while checking the files, then
 * return the next authorized assignment to this same Pi session. No command,
 * authority or check verdict is supplied by the worker. */
export interface EngineerTurn {
  phase: "draft" | "implement" | "cleanup" | "knowledge";
  prompt: string;
  writes: string[];
  protected: string[];
}
export type OwnerFeedback = string | null | EngineerTurn;
export function routeCheckClient(
  channel: NodeJS.Process,
  unavailable: () => void,
) {
  let sequence = 0;
  return (
    text: string,
    signal?: AbortSignal,
  ): Promise<EngineerTurn | undefined> =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      let settled = false;
      const cleanup = () => {
        settled = true;
        channel.off("message", receive);
        channel.off("disconnect", lost);
        signal?.removeEventListener("abort", canceled);
      };
      const canceled = () => {
        cleanup();
        reject(new Error("Route check canceled"));
      };
      const lost = () => {
        if (settled) return;
        cleanup();
        unavailable();
        reject(new Error("Route check unavailable"));
      };
      const receive = (raw: unknown) => {
        const reply = raw as {
          kind?: unknown;
          id?: unknown;
          objection?: unknown;
          next?: EngineerTurn;
        } | null;
        if (reply?.kind !== "route-check") return;
        if (
          reply.id !== id ||
          !(reply.objection === null || typeof reply.objection === "string")
        )
          return lost();
        cleanup();
        if (reply.objection === null) resolve(reply.next);
        else reject(new Error(reply.objection));
      };
      if (signal?.aborted) return canceled();
      if (!channel.connected || !channel.send) return lost();
      channel.on("message", receive);
      channel.once("disconnect", lost);
      signal?.addEventListener("abort", canceled, { once: true });
      try {
        channel.send({ kind: "route-check", id, text }, (error) => {
          if (error) lost();
        });
      } catch {
        lost();
      }
    });
}
