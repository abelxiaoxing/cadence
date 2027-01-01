// Isolated Pi worker. Resolve authorized resources in this child, never in the gateway.
import { createHash } from "node:crypto";
import { createReadStream, type PathLike, readFileSync } from "node:fs";
import type {
  Api,
  ImageApi,
  ImageContent,
  ImageModel,
  Model,
  Provider,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  SessionManager as PiSessionManager,
  ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import {
  type SessionFileProof,
  witnessFirstAppend,
} from "./conversation-identity.ts";
import { contextHasContinuableRun } from "./coordinator-context.ts";
import { CoordinatorGuard } from "./coordinator-status.ts";
import type { WriterDelivery } from "./coordinator-tools.ts";
import { decodeImageBase64, validateImageBytes } from "./image-content.ts";
import {
  type EngineerTurn,
  RouteSession,
  routeCheckClient,
} from "./route-session.ts";
import { loadPiAiApi, loadPiSdk } from "./service/pi-sdk.ts";
import { validAssetPath } from "./service/workflows/asset-declarations.ts";
import {
  BROWSER_COMMAND_ENTRY,
  WEBUI_SESSION_ENTRY,
} from "./session-entries.ts";
import { terminateLastLine } from "./session-file.ts";
import {
  type ConversationAutoTitle,
  createConversationAutoTitle,
  extractTitleMessageContent,
} from "./session-title.ts";
import {
  bindWorkerImageBudget,
  projectSummaryImages,
} from "./tool-image-budget.ts";
import { CaptureEmitter, SdkCapture } from "./worker-capture.ts";
import { WorkerContext } from "./worker-context.ts";
import { createWorkerDispatcher } from "./worker-dispatcher.ts";
import {
  type ConversationInputChannel,
  conversationInputs,
  verifiedMessage,
} from "./worker-inputs.ts";
import {
  decodeWorkerRuntime,
  defaultWorkerTools,
  type OwnerAuthPayload,
  ownerAuth,
  resolveWorkerRuntime,
  WorkerModelState,
} from "./worker-model.ts";
import {
  engineerProviders,
  IMAGE_REQUEST_TIMEOUT_MS,
} from "./worker-providers.ts";
import {
  closed,
  decodeModelApi,
  decodeWorkerPublicRequest,
  LIMITS,
  MODEL_FAILURE_BYTES,
  type ModelSelection,
  parseWireJson,
} from "./worker-public.ts";
import { EngineerRecovery } from "./worker-recovery.ts";
import {
  isForbiddenFileEnvName,
  isLoopbackPlaceholderApiKey,
  own,
  sanitizeText,
} from "./worker-redaction.ts";
import { WorkerRetry } from "./worker-retry.ts";
import { openWorkerSession } from "./worker-session.ts";
import { createWorkerToolkit, type WorkerToolkit } from "./worker-toolkit.ts";
import { ToolIngress } from "./worker-tools.ts";
import { VisualReview, visualRefusal } from "./worker-visual.ts";
import { bindWorkerWorkspace } from "./worker-workspace.ts";

interface ConversationTarget {
  id: string;
  dir: string;
  file: string | null;
  head: string | null;
}

interface WorkerAuthInput extends Omit<OwnerAuthPayload, "ok"> {
  ok?: unknown;
}

interface CloseableDispatcher {
  close(): Promise<void> | void;
}

let session: AgentSession | undefined;
let sessionRuntime: Awaited<ReturnType<typeof openWorkerSession>> | undefined;
let toolkit: WorkerToolkit | undefined;
let authChannel: ReturnType<typeof ownerAuth> | undefined;
let ownsChannel = false;
let ownedAgent: CloseableDispatcher | undefined;
let unsubscribe: (() => void | Promise<void>) | undefined;
let unsubscribeRetry: (() => void | Promise<void>) | undefined;
let cancelWitness: (() => void) | undefined;
let createdFile: (SessionFileProof & { entry: string }) | undefined;
let unsubscribeInputs: (() => void | Promise<void>) | undefined;
let inputs: ReturnType<typeof conversationInputs> | undefined;
let modelState: WorkerModelState | undefined;
let emitter: CaptureEmitter | undefined;
let capture: SdkCapture | undefined;
let ingress: ToolIngress | undefined;
let stdoutFailureListener: (() => void) | undefined;
let sigtermHandler: (() => void) | undefined;
let bytes = 0;
let inputBytes = 0;
let sdkEvents = 0;
let modelOutputBytes = 0;
let stage = "guards";
let failure: { stage: string; class: string } | undefined;
let terminalStopReason = "UNKNOWN";
// The provider's words for the failed model request this worker ends on.
let providerReason = "";
let planning: RouteSession | undefined;
let describeProvider: (value: unknown) => string = () => "";
let preflight = "UNKNOWN";
let cleanupFailures = 0; // Bit flags: unsubscribe=1, abort=2, session/tool dispose=4, owned close=8.
let pendingAbort: Promise<void> | undefined;
let autoTitle: ConversationAutoTitle | undefined;
let mainTurnComplete = false;
let cleanupSettled = false;
const fail = (where: string, category: string): void => {
  const first = failure === undefined;
  failure ??= { stage: where, class: category };
  process.exitCode = 1;
  if (first) {
    // Prompt/preflight/terminal failure is distinct from a capture failure.
    // A normal provider error can have a completely retained error message.
    if (
      emitter?.state.position.workerSeq &&
      !emitter.state.position.final &&
      !emitter.broken
    ) {
      try {
        void emitter
          .emit({
            kind: "worker-failure",
            code:
              category === "coordinator-tool-loop"
                ? "coordinator-tool-loop"
                : where === "cleanup"
                  ? "cleanup"
                  : where === "network"
                    ? "network"
                    : [
                          "prompt",
                          "preflight",
                          "assistant-final",
                          "auth-model",
                        ].includes(where)
                      ? "prompt"
                      : "capture",
          })
          .catch(() => {});
      } catch {
        /* A failed capture cannot fabricate a failure receipt. */
      }
    }
    // A cleanup promise can remain unsettled after all native handles close.
    // Preserve the observed failure before awaiting it, without claiming cleanup.
    try {
      emitFailure();
    } catch {
      // Diagnostic I/O must not expose an exception or repair failed work.
    }
  }
};
function refuse(where: string, category: string): never {
  fail(where, category);
  throw new Error("Worker refused");
}
const abortSession = async (): Promise<void> => {
  try {
    await session?.abort();
  } catch {
    cleanupFailures |= 2;
    fail("cleanup", "cleanup-failure");
  }
};
const abortForFailure = (): void => {
  // A stopped or failed turn delivers no further message.
  try {
    inputs?.stop();
  } catch {
    fail("cleanup", "cleanup-failure");
  }
  void autoTitle?.abort();
  // Attach a rejection handler immediately, including synchronous SDK throws.
  // Do not let fire-and-forget abort print a secret-bearing unhandled rejection.
  pendingAbort ??= abortSession();
};
/** The project's Pi session a browser turn writes, as the terminal shares it:
 * continued from the entry the browser showed, so a session that moved on
 * meanwhile gains a branch. Pi records the model and thinking level only when
 * a session starts; a continued one records a change so a resume keeps it. */
const openConversation = (
  SessionManagerClass: typeof PiSessionManager,
  target: ConversationTarget,
  cwd: string,
  model: { provider: string; id: string },
  thinkingLevel: ModelSelection["thinking"],
): PiSessionManager => {
  let manager: PiSessionManager;
  if (target.file === null) {
    manager = SessionManagerClass.create(cwd, target.dir, { id: target.id });
    manager.appendCustomEntry(WEBUI_SESSION_ENTRY, {});
  } else {
    terminateLastLine(target.file);
    manager = SessionManagerClass.open(target.file, target.dir, cwd);
    if (manager.getSessionId() !== target.id)
      refuse("session", "session-mismatch");
    if (target.head === null) manager.resetLeaf();
    else if (!manager.getEntry(target.head)) refuse("session", "stale-head");
    else manager.branch(target.head);
  }
  const context = manager.buildSessionContext();
  if (context.messages.length) {
    if (
      context.model?.provider !== model.provider ||
      context.model?.modelId !== model.id
    )
      manager.appendModelChange(model.provider, model.id);
    if (
      context.thinkingLevel !== thinkingLevel &&
      manager.getBranch().some((e) => e.type === "thinking_level_change")
    )
      manager.appendThinkingLevelChange(thinkingLevel);
  }
  return manager;
};
const emitFailure = (): void => {
  // Fixed labels and primitives, plus one piece of provider text: its reason
  // for the failed model request, already redacted with this worker's
  // credentials and bounded. Never exception text, response headers, payloads,
  // usage or tool contents.
  const line = `${JSON.stringify({
    ...failure,
    outcome: "failed",
    sdkEvents: sdkEvents,
    inputBytes: Math.min(inputBytes, 128 * 1024 + 1),
    modelOutputBytes: modelOutputBytes,
    protocolBytes: bytes + (emitter?.state.bytes ?? 0),
    terminalStopReason,
    preflight,
    requestPrepared: modelState?.requestPrepared ?? false,
    actualResponseStatus: modelState?.actualResponseStatus ?? "UNKNOWN",
    retryAttempts: modelState?.retryAttempts ?? 0,
    ...(failure?.class === "model-request-failed" &&
    (providerReason || modelState?.reason)
      ? { error: providerReason || modelState?.reason }
      : {}),
    ...(failure?.class === "route-not-accepted" && planning?.stop
      ? { routeNotice: describeProvider(planning.stop) }
      : {}),
    cleanupFailures,
    cleanupSettled,
  })}\n`;
  // Fixed-size diagnostics, independent of cumulative protocol traffic.
  const write = (text: string): void => {
    bytes += Buffer.byteLength(text);
    process.stderr.write(text);
  };
  if (Buffer.byteLength(line) <= 1024) write(line);
  if (cleanupSettled)
    write("SDK worker failed or returned an incomplete result.\n");
};
try {
  if (
    process.env.CADENCE_SUBAGENT_CHILD !== "1" ||
    process.env.PI_OFFLINE !== "1"
  )
    refuse("guards", "guards-required");
  const standby = process.env.CADENCE_STANDBY_WORKER === "1";
  delete process.env.CADENCE_STANDBY_WORKER;
  // Stop and timeout signal the process group. Register before waiting on
  // stdin so an idle pre-warmed worker exits promptly on SIGTERM too.
  sigtermHandler = () => {
    if (!session) process.exit(143);
    abortForFailure();
  };
  process.once("SIGTERM", sigtermHandler);
  // Preload static runtime dependencies while waiting for the stdin envelope.
  // Pure ESM module imports only: no network, credentials, or dispatcher setup.
  const undiciPromise = import("undici").catch(() => undefined);
  // Only the parent's validated uppercase projection is input here. Capture in
  // RAM before asynchronous setup; literal auth.env is never process routing.
  let proxy:
    | { httpProxy: string; httpsProxy: string; noProxy: string }
    | undefined;
  try {
    const httpProxy = process.env.HTTP_PROXY;
    const httpsProxy = process.env.HTTPS_PROXY;
    const optIn = process.env.NODE_USE_ENV_PROXY;
    if (
      httpProxy !== undefined ||
      httpsProxy !== undefined ||
      optIn !== undefined
    ) {
      if (
        typeof httpProxy !== "string" ||
        !httpProxy ||
        typeof httpsProxy !== "string" ||
        httpProxy !== httpsProxy ||
        optIn !== "1"
      )
        refuse("network", "unsupported-network");
      proxy = { httpProxy, httpsProxy, noProxy: "" };
    }
  } catch {
    refuse("network", "unsupported-network");
  }
  stage = "parse";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    inputBytes += buffer.length;
    if (inputBytes > 128 * 1024) refuse("parse", "input-bound");
    chunks.push(buffer);
  }
  // An idle standby worker whose stdin was closed without a request exits cleanly.
  if (inputBytes === 0 && standby) {
    cleanupSettled = true;
    process.removeListener("SIGTERM", sigtermHandler);
    if (process.connected) process.disconnect();
    process.exit(0);
  }
  const parsed = parseWireJson(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    LIMITS.workerRequestBytes,
  );
  const parsedObj =
    typeof parsed === "object" && parsed !== null ? parsed : ({} as object);
  const envelope = closed(parsed, [
    "request",
    "cwd",
    "model",
    "auth",
    ...(Object.hasOwn(parsedObj, "runtime") ? ["runtime"] : []),
    ...["ownerAuth", "engineer", "agentDir", "visual", "imageModel"].filter(
      (key) => Object.hasOwn(parsedObj, key),
    ),
    ...(Object.hasOwn(parsedObj, "conversation") ? ["conversation"] : []),
    ...(Object.hasOwn(parsedObj, "investigation") ? ["investigation"] : []),
  ]);
  const rawConversation = envelope.conversation;
  const conversation =
    rawConversation === undefined
      ? null
      : closed(rawConversation, [
          "session",
          "agentDir",
          ...(typeof rawConversation === "object" &&
          rawConversation !== null &&
          Object.hasOwn(rawConversation, "payload")
            ? ["payload"]
            : []),
          ...(typeof rawConversation === "object" &&
          rawConversation !== null &&
          Object.hasOwn(rawConversation, "coordinator")
            ? ["coordinator"]
            : []),
        ]);
  const rawTarget = conversation
    ? closed(conversation.session, ["id", "dir", "file", "head"])
    : null;
  if (
    conversation &&
    (!rawTarget ||
      typeof conversation.agentDir !== "string" ||
      typeof rawTarget.id !== "string" ||
      !rawTarget.id ||
      typeof rawTarget.dir !== "string" ||
      !rawTarget.dir ||
      !(rawTarget.file === null || typeof rawTarget.file === "string") ||
      !(rawTarget.head === null || typeof rawTarget.head === "string"))
  )
    refuse("parse", "invalid-conversation");
  const target = rawTarget as ConversationTarget | null;
  const investigation =
    envelope.investigation === undefined
      ? null
      : closed(envelope.investigation, ["roots"]);
  if (
    investigation &&
    (!Array.isArray(investigation.roots) ||
      investigation.roots.length < 1 ||
      investigation.roots.length > 8 ||
      investigation.roots.some(
        (p) => typeof p !== "string" || !p || p.length > 4096,
      ))
  )
    refuse("parse", "invalid-investigation");
  const publicRequest = decodeWorkerPublicRequest(envelope.request);
  const coordinator = conversation?.coordinator === true;
  const engineer = envelope.engineer !== undefined;
  const image = envelope.imageModel as ImageModel<ImageApi> | undefined;
  if (
    image !== undefined &&
    (!engineer ||
      conversation ||
      envelope.ownerAuth !== true ||
      publicRequest.purpose !== "edit" ||
      typeof envelope.agentDir !== "string" ||
      image?.type !== "image" ||
      !image.id ||
      !image.provider ||
      !image.api ||
      !image.baseUrl ||
      image.headers !== undefined)
  )
    refuse("auth-model", "auxiliary-model-not-authorized");
  if (
    conversation?.coordinator !== undefined &&
    (!coordinator || !process.send || publicRequest.purpose !== "research")
  )
    refuse("parse", "invalid-coordinator");
  const request = {
    ...envelope,
    kind: publicRequest.purpose === "edit" ? "code" : "research",
    prompt: publicRequest.prompt,
    instructions: publicRequest.instructions,
    thinkingLevel: publicRequest.model.thinking,
  };
  stage = "auth-model";
  const cwd = envelope.cwd;
  const auth = envelope.auth as WorkerAuthInput | undefined;
  const { kind, prompt, instructions, thinkingLevel } = request;
  if (
    !auth?.ok ||
    typeof cwd !== "string" ||
    typeof prompt !== "string" ||
    typeof instructions !== "string" ||
    !["code", "research"].includes(kind)
  )
    refuse("auth-model", "invalid-request");
  if (Object.keys(auth.env ?? {}).some((name) => isForbiddenFileEnvName(name)))
    refuse("auth-model", "unsupported-auth");
  const rawModel = envelope.model as Model<Api>;
  const model: Model<Api> = {
    ...rawModel,
    baseUrl: auth.baseUrl ?? rawModel.baseUrl,
  };
  delete model.headers; // Parent auth already resolved these. Never config-interpolate literal credentials.
  let validApi = false;
  try {
    validApi = decodeModelApi(model.api) === publicRequest.model.api;
  } catch {
    validApi = false;
  }
  if (
    !validApi ||
    typeof model.provider !== "string" ||
    typeof model.id !== "string" ||
    model.id !== publicRequest.model.model ||
    model.provider !== publicRequest.model.provider
  )
    refuse("auth-model", "unsupported-model");
  const rawAgentDir = conversation?.agentDir ?? envelope.agentDir;
  const sdkAgentDir =
    typeof rawAgentDir === "string"
      ? rawAgentDir
      : process.env.PI_CODING_AGENT_DIR;
  const sdk = await loadPiSdk(sdkAgentDir, process.env);
  const {
    createAgentSession,
    createCodingTools,
    createExtensionRuntime,
    createLocalBashOperations,
    createLocalPowerShellOperations,
    createPowerShellTool,
    createReadOnlyTools,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    VERSION,
  } = sdk.codingAgent;
  const { createProvider, InMemoryCredentialStore, InMemoryModelsStore } =
    sdk.piAi;
  stage = "settings";
  const workerRuntime =
    envelope.runtime === undefined
      ? resolveWorkerRuntime(
          SettingsManager.inMemory(),
          model,
          defaultWorkerTools(
            { createCodingTools, createReadOnlyTools, createPowerShellTool },
            cwd,
          ),
        )
      : decodeWorkerRuntime(envelope.runtime);
  let visual: VisualReview | undefined;
  if (envelope.visual !== undefined && envelope.visual !== "isolate") {
    const paths = envelope.visual;
    if (
      conversation ||
      envelope.ownerAuth !== true ||
      publicRequest.purpose !== "verify" ||
      !investigation ||
      !Array.isArray(paths) ||
      !paths.length ||
      paths.length > 64 ||
      paths.some((p) => !validAssetPath(p, true))
    )
      refuse("parse", "invalid-visual-review");
    const issue = visualRefusal(model, workerRuntime, !!proxy);
    if (issue) refuse("preflight", issue);
    visual = new VisualReview(
      (investigation.roots as string[])[0],
      paths,
      model.baseUrl,
      sdk.codingAgent.resizeImage,
      workerRuntime.settings.images.autoResize,
    );
  }
  stage = "network";
  try {
    // SDK settings supply request timeouts, not the CLI's dispatcher setup.
    // Own both direct and proxy stream-idle timeouts in this disposable child.
    // The dispatcher carries inert 'error' listeners so undici socket errors
    // cannot crash this child and skip its finally cleanup.
    const { setGlobalDispatcher, getGlobalDispatcher } =
      (await undiciPromise) ?? (await import("undici"));
    if (
      typeof setGlobalDispatcher !== "function" ||
      typeof getGlobalDispatcher !== "function"
    )
      refuse("network", "unsupported-network");
    const idleTimeoutMs = image
      ? Math.max(
          workerRuntime.settings.httpIdleTimeoutMs,
          IMAGE_REQUEST_TIMEOUT_MS,
        )
      : workerRuntime.settings.httpIdleTimeoutMs;
    const timeouts = {
      headersTimeout: idleTimeoutMs,
      bodyTimeout: idleTimeoutMs,
    };
    const dispatcher = createWorkerDispatcher(proxy, timeouts);
    ownedAgent = dispatcher;
    // Retain ownership even when installation or its identity check fails.
    setGlobalDispatcher(dispatcher);
    if (getGlobalDispatcher() !== dispatcher)
      refuse("network", "unsupported-network");
  } catch {
    refuse("network", "unsupported-network");
  }
  stage = "setup";
  const secretApiKey = (source: { apiKey?: string; baseUrl?: string }) =>
    isLoopbackPlaceholderApiKey(
      model.provider,
      source.apiKey,
      source.baseUrl ?? model.baseUrl,
    )
      ? ""
      : (source.apiKey ?? "");
  const secrets: string[] = [
    secretApiKey(auth),
    ...Object.values(auth.headers ?? {}).filter(
      (v): v is string => typeof v === "string",
    ),
    ...Object.values(auth.env ?? {}),
    ...(proxy ? [proxy.httpProxy] : []),
  ];
  if (
    envelope.ownerAuth !== undefined &&
    (envelope.ownerAuth !== true || !process.send)
  )
    refuse("parse", "invalid-auth-channel");
  ownsChannel = coordinator || envelope.ownerAuth === true;
  if (envelope.ownerAuth === true) {
    let secretBytes = secrets.reduce((n, s) => n + Buffer.byteLength(s), 0);
    authChannel = ownerAuth(
      process as Parameters<typeof ownerAuth>[0],
      (next) => {
        for (const value of [
          image ? next.apiKey : secretApiKey(next),
          ...Object.values(next.headers ?? {}),
          ...Object.values(next.env ?? {}),
        ]) {
          if (typeof value !== "string" || !value || secrets.includes(value))
            continue;
          const size = Buffer.byteLength(value);
          if (secretBytes + size > LIMITS.workerRequestBytes * 2) {
            fail("auth-model", "auth-unavailable");
            abortForFailure();
            return;
          }
          secretBytes += size;
          secrets.push(value);
        }
      },
      (category) => {
        if (!mainTurnComplete) fail("auth-model", category);
      },
    );
    process.once("disconnect", () => {
      if (session && !cleanupSettled) abortForFailure();
    });
  }
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  // Pi's ModelRuntime invokes auth.resolve() multiple times within a few ms
  // during a single session startup + prompt dispatch. Coalesce those burst
  // calls onto one parent IPC round-trip (invalidated on retry, compaction, or
  // any subsequent prompt) so owner liveness/freshness checks run once per
  // model request instead of 4x back-to-back.
  const AUTH_BURST_MS = 1000;
  let cachedOwnerAuth: { payload: OwnerAuthPayload; at: number } | undefined;
  let pendingOwnerAuth: Promise<OwnerAuthPayload> | undefined;
  const invalidateOwnerAuth = () => {
    cachedOwnerAuth = undefined;
  };
  const resolveOwnerAuth = async (): Promise<OwnerAuthPayload> => {
    if (!authChannel) return auth as OwnerAuthPayload;
    const now = performance.now();
    if (cachedOwnerAuth && now - cachedOwnerAuth.at < AUTH_BURST_MS)
      return cachedOwnerAuth.payload;
    if (!pendingOwnerAuth) {
      pendingOwnerAuth = authChannel
        .resolve()
        .then((resolved) => {
          cachedOwnerAuth = { payload: resolved, at: performance.now() };
          return resolved;
        })
        .finally(() => {
          pendingOwnerAuth = undefined;
        });
    }
    return pendingOwnerAuth;
  };
  const ownerAuthResolver = {
    name: "Resolved parent request",
    resolve: async () => {
      const current = await resolveOwnerAuth();
      return {
        auth: {
          apiKey: current.apiKey,
          headers: current.headers,
          baseUrl: current.baseUrl,
        },
        env: current.env,
      };
    },
  };
  const builtinProvider = runtime.getProvider?.(model.provider);
  let chatProvider: Provider;
  if (
    builtinProvider &&
    typeof builtinProvider.stream === "function" &&
    typeof builtinProvider.streamSimple === "function" &&
    (!builtinProvider.chatApis ||
      builtinProvider.chatApis.includes(model.api as Api))
  ) {
    chatProvider = {
      ...builtinProvider,
      id: model.provider,
      getModels: () => [model],
      getAllModels: () => [model],
      auth: { apiKey: ownerAuthResolver },
    };
  } else {
    let api: unknown;
    try {
      api = await loadPiAiApi(sdk, model.api);
    } catch {
      refuse("auth-model", "unsupported-model");
    }
    if (!api) refuse("auth-model", "unsupported-model");
    chatProvider = createProvider({
      id: model.provider,
      models: [model],
      api: api as Parameters<typeof createProvider>[0]["api"],
      auth: { apiKey: ownerAuthResolver },
    });
  }
  const providers =
    engineer && !conversation && publicRequest.purpose === "edit"
      ? engineerProviders(
          runtime,
          model,
          chatProvider,
          createProvider,
          image
            ? {
                model: image,
                resolve: async (ticket) => {
                  if (!authChannel)
                    refuse("auth-model", "auxiliary-model-not-authorized");
                  const current = await authChannel.resolve(ticket);
                  if (
                    Object.keys(current.env ?? {}).some(isForbiddenFileEnvName)
                  )
                    refuse("auth-model", "unsupported-auth");
                  return current;
                },
              }
            : undefined,
          (category) => fail("auth-model", category),
          { secrets: () => secrets },
        )
      : undefined;
  if (!providers) runtime.registerNativeProvider(chatProvider);
  const extensionRuntime = createExtensionRuntime();
  const resourceLoader: ResourceLoader = {
    getExtensions: () => ({
      extensions: [],
      errors: [],
      runtime: extensionRuntime,
    }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    // Keep common readonly guidance ahead of role/checkout-specific placement.
    getSystemPrompt: () =>
      toolkit?.instructions
        ? `${toolkit.instructions}\n\n${instructions}`
        : instructions,
    getSystemPromptSource: () => undefined,
    // Conversation workers mount dynamic turn/project context in Pi's
    // appendSystemPrompt section so static instructions stay under 16KiB
    // and Pi's shared session JSONL records only the user's actual message.
    getAppendSystemPrompt: () =>
      conversation && publicRequest.context ? [publicRequest.context] : [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {
      throw new Error("Discovery disabled");
    },
  };
  const captureFailure = (): void => {
    fail("events", "event-projection-failed");
    abortForFailure();
  };
  emitter = new CaptureEmitter(
    publicRequest.childRunId,
    process.stdout,
    captureFailure,
    publicRequest,
  );
  capture = new SdkCapture(emitter, secrets);
  ingress = new ToolIngress(secrets, captureFailure, emitter.queue);
  stdoutFailureListener = captureFailure;
  process.stdout.on("error", stdoutFailureListener);
  stage = "session";
  const requestedThinkingLevel = thinkingLevel ?? "off";
  const workspace = bindWorkerWorkspace(
    cwd,
    (investigation?.roots as string[] | undefined) ?? [cwd],
  );
  const manager =
    conversation && target
      ? openConversation(
          SessionManager,
          target,
          workspace.cwd,
          model,
          requestedThinkingLevel,
        )
      : SessionManager.inMemory(workspace.cwd);
  const initial = envelope.engineer as EngineerTurn | undefined;
  if (
    engineer &&
    (publicRequest.purpose !== "edit" || !ownsChannel || conversation)
  )
    refuse("session", "invalid-engineer");
  if (publicRequest.purpose === "plan" || engineer) {
    if (conversation || !ownsChannel || !process.send)
      refuse("session", "route-check-unavailable");
    if (!engineer) planning = new RouteSession(secrets);
  }
  let firstUser: string | undefined;
  let delivery: Omit<WriterDelivery, "source"> | undefined;
  let multipleCalls = false;
  const routeClient =
    planning || engineer
      ? routeCheckClient(process, () => {
          fail("prompt", "route-check-unavailable");
          abortForFailure();
        })
      : undefined;
  const guard = coordinator
    ? new CoordinatorGuard({
        continuable: contextHasContinuableRun(publicRequest.context),
      })
    : undefined;
  toolkit = createWorkerToolkit({
    initial,
    visual,
    guard,
    checkRoute: routeClient
      ? (text, signal) => {
          if (multipleCalls)
            throw new Error(
              "Call the checkpoint alone, without other tool calls",
            );
          return routeClient(text, signal).then((next) => {
            if (next?.generation)
              throw new Error("Unexpected generation acknowledgment");
            if (next && engineer) modelState?.memory?.checkpoint(next.prompt);
            return next;
          });
        }
      : undefined,
    runtime: workerRuntime,
    workspace,
    purpose: publicRequest.purpose,
    coordinator,
    writerDelivery: () => {
      if (!delivery) return;
      if (target?.file)
        return { writer: { ...delivery, source: null }, pinned: false };
      if (createdFile && createdFile.entry === firstUser)
        return {
          writer: { ...delivery, source: createdFile.key },
          pinned: !!createdFile.release,
        };
    },
    reporting: !conversation && publicRequest.purpose === "edit",
    secrets,
    fail: captureFailure,
    createLocalBashOperations,
    createLocalPowerShellOperations,
    queue: emitter.queue,
  });
  const agentDir = conversation?.agentDir ?? envelope.agentDir;
  const rich =
    typeof agentDir === "string" &&
    !coordinator &&
    publicRequest.purpose === "edit";
  const options = {
    ...toolkit.sessionOptions,
    ...(publicRequest.purpose !== "edit"
      ? { excludeTools: ["edit", "write", "bash", "powershell"] }
      : {}),
    customTools: ingress.wrap(toolkit.definitions(), !rich),
    agentDir: typeof agentDir === "string" ? agentDir : workspace.cwd,
    model,
    modelRuntime: runtime,
    thinkingLevel: requestedThinkingLevel,
    resourceLoader,
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory(workerRuntime.settings, {
      projectTrusted: workerRuntime.projectTrusted,
    }),
  };
  const recovery =
    rich &&
    engineer &&
    !manager.isPersisted() &&
    workerRuntime.settings.retry.enabled &&
    workerRuntime.settings.retry.maxRetries > 0
      ? new EngineerRecovery(
          () =>
            !!(
              failure ||
              pendingAbort ||
              toolkit?.settled() ||
              ingress?.frames
            ),
        )
      : undefined;
  if (rich) {
    stage = "extensions";
    sessionRuntime = await openWorkerSession(
      options,
      !!conversation,
      toolkit,
      ingress,
      async (event) => {
        try {
          await capture?.event(event);
        } catch {
          captureFailure();
        } finally {
          ingress?.release(event);
        }
      },
      recovery,
      sdk.codingAgent,
      engineer && routeClient
        ? {
            check: routeClient,
            closed: () => !!(failure || pendingAbort || !process.connected),
          }
        : undefined,
      providers,
    );
    stage = "session";
  }
  const created = sessionRuntime ?? (await createAgentSession(options));
  session = created.session;
  const activeSession = session;
  let effectiveThinkingLevel: unknown;
  try {
    effectiveThinkingLevel = activeSession.thinkingLevel;
  } catch {
    refuse("session", "model-substitution");
  }
  if (
    created.modelFallbackMessage ||
    activeSession.model?.id !== model.id ||
    activeSession.model?.provider !== model.provider ||
    activeSession.model?.api !== model.api ||
    effectiveThinkingLevel !== requestedThinkingLevel
  )
    refuse("session", "model-substitution");
  if (sessionRuntime) {
    stage = "extensions";
    await activeSession.bindExtensions({
      mode: "print",
      onError: ({ event }) => {
        if (
          providers &&
          (event === "session_start" || event === "register_provider")
        )
          fail(
            "extensions",
            event === "register_provider"
              ? "provider-registration-conflict"
              : "extension-initialization-failed",
          );
      },
    });
    stage = "session";
  }
  if (providers) {
    await providers.preflight();
    if (failure) throw new Error("Engineer preflight refused");
  }
  // Ordinary browser conversations keep interactive Pi semantics.
  if (!conversation || coordinator)
    bindWorkerImageBudget(
      activeSession.agent,
      {
        ...workerRuntime.settings.images,
        ...(envelope.visual === "isolate" ? { blockImages: true } : {}),
        supportsImages: model.input?.includes("image"),
        limits: model.inputLimits?.images,
      },
      sdk.codingAgent.resizeImage,
      (stats) => {
        if (modelState) modelState.projection = stats;
      },
    );
  const activeTools = activeSession.getActiveToolNames();
  if (
    (!rich && activeTools.length !== toolkit.active().length) ||
    toolkit.active().some((name) => !activeTools.includes(name))
  )
    refuse("session", "tool-substitution");
  if (
    conversation &&
    typeof runtime.streamSimple === "function" &&
    typeof manager.getSessionName === "function" &&
    typeof manager.appendSessionInfo === "function"
  ) {
    autoTitle = createConversationAutoTitle({
      model,
      complete: (targetModel, context, streamOptions) =>
        runtime
          .streamSimple(targetModel, context, {
            ...streamOptions,
            maxRetries: 0,
          })
          .result(),
      session: manager,
      sanitize: (title) =>
        sanitizeText(title, secrets) === title ? title : null,
    });
  }
  // What a provider said about a failed request, as it may leave this worker:
  // one line, without this worker's credentials, within its bound. Failing to
  // keep it is never a failure of the worker.
  const providerWords = (value: unknown): string => {
    if (typeof value !== "string") return "";
    try {
      // A diagnostic may echo a signed URL, headers or a serialized request.
      // Keep only the preceding explanation, not arbitrary provider fields.
      const prefix = value
        .slice(0, 4096)
        .split(/https?:\/\/|\{|\b(?:headers|authorization)\s*[:=]/iu, 1)[0];
      const line = sanitizeText(prefix, secrets)
        .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
        .trim();
      return Buffer.from(line)
        .subarray(0, MODEL_FAILURE_BYTES)
        .toString("utf8")
        .replace(/\ufffd+$/u, "");
    } catch {
      return "";
    }
  };
  describeProvider = providerWords;
  const activeEmitter = emitter;
  const activeModelState = new WorkerModelState(
    (event) => activeEmitter.emit(event),
    captureFailure,
    providerWords,
    sdk.codingAgent.estimateTokens,
  );
  activeModelState.recovery = recovery;
  if (!conversation)
    activeModelState.retry = new WorkerRetry(options.settingsManager, sdk.piAi);
  modelState = activeModelState;
  unsubscribeRetry = activeSession.subscribe((event) => {
    // AgentSession forwards message_end immediately before its synchronous
    // append; the core subscriber below sees the written entry afterwards.
    if (event.type === "message_end") autoTitle?.beginMessageEnd();
    if (
      coordinator &&
      target?.file === null &&
      !firstUser &&
      event.type === "message_end" &&
      event.message.role === "user"
    ) {
      cancelWitness?.();
      cancelWitness = witnessFirstAppend(
        manager,
        event.message,
        (proof, entry) => {
          createdFile = { ...proof, entry };
        },
      );
    }
    if (
      event.type === "turn_end" ||
      event.type === "auto_retry_start" ||
      event.type === "summarization_retry_attempt_start" ||
      event.type === "compaction_start"
    )
      invalidateOwnerAuth();
    activeModelState.event(event);
    if (!conversation && event.type === "compaction_start")
      return activeEmitter
        .emit({ kind: "compaction-start" })
        .catch(captureFailure);
  });
  // AgentSession alone retries a failed model response. No provider retries,
  // second prompt, worker restart, model substitution or tool replay.
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = async (selected, context, options) => {
    const state = modelState;
    const current = session;
    if (!state || !current) refuse("session", "model-substitution");
    const summary = current.isCompacting;
    if (!summary) await state.beginRequest();
    if (failure) refuse("events", "event-projection-failed");
    if (
      selected.id !== model.id ||
      selected.provider !== model.provider ||
      selected.api !== model.api ||
      current.thinkingLevel !== requestedThinkingLevel
    )
      refuse("session", "model-substitution");
    // Wrapping agent.streamFunction hides it from Pi's internal
    // runtimeStreamFunctions WeakMap, so compaction/summarization calls pass
    // pre-resolved credentials in options. Strip them so ModelRuntime always
    // resolves fresh owner auth on every attempt and retry.
    const {
      apiKey: _apiKey,
      headers: _headers,
      env: _env,
      ...restOptions
    } = (options ?? {}) as Record<string, unknown>;
    const snapshot = {
      ...restOptions,
      maxRetries: 0,
    } as NonNullable<typeof options>;
    if (visual) {
      snapshot.transport = "sse";
      snapshot.fetch = visual.transport(summary ? [] : context.messages);
    }
    // A summary may have its own cancellable Pi retries. Do not let its
    // status, timing or callbacks replace those of the interrupted request.
    if (summary)
      return stream(
        selected,
        !conversation || coordinator ? projectSummaryImages(context) : context,
        snapshot,
      );
    const { onPayload, onResponse, onProviderStreamEvent } = snapshot;
    const observe =
      snapshot.sessionId === current.sessionId
        ? state.startActivity(
            context.messages,
            selected.contextWindow,
            (messages) => {
              context = { ...context, messages };
            },
          )
        : undefined;
    snapshot.onProviderStreamEvent = function (this: unknown, ...args) {
      observe?.();
      return onProviderStreamEvent == null
        ? undefined
        : Reflect.apply(onProviderStreamEvent, this, args);
    };
    snapshot.onPayload = function (this: unknown, ...args) {
      // Preparation is not proof of sending, an HTTP response or inference.
      state.requestPrepared = true;
      observe?.payload();
      return onPayload == null
        ? undefined
        : Reflect.apply(onPayload, this, args);
    };
    snapshot.onResponse = function (this: unknown, ...args) {
      // Observation must not bypass the original callback, even for a bad peer.
      // Public HTTP hook only; WS transports may never report a status here.
      state.actualResponseStatus = "UNKNOWN";
      try {
        const status = (args[0] as { status?: unknown } | undefined)?.status;
        if (
          typeof status === "number" &&
          Number.isInteger(status) &&
          status >= 100 &&
          status <= 599
        )
          state.actualResponseStatus = status;
      } catch {
        // Do not inspect/coerce the response or exception.
      }
      try {
        observe?.response(state.actualResponseStatus, args[0]?.headers);
      } catch {
        // A malformed optional header must not interrupt the provider callback.
        observe?.response(state.actualResponseStatus);
      }
      return onResponse == null
        ? undefined
        : Reflect.apply(onResponse, this, args);
    };
    if (observe && state.recovery && snapshot.signal)
      return state.recovery.request(snapshot.signal, (signal) =>
        stream(selected, context, { ...snapshot, signal }),
      );
    return stream(selected, context, snapshot);
  };
  // Public awaited core subscription, not synchronous AgentSession forwarding.
  if (
    typeof activeSession.agent.subscribe !== "function" ||
    !["parallel", "sequential"].includes(activeSession.agent.toolExecution)
  )
    refuse("session", "capture-unsupported");
  activeSession.agent.toolExecution = "sequential";
  if (activeSession.agent.toolExecution !== "sequential")
    refuse("session", "capture-unsupported");
  if (conversation && process.send) {
    const activeInputs = conversationInputs(
      process as unknown as ConversationInputChannel,
      activeSession,
      (category) => {
        fail("events", category);
        abortForFailure();
      },
    );
    inputs = activeInputs;
    unsubscribeInputs = activeSession.subscribe((event) =>
      activeInputs.event(event),
    );
  }
  guard?.bind(activeSession.agent, () =>
    fail("prompt", "coordinator-tool-loop"),
  );
  const activeCapture = capture;
  const activeIngress = ingress;
  // The browser message whose entries Pi is writing: this run's own, then
  // each one sent into it, from the moment Pi writes that message.
  let command = publicRequest.runId;
  let initialLeaf = conversation ? manager.getLeafId() : null;
  let recordedUser: string | null = null;
  unsubscribe = activeSession.agent.subscribe(async (event) => {
    try {
      sdkEvents++;
      // A stop requested before this run existed found nothing to abort.
      if (pendingAbort && own(event, "type") === "agent_start")
        void abortSession();
      if (own(event, "type") === "message_update") {
        const update = own(event, "assistantMessageEvent");
        const type = own(update, "type");
        if (type === "text_delta") {
          const delta = own(update, "delta");
          if (typeof delta !== "string") throw new Error("Malformed SDK event");
          modelOutputBytes += Buffer.byteLength(delta);
        }
      }
      if (own(event, "type") === "message_end") {
        const message = own(event, "message");
        const messageRole = own(message, "role");
        if (
          conversation &&
          typeof messageRole === "string" &&
          ["user", "assistant", "toolResult"].includes(messageRole)
        ) {
          // Public core subscribers are awaited in registration order. The
          // AgentSession's earlier subscriber has persisted this message.
          // Each boundary names this worker's own prefix; a terminal append
          // after it is never claimed by walking arbitrary descendants.
          const entry = manager.getLeafEntry();
          if (
            entry?.type !== "message" ||
            entry.message.role !== messageRole ||
            entry.id === initialLeaf
          )
            refuse("events", "event-projection-failed");
          if (messageRole === "user") {
            if (recordedUser !== null) {
              // Within a reply Pi delivers only the steers it was handed, in
              // that order: this message is the oldest one outstanding.
              const steered = inputs?.delivered();
              if (!steered) refuse("events", "event-projection-failed");
              command = steered.id;
            }
            guard?.reset();
            recordedUser = entry.id;
          }
          if (recordedUser === null)
            refuse("events", "event-projection-failed");
          if (!activeCapture.messageId)
            refuse("events", "event-projection-failed");
          manager.appendCustomEntry(BROWSER_COMMAND_ENTRY, {
            captureMessageId: activeCapture.messageId,
            ...(activeCapture.resultCallId
              ? { captureResultCallId: activeCapture.resultCallId }
              : {}),
            commandId: command,
            userId: recordedUser,
            ...(command === publicRequest.runId
              ? {}
              : { run: publicRequest.runId }),
          });
          if (messageRole === "user") {
            firstUser ??= recordedUser;
            delivery = {
              run: publicRequest.runId,
              command,
              user: recordedUser,
            };
            autoTitle?.markUserPersisted();
            autoTitle?.endMessageEnd();
            const userContent = extractTitleMessageContent(
              own(message, "content"),
            );
            autoTitle?.startTurn(userContent.text, userContent.hasImages);
          } else {
            autoTitle?.endMessageEnd();
          }
        } else {
          autoTitle?.endMessageEnd();
        }
        if (messageRole === "assistant") {
          const content = own(message, "content");
          multipleCalls =
            Array.isArray(content) &&
            content.filter((item) => own(item, "type") === "toolCall").length >
              1;
          const reason = own(message, "stopReason");
          visual?.assistantEnd(reason);
          providerReason =
            reason === "error"
              ? describeProvider(own(message, "errorMessage"))
              : "";
          terminalStopReason =
            typeof reason === "string" &&
            [
              "pending",
              "stop",
              "length",
              "toolUse",
              "error",
              "aborted",
              "deferred",
            ].includes(reason)
              ? reason
              : "UNKNOWN";
        }
      }
      if (failure) return;
      activeModelState.observe(event);
      await activeCapture.event(event);
      planning?.observe(event);
      if (planning?.stop) {
        fail("prompt", "route-not-accepted");
        abortForFailure();
      }
    } catch {
      fail("events", "event-projection-failed");
      abortForFailure();
    } finally {
      try {
        activeIngress.release(event);
      } catch {
        fail("events", "event-projection-failed");
        abortForFailure();
      }
    }
  });
  stage = "ready";
  await activeEmitter.emit({
    kind: "ready",
    requestProtocol: 2,
    runtime: {
      sdkVersion: VERSION,
      workerHash: createHash("sha256")
        .update(readFileSync(new URL(import.meta.url)))
        .digest("hex"),
    },
  });
  stage = "prompt";
  let images: ImageContent[] | undefined;
  let body = prompt;
  if (
    Boolean(publicRequest.imageCount || publicRequest.promptRef) !==
    Boolean(conversation?.payload)
  )
    throw new Error("Missing conversation payload");
  if (conversation?.payload !== undefined) {
    const descriptor = closed(conversation.payload, ["bytes", "sha256"]);
    if (
      typeof descriptor.bytes !== "number" ||
      !Number.isSafeInteger(descriptor.bytes) ||
      descriptor.bytes < 1 ||
      typeof descriptor.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(descriptor.sha256) ||
      (publicRequest.imageCount && !model.input?.includes("image"))
    )
      throw new Error("Invalid conversation payload");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of createReadStream(null as unknown as PathLike, {
      fd: 3,
    })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > descriptor.bytes)
        throw new Error("Conversation payload exceeds bound");
      chunks.push(buffer);
    }
    const payload = Buffer.concat(chunks);
    if (
      size !== descriptor.bytes ||
      createHash("sha256").update(payload).digest("hex") !== descriptor.sha256
    )
      throw new Error("Incomplete conversation payload");
    const { text, images: parsedImages } = closed(
      JSON.parse(payload.toString("utf8")),
      ["text", "images"],
    );
    if (publicRequest.promptRef)
      body = verifiedMessage(text, publicRequest.promptRef);
    else if (text !== null) throw new Error("Unexpected message payload");
    if (
      !Array.isArray(parsedImages) ||
      parsedImages.length !== (publicRequest.imageCount ?? 0)
    )
      throw new Error("Invalid images");
    const validatedImages: ImageContent[] = [];
    for (const image of parsedImages) {
      const entry = closed(image, ["type", "data", "mimeType"]);
      if (
        entry.type !== "image" ||
        typeof entry.data !== "string" ||
        typeof entry.mimeType !== "string"
      )
        throw new Error("Invalid image");
      const decoded = decodeImageBase64(entry.data);
      validateImageBytes(decoded, entry.mimeType);
      validatedImages.push({
        type: "image",
        data: entry.data,
        mimeType: entry.mimeType,
      });
    }
    if (validatedImages.length) images = validatedImages;
  }
  await activeCapture.context(
    { ...publicRequest, prompt: body },
    activeSession.systemPrompt,
  );
  const suppliedPrompt = [
    ...(conversation ? [] : [publicRequest.context]),
    ...(!conversation && kind !== "code"
      ? [
          `Investigation roots: ${JSON.stringify(workspace.roots)}. Relative file-tool paths use the first root; select other roots explicitly. Start with these paths rather than broad parent trees. There is no total runtime deadline. Report observed evidence, truncation and unresolved questions honestly.`,
        ]
      : []),
    ...publicRequest.handoff.inputs.map(
      (input) =>
        `Dependency ${input.assignmentId} (recorded input):\n${input.text}`,
    ),
    body,
  ]
    .filter(Boolean)
    .join("\n\n");
  if (!conversation) {
    const memory = new WorkerContext(
      suppliedPrompt,
      workerRuntime.settings.compaction.reserveTokens,
    );
    activeModelState.memory = memory;
    memory.bind(activeSession.agent);
  }
  await activeSession.prompt(suppliedPrompt, {
    ...(images ? { images } : {}),
    expandPromptTemplates: false,
    preflightResult: (accepted) => {
      const ok = accepted === "started";
      preflight = ok ? "accepted" : "rejected";
      if (!ok) fail("preflight", "preflight-rejected");
    },
  });
  for (;;) {
    stage = "assistant-final";
    if (!failure && terminalStopReason === "error")
      refuse(
        "assistant-final",
        recovery?.generationStopped
          ? "model-generation-stopped"
          : "model-request-failed",
      );
    if (
      failure ||
      pendingAbort ||
      (terminalStopReason !== "stop" &&
        !(terminalStopReason === "toolUse" && toolkit.settled())) ||
      activeIngress.frames !== 0
    )
      refuse("assistant-final", "terminal-incomplete");
    // Only a reply that ended normally is followed by a waiting message: it
    // is this worker's next prompt, never one Pi continues into by itself.
    const correction = planning?.correction();
    if (planning?.stop) refuse("prompt", "route-not-accepted");
    if (correction) {
      invalidateOwnerAuth();
      stage = "prompt";
      terminalStopReason = "UNKNOWN";
      await activeSession.prompt(correction, { expandPromptTemplates: false });
      continue;
    }
    const next = inputs?.next();
    if (!next) break;
    invalidateOwnerAuth();
    stage = "prompt";
    command = next.id;
    recordedUser = null;
    initialLeaf = manager.getLeafId();
    terminalStopReason = "UNKNOWN";
    await activeSession.prompt(next.text, { expandPromptTemplates: false });
  }
  mainTurnComplete = true;
  await autoTitle?.settle();
  if (failure || pendingAbort) refuse("assistant-final", "terminal-incomplete");
  await activeCapture.final(
    terminalStopReason === "toolUse" && toolkit.settled(),
  );
  await activeEmitter.drain();
} catch {
  // The stage is a location, not a complete diagnosis of an SDK/provider cause.
  fail(
    stage,
    stage === "parse"
      ? "parse-failed"
      : stage === "extensions"
        ? "extension-initialization-failed"
        : stage === "prompt" && preflight === "UNKNOWN" && !sdkEvents
          ? "prompt-preflight-failed"
          : "sdk-failure",
  );
} finally {
  cancelWitness?.();
  // No message arriving from here on is delivered.
  inputs?.close();
  const titleAborting = autoTitle?.abort();
  try {
    capture?.dispose();
  } catch {
    fail("cleanup", "cleanup-failure");
  }
  // Start and rejection-handle owned close BEFORE any potentially pending SDK
  // cleanup. Never restore or close the previous, unowned global dispatcher.
  const closing = (async () => {
    await titleAborting;
    if (!ownedAgent) return;
    try {
      await ownedAgent.close();
    } catch {
      cleanupFailures |= 8;
      fail("cleanup", "cleanup-failure");
    }
  })();
  const unsubscribing = Promise.all(
    [unsubscribeRetry, unsubscribeInputs, unsubscribe].map(
      async (stopListening) => {
        try {
          await stopListening?.();
        } catch {
          cleanupFailures |= 1;
          fail("cleanup", "cleanup-failure");
        }
      },
    ),
  );
  const aborting = session ? abortSession() : undefined;
  const disposing = (async () => {
    if (!session) return;
    try {
      if (sessionRuntime) await sessionRuntime.dispose();
      else await session.dispose();
    } catch {
      cleanupFailures |= 4;
      fail("cleanup", "cleanup-failure");
    }
  })();
  const closingTools = (async () => {
    try {
      await toolkit?.close();
    } catch {
      cleanupFailures |= 4;
      fail("cleanup", "cleanup-failure");
    }
  })();
  await Promise.all([
    closing,
    unsubscribing,
    pendingAbort,
    aborting,
    disposing,
    closingTools,
    emitter?.drain(),
  ]);
  createdFile?.release?.();
  // A final snapshot exists only after the actual cleanup attempts settle.
  if (stdoutFailureListener)
    process.stdout.removeListener("error", stdoutFailureListener);
  if (sigtermHandler) process.removeListener("SIGTERM", sigtermHandler);
  cleanupSettled = true;
  // Cleanup failures cannot become success, nor replace the first run failure.
  try {
    if (failure) emitFailure();
  } catch {
    // A failed diagnostic write cannot print an arbitrary exception or repair failure.
    process.exitCode = 1;
  }
  authChannel?.close();
  if (ownsChannel && process.connected) process.disconnect();
}
