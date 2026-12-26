import type { Parent, Root, RootContent } from "mdast";
import type { Plugin } from "unified";
import { parseAutoLinkedFileReference } from "../workspace/file-preview-context";

// Only take whole tokens. In particular, never salvage a relative suffix of
// an absolute path, URL, traversal, or malformed line number.
const reference =
  /(?<![^\s([{"'“‘（【，。；：、])([\p{L}\p{N}_.@/+-]+(?::\d+(?:[:-]\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?))(?=$|[\s)\]}"'”’），。；：、】,;!]|\.(?:\s|$))/gu;

function linkReferences(node: Parent) {
  let output: RootContent[] | undefined;
  for (const [index, child] of node.children.entries()) {
    if (child.type !== "text" && child.type !== "inlineCode") {
      if (
        "children" in child &&
        child.type !== "link" &&
        child.type !== "linkReference"
      )
        linkReferences(child);
      output?.push(child);
      continue;
    }
    const text = child.value;
    if (!text.includes(":") && !text.includes("#L")) {
      output?.push(child);
      continue;
    }
    let offset = 0;
    for (const match of text.matchAll(reference)) {
      const raw = match[0];
      if (child.type === "inlineCode" && text !== raw) continue;
      if (!parseAutoLinkedFileReference(raw)) continue;
      output ??= node.children.slice(0, index);
      if (match.index > offset)
        output.push({ type: "text", value: text.slice(offset, match.index) });
      // Keep the destination out of href. Only MdLink can opt in to opening
      // this token; without a preview provider its original content survives.
      output.push({
        type: "link",
        url: "",
        data: { hProperties: { dataFileReference: raw } },
        children: [
          child.type === "inlineCode" ? child : { type: "text", value: raw },
        ],
      });
      offset = match.index + raw.length;
    }
    if (!offset) output?.push(child);
    else if (offset < text.length)
      output?.push({ type: "text", value: text.slice(offset) });
  }
  if (output) node.children = output;
}

export const remarkFileReferences: Plugin<[], Root> = () => linkReferences;
