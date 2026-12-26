import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { Composer } from "@/components/composer/Composer";
import { Button } from "@/components/ui/button";
import { Plus } from "@/components/ui/icons";
import { useHomeAsk } from "./use-home-ask";

export interface HomeAskProps {
  maxChars: number;
  newNote: { pending: boolean; create: () => void };
}

/** Loaded with the chat chunk: the question box and the start flow stay out of the entry bundle. */
export function HomeAsk({ maxChars, newNote }: HomeAskProps) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const ask = useHomeAsk();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Also drawn behind the dialogs of /groups/* and /admin/*, and it can appear well after the page (the status, then the chat chunk):
  // it takes the focus only on the home address and only while nothing else has it, so it never pulls the focus from a field, tab or dialog already in use.
  const [focusOnArrival] = useState(() => pathname === "/" && (document.activeElement === null || document.activeElement === document.body));
  const length = ask.text.trim().length;
  const over = length > maxChars;
  const preparing = ask.phase !== "idle";

  return (
    <div className="flex min-h-[calc(100%-7.5rem)] items-center justify-center px-6 py-8">
      <div className="flex w-full max-w-[640px] flex-col items-center">
        <h1 className="text-center text-xl font-semibold">{t("home.ask.title")}</h1>
        <p className="mt-2 text-center text-sm text-muted-foreground">{t("home.ask.description")}</p>
        <div className="mt-6 w-full">
          <Composer
            value={ask.text}
            onChange={ask.setText}
            onSubmit={ask.send}
            canSend={!preparing && length > 0 && !over}
            readOnly={preparing}
            overBy={over ? length - maxChars : null}
            hint={preparing ? t("home.ask.starting") : undefined}
            error={ask.message}
            inputRef={inputRef}
            autoFocus={focusOnArrival}
          />
        </div>
        <Button variant="ghost" size="sm" className="mt-3 text-[13px] text-muted-foreground" onClick={newNote.create} disabled={newNote.pending}>
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          {t("sidebar.newPersonalNote")}
        </Button>
      </div>
    </div>
  );
}
