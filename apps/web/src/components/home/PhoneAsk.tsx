import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { ComposerAddHost, ComposerAddMenu, UploadChips } from "@/components/chat/ComposerAddMenu";
import { ScopeSwitch } from "@/components/chat/ScopeSwitch";
import { WriteModeMenu } from "@/components/chat/WriteModeMenu";
import { Composer } from "@/components/composer/Composer";
import { FROSTED_SURFACE } from "@/components/ui/frosted";
import { MessagesSquare } from "@/components/ui/icons";
import { useChatHolder } from "@/lib/chat-holder";
import { isPageRoutePath } from "@/lib/phone-list";
import { isKeyboardOpen, useKeyboardInset } from "@/lib/visual-viewport";
import { useHomeAdd } from "./use-home-add";
import { useHomeAsk } from "./use-home-ask";

export interface PhoneAskProps {
  maxChars: number;
  /** Set while the bar's hidden field holds the keyboard for a tap that came before this chunk; the box rises and takes over. */
  handoffRef: RefObject<HTMLTextAreaElement | null>;
  /** Called with no value once this box is gone, for example when chat is turned off while it is up. */
  onRaisedChange(raised?: boolean): void;
}

// The bar unmounts for Search, the Trash or Chat tab and select mode; what was typed is there again when it comes back.
let kept: { userId: string | null; text: string } = { userId: null, text: "" };

/**
 * It stays mounted while the bar shows: the upload, the file input and the dialogs opened from "+" live here, and opening the
 * "+" sheet, the file picker or a dialog closes the keyboard.
 */
export function PhoneAsk({ maxChars, handoffRef, onRaisedChange }: PhoneAskProps) {
  const { t } = useTranslation();
  const userId = useChatHolder().userId;
  const ask = useHomeAsk(() => (kept.userId === userId ? kept.text : ""));
  const add = useHomeAdd(ask);
  const inset = useKeyboardInset();
  const keyboardOpen = isKeyboardOpen(inset);
  const [raised, setRaised] = useState(() => handoffRef.current !== null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const modeRef = useRef<HTMLButtonElement>(null);
  const focusPill = useRef(false);
  const quietRaise = useRef(false);
  const caretToEnd = useRef(false);
  const length = ask.text.trim().length;
  const over = length > maxChars;
  const idle = ask.phase === "idle";
  const uploading = ask.phase === "uploading";
  const placeholder = t("composer.placeholder");
  const phaseHint = ask.phase === "preparing" ? t("home.ask.starting") : uploading ? t("chat.composer.uploadThenStart") : undefined;
  const onPage = isPageRoutePath(useLocation().pathname);

  useEffect(() => {
    kept = { userId, text: ask.text };
  }, [userId, ask.text]);

  const phaseRef = useRef(ask.phase);
  phaseRef.current = ask.phase;
  // Unmounted mid-start, the start still creates the conversation with this text as its draft.
  useEffect(() => () => {
    if (phaseRef.current === "preparing") kept = { userId, text: "" };
  }, [userId]);

  useLayoutEffect(() => {
    onRaisedChange(raised);
    return () => onRaisedChange();
  }, [raised, onRaisedChange]);

  // A tap in the turn this code arrived renders the box and the hand-off field together, so the field wasn't there yet for the
  // initial state; it is by now, still inside the tap, only because PhoneAskBar renders the field before this box and React attaches
  // refs in tree order before running layout effects.
  useLayoutEffect(() => {
    if (handoffRef.current !== null) setRaised(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Runs inside the tap's own commit (the pill raises with flushSync), so the phone opens its keyboard for this focus.
  useLayoutEffect(() => {
    if (!raised) return;
    if (quietRaise.current) {
      quietRaise.current = false;
      return;
    }
    const held = handoffRef.current;
    if (held !== null && held.value !== "") {
      ask.setText(ask.text + held.value);
      held.value = "";
      caretToEnd.current = true;
    }
    const field = inputRef.current;
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
    // Only when it rises: the text it reads is the text at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raised]);

  useLayoutEffect(() => {
    if (!caretToEnd.current) return;
    caretToEnd.current = false;
    const field = inputRef.current;
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [ask.text]);

  // A file can arrive after the box went down (the picker closed the keyboard and the focus left); its chip must be seen.
  useEffect(() => {
    if (!uploading || raised) return;
    quietRaise.current = true;
    setRaised(true);
  }, [uploading, raised]);

  // The list stays mounted behind a page on phones; a box left up there would greet the person on Back.
  useEffect(() => {
    if (onPage && !uploading) setRaised(false);
  }, [onPage, uploading]);

  useEffect(() => {
    if (raised || !focusPill.current) return;
    focusPill.current = false;
    pillRef.current?.focus();
  }, [raised]);

  const dialogOpen = add.control.dialog !== null;
  // The dialog gives the focus back in a timeout after it unmounts; when that lands nowhere, "+" takes it, so the box still has
  // a focus to leave from and goes down on the next tap outside.
  useEffect(() => {
    if (dialogOpen || !raised) return;
    const timer = setTimeout(() => {
      if (document.activeElement === document.body) add.control.triggerRef.current?.focus();
    }, 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogOpen]);

  function collapse(toPill: boolean) {
    focusPill.current = toPill;
    setRaised(false);
  }

  // `next` is where the focus is going. The sheets of "+" and of the mode button and the dialogs are portals, outside the layer, and they close the keyboard.
  function settle(next: Element | null) {
    if (!raised || keyboardOpen || uploading) return;
    const { dialog, openingRef, triggerRef } = add.control;
    const sheetOpen = [triggerRef, modeRef].some((ref) => ref.current?.getAttribute("aria-expanded") === "true");
    if (dialog !== null || openingRef.current !== null || sheetOpen) return;
    if (next !== null && next !== document.body && layerRef.current?.contains(next) === true) return;
    collapse(next === null || next === document.body);
  }

  // A tap outside blurs the field while the keyboard is still going down, so the decision waits for it to be down.
  useEffect(() => {
    if (!keyboardOpen) settle(document.activeElement);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyboardOpen]);

  return (
    <>
      {raised ? (
        <div
          ref={layerRef}
          data-phone-ask=""
          style={{ bottom: inset }}
          className={`fixed inset-x-0 z-20 bg-card px-3 pt-2 ${keyboardOpen ? "pb-2" : "pb-[calc(0.5rem+env(safe-area-inset-bottom))]"}`}
          onBlur={(e) => settle(e.relatedTarget)}
          onKeyDown={(e) => {
            // Escape in a sheet reaches here through the React tree; that one only closes the sheet.
            if (e.key !== "Escape" || uploading || !layerRef.current?.contains(e.target as Node)) return;
            collapse(true);
          }}
        >
          <Composer
            value={ask.text}
            onChange={ask.setText}
            onSubmit={ask.send}
            canSend={idle && length > 0 && !over}
            readOnly={ask.phase === "preparing"}
            overBy={over ? length - maxChars : null}
            hint={phaseHint ?? (ask.referencesOnly === true ? t("chat.scope.home") : undefined)}
            error={ask.message}
            add={<ComposerAddMenu control={add.control} side="top" disabled={!idle} />}
            tools={
              <>
                <ScopeSwitch referencesOnly={ask.referencesOnly} onChange={ask.setReferencesOnly} disabled={!idle} />
                {ask.writing !== undefined && (
                  <WriteModeMenu mode={ask.writeMode} groupsAutomatic={ask.writing.groupsAutomatic} onChange={ask.setWriteMode} side="top" disabled={!idle} triggerRef={modeRef} />
                )}
              </>
            }
            attachment={<UploadChips rows={add.upload === null ? [] : [add.upload]} onDismiss={add.cancelUpload} />}
            inputRef={inputRef}
          />
        </div>
      ) : (
        <button
          ref={pillRef}
          type="button"
          aria-label={ask.text ? `${placeholder} ${ask.text}` : placeholder}
          // The keyboard opens only for a focus given inside the tap: the box mounts and takes it in this commit.
          onClick={() => flushSync(() => setRaised(true))}
          className={`flex h-14 items-center gap-2 rounded-full px-4 text-[15px] ${FROSTED_SURFACE}`}
        >
          <MessagesSquare className="h-[18px] w-[18px] shrink-0 text-brand-on-soft" />
          <span className={ask.text ? "truncate" : "truncate text-muted-foreground"}>{ask.text || placeholder}</span>
        </button>
      )}
      <ComposerAddHost control={add.control} multiple={false} onFiles={add.onFiles} owner={add.owner} addedItemIds={add.addedItemIds} />
    </>
  );
}
