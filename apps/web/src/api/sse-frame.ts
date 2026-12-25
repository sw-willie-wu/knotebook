export interface SseFrame {
  event: string;
  data: unknown;
}

/** null for frames without an `event:` line (e.g. the `: keep-alive` comment line); callers skip them. */
export function parseSseFrame(frame: string): SseFrame | null {
  let event = "";
  let dataLine = "";
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLine = line.slice(5).trim();
  }
  if (!event) return null;
  try {
    return { event, data: JSON.parse(dataLine || "{}") };
  } catch {
    return null;
  }
}

/**
 * Calls `onFrame` for each event frame, in order, until `onFrame` returns true ("stopped") or the stream closes ("closed").
 * A frame that `parseSseFrame` skips never reaches `onFrame`; an error thrown by `onFrame` rejects the promise.
 */
export async function readSseFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onFrame: (frame: SseFrame) => boolean | void,
): Promise<"stopped" | "closed"> {
  // `stream: true` keeps a multi-byte character split across two chunks until its last byte arrives.
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return "closed";
    buffer += decoder.decode(value, { stream: true });
    let separatorIndex: number;
    while ((separatorIndex = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);
      const parsed = parseSseFrame(frame);
      if (parsed && onFrame(parsed) === true) return "stopped";
    }
  }
}
