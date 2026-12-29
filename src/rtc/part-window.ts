/** Parts on the way at first, and at most: up to 1 MiB of 16 KiB parts. */
const START_PARTS = 2;
export const MAX_PARTS = 64;
/** How much longer than the quickest part a part may take. Parts queue on the network ahead of video. */
const TARGET_MS = 15;
/** The quickest part is kept per 6 s, for a minute, so a slower path is learned again. */
const BASE_SPAN_MS = 6_000;
const BASE_SPANS = 10;
/** A part's time is the least of the last few, so one slow part does not shrink the window. */
const RECENT = 4;

/**
 * How many parts of a file go at once. They wait in the same network queue as video and IPC, so the
 * window grows while parts take about as long as the quickest one, and shrinks as they take longer.
 * The queue stays near TARGET_MS, as in LEDBAT (RFC 6817).
 */
export class PartWindow {
  private size = START_PARTS;
  private inFlight = 0;
  private waiting: (() => void)[] = [];
  private readonly recent: number[] = [];
  private readonly bases: { at: number; ms: number }[] = [];

  constructor(private readonly now: () => number = () => performance.now()) {
  }

  /** How many parts may be on the way. */
  get parts(): number {
    return Math.floor(this.size);
  }

  /** Waits until another part may go. */
  async take(): Promise<void> {
    while (this.inFlight >= this.parts) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.inFlight++;
  }

  /** A part came, `ms` after it was asked for. */
  done(ms: number): void {
    this.measure(ms);
    this.release();
  }

  /** A part failed, or was never asked for. */
  release(): void {
    this.inFlight--;
    const waiting = this.waiting;
    this.waiting = [];
    waiting.forEach((wake) => wake());
  }

  /** For an owner that counts its parts itself. */
  measure(ms: number): void {
    const now = this.now();
    const span = this.bases.at(-1);
    if (span && now - span.at < BASE_SPAN_MS) {
      span.ms = Math.min(span.ms, ms);
    } else {
      this.bases.push({ at: now, ms });
      if (this.bases.length > BASE_SPANS) {
        this.bases.shift();
      }
    }
    this.recent.push(ms);
    if (this.recent.length > RECENT) {
      this.recent.shift();
    }
    const queued = Math.min(...this.recent) - Math.min(...this.bases.map((base) => base.ms));
    // At most one part more per window of parts; less the longer the queue is over the target.
    this.size = Math.min(MAX_PARTS, Math.max(1, this.size + (TARGET_MS - queued) / TARGET_MS / this.size));
  }
}
