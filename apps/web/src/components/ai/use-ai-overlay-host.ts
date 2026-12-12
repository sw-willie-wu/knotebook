import { useEffect, useState } from "react";
import { useBlockNoteEditor } from "@blocknote/react";
import { hideAiOverlay, showAiOverlay } from "@/collab/ai-overlay";

/**
 * Host element, inside the editor right after the last anchored block, for the diff preview; `null` until mounted or when the editor
 * has no overlay plugin (then render the preview in the box). Decoration only: never writes the document.
 * Keyed by the joined block ids so a new array of the same ids doesn't remount the overlay.
 */
export function useAiOverlayHost(blockIds: readonly string[]): HTMLElement | null {
  const editor = useBlockNoteEditor();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const blockKey = blockIds.join("\n");
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote internals, same access as `site-link-convert`
    const view = (editor as any)._tiptapEditor?.view;
    if (view === undefined) return;
    const created = showAiOverlay(view, blockKey.split("\n"));
    // The anchored blocks were not found, so the host never reached the DOM: keep the preview in the box instead of losing it.
    if (created !== null && !created.isConnected) {
      hideAiOverlay(view, created);
      setHost(null);
      return;
    }
    setHost(created);
    return () => {
      setHost(null);
      if (created !== null) hideAiOverlay(view, created);
    };
  }, [editor, blockKey]);
  return host;
}
