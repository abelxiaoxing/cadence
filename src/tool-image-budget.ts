import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ContextWithSystemEvent,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import { validateImageBytes } from "./image-content.ts";

type Messages = ContextWithSystemEvent["messages"];
type ImageSettings = { autoResize?: boolean; blockImages?: boolean };
type Resize = typeof resizeImage;

const CURRENT_IMAGES = 2;
const PREVIEW = {
  maxWidth: 960,
  maxHeight: 960,
  maxBytes: 256 * 1024, // Pi measures the base64 encoding.
  jpegQuality: 78,
};

function note(text: string): TextContent {
  return { type: "text", text };
}

async function preview(
  image: ImageContent,
  resize: Resize,
): Promise<(ImageContent | TextContent)[]> {
  const bytes = Buffer.from(image.data, "base64");
  if (image.data.length <= PREVIEW.maxBytes) {
    // Project extensions may already have supplied a thumbnail. Don't start
    // another Photon worker for it or change its coordinate mapping.
    try {
      const { width, height } = validateImageBytes(bytes, image.mimeType);
      if (width <= PREVIEW.maxWidth && height <= PREVIEW.maxHeight)
        return [image];
    } catch {
      // The upload header reader covers fewer formats than Pi.
    }
  }
  try {
    const small = await resize(bytes, image.mimeType, PREVIEW);
    if (
      small &&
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
  return [note("[Tool preview unavailable; image not inspected.]")];
}

/** Only the pending tool batch needs pixels. Work backwards so parallel
 * results share one budget, without consulting disk or changing the transcript. */
export async function projectToolImages(
  messages: Messages,
  settings: ImageSettings,
  resize: Resize,
  signal?: AbortSignal,
): Promise<Messages> {
  if (settings.blockImages) return messages; // Pi's converter blocks all images.
  let remaining = CURRENT_IMAGES;
  let current = true;
  let next: Messages | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user" || message.role === "assistant")
      current = false;
    if (message.role !== "toolResult") continue;
    const source = message.content;
    if (!source.some((block) => block.type === "image")) continue;
    const content = source.slice();
    for (let j = source.length - 1; j >= 0; j--) {
      const block = source[j];
      if (block.type !== "image") continue;
      if (!current) content[j] = note("[Earlier tool image omitted.]");
      else if (!remaining)
        content[j] = note(
          "[Image over budget; inspect at most two at a time.]",
        );
      else {
        remaining--;
        if (settings.autoResize === false) continue;
        signal?.throwIfAborted();
        const parts = await preview(block, resize);
        signal?.throwIfAborted();
        content.splice(j, 1, ...parts);
      }
    }
    next ??= messages.slice();
    next[i] = { ...message, content };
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
): void {
  const previous = agent.transformContext;
  if (settings.blockImages) return;
  agent.transformContext = async (messages, signal) => {
    let input = messages;
    if (previous) {
      const current = await projectToolImages(
        messages,
        { autoResize: false },
        resize,
        signal,
      );
      input = await previous(current, signal);
    }
    return projectToolImages(input, settings, resize, signal);
  };
}
