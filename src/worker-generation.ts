import type { ModelActivity } from "./worker-public.ts";

const WINDOW = 8192;
const STRIDE = 512;
const MIN_SPAN = 4096;
const MIN_COPIES = 8;

// Only a new matching byte can cross these efficiency limits. Never a timer.
const REDIRECT_COPIES = 64;
const FAST_BYTES = 32 * 1024;
const SLOW_BYTES = 16 * 1024;
const SLOW_MS = 90_000;

/** Exact periodic suffixes, not an inference about intent. One window per
 * request, reset on block changes. No retained slices of provider strings. */
export class GenerationWindow {
  private readonly bytes = Buffer.alloc(WINDOW);
  private readonly prefix = new Uint16Array(WINDOW);
  private used = 0;
  private previousPeriod = 0;
  private lockedAt = 0;
  private high = "";
  private index = -1;
  private block?: "text" | "tool-input";

  reset(request: ModelActivity): void {
    if (request.repetition?.continuing) request.repetition.continuing = false;
    this.used = this.previousPeriod = 0;
    this.high = "";
    this.index = -1;
  }

  /** Reverse KMP: a prefix of the reversed window is a suffix of the stream.
   * Look for a whole number of copies, confirming on another stride. */
  private scan() {
    const end = this.used - 1;
    let period = 0,
      span = 0;
    for (let i = 1, j = 0; i <= end; i++) {
      const byte = this.bytes[end - i];
      while (j && byte !== this.bytes[end - j]) j = this.prefix[j - 1];
      if (byte === this.bytes[end - j]) j++;
      this.prefix[i] = j;
      const n = i + 1,
        p = n - j;
      if (n >= MIN_SPAN && n >= MIN_COPIES * p && n % p === 0) {
        period = p;
        span = n;
      }
    }
    const sustained = period && this.previousPeriod === period;
    this.previousPeriod = period;
    if (
      sustained &&
      /[\p{L}\p{N}]/u.test(
        this.bytes.toString("utf8", this.used - span, this.used),
      )
    )
      return { periodBytes: period, spanBytes: span };
  }

  sustained(request: ModelActivity): boolean {
    const r = request.repetition;
    return (
      !!r?.continuing &&
      r.block === "tool-input" &&
      r.spanBytes >= REDIRECT_COPIES * r.periodBytes &&
      (r.spanBytes >= FAST_BYTES ||
        (r.spanBytes >= SLOW_BYTES &&
          performance.now() - this.lockedAt >= SLOW_MS))
    );
  }

  append(
    request: ModelActivity,
    block: "text" | "tool-input",
    index: number,
    delta: string,
  ): void {
    if (index !== this.index || this.block !== block) {
      this.reset(request);
      this.index = index;
      this.block = block;
    }
    const count = block === "text" ? "textBytes" : "toolInputBytes";
    // Count a trailing high surrogate as a replacement until its pair arrives.
    request[count] += Buffer.byteLength(delta);
    if (this.high && /^[\uDC00-\uDFFF]/.test(delta)) request[count] -= 2;
    const trailing = /[\uD800-\uDBFF]$/.test(delta) ? 1 : 0;
    const limit = delta.length - trailing;
    const carry = this.high;
    this.high = trailing ? delta.charAt(limit) : "";
    for (let i = 0; i < limit || (!i && carry); ) {
      // Bound UTF-8 scratch even if a provider delivers a whole file at once.
      let end = Math.min(limit, i + STRIDE);
      if (end < limit && /[\uD800-\uDBFF]/.test(delta[end - 1])) end--;
      const chunk = Buffer.from((i ? "" : carry) + delta.slice(i, end));
      for (const byte of chunk) {
        if (this.used === WINDOW) {
          this.bytes.copyWithin(0, STRIDE);
          this.used -= STRIDE;
        }
        // A period fits at least MIN_COPIES times, so the preceding copy
        // stays in the window even when we shift it. Keep consuming this delta.
        const current = request.repetition;
        if (current?.continuing) {
          if (byte === this.bytes[this.used - current.periodBytes])
            current.spanBytes++;
          else {
            current.continuing = false;
            this.previousPeriod = 0;
          }
        }
        this.bytes[this.used++] = byte;
        if (
          !current?.continuing &&
          this.used >= MIN_SPAN &&
          this.used % STRIDE === 0
        ) {
          const pattern = this.scan();
          if (pattern) {
            this.lockedAt = performance.now();
            request.repetition = {
              block,
              ...pattern,
              detectedAt: Date.now(),
              continuing: true,
            };
          }
        }
      }
      i = end;
      if (!limit) break;
    }
  }
}
