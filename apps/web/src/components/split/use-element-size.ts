import { useLayoutEffect, useState } from "react";

export interface ElementSize {
  width: number;
  height: number;
}

const NO_SIZE: ElementSize = { width: 0, height: 0 };

/**
 * Content-box size, measured before paint and then by ResizeObserver. `el` must have no padding or border: the first
 * reading is `clientWidth`/`clientHeight` and the later ones `contentRect`, which would otherwise differ.
 * jsdom's ResizeObserver is a no-op (`test/setup.ts`), so tests inject this hook with vi.mock.
 */
export function useElementSize(el: HTMLElement | null): ElementSize {
  const [size, setSize] = useState<ElementSize>(NO_SIZE);
  useLayoutEffect(() => {
    if (!el) return;
    const update = (width: number, height: number) =>
      setSize((previous) => (previous.width === width && previous.height === height ? previous : { width, height }));
    update(el.clientWidth, el.clientHeight);
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) update(rect.width, rect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return size;
}
