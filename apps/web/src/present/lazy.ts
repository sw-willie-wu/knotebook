import { preloadableLazy } from "@/lib/preloadable-lazy";

// A plain `lazy()` suspends on its first render even once the chunk is cached, and React 19 then holds the content back for ~300 ms (#233).
export const LazyPresentation = preloadableLazy(() => import("./PresentationOverlay").then((m) => m.default));

export const preloadPresentation = () => LazyPresentation.preload();
