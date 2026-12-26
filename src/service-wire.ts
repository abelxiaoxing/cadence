import {
  bool,
  closed,
  integer,
  list,
  nullable,
  oneOf,
  text,
} from "./service/contracts/core.ts";
import { decodeSessionId } from "./service/contracts/models.ts";
import {
  type ChatStep,
  type ChatTurnHeader,
  decodeChatStep,
  decodeChatTurnHeader,
  decodeEntryId,
  decodeWorkbenchCommand,
  decodeWorkbenchRead,
  decodeWorkbenchResult,
  STEP_READ,
} from "./service/contracts/workbench.ts";
/** Portable finite HTTP/WS route owner. Common DTO semantics stay in service-contract. */
import {
  ContractError,
  canonicalJson,
  decodeActiveRuns,
  decodeCancel,
  decodeCheckObligations,
  decodeChooseModelRequest,
  decodeCommand,
  decodeCurrentChanges,
  decodeCurrentChangesRequest,
  decodeCurrentRequest,
  decodeCurrentView,
  decodeCursor,
  decodeDetailReadResult,
  decodeEntityReadRequest,
  decodeEntityReadResult,
  decodeExportRequest,
  decodeGraphReadRequest,
  decodeGraphReadResult,
  decodeHistoryReadResult,
  decodeId,
  decodeListRequest,
  decodeLiveEvent,
  decodeModelCatalog,
  decodeModelChoiceState,
  decodePreflight,
  decodePreflightRequest,
  decodeReceipt,
  decodeReceiptLookup,
  decodeReply,
  decodeScope,
  decodeSearchPage,
  decodeSessionBootstrap,
  decodeSnapshot,
  decodeWorkspaceBootstrap,
  LIMITS,
  type LiveEvent,
  type Scope,
  type Snapshot,
  utf8Bytes,
} from "./service-contract.ts";

export const HTTP_ROUTES = {
  session: "/api/v1/session",
  workbenchRead: "/api/v1/workbench/read",
  workbenchCommand: "/api/v1/workbench/command",
  current: "/api/v1/current",
  currentChanges: "/api/v1/current-changes",
  activeRuns: "/api/v1/active-runs",
  models: "/api/v1/models",
  chooseModel: "/api/v1/model-choice",
  workspace: "/api/v1/workspace",
  tasks: "/api/v1/tasks",
  runs: "/api/v1/runs",
  messages: "/api/v1/messages",
  tools: "/api/v1/tools",
  contents: "/api/v1/contents",
  events: "/api/v1/history-events",
  checks: "/api/v1/checks",
  changes: "/api/v1/changes",
  reviews: "/api/v1/reviews",
  checkObligations: "/api/v1/check-obligations",
  entity: "/api/v1/entity",
  graph: "/api/v1/graph",
  snapshot: "/api/v1/snapshot",
  detail: "/api/v1/details",
  search: "/api/v1/search",
  export: "/api/v1/export",
  download: "/api/v1/download",
  preflight: "/api/v1/preflight",
  command: "/api/v1/commands",
  cancel: "/api/v1/cancel",
  receipt: "/api/v1/receipt",
  detach: "/api/v1/detach",
} as const;
export const WS_PATH = "/api/v1/events";
export type HttpOperation = keyof typeof HTTP_ROUTES;
const pageReaders = [
  "tasks",
  "runs",
  "messages",
  "tools",
  "contents",
  "events",
  "checks",
  "changes",
  "reviews",
] as const;
/** Only bounded original history readers, never live state, archives or work.
 * A separate CSRF challenge for these bodies does not authorize other POSTs. */
export const HISTORY_CSRF_HEADER = "x-cadence-history-csrf";
const retainedReaders = [
  ...pageReaders,
  "entity",
  "graph",
  "detail",
  "search",
] as const;
export function retainedHistoryBody(
  operation: HttpOperation,
): operation is (typeof retainedReaders)[number] {
  return (retainedReaders as readonly HttpOperation[]).includes(operation);
}
/** Encoded HTTP Reply category, including wire whitespace/escaping. Graph data
 * is a control document; only its proof-only branch shares the page ceiling. */
export function httpOutputLimit(
  operation: HttpOperation,
  reply?: unknown,
): number {
  if (operation === "models") return LIMITS.catalogBytes;
  if (operation === "workbenchRead") {
    if (reply === undefined) return LIMITS.catalogBytes;
    const kind = Object.getOwnPropertyDescriptor(reply ?? {}, "kind")?.value,
      value = Object.getOwnPropertyDescriptor(reply ?? {}, "value")?.value,
      valueKind = Object.getOwnPropertyDescriptor(value ?? {}, "kind")?.value;
    if (
      kind === "ok" &&
      (valueKind === "conversation-models" || valueKind === "models")
    )
      return LIMITS.catalogBytes;
    return LIMITS.pageBytes;
  }
  if (operation === "workbenchCommand") {
    if (reply === undefined) return LIMITS.catalogBytes;
    const kind = Object.getOwnPropertyDescriptor(reply ?? {}, "kind")?.value,
      value = Object.getOwnPropertyDescriptor(reply ?? {}, "value")?.value;
    if (
      kind === "ok" &&
      Object.getOwnPropertyDescriptor(value ?? {}, "kind")?.value ===
        "reloaded-models"
    )
      return LIMITS.catalogBytes;
    return LIMITS.pageBytes;
  }
  if (
    (pageReaders as readonly string[]).includes(operation) ||
    operation === "detail" ||
    operation === "search" ||
    operation === "entity" ||
    operation === "current" ||
    operation === "currentChanges" ||
    operation === "activeRuns" ||
    operation === "workspace" ||
    operation === "chooseModel"
  )
    return LIMITS.pageBytes;
  if (operation === "graph") {
    const kind = Object.getOwnPropertyDescriptor(reply ?? {}, "kind")?.value,
      value = Object.getOwnPropertyDescriptor(reply ?? {}, "value")?.value;
    if (
      kind === "ok" &&
      Object.getOwnPropertyDescriptor(value ?? {}, "kind")?.value === "progress"
    )
      return LIMITS.pageBytes;
  }
  return LIMITS.controlBytes;
}
export function mutation(operation: HttpOperation): boolean {
  return [
    "preflight",
    "command",
    "cancel",
    "detach",
    "chooseModel",
    "workbenchCommand",
  ].includes(operation);
}
export function decodeHttpInput(operation: HttpOperation, value: unknown) {
  switch (operation) {
    case "workbenchRead":
      return decodeWorkbenchRead(value);
    case "workbenchCommand":
      return decodeWorkbenchCommand(value);
    case "session":
    case "models":
    case "activeRuns":
    case "workspace":
    case "detach":
      if (value !== null) throw new ContractError("invalid");
      return null;
    case "tasks":
    case "runs":
    case "messages":
    case "tools":
    case "contents":
    case "events":
    case "checks":
    case "changes":
    case "reviews": {
      const request = decodeListRequest(value);
      if (request.reader !== operation) throw new ContractError("invalid");
      return request;
    }
    case "current":
      return decodeCurrentRequest(value);
    case "currentChanges":
      return decodeCurrentChangesRequest(value);
    case "checkObligations":
    case "receipt":
      return decodeId(value);
    case "entity":
      return decodeEntityReadRequest(value);
    case "graph":
      return decodeGraphReadRequest(value);
    case "snapshot":
      return decodeScope(value);
    case "detail":
    case "search":
      return decodeCursor(value);
    case "export":
    case "download":
      return decodeExportRequest(value);
    case "chooseModel":
      return decodeChooseModelRequest(value);
    case "preflight":
      return decodePreflightRequest(value);
    case "command":
      return decodeCommand(value);
    case "cancel":
      return decodeCancel(value);
  }
}
export function decodeHttpOutput(
  operation: HttpOperation,
  value: unknown,
): unknown {
  if ((pageReaders as readonly string[]).includes(operation))
    return decodeReply(value, decodeHistoryReadResult);
  switch (operation) {
    case "workbenchRead":
    case "workbenchCommand":
      return decodeReply(value, decodeWorkbenchResult);
    case "current":
      return decodeReply(value, decodeCurrentView);
    case "currentChanges":
      return decodeReply(value, decodeCurrentChanges);
    case "activeRuns":
      return decodeReply(value, decodeActiveRuns);
    case "models":
      return decodeReply(value, decodeModelCatalog);
    case "chooseModel":
      return decodeReply(value, decodeModelChoiceState);
    case "session":
      return decodeReply(value, decodeSessionBootstrap);
    case "workspace":
      return decodeReply(value, decodeWorkspaceBootstrap);
    case "checkObligations":
      return decodeReply(value, decodeCheckObligations);
    case "entity":
      return decodeReply(value, decodeEntityReadResult);
    case "graph":
      return decodeReply(value, decodeGraphReadResult);
    case "snapshot":
      return decodeReply(value, decodeSnapshot);
    case "detail":
      return decodeReply(value, decodeDetailReadResult);
    case "search":
      return decodeReply(value, decodeSearchPage);
    case "preflight":
      return decodeReply(value, decodePreflight);
    case "command":
    case "cancel":
      return decodeReply(value, decodeReceipt);
    case "receipt":
      return decodeReceiptLookup(value);
    case "detach":
      return decodeReply(value, (v) => {
        if (v !== null) throw new ContractError("invalid");
        return null;
      });
    default:
      throw new ContractError("invalid");
  }
}
/** Body transport and POST security are independent of execution semantics. */
export function readonlyBody(operation: HttpOperation): boolean {
  const operations: readonly HttpOperation[] = [
    ...retainedReaders,
    "workbenchRead",
    "current",
    "currentChanges",
    "checkObligations",
    "snapshot",
    "export",
    "download",
    "receipt",
  ];
  return operations.includes(operation);
}
function queryUrl(operation: HttpOperation, input: unknown): string {
  const path = HTTP_ROUTES[operation];
  return input === null || mutation(operation)
    ? path
    : `${path}?request=${encodeURIComponent(canonicalJson(input))}`;
}
export function wireUrl(operation: HttpOperation, value: unknown): string {
  const input = decodeHttpInput(operation, value);
  if (input && typeof input === "object" && Object.hasOwn(input, "navigation"))
    throw new ContractError("invalid"); // Navigation travels only in the request body.
  const result = queryUrl(operation, input);
  if (utf8Bytes(result) > LIMITS.headerBytes)
    throw new ContractError("oversize");
  return result;
}
/** Select once BEFORE sending. Reserve header headroom; never retry a failed GET. */
export function wireRequest(
  operation: HttpOperation,
  value: unknown,
): {
  path: string;
  method: "GET" | "POST";
  body?: string;
} {
  const input = decodeHttpInput(operation, value);
  const hasNavigation =
    input !== null &&
    typeof input === "object" &&
    Object.hasOwn(input, "navigation");
  const path = hasNavigation
    ? HTTP_ROUTES[operation]
    : queryUrl(operation, input);
  if (
    mutation(operation) ||
    (readonlyBody(operation) &&
      (hasNavigation || utf8Bytes(path) > LIMITS.headerBytes / 4))
  )
    return {
      path: HTTP_ROUTES[operation],
      method: "POST",
      body: canonicalJson(input),
    };
  return { path, method: "GET" };
}
export function assertRequestTarget(target: string): void {
  // Raw request-target is ASCII with strict UTF-8 percent encoding, never a URL
  // parser's normalized authority/path or replacement-character credential.
  if (
    !target.startsWith("/") ||
    target.startsWith("//") ||
    /[\\#\s\u007f-\uffff]/u.test(target) ||
    utf8Bytes(target) > LIMITS.headerBytes
  )
    throw new ContractError("invalid");
  try {
    decodeURIComponent(target);
  } catch {
    throw new ContractError("invalid");
  }
}
export function readRoute(
  target: string,
  method: string,
):
  | { operation: HttpOperation; input: string | null; source: "query" | "body" }
  | undefined {
  assertRequestTarget(target);
  const [path, query] = target.split("?");
  if (target.split("?").length > 2) throw new ContractError("invalid");
  const operation = (Object.keys(HTTP_ROUTES) as HttpOperation[]).find(
    (key) => HTTP_ROUTES[key] === path,
  );
  if (!operation) return undefined;
  const body =
    method === "POST" && (mutation(operation) || readonlyBody(operation));
  if (!body && (method !== "GET" || mutation(operation)))
    throw new ContractError("invalid");
  if (body && query !== undefined) throw new ContractError("invalid");
  const params = new URLSearchParams(query);
  if (
    [...params.keys()].some((key) => key !== "request") ||
    params.getAll("request").length > 1
  )
    throw new ContractError("invalid");
  if (mutation(operation) && query !== undefined)
    throw new ContractError("invalid");
  // Keep encoded JSON opaque until HTTP authentication succeeds.
  return {
    operation,
    input: params.get("request"),
    source: body ? "body" : "query",
  };
}
export const WORKBENCH_TOPICS = [
  "conversations",
  "conversation-active",
  "workflow-active",
  "workflow-transcript",
  "conversation",
  "context",
  "cadence",
] as const;
export type WorkbenchTopic = (typeof WORKBENCH_TOPICS)[number];
export interface ConversationLiveFrame {
  kind: "conversation-live";
  epoch: string;
  conversationId: string;
  commandId: string;
  leaf: string | null;
  ordinal: number;
  start: number;
  header: ChatTurnHeader;
  steps: ChatStep[];
}
export interface WorkbenchDirtyFrame {
  kind: "workbench-dirty";
  epoch: string;
  topics: WorkbenchTopic[];
  conversationId?: string;
  runId?: string;
  stepId?: string;
}
export interface PongFrame {
  kind: "pong";
  epoch: string;
  watch?: boolean;
}
export type SocketInput =
  | { kind: "subscribe" | "resync"; scope: Scope }
  | { kind: "watch"; conversationId: string | null; leaf: string | null }
  | { kind: "ping" };
export type SocketOutput =
  | { kind: "snapshot"; snapshot: Snapshot }
  | { kind: "event"; event: LiveEvent }
  | { kind: "resync" }
  | PongFrame
  | WorkbenchDirtyFrame
  | ConversationLiveFrame;
export function decodeSocketInput(value: unknown): SocketInput {
  canonicalJson(value, LIMITS.wsClientFrameBytes);
  const kind = oneOf(Object.getOwnPropertyDescriptor(value, "kind")?.value, [
    "subscribe",
    "resync",
    "watch",
    "ping",
  ]);
  if (kind === "ping") {
    closed(value, ["kind"]);
    return { kind };
  }
  if (kind === "watch") {
    const o = closed(value, ["kind", "conversationId", "leaf"]);
    return {
      kind,
      conversationId: nullable(o.conversationId, decodeSessionId),
      leaf: nullable(o.leaf, decodeEntryId),
    };
  }
  const o = closed(value, ["kind", "scope"]);
  return { kind, scope: decodeScope(o.scope) };
}
export function decodeSocketOutput(value: unknown): SocketOutput {
  canonicalJson(value, LIMITS.viewerBytes);
  const kind = oneOf(Object.getOwnPropertyDescriptor(value, "kind")?.value, [
    "snapshot",
    "event",
    "resync",
    "pong",
    "workbench-dirty",
    "conversation-live",
  ]);
  if (kind === "snapshot")
    return {
      kind,
      snapshot: decodeSnapshot(closed(value, ["kind", "snapshot"]).snapshot),
    };
  if (kind === "event")
    return {
      kind,
      event: decodeLiveEvent(closed(value, ["kind", "event"]).event),
    };
  if (kind === "pong") {
    const o = closed(value, [
      "kind",
      "epoch",
      ...(Object.hasOwn(value ?? {}, "watch") ? ["watch"] : []),
    ]);
    return {
      kind,
      epoch: decodeId(o.epoch),
      ...(o.watch !== undefined ? { watch: bool(o.watch) } : {}),
    };
  }
  if (kind === "workbench-dirty") {
    const o = closed(value, [
      "kind",
      "epoch",
      "topics",
      ...(Object.hasOwn(value ?? {}, "conversationId")
        ? ["conversationId"]
        : []),
      ...(Object.hasOwn(value ?? {}, "runId") ? ["runId"] : []),
      ...(Object.hasOwn(value ?? {}, "stepId") ? ["stepId"] : []),
    ]);
    return {
      kind,
      epoch: decodeId(o.epoch),
      topics: list(o.topics, WORKBENCH_TOPICS.length, (entry) =>
        oneOf(entry, WORKBENCH_TOPICS),
      ),
      ...(o.conversationId !== undefined
        ? { conversationId: decodeSessionId(o.conversationId) }
        : {}),
      ...(o.runId !== undefined ? { runId: decodeId(o.runId) } : {}),
      ...(o.stepId !== undefined ? { stepId: text(o.stepId, 160, true) } : {}),
    };
  }
  if (kind === "conversation-live") {
    const o = closed(value, [
      "kind",
      "epoch",
      "conversationId",
      "commandId",
      "leaf",
      "ordinal",
      "start",
      "header",
      "steps",
    ]);
    const commandId = decodeId(o.commandId);
    const header = decodeChatTurnHeader(o.header);
    const start = integer(o.start, 0);
    const steps = list(o.steps, STEP_READ, decodeChatStep);
    if (
      (header.capture && header.capture.commandId !== commandId) ||
      start + steps.length !== header.steps
    )
      throw new ContractError("invalid");
    return {
      kind,
      epoch: decodeId(o.epoch),
      conversationId: decodeSessionId(o.conversationId),
      commandId,
      leaf: nullable(o.leaf, decodeEntryId),
      ordinal: integer(o.ordinal, 0),
      start,
      header,
      steps,
    };
  }
  closed(value, ["kind"]);
  return { kind };
}
