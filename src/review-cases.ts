/** Optional independent-review evidence about a specific prior counterexample.
 * Shared by the review tool and the owner; this is never an approval. */
export interface VerifiedCase {
  ref: string;
  evidence: string;
}
export const CASE_REF = /^F[0-9]{2,4}\/[a-z][a-z0-9-]{0,47}$/u;
export const CASE_LIMIT = 32;
export const CASE_EVIDENCE_BYTES = 1024;

export function verifiedCases(input: unknown): VerifiedCase[] | undefined {
  if (input == null) return undefined;
  if (!Array.isArray(input) || input.length > CASE_LIMIT)
    throw new Error(
      `review.verifiedCases: expected at most ${CASE_LIMIT} prior cases`,
    );
  const seen = new Set<string>();
  return input.map((item, index) => {
    const field = `review.verifiedCases[${index}]`;
    if (
      !item ||
      typeof item !== "object" ||
      Object.keys(item).some((k) => k !== "ref" && k !== "evidence")
    )
      throw new Error(`${field}: expected {ref,evidence}`);
    const { ref, evidence } = item;
    if (typeof ref !== "string" || !CASE_REF.test(ref) || seen.has(ref))
      throw new Error(
        `${field}.ref: expected a unique prior case reference such as F01/quiet-send`,
      );
    if (
      typeof evidence !== "string" ||
      !evidence.trim() ||
      Buffer.byteLength(evidence) > CASE_EVIDENCE_BYTES
    )
      throw new Error(
        `${field}.evidence: cite current code or a discriminating test within ${CASE_EVIDENCE_BYTES} bytes`,
      );
    seen.add(ref);
    return { ref, evidence };
  });
}
