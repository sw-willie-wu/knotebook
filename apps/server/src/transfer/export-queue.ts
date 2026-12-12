/**
 * Server-side queue for whole-range exports. At most `concurrency` packings run at once; the rest wait here, so a
 * curl client just waits a bit longer. Waiters are served round-robin by user (not first come, first served), a user
 * holds at most `perUser` entries (queued + running), and a full queue or a too-long wait rejects (the route turns
 * that into 429). A waiter whose client goes away (abort signal) leaves the queue. All limits are read through
 * `limits()` on every decision, so an admin change applies at once (call `kick()` after a change so a raised
 * concurrency starts waiters immediately). A ticket's `release()` works only once.
 */
export interface ExportQueueLimits {
  concurrency: number;
  perUser: number;
  queueMax: number;
  waitMs: number;
}

export type ExportQueueRejection = "user_busy" | "queue_full" | "wait_timeout" | "aborted";

export class ExportQueueError extends Error {
  constructor(readonly reason: ExportQueueRejection) {
    super(`export queue: ${reason}`);
    this.name = "ExportQueueError";
  }
}

interface Waiter {
  userId: string;
  grant: () => void;
  cancel: (reason: ExportQueueRejection) => void;
}

export class ExportQueue {
  private active = 0;
  private readonly perUserCount = new Map<string, number>();
  /** Waiters per user (FIFO within a user); the key order is the round-robin rotation. */
  private readonly waiting = new Map<string, Waiter[]>();
  private waitingCount = 0;
  private cursor = 0;

  constructor(private readonly limits: () => ExportQueueLimits) {}

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waitingCount;
  }

  /** Resolves with a one-shot release once a packing slot is held. Rejects with `ExportQueueError`. */
  acquire(userId: string, signal?: AbortSignal): Promise<() => void> {
    const lim = this.limits();
    if (signal?.aborted) return Promise.reject(new ExportQueueError("aborted"));
    if ((this.perUserCount.get(userId) ?? 0) >= lim.perUser) return Promise.reject(new ExportQueueError("user_busy"));
    if (this.active < lim.concurrency && this.waitingCount === 0) {
      this.bump(userId, 1);
      this.active++;
      return Promise.resolve(this.releaseOf(userId));
    }
    if (this.waitingCount >= lim.queueMax) return Promise.reject(new ExportQueueError("queue_full"));
    this.bump(userId, 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => waiter.cancel("wait_timeout"), lim.waitMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        userId,
        grant: () => {
          cleanup();
          this.active++;
          resolve(this.releaseOf(userId));
        },
        cancel: reason => {
          cleanup();
          this.remove(waiter);
          this.bump(userId, -1);
          reject(new ExportQueueError(reason));
        },
      };
      const onAbort = () => waiter.cancel("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      const list = this.waiting.get(userId);
      if (list === undefined) this.waiting.set(userId, [waiter]);
      else list.push(waiter);
      this.waitingCount++;
    });
  }

  /** Start waiters if there is room now (after a limit change or a release). */
  kick(): void {
    const { concurrency } = this.limits();
    while (this.active < concurrency) {
      const next = this.pickNext();
      if (next === null) return;
      next.grant();
    }
  }

  private releaseOf(userId: string): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      this.bump(userId, -1);
      this.kick();
    };
  }

  private bump(userId: string, d: number): void {
    const n = (this.perUserCount.get(userId) ?? 0) + d;
    if (n <= 0) this.perUserCount.delete(userId);
    else this.perUserCount.set(userId, n);
  }

  private remove(w: Waiter): void {
    const list = this.waiting.get(w.userId);
    if (list === undefined) return;
    const i = list.indexOf(w);
    if (i < 0) return;
    list.splice(i, 1);
    this.waitingCount--;
    if (list.length === 0) this.waiting.delete(w.userId);
  }

  /** Round-robin over users: `cursor` points at the user whose turn it is; a user who just ran out of waiters leaves the map, so the next one slides into the same position. */
  private pickNext(): Waiter | null {
    if (this.waitingCount === 0) return null;
    const users = [...this.waiting.keys()];
    const at = this.cursor % users.length;
    const userId = users[at]!;
    const w = this.waiting.get(userId)![0]!;
    this.remove(w);
    this.cursor = this.waiting.has(userId) ? at + 1 : at;
    return w;
  }
}
