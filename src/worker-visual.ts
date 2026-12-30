import { join } from "node:path";
import type {
  Api,
  ImageContent,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  resizeImage,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { IMAGE_LIMITS, validateImageBytes } from "./image-content.ts";
import type { VerifierVerdictSubmission } from "./service/contracts/epic.ts";
import { hash, PrivateFiles } from "./service/private-files.ts";
import { unverifiedVisual } from "./service/workflows/visual-evidence.ts";
import { PREVIEW } from "./tool-image-budget.ts";
import type { WorkerRuntime } from "./worker-model.ts";

function directLoopback(url: URL) {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}

/** No probe, fallback, proxy, browser credentials or WS path. These Pi HTTP
 * adapters support injection of the request fetch function. Catalog pricing
 * is a veto, not proof that a proxy running on the user's computer is free. */
export function visualRefusal(
  model: Model<Api>,
  runtime: WorkerRuntime,
  proxy: boolean,
) {
  if (
    !runtime.tools.readonly.includes("read") ||
    runtime.settings.images.blockImages
  )
    return "visual-reading-disabled";
  if (
    !model.input?.includes("image") ||
    model.inputLimits?.images?.maxPerRequest === 0 ||
    model.inputLimits?.images?.maxPerMessage === 0
  )
    return "visual-model-text-only";
  if (
    !["openai-completions", "openai-responses", "anthropic-messages"].includes(
      model.api,
    )
  )
    return "visual-transport-unsupported";
  const rates = model.cost;
  if (
    !rates ||
    (rates.imageOutput ?? 0) !== 0 ||
    [rates, ...(rates.tiers ?? [])].some(
      (r) =>
        r.input !== 0 ||
        r.output !== 0 ||
        r.cacheRead !== 0 ||
        r.cacheWrite !== 0,
    )
  )
    return "visual-model-not-unmetered";
  if (
    proxy ||
    !URL.canParse(model.baseUrl) ||
    !directLoopback(new URL(model.baseUrl))
  )
    return "visual-local-direct-only";
}

type Preview = { path: string; identity: string; preview: string };
type Projected = {
  source: Preview;
  id: string;
  index: number;
  image: ImageContent;
};

function imageUrl(value: unknown, image: ImageContent) {
  const prefix = `data:${image.mimeType};base64,`;
  return (
    typeof value === "string" &&
    value.length === prefix.length + image.data.length &&
    value.startsWith(prefix) &&
    value.endsWith(image.data)
  );
}

/** Inspect just the current tool batch in Pi's three HTTP encodings. Text,
 * tool arguments and earlier calls can all contain the exact same base64. */
function witnessRequest(
  body: string,
  projected: Projected[],
  count: number,
  received: Preview[],
) {
  let payload: { input?: unknown; messages?: unknown } | null;
  try {
    payload = JSON.parse(body);
  } catch {
    return;
  }
  const input = payload?.input;
  if (Array.isArray(input)) {
    let end = input.length;
    while (end && input[end - 1]?.type === "configuration_update") end--;
    const start = end - count;
    for (let i = start; i < end; i++) {
      const type = input[i]?.type;
      if (type !== "function_call_output" && type !== "custom_tool_call_output")
        return;
    }
    for (const { source, id, index, image } of projected) {
      const item = input[start + index];
      const output: unknown = item.output;
      if (
        item.call_id === id.split("|", 1)[0] &&
        Array.isArray(output) &&
        output.some(
          (block) =>
            block?.type === "input_image" && imageUrl(block.image_url, image),
        )
      )
        received.push(source);
    }
    return;
  }
  const messages = payload?.messages;
  if (!Array.isArray(messages)) return;
  const last = messages.at(-1);
  const content: unknown = last?.content;
  if (last?.role !== "user" || !Array.isArray(content)) return;
  if (content[0]?.type === "tool_result") {
    for (const { source, id, index, image } of projected) {
      const item = content[index];
      const output: unknown = item?.content;
      if (
        item?.type === "tool_result" &&
        item.tool_use_id === id &&
        !item.is_error &&
        Array.isArray(output) &&
        output.some(
          (block) =>
            block?.type === "image" &&
            block.source?.type === "base64" &&
            block.source.media_type === image.mimeType &&
            block.source.data === image.data,
        )
      )
        received.push(source);
    }
    return;
  }
  // Chat Completions detaches all tool images into one ordered user message.
  // With a missing attachment even identical previews become ambiguous.
  let end = messages.length - 1;
  if (messages[end - 1]?.role === "assistant" && !messages[end - 1].tool_calls)
    end--;
  const images = content.filter((block) => block?.type === "image_url");
  if (images.length !== projected.length) return;
  for (const [i, { source, id, index, image }] of projected.entries()) {
    const item = messages[end - count + index];
    if (
      item?.role === "tool" &&
      item.tool_call_id === id &&
      imageUrl(images[i].image_url?.url, image)
    )
      received.push(source);
  }
}

/** This object belongs to a single readonly verifier. Read success alone is not
 * a witness: match the actual post-budget pixels in the outgoing HTTP request
 * and wait for its successful assistant message before accepting a finding. */
export class VisualReview {
  private readonly reads = new Map<string, Preview | undefined>();
  private readonly seen = new Map<string, string>();
  private received: Preview[] = [];
  private readonly files: PrivateFiles;
  private readonly origin: string;
  private readonly paths: readonly string[];
  private readonly resize: typeof resizeImage;
  private readonly autoResize: boolean;

  constructor(
    root: string,
    paths: readonly string[],
    url: string,
    resize: typeof resizeImage,
    autoResize: boolean,
  ) {
    this.files = new PrivateFiles(root, false);
    this.paths = paths;
    this.origin = new URL(url).origin;
    this.resize = resize;
    this.autoResize = autoResize;
  }

  /** Keep the configured read capability and schema. Never use a default read
   * of an arbitrary path as an implicit visual review of a declared file. */
  bindRead(tool: ToolDefinition): ToolDefinition {
    return {
      ...tool,
      execute: async (id, args, signal, update, ctx) => {
        if (
          !args ||
          typeof args !== "object" ||
          !("path" in args) ||
          typeof args.path !== "string"
        )
          throw new Error("Missing read path");
        const path = args.path;
        if (!this.paths.includes(path)) {
          const result = await tool.execute(id, args, signal, update, ctx);
          if (result.content.some((block) => block.type === "image"))
            throw new Error("Use the exact declared visual evidence path.");
          return result;
        }
        this.seen.delete(path);
        try {
          const file = this.files.read(
            join(this.files.namespace, path),
            IMAGE_LIMITS.maxStagedBytes,
          );
          if (!file) throw new Error();
          const mime = /\.png$/iu.test(path)
            ? "image/png"
            : /\.webp$/iu.test(path)
              ? "image/webp"
              : "image/jpeg";
          const { width, height } = validateImageBytes(file.bytes, mime);
          if (
            width * height * 4 > IMAGE_LIMITS.maxStagedBytes ||
            (!this.autoResize &&
              (width > PREVIEW.maxWidth ||
                height > PREVIEW.maxHeight ||
                Math.ceil(file.bytes.length / 3) * 4 >= PREVIEW.maxBytes))
          )
            throw new Error();
          // Unlike ordinary thumbnail projection, a witness requires decoding
          // even a small file. Pi preserves small, valid originals byte-for-byte.
          const image = await this.resize(file.bytes, mime, PREVIEW);
          if (
            !image?.data ||
            (!this.autoResize && image.wasResized) ||
            image.width > PREVIEW.maxWidth ||
            image.height > PREVIEW.maxHeight ||
            image.data.length > PREVIEW.maxBytes
          )
            throw new Error();
          // A repeated ID in this batch cannot identify either result. Reuse
          // in a later turn is fine once assistantEnd retires this batch.
          this.reads.set(
            id,
            this.reads.has(id)
              ? undefined
              : {
                  path,
                  identity: file.identity,
                  preview: hash(image.data),
                },
          );
          return {
            content: [
              {
                type: "text",
                text: `Visual evidence ${path}: ${image.width}x${image.height} preview of ${width}x${height}.`,
              },
              { type: "image", mimeType: image.mimeType, data: image.data },
            ],
            details: {},
          };
        } catch {
          throw new Error(
            "Visual evidence unavailable or unsafe to decode. Report unverified; do not regenerate.",
          );
        }
      },
    };
  }

  /** The transport only borrows this request's already-projected strings.
   * Never retain/re-serialize a request body or send a redirect to another host. */
  transport(
    messages: TranscriptContext["messages"],
    send: typeof fetch = fetch,
  ): typeof fetch {
    const received: Preview[] = [];
    this.received = received;
    const projected: Projected[] = [];
    let first = messages.length;
    while (
      first &&
      messages[first - 1].role !== "assistant" &&
      messages[first - 1].role !== "user"
    )
      first--;
    let count = 0;
    for (let i = first; i < messages.length; i++) {
      const message = messages[i];
      if (message.role !== "toolResult") continue;
      const index = count++;
      if (message.isError || message.toolName !== "read") continue;
      const id = message.toolCallId;
      const source = this.reads.get(id);
      if (!source) continue;
      for (const image of message.content) {
        if (image.type === "image" && hash(image.data) === source.preview) {
          projected.push({ source, id, index, image });
          break;
        }
      }
    }
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (!directLoopback(url) || url.origin !== this.origin)
        throw new Error("Visual review refused a different destination.");
      received.length = 0;
      const response = await send(input, { ...init, redirect: "error" });
      const body = init?.body;
      if (
        response.ok &&
        projected.length &&
        this.received === received &&
        typeof body === "string"
      )
        witnessRequest(body, projected, count, received);
      return response;
    };
  }

  assistantEnd(reason: unknown) {
    if (reason === "toolUse" || reason === "stop") {
      for (const { path, identity } of this.received)
        this.seen.set(path, identity);
      this.reads.clear();
    }
    this.received = [];
  }

  /** The model supplies observations, never a proof of delivery or file hash. */
  bindFindings(report: VerifierVerdictSubmission) {
    const missing = this.paths.find((path) => !this.seen.has(path));
    if (missing) {
      Object.assign(
        report,
        unverifiedVisual(
          missing,
          "No matching preview in a successful model request. Do not retry generation.",
        ),
      );
      return;
    }
    for (const finding of report.findings) {
      const tag = finding.acceptanceRef;
      if (!tag?.startsWith("visual:")) continue;
      const path = finding.path;
      const identity = path && this.seen.get(path);
      if (
        !identity ||
        !["visual:observation", "visual:issue", "visual:suggestion"].includes(
          tag,
        )
      ) {
        Object.assign(
          report,
          unverifiedVisual(
            path && this.paths.includes(path) ? path : this.paths[0],
            "The reviewer could not verify the evidence.",
          ),
        );
        return;
      } else {
        finding.acceptanceRef = `${tag}:sha256:${identity}`;
      }
    }
  }
}
