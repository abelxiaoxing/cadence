/** Read-only projection for settled check failures. Never use a diagnostic
 * to change an exit status, authorize a command, or replace retained output. */
const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");

/** Consult the actual launch, not the display name or a clipped excerpt. */
export function recordedCommand(operation: unknown): string | undefined {
  const command = (operation as { command?: { command?: unknown } } | undefined)
    ?.command?.command;
  return typeof command === "string" ? command : undefined;
}

const warningPolicy =
  /--(?:max-warnings|error-on-warnings|warnings-as-errors?|deny-warnings)\b|-Werror\b|-D\s*warnings\b|warnings? (?:are |were )?(?:treated |promoted )?as errors?|too many warnings|warning limit exceeded/iu;
const level =
  /^(?:(?:\S+:\d+(?::\d+)?:?|npm|\[\d\d:\d\d:\d\d\])\s+)?(?:\[|::)?(error|warn(?:ing)?|info)(?=$|[\s:[\]])/iu;
const errorLine =
  /^(?:Found [1-9]\d* errors?\b|\S+\(\d+,\d+\):\s*error TS\d+|FAIL\b|\S*Error:|Traceback \(|panic:|fatal:|[×✖]\s)/u;
const passLine =
  /^(?:[✓✔]\s|PASS\s|(?:Tests|Test Files|Test Suites)\s+\d+ passed\b|ok \d+ - )/u;
// An exit wrapper or a stage banner alone isn't evidence that earlier
// warnings were nonblocking.
const summary =
  /^(?:error: (?:script .* exited|command failed|process completed with exit code)|✖ \d+ problems?\b)/iu;
const stylish = /^\s+\d+:\d+\s+(error|warning)\s/u;

type Severity = "error" | "warning" | "context";

/** Preserve unknown output and all warning-only failures. Recognize complete
 * blocks before selecting severity: snippets, diffs and hints belong to the
 * parent error, not to whichever level their text happens to mention. */
export function blockingDiagnostics(output: string, command = ""): string {
  const clean = output.replace(ansi, "").replaceAll("\r\n", "\n");
  const lines = clean.split("\n");
  const parts: { severity: Severity; body: string }[] = [];
  const seen = new Set<string>();
  function add(severity: Severity, body: string, located = false) {
    // Do not collapse equal assertion text under different test headings.
    if (located) {
      if (seen.has(body)) return;
      seen.add(body);
    }
    parts.push({ severity, body });
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const text = line.trimStart();
    if (!text) continue;
    // Biome: the first marker decides. Later `i` markers often explain a fix.
    if (line === text && line.trimEnd().endsWith("━━━")) {
      let first = i + 1;
      while (first < lines.length && !lines[first].trim()) first++;
      const marker = /^\s+([i!×✖])\s/u.exec(lines[first] ?? "")?.[1];
      if (marker) {
        i = first;
        while (i + 1 < lines.length && /^(?:\s|$)/u.test(lines[i + 1])) i++;
        if (marker !== "i") {
          const severity = /^(?:check|lint|format|ci)\s+━/u.test(line)
            ? "context"
            : marker === "!"
              ? "warning"
              : "error";
          // The decorative divider alone can cost more than the error.
          // Keep the original heading and every line of the actual diff.
          const heading = line.slice(0, line.indexOf("━━━")).trimEnd();
          const body = lines
            .slice(first, i + 1)
            .join("\n")
            .trimEnd();
          add(severity, `${heading}\n${body}`, true);
        }
        continue;
      }
    }
    // ESLint stylish places the file on a separate line. Never leave a
    // warning-only file heading attached to another file's diagnostics.
    if (line === text && stylish.test(lines[i + 1] ?? "")) {
      const errors = new Set<string>(),
        warnings = new Set<string>();
      for (;;) {
        const row = stylish.exec(lines[i + 1] ?? "");
        if (!row) break;
        const group = row[1] === "error" ? errors : warnings;
        group.add(lines[++i]);
      }
      if (errors.size) add("error", [line, ...errors].join("\n"), true);
      if (warnings.size) add("warning", [line, ...warnings].join("\n"), true);
      continue;
    }
    const tag = level.exec(text)?.[1].toLowerCase();
    if (
      tag === "info" ||
      /^Found \d+ infos?\./u.test(text) ||
      (passLine.test(text) && !/\d+ failed/u.test(text))
    )
      continue;
    if (/^Found [1-9]\d* warnings?\./u.test(text)) {
      add("warning", line);
      continue;
    }
    if (summary.test(text) || (!tag && !errorLine.test(text))) {
      add("context", line);
      continue;
    }
    const severity = tag?.startsWith("warn") ? "warning" : "error";
    const located = /^\S+(?:\(\d+,\d+\)|:\d+(?::\d+)?):?\s/u.test(text);
    const start = i;
    if (located) {
      while (
        i + 1 < lines.length &&
        /^\s+\S/u.test(lines[i + 1]) &&
        !level.test(lines[i + 1].trimStart())
      )
        i++;
    }
    add(severity, lines.slice(start, i + 1).join("\n"), located);
  }
  const errors = parts.some((part) => part.severity === "error");
  if (!errors && !parts.some((part) => part.severity === "warning"))
    return clean;
  const keepWarnings =
    !errors || warningPolicy.test(command) || warningPolicy.test(clean);
  return parts
    .filter((part) => keepWarnings || part.severity !== "warning")
    .map((part) => part.body)
    .join("\n");
}
