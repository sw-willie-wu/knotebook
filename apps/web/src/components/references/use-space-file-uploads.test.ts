import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { ApiFail } from "@/api/client";
import { useSpaceFileUploads, type SpaceFileUploader } from "./use-space-file-uploads";

function file(name: string, size = 3): File {
  return new File([new Uint8Array(size)], name, { type: "text/plain" });
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = () => res({});
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useSpaceFileUploads", () => {
  it("the hook calls the injected uploader, one file at a time", async () => {
    const gates = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const upload: SpaceFileUploader = async (f) => {
      started.push(f.name);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await gates[started.length - 1]!.promise;
      } finally {
        inFlight--;
      }
    };
    const onUploaded = vi.fn();
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded }));
    act(() => result.current.enqueue([file("a.txt"), file("b.txt"), file("c.txt")]));
    await waitFor(() => expect(started).toEqual(["a.txt"]));
    expect(result.current.rows.map((r) => r.status)).toEqual(["uploading", "queued", "queued"]);
    await act(async () => gates[0]!.resolve());
    await waitFor(() => expect(started).toEqual(["a.txt", "b.txt"]));
    expect(onUploaded).toHaveBeenCalledTimes(1);
    await act(async () => gates[1]!.resolve());
    await waitFor(() => expect(started).toEqual(["a.txt", "b.txt", "c.txt"]));
    await act(async () => gates[2]!.resolve());
    await waitFor(() => expect(result.current.rows).toEqual([]));
    expect(maxInFlight).toBe(1);
    expect(onUploaded).toHaveBeenCalledTimes(3);
  });

  it("reports progress on the uploading row", async () => {
    const gate = deferred();
    const upload: SpaceFileUploader = async (_f, onProgress) => {
      onProgress(1, 3);
      await gate.promise;
    };
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded: () => {} }));
    act(() => result.current.enqueue([file("a.txt")]));
    await waitFor(() => expect(result.current.rows[0]).toMatchObject({ status: "uploading", loaded: 1, total: 3 }));
    await act(async () => gate.resolve());
  });

  it("a refused file keeps a failed row with the server's reason and the rest continue", async () => {
    const upload: SpaceFileUploader = async (f) => {
      if (f.name === "bad.txt") throw new ApiFail(415, "unsupported_media_type", "x");
      if (f.name === "big.txt") throw new ApiFail(413, "file_too_large", "x");
      if (f.name === "full.txt") throw new ApiFail(409, "storage_quota_exceeded", "x");
    };
    const onUploaded = vi.fn();
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded }));
    act(() => result.current.enqueue([file("bad.txt"), file("ok.txt"), file("big.txt"), file("full.txt")]));
    await waitFor(() => expect(result.current.rows).toHaveLength(3));
    expect(onUploaded).toHaveBeenCalledTimes(1);
    const byName = Object.fromEntries(result.current.rows.map((r) => [r.fileName, r]));
    expect(byName["bad.txt"]).toMatchObject({ status: "failed", error: "That file type isn't supported." });
    expect(byName["big.txt"]).toMatchObject({ status: "failed", error: "That file is too large to upload." });
    expect(byName["full.txt"]).toMatchObject({ status: "failed", error: expect.stringContaining("Storage is full") });
    act(() => result.current.dismiss(byName["bad.txt"]!.id));
    expect(result.current.rows.map((r) => r.fileName)).toEqual(["big.txt", "full.txt"]);
  });

  it("an SVG refused as unsupported gets the SVG-specific reason", async () => {
    const upload: SpaceFileUploader = async () => {
      throw new ApiFail(415, "unsupported_media_type", "x");
    };
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded: () => {} }));
    act(() => result.current.enqueue([new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" })]));
    await waitFor(() => expect(result.current.rows[0]?.status).toBe("failed"));
    expect(result.current.rows[0]!.error).toContain("This SVG can't be used");
  });

  it("a full space adds the quota description to the reason", async () => {
    const err = new ApiFail(409, "storage_quota_exceeded", "x");
    err.storage = { incomingBytes: 3, usedBytes: 1024, quotaBytes: 2048 };
    const upload: SpaceFileUploader = async () => {
      throw err;
    };
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded: () => {} }));
    act(() => result.current.enqueue([file("a.txt")]));
    await waitFor(() => expect(result.current.rows[0]?.status).toBe("failed"));
    expect(result.current.rows[0]!.error).toBe("Storage is full 1 KB of 2 KB used. Ask a site admin for more space.");
  });

  it("precheck blocks an oversized file without a request", async () => {
    const upload = vi.fn<SpaceFileUploader>(async () => {});
    const precheckCtx = () => Promise.resolve({ maxUploadBytes: 2, roomBytes: undefined });
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded: () => {}, precheckCtx }));
    act(() => result.current.enqueue([file("big.txt", 10)]));
    await waitFor(() => expect(result.current.rows[0]?.status).toBe("failed"));
    expect(result.current.rows[0]!.error).toContain("the limit for this type is");
    expect(upload).not.toHaveBeenCalled();
  });

  it("dismissing a queued row keeps it from being sent", async () => {
    const gate = deferred();
    const sent: string[] = [];
    const upload: SpaceFileUploader = async (f) => {
      sent.push(f.name);
      await gate.promise;
    };
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded: () => {} }));
    act(() => result.current.enqueue([file("a.txt"), file("b.txt")]));
    await waitFor(() => expect(sent).toEqual(["a.txt"]));
    act(() => result.current.dismiss(result.current.rows[1]!.id));
    await act(async () => gate.resolve());
    await waitFor(() => expect(result.current.rows).toEqual([]));
    expect(sent).toEqual(["a.txt"]);
  });

  it("dismissing the uploading row aborts it and moves on", async () => {
    const signals: AbortSignal[] = [];
    const upload: SpaceFileUploader = (f, _p, signal) => {
      signals.push(signal);
      if (f.name === "b.txt") return Promise.resolve({});
      return new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    };
    const onUploaded = vi.fn();
    const { result } = renderHook(() => useSpaceFileUploads(upload, { onUploaded }));
    act(() => result.current.enqueue([file("a.txt"), file("b.txt")]));
    await waitFor(() => expect(signals).toHaveLength(1));
    act(() => result.current.dismiss(result.current.rows[0]!.id));
    expect(signals[0]!.aborted).toBe(true);
    await waitFor(() => expect(result.current.rows).toEqual([]));
    expect(onUploaded).toHaveBeenCalledTimes(1);
  });
});
