import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { ComposerAddHost, ComposerAddMenu, UploadChips } from "@/components/chat/ComposerAddMenu";
import { ScopeSwitch } from "@/components/chat/ScopeSwitch";
import { WriteModeMenu } from "@/components/chat/WriteModeMenu";
import { Composer } from "@/components/composer/Composer";
import { Button } from "@/components/ui/button";
import { Plus } from "@/components/ui/icons";
import { useHomeAdd } from "./use-home-add";
import { useHomeAsk } from "./use-home-ask";

export interface HomeAskProps {
  maxChars: number;
  newNote: { pending: boolean; create: () => void };
  /** Outlives this box: holds what is typed in it. */
  typedRef?: RefObject<{ text: string }>;
}

/** Loaded with the chat chunk: the question box and the start flow stay out of the entry bundle. */
export function HomeAsk({ maxChars, newNote, typedRef }: HomeAskProps) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const ask = useHomeAsk(() => typedRef?.current.text ?? "");
  // A start under way still creates the conversation with this text as its draft, so the text isn't kept here as well.
  const typed = ask.phase === "preparing" ? "" : ask.text;
  useEffect(() => {
    if (typedRef !== undefined) typedRef.current.text = typed;
  }, [typedRef, typed]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Also drawn behind the dialogs of /groups/* and /admin/*, and it can appear well after the page (the status, then the chat chunk):
  // it takes the focus only on the home address and only while nothing else has it, so it never pulls the focus from a field, tab or dialog already in use.
  const [focusOnArrival] = useState(() => pathname === "/" && (document.activeElement === null || document.activeElement === document.body));
  const add = useHomeAdd(ask);
  const length = ask.text.trim().length;
  const over = length > maxChars;
  const idle = ask.phase === "idle";
  const hint = ask.phase === "preparing" ? t("home.ask.starting") : ask.phase === "uploading" ? t("chat.composer.uploadThenStart") : undefined;

  return (
    <div className="flex min-h-[calc(100%-7.5rem)] items-center justify-center px-6 py-8">
      <div className="flex w-full max-w-[640px] flex-col items-center">
        <h1 className="text-center text-xl font-semibold">{t("home.ask.title")}</h1>
        <p className="mt-2 text-center text-sm text-muted-foreground">{t(ask.referencesOnly === true ? "chat.scope.home" : "home.ask.description")}</p>
        <div className="mt-6 w-full">
          <Composer
            value={ask.text}
            onChange={ask.setText}
            onSubmit={ask.send}
            canSend={idle && length > 0 && !over}
            readOnly={ask.phase === "preparing"}
            overBy={over ? length - maxChars : null}
            hint={hint}
            error={ask.message}
            add={<ComposerAddMenu control={add.control} side="bottom" disabled={!idle} />}
            tools={
              <>
                <ScopeSwitch referencesOnly={ask.referencesOnly} onChange={ask.setReferencesOnly} disabled={!idle} />
                {ask.writing !== undefined && (
                  <WriteModeMenu mode={ask.writeMode} groupsAutomatic={ask.writing.groupsAutomatic} onChange={ask.setWriteMode} side="bottom" disabled={!idle} />
                )}
              </>
            }
            attachment={<UploadChips rows={add.upload === null ? [] : [add.upload]} onDismiss={add.cancelUpload} />}
            inputRef={inputRef}
            autoFocus={focusOnArrival}
          />
          <ComposerAddHost control={add.control} multiple={false} onFiles={add.onFiles} owner={add.owner} addedItemIds={add.addedItemIds} />
        </div>
        <Button variant="ghost" size="sm" className="mt-3 text-[13px] text-muted-foreground" onClick={newNote.create} disabled={newNote.pending}>
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          {t("sidebar.newPersonalNote")}
        </Button>
      </div>
    </div>
  );
}
