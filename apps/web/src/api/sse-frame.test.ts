import { describe, expect, it } from "vitest";
import { parseSseFrame, readSseFrames, type SseFrame } from "./sse-frame";

function streamOf(chunks: Array<string | Uint8Array>): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  }).getReader();
}

async function collect(chunks: Array<string | Uint8Array>, stopOn?: string) {
  const frames: SseFrame[] = [];
  const result = await readSseFrames(streamOf(chunks), (frame) => {
    frames.push(frame);
    return frame.event === stopOn;
  });
  return { frames, result };
}

describe("parseSseFrame", () => {
  it("returns null for a frame of only comment lines", () => {
    expect(parseSseFrame(": keep-alive")).toBeNull();
    expect(parseSseFrame(": one\n: two")).toBeNull();
  });

  it("returns null for a frame without an event line", () => {
    expect(parseSseFrame('data: {"text":"x"}')).toBeNull();
  });

  it("parses the event name and the JSON data", () => {
    expect(parseSseFrame('event: delta\ndata: {"step":1,"text":"hi"}')).toEqual({ event: "delta", data: { step: 1, text: "hi" } });
  });

  it("returns null when the data isn't JSON", () => {
    expect(parseSseFrame("event: delta\ndata: {not json")).toBeNull();
  });
});

describe("readSseFrames", () => {
  it("a keep-alive comment between two events yields only the two events", async () => {
    const { frames, result } = await collect(['event: delta\ndata: {"text":"a"}\n\n', ": keep-alive\n\n", 'event: delta\ndata: {"text":"b"}\n\n']);
    expect(frames).toEqual([
      { event: "delta", data: { text: "a" } },
      { event: "delta", data: { text: "b" } },
    ]);
    expect(result).toBe("closed");
  });

  it("reassembles a frame split across chunks", async () => {
    const { frames } = await collect(["event: del", 'ta\ndata: {"te', 'xt":"hello"}\n', "\n"]);
    expect(frames).toEqual([{ event: "delta", data: { text: "hello" } }]);
  });

  it("reassembles a UTF-8 character split across chunks", async () => {
    const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"你好"}\n\n');
    const cut = bytes.indexOf(0xe4) + 1;
    const { frames } = await collect([bytes.slice(0, cut), bytes.slice(cut, cut + 1), bytes.slice(cut + 1)]);
    expect(frames).toEqual([{ event: "delta", data: { text: "你好" } }]);
  });

  it("skips a frame without an event line", async () => {
    const { frames } = await collect(['data: {"text":"x"}\n\n', "event: end\ndata: {}\n\n"]);
    expect(frames).toEqual([{ event: "end", data: {} }]);
  });

  it("stops when onFrame returns true and reads no further frame", async () => {
    const { frames, result } = await collect(["event: end\ndata: {}\n\nevent: delta\ndata: {}\n\n"], "end");
    expect(frames).toEqual([{ event: "end", data: {} }]);
    expect(result).toBe("stopped");
  });

  it("drops a last frame without its blank line when the stream closes", async () => {
    const { frames, result } = await collect(['event: delta\ndata: {"text":"a"}\n\n', 'event: delta\ndata: {"text":"b"}']);
    expect(frames).toEqual([{ event: "delta", data: { text: "a" } }]);
    expect(result).toBe("closed");
  });

  it("rejects with what onFrame throws", async () => {
    await expect(
      readSseFrames(streamOf(["event: error\ndata: {}\n\n"]), () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
