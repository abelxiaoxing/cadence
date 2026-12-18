/** Zero-dependency safe ANSI SGR parser for tool/shell output.
 * Parses only SGR color/style codes (`ESC[...m`) into theme-aware CSS classes
 * and strips all non-SGR terminal control sequences (CSI cursor/clear, OSC, etc.). */

export interface AnsiSegment {
  readonly text: string;
  readonly className?: string;
}

const ANSI_ESC_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape parsing
  /\x1b(?:\[([0-9;?]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const FG_MAP: Readonly<Record<number, string>> = {
  30: "ansi-fg-black",
  31: "ansi-fg-red",
  32: "ansi-fg-green",
  33: "ansi-fg-yellow",
  34: "ansi-fg-blue",
  35: "ansi-fg-magenta",
  36: "ansi-fg-cyan",
  37: "ansi-fg-white",
  90: "ansi-fg-bright-black",
  91: "ansi-fg-red",
  92: "ansi-fg-green",
  93: "ansi-fg-yellow",
  94: "ansi-fg-blue",
  95: "ansi-fg-magenta",
  96: "ansi-fg-cyan",
  97: "ansi-fg-white",
};

const BG_MAP: Readonly<Record<number, string>> = {
  40: "ansi-bg-black",
  41: "ansi-bg-red",
  42: "ansi-bg-green",
  43: "ansi-bg-yellow",
  44: "ansi-bg-blue",
  45: "ansi-bg-magenta",
  46: "ansi-bg-cyan",
  47: "ansi-bg-white",
  100: "ansi-bg-black",
  101: "ansi-bg-red",
  102: "ansi-bg-green",
  103: "ansi-bg-yellow",
  104: "ansi-bg-blue",
  105: "ansi-bg-magenta",
  106: "ansi-bg-cyan",
  107: "ansi-bg-white",
};

interface AnsiStyle {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  fg?: string;
  bg?: string;
}

function styleClass(s: AnsiStyle): string | undefined {
  const parts: string[] = [];
  if (s.bold) parts.push("ansi-bold");
  if (s.dim) parts.push("ansi-dim");
  if (s.italic) parts.push("ansi-italic");
  if (s.underline) parts.push("ansi-underline");
  if (s.fg) parts.push(s.fg);
  if (s.bg) parts.push(s.bg);
  return parts.length ? parts.join(" ") : undefined;
}

export function hasAnsiEscape(text: string): boolean {
  return text.includes("\x1b");
}

export function parseAnsiSegments(input: string): AnsiSegment[] {
  if (!hasAnsiEscape(input)) return [{ text: input }];
  const segments: AnsiSegment[] = [];
  const state: AnsiStyle = {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
  };
  let lastIndex = 0;
  ANSI_ESC_RE.lastIndex = 0;

  const push = (text: string) => {
    if (!text) return;
    const className = styleClass(state);
    const prev = segments.at(-1);
    if (prev && prev.className === className) {
      segments[segments.length - 1] = {
        text: prev.text + text,
        ...(className ? { className } : {}),
      };
    } else {
      segments.push(className ? { text, className } : { text });
    }
  };

  for (
    let match = ANSI_ESC_RE.exec(input);
    match;
    match = ANSI_ESC_RE.exec(input)
  ) {
    if (match.index > lastIndex) push(input.slice(lastIndex, match.index));
    lastIndex = match.index + match[0].length;
    const params = match[1];
    const cmd = match[2];
    if (cmd !== "m" || params === undefined) continue;
    const codes = params
      ? params.split(";").map((part) => (part === "" ? 0 : Number(part)))
      : [0];
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (!Number.isFinite(code)) continue;
      if (code === 0) {
        state.bold = false;
        state.dim = false;
        state.italic = false;
        state.underline = false;
        state.fg = undefined;
        state.bg = undefined;
      } else if (code === 1) state.bold = true;
      else if (code === 2) state.dim = true;
      else if (code === 3) state.italic = true;
      else if (code === 4) state.underline = true;
      else if (code === 22) {
        state.bold = false;
        state.dim = false;
      } else if (code === 23) state.italic = false;
      else if (code === 24) state.underline = false;
      else if (code === 39) state.fg = undefined;
      else if (code === 49) state.bg = undefined;
      else if (code === 38 || code === 48) {
        // Safely skip extended 256-color (5;n) or truecolor (2;r;g;b) parameter sequences.
        const mode = codes[i + 1];
        if (mode === 5) i += 2;
        else if (mode === 2) i += 4;
      } else if (Object.hasOwn(FG_MAP, code)) state.fg = FG_MAP[code];
      else if (Object.hasOwn(BG_MAP, code)) state.bg = BG_MAP[code];
    }
  }
  if (lastIndex < input.length) push(input.slice(lastIndex));
  return segments;
}
