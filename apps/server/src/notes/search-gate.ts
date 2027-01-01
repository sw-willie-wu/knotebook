import type { SearchGateLimits } from "./search-groups-tuning.js";

export type SearchGateRejection = "wait_timeout" | "replaced" | "aborted";

export class SearchGateError extends Error {
  constructor(readonly reason: SearchGateRejection) {
    super(`search gate: ${reason}`);
    this.name = "SearchGateError";
  }
}

export interface SearchGateRequest {
  /** Gone while waiting: leaves the queue. */
  signal?: AbortSignal;
  /** Typed into the search box: `dropReplaceable` takes it out of the queue. */
  replaceable?: boolean;
}

interface Waiter {
  userId: string;
  replaceable: boolean;
  grant(): void;
  cancel(reason: SearchGateRejection): void;
}

/**
 * Limits how many statements of grouped searches run at once: each kind of a search takes a place of its own. Wait here before borrowing a connection: a search that waited while
 * holding one would take it from every other request.
 */
export class SearchGate {
  private active = 0;
  private readonly runningOf = new Map<string, number>();
  /** Per person in order of arrival; the order of the keys is whose turn comes next. */
  private readonly waiting = new Map<string, Waiter[]>();

  constructor(private readonly limits: SearchGateLimits) {}

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return [...this.waiting.values()].reduce((n, l) => n + l.length, 0);
  }

  /** Resolves with the function that gives the place back. Rejects with `SearchGateError`. */
  acquire(userId: string, { signal, replaceable = false }: SearchGateRequest = {}): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new SearchGateError("aborted"));
    // Someone may be waiting even so, but only people who already have all their places.
    if (this.hasRoom(userId)) return Promise.resolve(this.start(userId));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => waiter.cancel("wait_timeout"), this.limits.waitMs);
      const onAbort = () => waiter.cancel("aborted");
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.remove(waiter);
      };
      const waiter: Waiter = {
        userId,
        replaceable,
        grant: () => {
          leave();
          resolve(this.start(userId));
        },
        cancel: reason => {
          leave();
          reject(new SearchGateError(reason));
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const list = this.waiting.get(userId);
      if (list === undefined) this.waiting.set(userId, [waiter]);
      else list.push(waiter);
    });
  }

  /** For a newer search of the same person typed into the same box. */
  dropReplaceable(userId: string): void {
    for (const w of [...(this.waiting.get(userId) ?? [])]) if (w.replaceable) w.cancel("replaced");
  }

  private hasRoom(userId: string): boolean {
    return this.active < this.limits.concurrency && (this.runningOf.get(userId) ?? 0) < this.limits.perUser;
  }

  private start(userId: string): () => void {
    this.active += 1;
    this.runningOf.set(userId, (this.runningOf.get(userId) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active -= 1;
      const left = this.runningOf.get(userId)! - 1;
      if (left === 0) this.runningOf.delete(userId);
      else this.runningOf.set(userId, left);
      this.startWaiting();
    };
  }

  private startWaiting(): void {
    for (;;) {
      const next = [...this.waiting.keys()].find(id => this.hasRoom(id));
      if (next === undefined) return;
      const list = this.waiting.get(next)!;
      list[0]!.grant();
      // Behind everyone else, so that one person's many requests take turns with other people's.
      if (this.waiting.delete(next) && list.length > 0) this.waiting.set(next, list);
    }
  }

  private remove(w: Waiter): void {
    const list = this.waiting.get(w.userId);
    const i = list?.indexOf(w) ?? -1;
    if (list === undefined || i < 0) return;
    list.splice(i, 1);
    if (list.length === 0) this.waiting.delete(w.userId);
  }
}
