import { sanitizeText } from "./worker-redaction.ts";

function wellFormedUtf16(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      } else {
        out += "\ufffd";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\ufffd";
    } else {
      out += value[i];
    }
  }
  return out;
}

/** Bounded presentation only. Known request secrets and heuristic credential
 * shapes are redacted via TextSanitizer before UTF-8 byte clipping. */
export function diagnosticText(
  value: string,
  maximum = 4096,
  secrets: readonly string[] = [],
): string {
  maximum = Math.max(0, Math.floor(maximum));
  const wellFormed = wellFormedUtf16(value);
  let clean: string;
  try {
    clean = sanitizeText(wellFormed, secrets);
  } catch {
    // Fallback only for pathological escape lengths or oversized secret lists.
    clean = wellFormed;
    for (const secret of [...new Set(secrets)]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length))
      clean = clean.split(secret).join("[redacted]");
    clean = clean
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove terminal OSC controls
      .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove terminal CSI controls
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: remove remaining controls and bidi overrides
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
    try {
      clean = sanitizeText(clean);
    } catch {
      clean = clean
        .replace(
          /(\b(?:Bearer\s+|authorization\s*[:=]\s*(?:(?:Bearer|Basic|Digest|Token|ApiKey)\s+)?|(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|passwd|secret|token)\s*[:=]\s*))[^\s,;]+/gi,
          "$1[redacted]",
        )
        .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
    }
  }
  if (Buffer.byteLength(clean) <= maximum) return clean;
  const marker = maximum >= 12 ? "\n[truncated]" : ".".repeat(maximum);
  const bytes = Buffer.from(clean).subarray(
    0,
    Math.max(0, maximum - Buffer.byteLength(marker)),
  );
  return bytes.toString("utf8").replace(/\ufffd$/, "") + marker;
}
