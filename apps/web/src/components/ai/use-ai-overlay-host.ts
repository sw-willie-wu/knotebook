import { createContext, useContext, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useBlockNoteEditor } from "@blocknote/react";
import { hideAiOverlay, showAiOverlay, type AiOverlayOptions } from "@/collab/ai-overlay";

/** Tells an ancestor which host is its own: a note can hold several, so it can't be found by class. Must be a stable function. */
export const OverlayHostContext = createContext<((host: HTMLElement | null) => void) | null>(null);

/**
 * Host element, inside the editor right after the last anchored block (ahead of the first one with `before`), for the diff preview; `null` until mounted or when the editor
 * has no overlay plugin (then render the preview in the box). Decoration only: never writes the document.
 * Keyed by the joined block ids so a new array of the same ids doesn't remount the overlay. With `enabled` false (the change is applied, so the
 * original blocks are gone) there is no overlay; it comes back when `enabled` does (Revert).
 * The host gets an accessible name and an id the caller can point to with `aria-controls`. `label` can change without replacing it.
 */
export function useAiOverlayHost(
  blockIds: readonly string[],
  enabled: boolean,
  { fade, before, className, label: ownLabel, role = "group" }: AiOverlayOptions & { className?: string; label?: string; role?: "group" | "region" } = {},
): HTMLElement | null {
  const editor = useBlockNoteEditor();
  const { t } = useTranslation();
  const hostId = useId();
  const report = useContext(OverlayHostContext);
  const label = ownLabel ?? t("ai.box.suggestion");
  const [host, setHost] = useState<HTMLElement | null>(null);
  const blockKey = blockIds.join("\n");
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote internals, same access as `site-link-convert`
    const view = (editor as any)._tiptapEditor?.view;
    if (view === undefined || !enabled) return;
    const created = showAiOverlay(view, blockKey.split("\n"), { fade, before });
    created?.setAttribute("id", hostId);
    created?.setAttribute("role", role);
    if (className !== undefined) created?.classList.add(className);
    // The anchored blocks were not found, so the host never reached the DOM: keep the preview in the box instead of losing it.
    if (created !== null && !created.isConnected) {
      hideAiOverlay(view, created);
      setHost(null);
      return;
    }
    setHost(created);
    report?.(created);
    return () => {
      setHost(null);
      report?.(null);
      if (created !== null) hideAiOverlay(view, created);
    };
  }, [editor, blockKey, enabled, fade, before, className, role, hostId, report]);
  useEffect(() => host?.setAttribute("aria-label", label), [host, label]);
  return host;
}
