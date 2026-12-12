import { Suspense, type ReactNode } from "react";
import { ChunkLoadBeacon, LazyRouteErrorBoundary } from "@/components/ErrorBoundary";

/**
 * Wraps every `ReferencesLazy` mount point, as `CommentsLazyBoundary` does: a failed chunk shows an inline error with retry instead of using
 * up NotePage's reload allowance. Its own allowance alias `references`. The crash text comes from the main pack (`errors.fallback`): the lazy
 * string pack may be the thing that failed to load.
 */
export function ReferencesLazyBoundary({ noteId, errorClassName, children }: { noteId: string | null; errorClassName?: string; children: ReactNode }) {
  return (
    <LazyRouteErrorBoundary
      resetKey={noteId ?? undefined}
      chunk="references"
      frame="inline"
      crashMessageKey="errors.fallback"
      inlineErrorClassName={errorClassName}
    >
      <Suspense fallback={null}>
        <ChunkLoadBeacon chunk="references" />
        {children}
      </Suspense>
    </LazyRouteErrorBoundary>
  );
}
