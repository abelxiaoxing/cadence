/** Compact structured evidence handoff claims shared by worker submission tools
 * and owner decoders. Implementers may submit verifiable observations only,
 * never approval verdicts; the owner computes file digests and invalidation. */
import { sanitizeText } from "./worker-redaction.ts";

export type EvidenceKind = "fact" | "counterexample";
export type EvidenceScope = "locator" | "behavior";

export interface EvidenceRefInput {
  path: string;
  symbol?: string;
}

export interface EvidenceClaimInput {
  acceptance: string;
  kind: EvidenceKind;
  scope: EvidenceScope;
  summary: string;
  refs: EvidenceRefInput[];
  dependsOn?: string[];
  dependenciesComplete?: boolean;
  invalidatedWhen?: string;
}

export const EVIDENCE_LIMITS = Object.freeze({
  perSubmission: 16,
  ledger: 32,
  acceptanceBytes: 128,
  summaryBytes: 512,
  invalidatedBytes: 256,
  symbolBytes: 128,
  refs: 8,
  dependsOn: 12,
});

/** Approval-verdict phrases refused inside implementer observations so
 * editing workers cannot smuggle review conclusions into handoff facts. */
const APPROVAL_CLAIM =
  /(?:\b(?:approved|should\s+approve|please\s+approve|approve\s+this|ready\s+to\s+(?:merge|land|ship)|lgtm)\b|应当批准|应该批准|建议批准|直接批准|可以批准|无需复查|免审)/iu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const noControl = (value: string, label: string): void => {
  if (
    [...value].some(
      (c) =>
        (c.charCodeAt(0) < 32 && c !== "\n" && c !== "\t") ||
        c.charCodeAt(0) === 127 ||
        /[\u202a-\u202e\u2066-\u2069]/u.test(c),
    )
  )
    throw new Error(
      `${label}: contains an invisible control character (only newline and tab are accepted)`,
    );
};

const checkPlainRepoPath = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label}: cannot be empty`);
  if (Buffer.byteLength(value) > 1024)
    throw new Error(`${label}: exceeds 1024 bytes`);
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    [...value].some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === ":",
    ) ||
    /[\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
    value
      .split("/")
      .some(
        (s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git",
      ) ||
    /(^|\/)\.env(?:\.|$)/iu.test(value) ||
    value
      .split("/")
      .some(
        (name) =>
          /^\.(?:ssh|aws|azure|gnupg|kube|npmrc|pypirc|netrc|pi)$/iu.test(
            name,
          ) ||
          /^(?:auth|models|credentials|service-account)\.json$/iu.test(name) ||
          /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/iu.test(name) ||
          /\.(?:pem|key|p12|pfx)$/iu.test(name),
      )
  )
    throw new Error(
      `${label}: must be a plain checkout-relative repository path (no .git, .env, credentials or parent traversal)`,
    );
  return value;
};

const boundedString = (
  value: unknown,
  label: string,
  maxBytes: number,
  secrets: readonly string[],
): string => {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label}: must be non-empty text`);
  noControl(value, label);
  const cleaned = secrets.length ? sanitizeText(value, secrets) : value;
  if (!cleaned.trim())
    throw new Error(`${label}: must be non-empty text after sanitization`);
  const bytes = Buffer.byteLength(cleaned);
  if (bytes > maxBytes)
    throw new Error(`${label}: is ${bytes} bytes; at most ${maxBytes}`);
  return cleaned.trim();
};

/** Normalize optional null/blank placeholders before Pi SDK schema coercion. */
export function prepareEvidenceArguments(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((entry) => {
    if (!isRecord(entry)) return entry;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry)) {
      if (
        [
          "kind",
          "dependsOn",
          "dependenciesComplete",
          "invalidatedWhen",
        ].includes(key) &&
        (value === null ||
          value === undefined ||
          (typeof value === "string" && !value.trim()))
      )
        continue;
      out[key] = value;
    }
    if (Array.isArray(out.refs)) {
      out.refs = out.refs.map((ref) => {
        if (!isRecord(ref)) return ref;
        const cleanRef: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(ref)) {
          if (
            k === "symbol" &&
            (v === null ||
              v === undefined ||
              (typeof v === "string" && !v.trim()))
          )
            continue;
          cleanRef[k] = v;
        }
        return cleanRef;
      });
    }
    return out;
  });
}

export interface DecodeEvidenceOptions {
  label: string;
  /** True for implementation workers: observations record facts only, never
   * approval verdicts or counterexample-level review conclusions. */
  implementerOnly?: boolean;
  secrets?: readonly string[];
}

const ALLOWED_KEYS = [
  "acceptance",
  "kind",
  "scope",
  "summary",
  "refs",
  "dependsOn",
  "dependenciesComplete",
  "invalidatedWhen",
] as const;

export function decodeEvidenceClaims(
  input: unknown,
  options: DecodeEvidenceOptions,
): EvidenceClaimInput[] | undefined {
  if (input === undefined || input === null) return undefined;
  const { label, implementerOnly = false, secrets = [] } = options;
  if (!Array.isArray(input)) throw new Error(`${label}: must be a list`);
  if (input.length > EVIDENCE_LIMITS.perSubmission)
    throw new Error(
      `${label}: expected at most ${EVIDENCE_LIMITS.perSubmission} entries`,
    );
  const allowedKeys: readonly string[] = implementerOnly
    ? ALLOWED_KEYS.filter((k) => k !== "kind")
    : ALLOWED_KEYS;
  return input.map((raw, i) => {
    const itemLabel = `${label}[${i}]`;
    if (!isRecord(raw)) throw new Error(`${itemLabel}: expected an object`);
    for (const key of Object.keys(raw)) {
      if (!allowedKeys.includes(key)) {
        if (implementerOnly && key === "kind")
          throw new Error(
            `${itemLabel}.kind: implementer observations are always verifiable facts; omit kind`,
          );
        throw new Error(
          `${itemLabel}: unknown field ${JSON.stringify(key)}; omit it`,
        );
      }
    }
    const acceptance = boundedString(
      raw.acceptance,
      `${itemLabel}.acceptance`,
      EVIDENCE_LIMITS.acceptanceBytes,
      secrets,
    );
    let kind: EvidenceKind = "fact";
    if (!implementerOnly && raw.kind !== undefined) {
      if (raw.kind !== "fact" && raw.kind !== "counterexample")
        throw new Error(
          `${itemLabel}.kind: must be "fact" or "counterexample"`,
        );
      kind = raw.kind;
    }
    if (raw.scope !== "locator" && raw.scope !== "behavior")
      throw new Error(`${itemLabel}.scope: must be "locator" or "behavior"`);
    const summary = boundedString(
      raw.summary,
      `${itemLabel}.summary`,
      EVIDENCE_LIMITS.summaryBytes,
      secrets,
    );
    if (implementerOnly && APPROVAL_CLAIM.test(summary))
      throw new Error(
        `${itemLabel}.summary: implementer observations record verifiable facts and code/test refs only, never approval verdicts`,
      );
    if (
      !Array.isArray(raw.refs) ||
      !raw.refs.length ||
      raw.refs.length > EVIDENCE_LIMITS.refs
    )
      throw new Error(
        `${itemLabel}.refs: must list 1 to ${EVIDENCE_LIMITS.refs} checkout-relative code or test references`,
      );
    const refs: EvidenceRefInput[] = [];
    const seenRefKeys = new Set<string>();
    for (const [j, entry] of raw.refs.entries()) {
      const refLabel = `${itemLabel}.refs[${j}]`;
      if (!isRecord(entry)) throw new Error(`${refLabel}: expected an object`);
      for (const key of Object.keys(entry)) {
        if (key !== "path" && key !== "symbol")
          throw new Error(
            `${refLabel}: unknown field ${JSON.stringify(key)}; omit it`,
          );
      }
      const path = checkPlainRepoPath(entry.path, `${refLabel}.path`);
      if (secrets.length && sanitizeText(path, secrets) !== path)
        throw new Error(`${refLabel}.path: names protected text`);
      const symbol =
        entry.symbol === undefined
          ? undefined
          : boundedString(
              entry.symbol,
              `${refLabel}.symbol`,
              EVIDENCE_LIMITS.symbolBytes,
              secrets,
            );
      const key = `${path}#${symbol ?? ""}`;
      if (seenRefKeys.has(key))
        throw new Error(`${refLabel}: duplicates an earlier reference`);
      seenRefKeys.add(key);
      refs.push(symbol !== undefined ? { path, symbol } : { path });
    }
    let dependsOn: string[] | undefined;
    if (raw.dependsOn !== undefined) {
      if (
        !Array.isArray(raw.dependsOn) ||
        raw.dependsOn.length > EVIDENCE_LIMITS.dependsOn
      )
        throw new Error(
          `${itemLabel}.dependsOn: expected at most ${EVIDENCE_LIMITS.dependsOn} paths`,
        );
      const deps: string[] = [];
      for (const [j, p] of raw.dependsOn.entries()) {
        const dep = checkPlainRepoPath(p, `${itemLabel}.dependsOn[${j}]`);
        if (secrets.length && sanitizeText(dep, secrets) !== dep)
          throw new Error(`${itemLabel}.dependsOn[${j}]: names protected text`);
        if (!deps.includes(dep)) deps.push(dep);
      }
      if (deps.length) dependsOn = deps;
    }
    let dependenciesComplete: boolean | undefined;
    if (raw.dependenciesComplete !== undefined) {
      if (typeof raw.dependenciesComplete !== "boolean")
        throw new Error(
          `${itemLabel}.dependenciesComplete: must be true or false`,
        );
      dependenciesComplete = raw.dependenciesComplete;
    }
    const invalidatedWhen =
      raw.invalidatedWhen === undefined
        ? undefined
        : boundedString(
            raw.invalidatedWhen,
            `${itemLabel}.invalidatedWhen`,
            EVIDENCE_LIMITS.invalidatedBytes,
            secrets,
          );
    return {
      acceptance,
      kind,
      scope: raw.scope,
      summary,
      refs,
      ...(dependsOn ? { dependsOn } : {}),
      ...(dependenciesComplete !== undefined ? { dependenciesComplete } : {}),
      ...(invalidatedWhen !== undefined ? { invalidatedWhen } : {}),
    };
  });
}
