import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";

export type SendResult = "done" | "client_closed" | "idle_timeout" | "error";

/**
 * Streams a finished temp file to `out` with backpressure. If `out` makes no progress (a write waiting for `drain`,
 * or the final flush) for `idleMs`, `out` is destroyed and the result is `idle_timeout`, so a client that opens the
 * download and never reads can't hold a connection forever. Always destroys the file stream; never rejects.
 */
export function sendFile(path: string, out: Writable, idleMs: number): Promise<SendResult> {
  return new Promise(resolve => {
    const rs = createReadStream(path);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const disarm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const arm = () => {
      disarm();
      timer = setTimeout(() => settle("idle_timeout"), idleMs);
    };
    const settle = (r: SendResult) => {
      if (settled) return;
      settled = true;
      disarm();
      out.removeListener("close", onClose);
      out.removeListener("finish", onFinish);
      rs.destroy();
      if (r !== "done" && !out.destroyed) out.destroy();
      resolve(r);
    };
    const onClose = () => settle(out.writableFinished ? "done" : "client_closed");
    const onFinish = () => settle("done");
    out.once("close", onClose);
    out.on("error", () => {});
    if (out.destroyed) return settle("client_closed");
    rs.on("error", () => settle("error"));
    rs.on("data", chunk => {
      if (!out.write(chunk)) {
        rs.pause();
        arm();
        out.once("drain", () => {
          disarm();
          rs.resume();
        });
      }
    });
    rs.on("end", () => {
      arm();
      out.once("finish", onFinish);
      out.end();
    });
  });
}
