import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import type {
  ImageContent,
  ModelImageInputLimits,
  TextContent,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ContextWithSystemEvent,
  ResizedImage,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import { validateImageBytes } from "./image-content.ts";

type Messages = ContextWithSystemEvent["messages"];
type ImageSettings = {
  autoResize?: boolean;
  blockImages?: boolean;
  supportsImages?: boolean;
  limits?: ModelImageInputLimits;
};
type Resize = typeof resizeImage;
type Block = ImageContent | TextContent;

const CURRENT_IMAGES = 2;
export const PREVIEW = {
  maxWidth: 960,
  maxHeight: 960,
  maxBytes: 256 * 1024, // Pi measures the base64 encoding.
  jpegQuality: 78,
};

export interface ImageProjection {
  contextMs: number;
  imageMs: number;
  imageLimit: number;
  toolImages: number;
  historyImages: number;
  omittedImages: number;
}

function note(text: string): TextContent {
  return { type: "text", text };
}

// Match image data URIs and recognizable raw PNG, JPEG, GIF and WebP values,
// not arbitrary long identifiers, opaque signatures or user-authored text.
// Wrapped encoders emit whole base64 lines and sometimes a short padded
// last line. Do not swallow an ordinary diagnostic following the image.
const INLINE_IMAGE =
  /(?:data:image\/[\w.+-]+;base64,|(?:iVBORw0KGgo|\/9j\/|R0lGOD[lh]|UklGR[\w+/]{6}XRUJQ)[\w+/]{20})[\w+/]*(?:\r?\n(?:[a-z0-9+/]{32,}(?=\r?\n|$)|[a-z0-9+/]+(?=={1,2}(?:\s|$))))*={0,2}/gi;
function withoutPixels(text: string): string {
  return text.length < 20
    ? text
    : text.replace(INLINE_IMAGE, "[Inline image omitted.]");
}

/** Pi's compactor sends serialized tool text in a synthetic user prompt,
 * bypassing transformContext. Never run this over an actual user turn. */
export function projectSummaryImages(
  context: TranscriptContext,
): TranscriptContext {
  let messages: TranscriptContext["messages"] | undefined;
  for (const [i, message] of context.messages.entries()) {
    if (message.role !== "user") continue;
    const source = message.content;
    if (typeof source === "string") {
      const content = withoutPixels(source);
      if (content === source) continue;
      messages ??= context.messages.slice();
      messages[i] = { ...message, content };
      continue;
    }
    let content: Block[] | undefined;
    for (const [j, block] of source.entries()) {
      if (block.type !== "text") continue;
      const text = withoutPixels(block.text);
      if (text === block.text) continue;
      content ??= source.slice();
      content[j] = { ...block, text };
    }
    if (content) {
      messages ??= context.messages.slice();
      messages[i] = { ...message, content };
    }
  }
  return messages ? { ...context, messages } : context;
}

/** A retry can see the same pixels in a fresh Pi clone. Keep at most one
 * batch of successful previews, keyed by bytes, never by file or tool ID. */
export function cachedPreviewResize(resize: Resize): Resize {
  const cache = new Map<string, ResizedImage>();
  return async (bytes, mimeType) => {
    const key = createHash("sha256")
      .update(mimeType)
      .update("\0")
      .update(bytes)
      .digest("hex");
    const hit = cache.get(key);
    if (hit) return hit;
    const small = await resize(bytes, mimeType, PREVIEW);
    if (
      small &&
      small.data.length <= PREVIEW.maxBytes &&
      small.width <= PREVIEW.maxWidth &&
      small.height <= PREVIEW.maxHeight
    ) {
      if (cache.size >= CURRENT_IMAGES)
        cache.delete(cache.keys().next().value!);
      cache.set(key, small);
    }
    return small;
  };
}

// Retain ordinary extension metadata. Avoid cloning duplicate pixels buried
// in display details; never traverse unbounded or cyclic extension objects.
function imageMetadata(value: unknown): boolean {
  let left = 256;
  function visit(item: unknown, depth: number): boolean {
    if (--left < 0 || depth > 12) return true;
    if (typeof item === "string") {
      INLINE_IMAGE.lastIndex = 0;
      return INLINE_IMAGE.test(item);
    }
    if (!item || typeof item !== "object") return false;
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return true;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !("value" in descriptor)) return true;
      if (key === "type" && descriptor.value === "image") return true;
      if (visit(descriptor.value, depth + 1)) return true;
    }
    return false;
  }
  return visit(value, 0);
}

// A valid header and IEND alone don't prove an intact thumbnail. Check PNG
// framing and chunk checksums without inflating or re-encoding the pixels.
function intactPng(bytes: Buffer) {
  let pixels = false;
  for (let at = 8; at + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    const end = at + 8 + length;
    if (
      end + 4 > bytes.length ||
      crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)
    )
      return false;
    const kind = bytes.toString("ascii", at + 4, at + 8);
    if (kind === "IDAT" && length) pixels = true;
    if (kind === "IEND") return pixels && !length && end + 4 === bytes.length;
    at = end + 4;
  }
  return false;
}

const UNAVAILABLE = "[Tool preview unavailable; image not inspected.]";
async function preview(image: ImageContent, resize: Resize): Promise<Block[]> {
  try {
    const { data, mimeType } = image;
    if (
      !data ||
      typeof data !== "string" ||
      data.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      return [note(UNAVAILABLE)];
    const bytes = Buffer.from(data, "base64");
    if (data.length <= PREVIEW.maxBytes) {
      // Project extensions may already have supplied a thumbnail. Don't start
      // another Photon worker for it or change its coordinate mapping.
      try {
        const { width, height } = validateImageBytes(bytes, mimeType);
        if (
          width <= PREVIEW.maxWidth &&
          height <= PREVIEW.maxHeight &&
          (mimeType !== "image/png" ||
            bytes.toString("ascii", bytes.length - 8, bytes.length - 4) ===
              "IEND") &&
          (mimeType !== "image/jpeg" ||
            bytes.readUInt16BE(bytes.length - 2) === 0xffd9)
        )
          return mimeType === "image/png" && !intactPng(bytes)
            ? [note(UNAVAILABLE)]
            : [image];
      } catch {
        // The upload header reader covers fewer formats than Pi.
      }
    }
    const small = await resize(bytes, mimeType, PREVIEW);
    if (
      small &&
      small.width > 0 &&
      small.height > 0 &&
      small.data &&
      small.width <= PREVIEW.maxWidth &&
      small.height <= PREVIEW.maxHeight &&
      small.data.length <= PREVIEW.maxBytes
    )
      return [
        note(
          `[Tool preview ${small.width}x${small.height} from ${small.originalWidth}x${small.originalHeight}]`,
        ),
        { type: "image", data: small.data, mimeType: small.mimeType },
      ];
  } catch {
    // Never echo a decoder exception or silently substitute the full image.
  }
  return [note(UNAVAILABLE)];
}

function imageLimit(settings: ImageSettings, messages: Messages) {
  if (settings.blockImages || settings.supportsImages === false) return 0;
  // Pi adapters can combine parallel outputs into a single provider message.
  const limit = Math.min(
    CURRENT_IMAGES,
    settings.limits?.maxPerMessage ?? CURRENT_IMAGES,
  );
  let available = settings.limits?.maxPerRequest;
  if (available === undefined) return limit;
  // Count original user images once before hooks. A stricter model catalog
  // can reduce the tool allowance, never remove an attachment to make room.
  for (const message of messages) {
    if (message.role === "user" && Array.isArray(message.content))
      for (const block of message.content)
        if (block.type === "image") available--;
  }
  return Math.max(0, Math.min(available, limit));
}

/** Only the pending tool batch needs pixels. Pi converts extension messages
 * to user messages, so budget those here, while provenance is still visible. */
export async function projectToolImages(
  messages: Messages,
  settings: ImageSettings,
  resize: Resize,
  signal?: AbortSignal,
  stats?: ImageProjection,
  attachments?: {
    original: Map<number, Map<string, number>>;
    collecting: boolean;
  },
): Promise<Messages> {
  signal?.throwIfAborted();
  // Hook-created user-role images spend slots, they aren't attachments to
  // deduct a second time from the original catalog allowance.
  let remaining =
    attachments && !attachments.collecting && stats
      ? stats.imageLimit
      : imageLimit(settings, messages);
  if (stats) stats.imageLimit = remaining;
  // Keep images from the current tool batch. If the current tool batch has at
  // least one image and still has spare slots (<= CURRENT_IMAGES), also keep
  // distinct image(s) from the immediately preceding adjacent image tool turn
  // so sequential two-image comparisons (`read A` then `read B`) do not evict
  // `A` and trigger an infinite alternating re-read loop.
  let window: "current" | "previous" | "history" = "current";
  let currentImages = 0;
  const keptCurrent = new Set<string>();
  let next: Messages | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "assistant") {
      window =
        window === "current" && currentImages > 0 && remaining > 0
          ? "previous"
          : "history";
      continue;
    }
    if (message.role === "user") {
      if (
        !attachments ||
        typeof message.content === "string" ||
        attachments.collecting
      ) {
        if (attachments && Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block.type !== "image") continue;
            let counts = attachments.original.get(message.timestamp);
            if (!counts) {
              counts = new Map();
              attachments.original.set(message.timestamp, counts);
            }
            counts.set(block.data, (counts.get(block.data) ?? 0) + 1);
          }
        }
        window = "history";
        continue;
      }
    }
    if (
      message.role === "branchSummary" ||
      message.role === "compactionSummary"
    ) {
      const summary = withoutPixels(message.summary);
      if (summary !== message.summary) {
        next ??= messages.slice();
        next[i] = { ...message, summary };
      }
      continue;
    }
    if (message.role === "bashExecution") {
      const output = withoutPixels(message.output);
      if (output !== message.output) {
        next ??= messages.slice();
        next[i] = { ...message, output };
      }
      continue;
    }
    if (
      message.role !== "toolResult" &&
      message.role !== "custom" &&
      message.role !== "user"
    )
      continue;
    let projected = message;
    if (message.role !== "user") {
      const details =
        message.details !== undefined && imageMetadata(message.details);
      const nested =
        message.role === "toolResult" &&
        message.nestedCalls &&
        imageMetadata(message.nestedCalls);
      if (details || nested || "structuredContent" in message) {
        projected = { ...message };
        if (details) delete projected.details;
        if ("structuredContent" in projected)
          delete projected.structuredContent;
        if (nested && projected.role === "toolResult")
          delete projected.nestedCalls;
      }
    }
    const source = message.content;
    if (typeof source === "string") {
      const text = withoutPixels(source);
      if (text !== source && projected.role === "custom")
        projected = { ...projected, content: text };
    } else {
      let content: Block[] | undefined;
      for (let j = source.length - 1; j >= 0; j--) {
        const block = source[j];
        if (block.type === "text") {
          if (message.role === "user") continue;
          const text = withoutPixels(block.text);
          if (text !== block.text) {
            content ??= source.slice();
            content[j] = { ...block, text };
          }
          continue;
        }
        if (block.type !== "image") continue;
        if (message.role === "user" && attachments) {
          // SDK extensions may manufacture user-role images. Exempt only the
          // multiplicity already supplied by Pi before the clone.
          const counts = attachments.original.get(message.timestamp);
          const count = counts?.get(block.data);
          if (counts && count) {
            counts.set(block.data, count - 1);
            continue;
          }
        }
        const fingerprint = `${block.mimeType}:${block.data}`;
        const active =
          window === "current" ||
          (window === "previous" &&
            remaining > 0 &&
            !keptCurrent.has(fingerprint));
        if (!active || !remaining) {
          if (stats) {
            if (!active) stats.historyImages++;
            else stats.omittedImages++;
          }
          content ??= source.slice();
          content[j] = note(
            !active
              ? "[Earlier tool image omitted; at most 2 recent distinct tool images stay visible. Read up to 2 images in parallel or record observations in text instead of re-reading alternately.]"
              : settings.blockImages
                ? "Image reading is disabled. Do not retry reading image files."
                : settings.supportsImages === false
                  ? "[Model cannot inspect images.]"
                  : "[Image over budget; inspect in a smaller batch.]",
          );
          continue;
        }
        remaining--;
        if (window === "current") {
          currentImages++;
          keptCurrent.add(fingerprint);
        }
        if (settings.autoResize === false) {
          if (stats && !attachments?.collecting) stats.toolImages++;
          continue;
        }
        const parts = await preview(block, resize);
        signal?.throwIfAborted();
        if (stats) {
          if (parts.at(-1)?.type === "image") stats.toolImages++;
          else stats.omittedImages++;
        }
        if (parts[0] === block) continue;
        content ??= source.slice();
        content.splice(j, 1, ...parts);
      }
      if (content) projected = { ...projected, content };
    }
    if (message.role === "user") window = "history";
    if (projected !== message) {
      next ??= messages.slice();
      next[i] = projected;
    }
  }
  return next ?? messages;
}

/** Pi clones the transcript before running context hooks. Strip stale pixels
 * first, leave sizing to the final pass after project hooks have run, and
 * apply the same bound to any results those hooks add. */
export function bindWorkerImageBudget(
  agent: Pick<AgentSession["agent"], "transformContext">,
  settings: ImageSettings,
  resize: Resize,
  observe?: (stats: ImageProjection) => void,
): void {
  const previous = agent.transformContext;
  const resizePreview = cachedPreviewResize(resize);
  const preClone = { ...settings, autoResize: false };
  agent.transformContext = async (messages, signal) => {
    const started = performance.now();
    const stats = {
      contextMs: 0,
      imageMs: 0,
      imageLimit: 0,
      toolImages: 0,
      historyImages: 0,
      omittedImages: 0,
    };
    const attachments = previous
      ? { original: new Map<number, Map<string, number>>(), collecting: true }
      : undefined;
    let input = messages;
    let hookMs = 0;
    if (previous && attachments) {
      const current = await projectToolImages(
        messages,
        preClone,
        resize,
        signal,
        stats,
        attachments,
      );
      attachments.collecting = false;
      const beforeHooks = performance.now();
      input = await previous(current, signal);
      hookMs = performance.now() - beforeHooks;
    }
    const result = await projectToolImages(
      input,
      settings,
      resizePreview,
      signal,
      stats,
      attachments,
    );
    const elapsed = performance.now() - started;
    stats.contextMs = Math.round(elapsed);
    stats.imageMs = Math.round(elapsed - hookMs);
    observe?.(stats);
    return result;
  };
}
