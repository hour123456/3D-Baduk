export interface CancelToken {
  isCancelled(): boolean;
  cancel(): void;
  reset(): void;
  attachSharedBuffer(sab: SharedArrayBuffer | undefined): void;
}

const hasAtomics = typeof Atomics !== 'undefined' && typeof Atomics.load === 'function';

function getClockNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Cooperative cancellation token backed by an optional `SharedArrayBuffer`
 * (`Int32Array[0] !== 0`) plus an in-thread boolean fallback.
 */
export function createCancelToken(sab?: SharedArrayBuffer): CancelToken {
  let localCancelled = false;
  let sharedFlag: Int32Array | null =
    sab && sab.byteLength >= 4 ? new Int32Array(sab, 0, 1) : null;

  return {
    isCancelled(): boolean {
      if (localCancelled) return true;
      if (sharedFlag !== null) {
        return hasAtomics ? Atomics.load(sharedFlag, 0) !== 0 : sharedFlag[0] !== 0;
      }
      return false;
    },
    cancel(): void {
      localCancelled = true;
      if (sharedFlag !== null) {
        if (hasAtomics) {
          Atomics.store(sharedFlag, 0, 1);
        } else {
          sharedFlag[0] = 1;
        }
      }
    },
    reset(): void {
      localCancelled = false;
    },
    attachSharedBuffer(nextSab: SharedArrayBuffer | undefined): void {
      sharedFlag = nextSab && nextSab.byteLength >= 4 ? new Int32Array(nextSab, 0, 1) : null;
    },
  };
}

/**
 * Amortized search clock + cooperative cancel poller.
 * Checks wall clock only once every `checkMask + 1` operations (power-of-2 stride)
 * while still polling cancellation cheaply on every check interval.
 */
export class TimeBudget {
  private startMs = 0;
  private budgetMs = 0;
  private deadlineMs = 0;
  private ops = 0;
  private readonly checkMask: number;
  private cancelToken: CancelToken | null = null;
  private expired = false;
  private cancelled = false;

  constructor(budgetMs: number, checkInterval = 16, cancelToken?: CancelToken | null) {
    // Round down to power-of-2 mask (default 15 => check every 16 ops)
    let pow2 = 1;
    const target = Math.max(1, checkInterval);
    while (pow2 * 2 <= target) pow2 *= 2;
    this.checkMask = pow2 - 1;
    this.reset(budgetMs, cancelToken ?? null);
  }

  public reset(budgetMs: number, cancelToken?: CancelToken | null): void {
    this.startMs = getClockNow();
    this.budgetMs = Math.max(0, budgetMs);
    this.deadlineMs = this.startMs + this.budgetMs;
    this.ops = 0;
    this.expired = false;
    this.cancelled = false;
    if (cancelToken !== undefined) {
      this.cancelToken = cancelToken;
    }
  }

  /**
   * Poll cooperative cancellation and amortized deadline.
   * Returns `true` when the caller should abort immediately.
   */
  public shouldStop(): boolean {
    if (this.expired || this.cancelled) return true;
    const step = this.ops++;
    if ((step & this.checkMask) !== 0) {
      return false;
    }
    if (this.cancelToken !== null && this.cancelToken.isCancelled()) {
      this.cancelled = true;
      return true;
    }
    if (step > 0 && getClockNow() >= this.deadlineMs) {
      this.expired = true;
      return true;
    }
    return false;
  }

  public isExpired(): boolean {
    if (this.expired) return true;
    if (getClockNow() >= this.deadlineMs) {
      this.expired = true;
    }
    return this.expired;
  }

  public isCancelled(): boolean {
    if (this.cancelled) return true;
    if (this.cancelToken !== null && this.cancelToken.isCancelled()) {
      this.cancelled = true;
    }
    return this.cancelled;
  }

  public elapsedMs(): number {
    return getClockNow() - this.startMs;
  }

  public remainingMs(): number {
    return Math.max(0, this.deadlineMs - getClockNow());
  }
}
