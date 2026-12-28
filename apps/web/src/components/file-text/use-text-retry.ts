import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FileTextStateDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { toast } from "@/components/ui/toast";
import { canRetryFileText } from "./file-text-copy";

/** `focusNext` names the element that takes the focus once the button has gone. */
export function useTextRetry(state: FileTextStateDto | undefined, send: () => Promise<void>, focusNext: () => HTMLElement | null) {
  const { t } = useTranslation();
  const [sending, setSending] = useState(false);
  // A second press can come before the render that disables the button.
  const busy = useRef(false);
  const pressed = useRef(false);
  const latestFocusNext = useRef(focusNext);
  latestFocusNext.current = focusNext;
  const canRetry = canRetryFileText(state);

  useLayoutEffect(() => {
    if (canRetry || !pressed.current) return;
    pressed.current = false;
    // Removing the focused button leaves the focus on the body; anywhere else, the person has moved it.
    if (document.activeElement === document.body) latestFocusNext.current()?.focus();
  }, [canRetry]);

  function retry(): void {
    if (busy.current) return;
    busy.current = true;
    pressed.current = true;
    setSending(true);
    send()
      .catch((err: unknown) => {
        const fallback = t("errors.fallback");
        toast({ title: err instanceof ApiFail ? t(`errors.${err.code}`, { defaultValue: fallback }) : fallback, variant: "destructive" });
      })
      .finally(() => {
        busy.current = false;
        setSending(false);
      });
  }

  return { canRetry, sending, retry };
}
