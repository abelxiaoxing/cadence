import { join } from "node:path";
import type { Api, Model, TranscriptContext } from "@earendil-works/pi-ai";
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
  if (!proxy && URL.canParse(model.baseUrl)) {
    const url = new URL(model.baseUrl);
    if (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      ["127.0.0.1", "[::1]"].includes(url.hostname)
    )
      return;
  }
  return "visual-local-direct-only";
}

type Preview = { path: string; identity: string; preview: string };

/** This object belongs to a single readonly verifier. Read success alone is not
 * a witness: match the actual post-budget pixels in the outgoing HTTP request
 * and wait for its successful assistant message before accepting a finding. */
export class VisualReview {
  private readonly reads = new Map<string, Preview>();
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
          this.reads.set(id, {
            path,
            identity: file.identity,
            preview: hash(image.data),
          });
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
    this.received = [];
    const projected: { source: Preview; data: string }[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "assistant" || message.role === "user") break;
      if (
        message.role !== "toolResult" ||
        message.isError ||
        message.toolName !== "read"
      )
        continue;
      const source = this.reads.get(message.toolCallId);
      if (!source) continue;
      for (const block of message.content) {
        if (block.type === "image" && hash(block.data) === source.preview)
          projected.push({ source, data: block.data });
      }
    }
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== this.origin)
        throw new Error("Visual review refused a different destination.");
      const response = await send(input, { ...init, redirect: "error" });
      const body = init?.body;
      if (response.ok && typeof body === "string") {
        // One encoded image can witness at most one read, even when two
        // different files have identical previews. Plain text isn't evidence.
        const consumed = new Set<number>();
        for (const { source, data } of projected) {
          let at = body.indexOf(data);
          while (at >= 0) {
            if (
              !consumed.has(at) &&
              body[at + data.length] === '"' &&
              (body.endsWith(";base64,", at) || body.endsWith('"data":"', at))
            ) {
              consumed.add(at);
              this.received.push(source);
              break;
            }
            at = body.indexOf(data, at + data.length);
          }
        }
      }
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
