import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useBlockNoteEditor } from "@blocknote/react";
import { hideAiOverlay, showAiOverlay } from "@/collab/ai-overlay";

/**
 * Host element, inside the editor right after the last anchored block, for the diff preview; `null` until mounted or when the editor
 * has no overlay plugin (then render the preview in the box). Decoration only: never writes the document.
 * Keyed by the joined block ids so a new array of the same ids doesn't remount the overlay. With `enabled` false (the change is applied, so the
 * original blocks are gone) there is no overlay; it comes back when `enabled` does (Revert).
 * The host gets an accessible name and an id the caller can point to with `aria-controls`.
 */
export function useAiOverlayHost(blockIds: readonly string[], enabled: boolean): HTMLElement | null {
  const editor = useBlockNoteEditor();
  const { t } = useTranslation();
  const hostId = useId();
  const label = t("ai.box.suggestion");
  const [host, setHost] = useState<HTMLElement | null>(null);
  const blockKey = blockIds.join("\n");
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote internals, same access as `site-link-convert`
    const view = (editor as any)._tiptapEditor?.view;
    if (view === undefined || !enabled) return;
    const created = showAiOverlay(view, blockKey.split("\n"));
    created?.setAttribute("id", hostId);
    created?.setAttribute("role", "group");
    created?.setAttribute("aria-label", label);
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
  }, [editor, blockKey, enabled, hostId, label]);
  return host;
}
