export const CHAT_KEEP_ALIVE_MS = 15_000;
export const KEEP_ALIVE_LINE = ": keep-alive\n\n";

/** A comment line is not an event: it is never counted against any limit, and the loop's idle and total timers only watch what the model sends. */
export function createSseKeepAlive(write: (chunk: string) => void, intervalMs: number = CHAT_KEEP_ALIVE_MS): { sent(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(fire, intervalMs);
    timer.unref();
  };
  const fire = (): void => {
    write(KEEP_ALIVE_LINE);
    arm();
  };
  arm();
  return {
    sent() { if (!stopped) arm(); },
    stop() { stopped = true; clearTimeout(timer); },
  };
}
