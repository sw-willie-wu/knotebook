import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_GROUP, REF_NOTE, referencesDto, stubReferencesFetch } from "@/test/reference-fixtures";
import { NOOP_REFERENCES, useReferences, useReferencesController } from "./references-context";

function setup(opts: { enabled?: boolean; onOpen?: () => void } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return renderHook(
    (props: { noteId: string | null; enabled: boolean }) => useReferencesController({ ...props, onOpen: opts.onOpen }),
    { wrapper, initialProps: { noteId: REF_NOTE as string | null, enabled: opts.enabled ?? true } },
  );
}

describe("references context", () => {
  let tier: ReturnType<typeof stubLayoutTier>;
  beforeEach(() => {
    tier = stubLayoutTier("docked");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("without a provider: the no-op default, nothing throws", () => {
    const { result } = renderHook(() => useReferences());
    expect(result.current).toBe(NOOP_REFERENCES);
    expect(() => result.current.open()).not.toThrow();
  });

  it("space is null before the references load and the note's group afterwards", async () => {
    stubReferencesFetch(referencesDto(0, { kind: "group", id: REF_GROUP }));
    const { result } = setup();
    expect(result.current.space).toBeNull();
    await waitFor(() => expect(result.current.space).toEqual({ kind: "group", groupId: REF_GROUP }));
  });

  it("a personal note's space is the user kind", async () => {
    stubReferencesFetch(referencesDto(0));
    const { result } = setup();
    await waitFor(() => expect(result.current.space).toEqual({ kind: "user" }));
  });

  it("open(): a panel from 640 up, a full-page sheet below; onOpen runs first; disabled does nothing", async () => {
    stubReferencesFetch(referencesDto(0));
    const onOpen = vi.fn();
    const { result, rerender } = setup({ onOpen });
    act(() => result.current.open());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ mode: "panel", panelOpen: true });
    act(() => result.current.close());
    act(() => tier.setLayoutTier("phone"));
    act(() => result.current.open());
    expect(result.current).toMatchObject({ mode: "sheet", panelOpen: false });
    act(() => result.current.close());
    rerender({ noteId: REF_NOTE, enabled: false });
    onOpen.mockClear();
    act(() => result.current.open());
    expect(onOpen).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ enabled: false, mode: null, space: null });
  });

  it("the change log view resets when the panel closes", () => {
    stubReferencesFetch(referencesDto(0));
    const { result } = setup();
    act(() => result.current.open());
    act(() => result.current.showLog());
    expect(result.current.view).toBe("log");
    act(() => result.current.showList());
    expect(result.current.view).toBe("list");
    act(() => result.current.showLog());
    act(() => result.current.close());
    expect(result.current.view).toBe("list");
  });

  it("a note change keeps the panel open and closes the sheet", () => {
    stubReferencesFetch(referencesDto(0));
    const { result, rerender } = setup();
    act(() => result.current.open());
    rerender({ noteId: "other", enabled: true });
    expect(result.current.panelOpen).toBe(true);
    act(() => result.current.close());
    act(() => tier.setLayoutTier("phone"));
    act(() => result.current.open());
    rerender({ noteId: REF_NOTE, enabled: true });
    expect(result.current.mode).toBeNull();
  });

  it("crossing into the phone width closes the panel", () => {
    stubReferencesFetch(referencesDto(0));
    const { result } = setup();
    act(() => result.current.open());
    act(() => tier.setLayoutTier("phone"));
    expect(result.current.mode).toBeNull();
  });
});
