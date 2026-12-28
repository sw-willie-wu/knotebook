import { useId, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { FilePlus } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { useChatHolder } from "@/lib/chat-holder";
import { useIsPhone } from "@/lib/layout-tiers";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import type { OpenChatState } from "@/lib/note-page-controls";
import { cn } from "@/lib/utils";
import { ANSWER_BUTTON_REVEAL } from "../ChatMessage";
import { createErrorKeys, isConversationStale, isPlaceRefused, rereadConversation, rereadNoteLists, rereadPlaces, saveAnswerAsNote } from "./note-api";
import { MY_NOTES, type NotePlace } from "./note-place";
import { NoteFields, useReaders } from "./NoteFields";
import { suggestTitle } from "./suggest-title";

const BUTTON = "max-sm:h-10 max-sm:flex-1 max-sm:text-sm";

interface SaveAsNoteProps {
  messageId: string;
  text: string;
  conversationId: string;
  linkState?: OpenChatState;
}

/** The button beside Copy. `text` only suggests the title: the server saves the answer it stored. */
export function SaveAsNote({ messageId, text, conversationId, linkState }: SaveAsNoteProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const userId = useChatHolder().userId ?? "";
  const navigation = useNoteNavigation();
  const phone = useIsPhone();
  const headingId = useId();
  const saveRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // Kept while closed, so a stray click outside loses nothing. After Cancel or saving, the next opening starts over.
  const [edits, setEdits] = useState<{ title: string; place: NotePlace } | null>(null);
  const startsOver = useRef(true);
  const [busy, setBusy] = useState(false);
  const [errorKeys, setErrorKeys] = useState<string[] | null>(null);
  const place = edits?.place ?? MY_NOTES;
  const readers = useReaders(place);

  // The pressed button was disabled while it was saving, which drops the focus.
  useLayoutEffect(() => {
    if (errorKeys !== null && !busy) saveRef.current?.focus();
  }, [errorKeys, busy]);

  const onOpenChange = (next: boolean) => {
    if (busy) return;
    setErrorKeys(null);
    if (next && startsOver.current) {
      startsOver.current = false;
      setEdits({ title: suggestTitle(text), place: MY_NOTES });
    }
    setOpen(next);
  };
  const finish = () => {
    startsOver.current = true;
    setOpen(false);
    setErrorKeys(null);
  };

  const save = async () => {
    if (busy || edits === null) return;
    setBusy(true);
    setErrorKeys(null);
    try {
      const { note, leftOut } = await saveAnswerAsNote(messageId, { title: edits.title.trim(), groupId: place.group?.id ?? null, folderId: place.folder?.id ?? null });
      rereadNoteLists(queryClient);
      toast({
        title: t("chat.save.saved"),
        description: leftOut > 0 ? t("chat.note.leftOut", { count: leftOut }) : undefined,
        action: { label: t("chat.note.open"), onClick: () => navigation.open({ href: note.path, noteId: note.id, state: linkState }) },
      });
      finish();
    } catch (err) {
      if (isConversationStale(err)) void rereadConversation(queryClient, userId, conversationId);
      if (isPlaceRefused(err)) rereadPlaces(queryClient);
      setErrorKeys(createErrorKeys(err, "answer"));
    } finally {
      setBusy(false);
    }
  };

  const trigger = (
    <RowIconButton
      label={t("chat.save.button")}
      icon={<FilePlus aria-hidden="true" className="h-4 w-4" />}
      className={cn("flex", ANSWER_BUTTON_REVEAL, open && "bg-accent text-foreground opacity-100", HEADER_ICON_HIT)}
    />
  );
  const form = edits !== null && (
    <>
      <NoteFields
        title={edits.title}
        onTitle={(title) => setEdits({ ...edits, title })}
        place={place}
        onPlace={(next) => setEdits({ ...edits, place: next })}
        readers={readers}
        disabled={busy}
      />
      <div>
        <div className="flex justify-end gap-2">
          <Button ref={saveRef} type="button" variant="brandDeep" size="sm" className={BUTTON} disabled={busy || edits.title.trim() === ""} onClick={() => void save()}>
            {t("chat.save.button")}
          </Button>
          <Button type="button" variant="ghost" size="sm" className={BUTTON} disabled={busy} onClick={finish}>
            {t("share.move.cancel")}
          </Button>
        </div>
        {errorKeys !== null && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {t(errorKeys)}
          </p>
        )}
      </div>
    </>
  );

  if (phone) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent aria-describedby={undefined} closeDisabled={busy}>
          <DialogTitle>{t("chat.save.button")}</DialogTitle>
          {form}
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} aria-labelledby={headingId} className="w-100 max-w-[calc(100vw-1rem)] space-y-3 px-4 py-3">
        <h3 id={headingId} className="text-sm font-semibold">
          {t("chat.save.button")}
        </h3>
        {form}
      </PopoverContent>
    </Popover>
  );
}
