import { useCallback, useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { usePanelFloats } from "@/lib/panel-placement";
import type { ReferencesContextValue } from "@/lib/references-context";
import { isOverlayOpen } from "@/lib/versions-context";

const REFERENCES_PANEL_SLOT = "[data-references-panel-slot]";

/** Takes the controller, not the context: the page that creates the controller sits above its own provider. */
export function useChatReferencesDismiss(
  references: Pick<ReferencesContextValue, "panelOpen" | "close">,
  toggleRef: RefObject<HTMLElement | null>,
): { onKeyDown: (event: KeyboardEvent<HTMLElement>) => void } {
  const overlay = usePanelFloats();
  const { panelOpen, close } = references;
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (panelOpen || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    toggleRef.current?.focus();
  }, [panelOpen, toggleRef]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (!overlay || !panelOpen || event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Element)) return;
      // A menu or dialog opened from the panel takes this Esc for itself.
      if (event.target.closest(REFERENCES_PANEL_SLOT) === null || isOverlayOpen()) return;
      event.preventDefault();
      restoreFocusRef.current = true;
      close();
    },
    [overlay, panelOpen, close],
  );

  return { onKeyDown };
}
