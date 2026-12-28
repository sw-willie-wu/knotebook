import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { FileTextStateDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { FileTextWatch, type WatchedFile } from "./FileTextWatch";
import { fileTextSentence } from "./file-text-copy";

const PENDING: FileTextStateDto = { state: "pending" };
const DONE: FileTextStateDto = { state: "done" };
const ENCRYPTED: FileTextStateDto = { state: "failed", reason: "encrypted" };
const file = (id: string, state?: FileTextStateDto): WatchedFile => ({ id, name: `${id}.pdf`, state });

let visibility: DocumentVisibilityState;
function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const refetchMock = () => vi.fn<(options?: { cancelRefetch?: boolean }) => Promise<unknown>>(() => Promise.resolve());
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const STEP_MS = 250;
/** The delay before each of the next `count` requests, in steps of 250 ms. */
async function delays(refetch: ReturnType<typeof refetchMock>, count: number): Promise<number[]> {
  const found: number[] = [];
  const target = refetch.mock.calls.length + count;
  let waited = 0;
  for (let step = 0; step < 4000 && refetch.mock.calls.length < target; step++) {
    const calls = refetch.mock.calls.length;
    await pass(STEP_MS);
    waited += STEP_MS;
    if (refetch.mock.calls.length === calls) continue;
    found.push(waited);
    waited = 0;
  }
  return found;
}

describe("FileTextWatch: when it asks again", () => {
  it("sets no timer without a pending file", async () => {
    const refetch = refetchMock();
    render(<FileTextWatch files={[file("a", DONE), file("b", ENCRYPTED), file("c")]} refetch={refetch} />);
    expect(vi.getTimerCount()).toBe(0);
    await pass(300_000);
    expect(refetch).not.toHaveBeenCalled();
  });

  it("asks after 4 s, then less and less often up to once a minute, never cancelling a request in flight", async () => {
    const refetch = refetchMock();
    render(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} />);
    expect(await delays(refetch, 9)).toEqual([4000, 6000, 9000, 13_500, 20_250, 30_500, 45_750, 60_000, 60_000]);
    for (const [options] of refetch.mock.calls) expect(options).toEqual({ cancelRefetch: false });
  });

  it("asks no sooner than minIntervalMs", async () => {
    const refetch = refetchMock();
    render(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} minIntervalMs={12_000} />);
    expect(await delays(refetch, 4)).toEqual([12_000, 12_000, 12_000, 13_500]);
  });

  it("starts over when another file becomes pending", async () => {
    const refetch = refetchMock();
    const { rerender } = render(<FileTextWatch files={[file("a", PENDING), file("b", DONE)]} refetch={refetch} />);
    await delays(refetch, 3);
    rerender(<FileTextWatch files={[file("a", PENDING), file("b", DONE), file("c", PENDING)]} refetch={refetch} />);
    expect(await delays(refetch, 2)).toEqual([4000, 6000]);
    rerender(<FileTextWatch files={[file("a", PENDING), file("b", PENDING), file("c", PENDING)]} refetch={refetch} />);
    expect(await delays(refetch, 1)).toEqual([4000]);
  });

  it("does not start over when a file finishes, or a long queue would be polled at the shortest delay", async () => {
    const refetch = refetchMock();
    const queue = (left: number) => Array.from({ length: 10 }, (_, i) => file(`f${i}`, i < left ? PENDING : DONE));
    const { rerender } = render(<FileTextWatch files={queue(10)} refetch={refetch} />);
    const found: number[] = [];
    for (let left = 9; left > 5; left--) {
      found.push(...(await delays(refetch, 1)));
      rerender(<FileTextWatch files={queue(left)} refetch={refetch} />);
    }
    expect(found).toEqual([4000, 6000, 9000, 13_500]);
  });

  it("stops once every file is settled, and when it unmounts", async () => {
    const refetch = refetchMock();
    const { rerender, unmount } = render(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} />);
    rerender(<FileTextWatch files={[file("a", DONE)]} refetch={refetch} />);
    expect(vi.getTimerCount()).toBe(0);
    rerender(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} />);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(refetch).not.toHaveBeenCalled();
  });

  it("goes on after a refetch that rejects", async () => {
    const refetch = refetchMock();
    refetch.mockImplementation(() => Promise.reject(new Error("offline")));
    render(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} />);
    expect(await delays(refetch, 3)).toEqual([4000, 6000, 9000]);
  });

  it("unanswered: asks without a pending file, and the delay grows although the flag goes off during every try", async () => {
    const refetch = refetchMock();
    const { rerender } = render(<FileTextWatch files={[file("a")]} refetch={refetch} unanswered />);
    const found: number[] = [];
    for (let i = 0; i < 4; i++) {
      found.push(...(await delays(refetch, 1)));
      rerender(<FileTextWatch files={[file("a")]} refetch={refetch} />);
      rerender(<FileTextWatch files={[file("a")]} refetch={refetch} unanswered />);
    }
    expect(found).toEqual([4000, 6000, 9000, 13_500]);
  });

  it("asks nothing while the page is hidden, once on return, then again from 4 s", async () => {
    const refetch = refetchMock();
    render(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} />);
    await delays(refetch, 3);
    refetch.mockClear();
    setVisibility("hidden");
    await pass(600_000);
    expect(refetch).not.toHaveBeenCalled();
    setVisibility("visible");
    await pass(0);
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenLastCalledWith({ cancelRefetch: false });
    expect(await delays(refetch, 2)).toEqual([4000, 6000]);
  });

  it("asks nothing on return when no file is pending", async () => {
    const refetch = refetchMock();
    const { rerender } = render(<FileTextWatch files={[file("a", DONE)]} refetch={refetch} />);
    setVisibility("hidden");
    setVisibility("visible");
    await pass(300_000);
    expect(refetch).not.toHaveBeenCalled();
    rerender(<FileTextWatch files={[file("a", PENDING)]} refetch={refetch} />);
    expect(await delays(refetch, 1)).toEqual([4000]);
  });
});

describe("FileTextWatch: what it announces", () => {
  const region = () => screen.getByRole("status");
  const show = (files: WatchedFile[]) => (
    <StrictMode>
      <FileTextWatch files={files} refetch={() => Promise.resolve()} />
    </StrictMode>
  );

  it("is in the page, empty, from the start, with an explicit aria-live", () => {
    render(show([file("a", ENCRYPTED), file("b", DONE), file("c", PENDING)]));
    expect(region()).toHaveAttribute("aria-live", "polite");
    expect(region()).toHaveClass("sr-only");
    expect(region()).toBeEmptyDOMElement();
  });

  it("says once how a pending file ended, several in one go", () => {
    const { rerender } = render(show([file("a", PENDING), file("b", PENDING), file("c", PENDING)]));
    rerender(show([file("a", DONE), file("b", PENDING), file("c", PENDING)]));
    expect(region()).toHaveTextContent(/^Finished reading the text in a\.pdf\.$/);
    rerender(show([file("a", DONE), file("b", ENCRYPTED), file("c", DONE)]));
    expect(region().textContent).toBe(`b.pdf: ${fileTextSentence(i18n.t, ENCRYPTED)} Finished reading the text in c.pdf.`);
  });

  it("is silent for a new, a removed and a stateless file", () => {
    const { rerender } = render(show([file("a", PENDING), file("b", PENDING)]));
    rerender(show([file("b"), file("new", DONE), file("bad", ENCRYPTED)]));
    expect(region()).toBeEmptyDOMElement();
    rerender(show([file("b", DONE), file("new", DONE), file("bad", ENCRYPTED)]));
    expect(region()).toBeEmptyDOMElement();
  });

  it("the same words twice are a new element each time, or the second would go unheard", () => {
    const { rerender } = render(show([file("a", PENDING)]));
    rerender(show([file("a", DONE)]));
    const first = region().firstElementChild;
    rerender(show([file("a", PENDING)]));
    expect(region().firstElementChild).toBe(first);
    rerender(show([file("a", DONE)]));
    expect(region()).toHaveTextContent(/^Finished reading the text in a\.pdf\.$/);
    expect(region().firstElementChild).not.toBe(first);
  });

  it("an answer without a change says nothing: a later one names only what changed since", () => {
    const { rerender } = render(show([file("a", PENDING), file("b", PENDING)]));
    rerender(show([file("a", DONE), file("b", PENDING)]));
    rerender(show([file("a", DONE), file("b", PENDING)]));
    rerender(show([file("a", DONE), file("b", DONE)]));
    expect(region()).toHaveTextContent(/^Finished reading the text in b\.pdf\.$/);
  });
});
