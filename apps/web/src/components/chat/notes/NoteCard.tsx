import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { ChatNoteDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useFolders } from "@/api/folders";
import { useGroups } from "@/api/groups";
import { useDeleteNote, useNotes } from "@/api/notes";
import { useRestoreTrash } from "@/api/trash";
import { indexFolders } from "@/components/sidebar/folder-index";
import { Button } from "@/components/ui/button";
import { cardSurface } from "@/components/ui/card";
import { FilePlus, Trash } from "@/components/ui/icons";
import { CircleCheck, Maximize } from "@/components/ui/icons-extra";
import { useChatHolder } from "@/lib/chat-holder";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import type { OpenChatState } from "@/lib/note-page-controls";
import { cn } from "@/lib/utils";
import { AnswerText, NoteSourceLink, useNoteLinks, useNoteTitles } from "../ChatMessage";
import { sentenceNoteTitle, sentenceWithValue, translatedParts } from "../value-sentence";
import {
  actionErrorKeys,
  cachedChatNote,
  createErrorKeys,
  createNoteFromDraft,
  isConversationStale,
  isPlaceRefused,
  rereadConversation,
  rereadNoteLists,
  rereadPlaces,
  setDraftState,
} from "./note-api";
import { MY_NOTES, placeFolder, placeText, type NotePlace } from "./note-place";
import { NoteDraftDialog } from "./NoteDraftDialog";
import { NoteFields, useReaders } from "./NoteFields";

type CardView = "draft" | "preparing" | "created" | "trashed" | "gone" | "dropped";

function viewOf(note: ChatNoteDto): CardView {
  if (note.creating) return "preparing";
  if (note.state !== "created") return note.state;
  if (note.note === undefined) return "gone";
  return note.note.trashed ? "trashed" : "created";
}

// More than the preview's height shows at any width, so a long draft isn't formatted twice in full.
const PREVIEW_CHARS = 2000;

const CARD = cn(cardSurface, "px-4 py-3 text-sm outline-none dark:bg-popover");
const BUTTONS = "flex shrink-0 gap-2 max-sm:w-full";
const BUTTON = "max-sm:h-10 max-sm:flex-1 max-sm:text-sm";

interface DraftFactsProps {
  note: ChatNoteDto;
  place: NotePlace;
  linkState: OpenChatState | undefined;
  onFollow?: () => void;
}

/** How much was read of each file that wasn't read whole. */
function FilesRead({ files }: { files: ChatNoteDto["files"] }) {
  const { t } = useTranslation();
  return files?.map((file, i) => {
    const more = [
      ...(file.partly === undefined ? [] : [t("chat.note.fileRead.partly", { count: file.partly })]),
      ...(file.noText === undefined ? [] : [t("chat.note.fileRead.noText", { count: file.noText })]),
      ...(file.cut ? [t("chat.note.fileRead.cut")] : []),
    ];
    return (
      <p key={i} className="[overflow-wrap:anywhere]">
        {sentenceWithValue(t, `chat.note.fileRead.${file.unit}`, "file", file.fileName, { read: file.read, count: file.parts })}
        {more.map((text) => t("chat.step.partSeparator") + text)}
      </p>
    );
  });
}

/** What the draft was made from, and what won't be in the note. */
function DraftFacts({ note, place, linkState, onFollow }: DraftFactsProps) {
  const { t } = useTranslation();
  const { sources, unavailableSources, leftOut, files } = note;
  const elsewhere = place.group === null ? 0 : sources.filter((s) => s.groupId !== place.group?.id).length;
  if (sources.length === 0 && unavailableSources === 0 && leftOut === 0 && files === undefined) return null;
  return (
    <div className="min-w-40 flex-1 text-xs leading-[18px] text-muted-foreground">
      {sources.length > 0 && (
        <p className="[overflow-wrap:anywhere]">
          {translatedParts(t, "chat.note.sources", "titles").map((part, i) => (
            <Fragment key={i}>
              {i > 0 &&
                sources.map((source, s) => (
                  <Fragment key={`${source.noteId}:${s}`}>
                    {s > 0 && t("tags.separator")}
                    <NoteSourceLink source={source} linkState={linkState} onFollow={onFollow} />
                  </Fragment>
                ))}
              {part}
            </Fragment>
          ))}
        </p>
      )}
      {elsewhere > 0 && <p>{t("chat.note.sourcesElsewhere", { count: elsewhere })}</p>}
      {unavailableSources > 0 && <p>{t("chat.answer.unavailableSources", { count: unavailableSources })}</p>}
      <FilesRead files={files} />
      {leftOut > 0 && <p>{t("chat.note.leftOut", { count: leftOut })}</p>}
    </div>
  );
}

function Row({ icon, buttons, children }: { icon?: ReactNode; buttons?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      {icon}
      <div className="min-w-40 flex-1 [overflow-wrap:anywhere]">{children}</div>
      {buttons !== undefined && <div className={BUTTONS}>{buttons}</div>}
    </div>
  );
}

function CreatedPlace({ note }: { note: ChatNoteDto }) {
  const { t } = useTranslation();
  const folderId = useNotes().data?.find((n) => n.id === note.note?.id)?.folderId ?? null;
  const folders = useFolders().data;
  const folder = useMemo(() => (folderId === null || folders === undefined ? null : placeFolder(indexFolders(folders), folderId)), [folderId, folders]);
  const parts = [placeText({ group: note.group, folder }, t)];
  if (note.automatic) parts.unshift(t("chat.note.automatic"));
  if (note.group !== null && note.group.members > 0) parts.push(t("chat.note.groupSees", { count: note.group.members }));
  return <p className="text-xs text-muted-foreground">{parts.join(" · ")}</p>;
}

interface NoteCardProps {
  note: ChatNoteDto;
  conversationId: string;
  linkState?: OpenChatState;
}

/** The note an answer proposed or made. The draft's text comes from a model: only the answers' own renderer may draw it. */
export function NoteCard({ note: given, conversationId, linkState }: NoteCardProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const userId = useChatHolder().userId ?? "";
  const { link } = useNoteNavigation();
  const { openLink } = useNoteLinks(linkState);
  const groups = useGroups().data;
  const trash = useDeleteNote();
  const restore = useRestoreTrash();

  // What a request just answered, drawn until the conversation has been read again.
  const [answered, setAnswered] = useState<{ over: ChatNoteDto; note: ChatNoteDto } | null>(null);
  const givenRef = useRef(given);
  givenRef.current = given;
  const note = answered?.over === given ? answered.note : given;
  const view = viewOf(note);
  const isDraft = view === "draft" || view === "preparing";

  // Null until edited: an untouched field follows the draft.
  const [editedTitle, setTitle] = useState<string | null>(null);
  const [editedPlace, setPlace] = useState<NotePlace | null>(null);
  const title = editedTitle ?? note.title;
  const place = editedPlace ?? (note.group === null ? MY_NOTES : { group: { id: note.group.id, name: note.group.name }, folder: null });
  const readers = useReaders(place, note.group);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<{ view: CardView; keys: string[] } | null>(null);
  const [full, setFull] = useState(false);
  if (full && !isDraft) setFull(false);
  const dialogOpen = full && isDraft;

  const cardRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement & HTMLAnchorElement>(null);
  const dialogNextRef = useRef<HTMLButtonElement>(null);
  const showAllRef = useRef<HTMLButtonElement>(null);
  /** Set by a press here; `leaving` is a view that is about to be replaced, whose buttons aren't worth focusing. */
  const focusNext = useRef<{ leaving: CardView | null } | null>(null);

  // The pressed button is disabled or gone when the answer arrives, which would leave the focus on the page.
  useLayoutEffect(() => {
    if (focusNext.current === null || busy || view === "preparing" || view === focusNext.current.leaving) return;
    focusNext.current = null;
    const area = dialogOpen ? dialogRef.current : cardRef.current;
    const active = document.activeElement;
    // The person has moved on to something else on the page.
    if (active !== null && active !== document.body && area?.contains(active) !== true) return;
    ((dialogOpen ? dialogNextRef.current : nextRef.current) ?? area)?.focus();
  }, [busy, view, dialogOpen]);

  const showAnswered = (next: ChatNoteDto) => {
    setAnswered({ over: givenRef.current, note: next });
    void rereadConversation(queryClient, userId, conversationId);
  };

  const run = async (request: () => Promise<void>, errorKeys: (err: unknown) => string[]) => {
    if (busyRef.current) return;
    busyRef.current = true;
    focusNext.current = { leaving: null };
    setBusy(true);
    setError(null);
    try {
      await request();
    } catch (err) {
      let movedOn = false;
      if (isConversationStale(err)) {
        await rereadConversation(queryClient, userId, conversationId);
        const now = cachedChatNote(queryClient, userId, conversationId, note.id);
        movedOn = now !== undefined && viewOf(now) !== view;
      }
      if (isPlaceRefused(err)) rereadPlaces(queryClient);
      if (movedOn) focusNext.current = { leaving: view };
      else setError({ view, keys: errorKeys(err) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const create = () =>
    run(
      async () => {
        const made = await createNoteFromDraft(note.id, { title: title.trim(), groupId: place.group?.id ?? null, folderId: place.folder?.id ?? null });
        rereadNoteLists(queryClient);
        showAnswered({
          id: note.id,
          state: "created",
          title: made.note.title,
          group: place.group === null ? null : { ...place.group, members: readers ?? 0 },
          leftOut: made.leftOut,
          sources: note.sources,
          unavailableSources: note.unavailableSources,
          files: note.files,
          note: {
            id: made.note.id,
            path: made.note.path,
            trashed: false,
            canDelete: place.group === null || groups?.find((g) => g.id === place.group?.id)?.myRole?.permissions.delete === true,
          },
        });
      },
      (err) => createErrorKeys(err, "draft"),
    );
  const setState = (state: "dropped" | "draft") => run(async () => showAnswered(await setDraftState(note.id, state)), actionErrorKeys);
  const moveToTrash = (made: NonNullable<ChatNoteDto["note"]>) =>
    run(async () => {
      await trash.mutateAsync(made.id);
      showAnswered({ ...note, note: { ...made, trashed: true } });
    }, actionErrorKeys);
  const undoTrash = (made: NonNullable<ChatNoteDto["note"]>) =>
    run(async () => {
      const { restored } = await restore.mutateAsync([made.id]);
      // Skipped: no longer in the trash, or not the person's to restore. The conversation says which.
      if (restored.length === 0) throw new ApiFail(404, "not_found", "The note wasn't restored.");
      showAnswered({ ...note, note: { ...made, trashed: false } });
    }, actionErrorKeys);

  const noteTitles = useNoteTitles(note.sources);
  const openFromDialog = useCallback(
    (href: string) => {
      setFull(false);
      openLink(href);
    },
    [openLink],
  );

  const errorLine = error !== null && error.view === view && (
    <p role="alert" className="mt-2 text-sm text-destructive">
      {t(error.keys)}
    </p>
  );

  if (!isDraft) {
    const made = note.note;
    const shownTitle = sentenceNoteTitle(note.title, t);
    return (
      <div ref={cardRef} tabIndex={-1} className={CARD}>
        {view === "dropped" && (
          <Row
            buttons={
              <Button ref={nextRef} type="button" variant="ghost" size="sm" className={BUTTON} disabled={busy} onClick={() => void setState("draft")}>
                {t("chat.note.again")}
              </Button>
            }
          >
            <p className="text-muted-foreground">{t("chat.note.dropped")}</p>
          </Row>
        )}
        {view === "gone" && (
          <Row>
            <p className="text-muted-foreground">{t("chat.note.gone")}</p>
          </Row>
        )}
        {view === "trashed" && made !== undefined && (
          <Row
            icon={<Trash aria-hidden="true" className="h-5 w-5 shrink-0 text-muted-foreground" />}
            buttons={
              <Button ref={nextRef} type="button" variant="outline" size="sm" className={BUTTON} disabled={busy} onClick={() => void undoTrash(made)}>
                {t("chat.note.undoTrash")}
              </Button>
            }
          >
            <p>{sentenceWithValue(t, "chat.note.trashed", "title", shownTitle)}</p>
          </Row>
        )}
        {view === "created" && made !== undefined && (
          <Row
            icon={<CircleCheck className="h-5 w-5 shrink-0 text-brand" />}
            buttons={
              <>
                <Button asChild variant="outline" size="sm" className={BUTTON}>
                  <Link ref={nextRef} {...link({ href: made.path, noteId: made.id, state: linkState })}>
                    {t("chat.note.open")}
                  </Link>
                </Button>
                {made.canDelete && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={cn(BUTTON, "max-sm:border max-sm:border-input")}
                    disabled={busy}
                    onClick={() => void moveToTrash(made)}
                  >
                    {t("chat.note.trash")}
                  </Button>
                )}
              </>
            }
          >
            <p className="font-semibold">{sentenceWithValue(t, "chat.note.created", "title", shownTitle)}</p>
            <CreatedPlace note={note} />
            <div className="text-xs text-muted-foreground">
              <FilesRead files={note.files} />
            </div>
            {note.leftOut > 0 && <p className="text-xs text-muted-foreground">{t("chat.note.leftOut", { count: note.leftOut })}</p>}
          </Row>
        )}
        {errorLine}
      </div>
    );
  }

  const locked = busy || view === "preparing";
  const text = note.markdown ?? "";
  const status = <span className="text-xs text-muted-foreground">{t(view === "preparing" ? "chat.progress.preparing" : "chat.note.notYet")}</span>;
  // Empty for a reason this page doesn't know yet.
  const reason = note.reason === undefined ? "" : t(`chat.note.reason.${note.reason}`, { defaultValue: "" });
  const fields = (wide: boolean) => (
    <div className="space-y-2">
      {reason !== "" && <p className="text-xs text-muted-foreground">{reason}</p>}
      <NoteFields wide={wide} title={title} onTitle={setTitle} place={place} onPlace={setPlace} readers={readers} disabled={locked} />
    </div>
  );
  const footer = (createRef: RefObject<HTMLButtonElement | null>, onFollow?: () => void) => (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <DraftFacts note={note} place={place} linkState={linkState} onFollow={onFollow} />
        <div className={cn(BUTTONS, "ml-auto")}>
          <Button ref={createRef} type="button" variant="brandDeep" size="sm" className={BUTTON} disabled={locked || title.trim() === ""} onClick={() => void create()}>
            {t("chat.note.create")}
          </Button>
          <Button type="button" variant="ghost" size="sm" className={BUTTON} disabled={locked} onClick={() => void setState("dropped")}>
            {t("chat.note.drop")}
          </Button>
        </div>
      </div>
      {errorLine}
    </div>
  );

  return (
    <div ref={cardRef} tabIndex={-1} className={cn(CARD, "space-y-3")}>
      <div className="flex items-center gap-2">
        <FilePlus aria-hidden="true" className="h-4 w-4 shrink-0 text-brand" />
        <p className="font-semibold">{t("chat.note.draft")}</p>
        <span aria-live="polite">{status}</span>
      </div>
      {fields(false)}
      <div className="overflow-hidden rounded-lg border border-border">
        {/* Inert, because focus on a link below the cut would scroll the preview. "Show all" has the text to read and follow. */}
        <div inert className="relative max-h-37 overflow-hidden px-3.5 py-3">
          <AnswerText text={text.trimStart().slice(0, PREVIEW_CHARS)} noteTitles={noteTitles} />
          <div className="absolute inset-x-0 top-23 h-14 bg-linear-to-b from-transparent to-card dark:to-popover" />
        </div>
        <button
          ref={showAllRef}
          type="button"
          className={
            "flex h-8 w-full items-center justify-center gap-1 border-t border-border text-xs font-medium text-brand-on-soft transition-colors hover:bg-accent " +
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:h-10"
          }
          onClick={() => setFull(true)}
        >
          {t("chat.note.showAll")}
          <Maximize className="h-3.5 w-3.5" />
        </button>
      </div>
      {footer(nextRef)}
      {dialogOpen && (
        <NoteDraftDialog
          contentRef={dialogRef}
          onClose={() => setFull(false)}
          returnFocus={() => (showAllRef.current ?? nextRef.current ?? cardRef.current)?.focus()}
          status={status}
          fields={fields(true)}
          body={<AnswerText text={text} noteTitles={noteTitles} onNavigate={openFromDialog} />}
          footer={footer(dialogNextRef, () => setFull(false))}
        />
      )}
    </div>
  );
}
