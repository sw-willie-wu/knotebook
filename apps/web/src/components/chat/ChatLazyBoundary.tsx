// The note page imports this file statically: importing any chat module here would pull the chat string pack into its chunk.
import { Suspense, type ReactNode } from "react";
import { ChunkLoadBeacon, LazyRouteErrorBoundary } from "@/components/ErrorBoundary";

/**
 * Wraps every `ChatLazy` mount on the note page: a failed chunk shows an inline error with retry instead of using up the note page's
 * reload allowance. The crash text comes from the main pack (`errors.fallback`): the chat string pack may be the thing that failed to load.
 */
export function ChatLazyBoundary({ resetKey, errorClassName, children }: { resetKey: string; errorClassName?: string; children: ReactNode }) {
  return (
    <LazyRouteErrorBoundary resetKey={resetKey} chunk="chat" frame="inline" crashMessageKey="errors.fallback" inlineErrorClassName={errorClassName}>
      <Suspense fallback={null}>
        <ChunkLoadBeacon chunk="chat" />
        {children}
      </Suspense>
    </LazyRouteErrorBoundary>
  );
}
