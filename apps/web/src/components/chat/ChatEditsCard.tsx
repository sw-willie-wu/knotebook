import { Fragment, useContext, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { wikilinkHref, type ChatEditState, type ChatNoteEditsDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { isUnreachable, rereadEdits, streamRegenerate, useEditAction, useEditSuggestions } from "@/components/ai-edits/edits-api";
import { Button } from "@/components/ui/button";
import { cardSurface } from "@/components/ui/card";
import { ChevronRight } from "@/components/ui/icons";
import { CircleCheck, PenLine } from "@/components/ui/icons-extra";
import { isPlainLeftClick } from "@/components/wikilink/useWikilinkClick";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { useChatHolder } from "@/lib/chat-holder";
import type { FromChatState } from "@/lib/chat-return";
import { sameNoteId } from "@/lib/note-id";
import type { OpenChatState } from "@/lib/note-page-controls";
import { cn } from "@/lib/utils";
import { useNoteLinks } from "./ChatMessage";
import { useMarkWritten } from "./use-mark-written";
import { cleanStepValue } from "./step-text";
import { sentenceNoteTitle, translatedParts } from "./value-sentence";

type Note = NonNullable<ChatNoteEditsDto["note"]>;
type Place = ChatNoteEditsDto["places"][number];

const CARD = cn(cardSurface, "text-sm outline-none dark:bg-popover");
const BUTTON = "shrink-0 max-sm:h-10 max-sm:text-sm";
const TEXT_LINK = "text-brand-on-soft underline underline-offset-2 [overflow-wrap:anywhere]";
const MUTED = "text-xs text-muted-foreground [overflow-wrap:anywhere]";

const inState = (group: ChatNoteEditsDto, state: ChatEditState) => group.places.filter((p) => p.state === state);
const revertable = (group: ChatNoteEditsDto) => (group.note?.canEdit ? group.places.filter((p) => p.canRevert).map((p) => p.id) : []);
// Empty for a reason this page doesn't know yet.
const reasonText = (group: ChatNoteEditsDto, t: TFunction) =>
  group.reason === undefined || inState(group, "pending").length === 0 ? "" : t(`chat.edits.reason.${group.reason}`, { defaultValue: "" });

/** What the note opened from the card is told: the conversation to show beside it or, on a phone, the one to come back to. */
export type ChatEditsLinkState = OpenChatState | FromChatState;

interface LinkProps {
  note: Note;
  blockId: string | null | undefined;
  linkState: ChatEditsLinkState | undefined;
}

/** Opens the note at the change; the note already beside the panel only scrolls there. */
function ChangeLink({ note, blockId, linkState, className, children, hidden }: LinkProps & { className?: string; children: React.ReactNode; hidden?: boolean }) {
  const { onNoteClick, link } = useNoteLinks(linkState);
  const href = wikilinkHref(note.id, blockId ?? "");
  const noteLink = link({ href, noteId: note.id, state: linkState });
  return (
    <Link
      to={noteLink.to}
      state={noteLink.state}
      onClick={(e) => {
        onNoteClick(e, href);
        if (!e.defaultPrevented && isPlainLeftClick(e)) noteLink.onClick(e);
      }}
      className={className}
      {...(hidden ? { tabIndex: -1, "aria-hidden": true } : {})}
    >
      {children}
    </Link>
  );
}

function useRegenerate() {
  const userId = useChatHolder().userId ?? "";
  const queryClient = useQueryClient();
  const [running, setRunning] = useState(false);
  const [errorKeys, setErrorKeys] = useState<string[] | null>(null);
  /** Places whose passage is no longer in the note: there is nothing to generate them from. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const run = async (ids: string[]) => {
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setErrorKeys(null);
    for (const id of ids) {
      try {
        await streamRegenerate(id, { onDelta: () => {} }, abort.signal);
      } catch (err) {
        if (abort.signal.aborted) break;
        const code = err instanceof ApiFail ? err.code : undefined;
        if (code === "gone") setGone((before) => new Set(before).add(id));
        else {
          setErrorKeys(isUnreachable(err) ? ["chat.edits.unreachable.regenerate"] : code === "changed" ? ["chat.edits.reason.changed"] : [`errors.${code}`, "errors.fallback"]);
          break;
        }
      }
    }
    await rereadEdits(queryClient, userId);
    setRunning(false);
  };
  return { running, errorKeys, gone, run, stop: () => controller.current?.abort() };
}

type Revert = ReturnType<typeof useEditAction>;

function revertErrors(revert: Revert, group: ChatNoteEditsDto, t: TFunction): string[] {
  const still = new Set(inState(group, "applied").map((p) => p.id));
  if (revert.isError) {
    if (!revert.variables?.ids.some((id) => still.has(id))) return [];
    return [t(isUnreachable(revert.error) ? "chat.edits.unreachable.revert" : [`errors.${revert.error.code}`, "errors.fallback"])];
  }
  const lines = (revert.data ?? []).flatMap((result) => {
    if (result.ok || !still.has(result.id) || result.code === "not_found" || result.code === "already_decided") return [];
    return [t(result.code === "changed" ? "chat.edits.revertFailed" : result.code === "forbidden" ? "chat.edits.noAccess" : "errors.fallback")];
  });
  return [...new Set(lines)];
}

function Alerts({ lines }: { lines: string[] }) {
  return lines.map((line) => (
    <p key={line} role="alert" className="text-xs text-destructive">
      {line}
    </p>
  ));
}

function statusText(group: ChatNoteEditsDto, t: TFunction): string {
  if (group.applying) return t("chat.edits.writing");
  const applied = inState(group, "applied").length;
  const waiting = inState(group, "pending").length;
  if (waiting > 0) return applied > 0 ? t("chat.edits.mixed", { applied, waiting }) : t("chat.edits.waiting");
  if (applied > 0) {
    if (applied < group.places.length) return t("chat.edits.appliedPlaces", { count: applied });
    return t(group.automatic ? "chat.edits.autoApplied" : "chat.edits.applied");
  }
  if (inState(group, "reverted").length > 0) return t("chat.edits.reverted");
  return inState(group, "dropped").length > 0 ? t("chat.edits.dropped") : "";
}

const SECTIONS_SHOWN_MAX = 5;

/** Null unless every place names its section: a list that lacks some would read as all of them. */
function sectionNames(group: ChatNoteEditsDto, t: TFunction): React.ReactNode {
  if (group.places.some((p) => p.section === undefined)) return null;
  const names = [...new Set(group.places.map((p) => cleanStepValue(p.section!).trim() || t("chat.edits.top")))];
  return (
    <>
      {names.slice(0, SECTIONS_SHOWN_MAX).map((name, i) => (
        <Fragment key={name}>
          {i > 0 && t("tags.separator")}
          <bdi>{name}</bdi>
        </Fragment>
      ))}
      {names.length > SECTIONS_SHOWN_MAX && `${t("tags.separator")}…`}
    </>
  );
}

/** Says what the answer did when the model wrote nothing about it. */
function Summary({ group }: { group: ChatNoteEditsDto }) {
  const { t } = useTranslation();
  const count = group.places.length;
  const written = group.automatic && group.places.every((p) => p.state === "applied" || p.state === "reverted");
  const names = sectionNames(group, t);
  if (names === null) return <p>{t(written ? "chat.edits.changed" : "chat.edits.suggested", { count })}</p>;
  const [before, after] = translatedParts(t, written ? "chat.edits.changedIn" : "chat.edits.suggestedIn", "sections", { count });
  return (
    <p className="[overflow-wrap:anywhere]">
      {before}
      {names}
      {after}
    </p>
  );
}

interface CardProps {
  withoutText: boolean;
  linkState: ChatEditsLinkState | undefined;
  revert: Revert;
  onRevert: (ids: string[]) => void;
  focusCard: () => void;
}

function OneNote({ group, withoutText, linkState, revert, onRevert, focusCard }: CardProps & { group: ChatNoteEditsDto }) {
  const { t } = useTranslation();
  const { currentNoteId } = useContext(BlockAnchorContext);
  const note = group.note;
  const pending = inState(group, "pending");
  const applied = inState(group, "applied");
  const canEdit = note?.canEdit === true;
  const suggestions = useEditSuggestions(note?.id ?? "", canEdit && pending.length > 0 && !group.applying);
  const stale = canEdit && !group.applying ? pending.filter((p) => suggestions.data?.some((s) => s.id === p.id && s.stale)) : [];
  const regenerate = useRegenerate();
  const again = stale.filter((p) => !regenerate.gone.has(p.id)).map((p) => p.id);
  const busy = revert.isPending || group.applying === true;

  if (note === undefined) return <p className="px-4 py-3 text-muted-foreground">{t("chat.edits.hidden")}</p>;

  const onlyStale = stale.length > 0 && stale.length === pending.length && applied.length === 0;
  const onlyWaiting = pending.length > 0 && applied.length === 0;
  const status = !canEdit && onlyWaiting ? t("chat.edits.noAccess") : onlyStale ? t("chat.edits.stale") : statusText(group, t);
  const target: Place | undefined = pending.find((p) => !stale.includes(p)) ?? applied[0];
  const ids = revertable(group);
  const reason = reasonText(group, t);
  const elsewhere = currentNoteId === null || !sameNoteId(currentNoteId, note.id);
  return (
    <div className="space-y-1 px-3.5 py-3">
      {elsewhere && (
        <p>
          <ChangeLink note={note} blockId={target?.blockId} linkState={linkState} className={TEXT_LINK}>
            <bdi>{sentenceNoteTitle(note.title, t)}</bdi>
          </ChangeLink>
        </p>
      )}
      {withoutText && <Summary group={group} />}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <p aria-live="polite" className={cn("min-w-28 flex-1 [overflow-wrap:anywhere]", (group.applying || pending.length > 0 || applied.length === 0) && "text-muted-foreground")}>
          {status}
        </p>
        {target !== undefined && (
          <ChangeLink note={note} blockId={target.blockId} linkState={linkState} className={cn(TEXT_LINK, "shrink-0 max-sm:py-2")}>
            {t("chat.edits.jump")}
          </ChangeLink>
        )}
        {regenerate.running ? (
          <>
            <span className={MUTED}>{t("chat.edits.regenerating")}</span>
            <Button type="button" variant="outline" size="sm" className={BUTTON} onClick={() => { focusCard(); regenerate.stop(); }}>
              {t("chat.input.stop")}
            </Button>
          </>
        ) : (
          again.length > 0 && (
            <Button type="button" variant="outline" size="sm" className={BUTTON} onClick={() => { focusCard(); void regenerate.run(again); }}>
              {t("chat.edits.regenerate")}
            </Button>
          )
        )}
        {ids.length > 0 && (
          <Button type="button" variant="outline" size="sm" className={BUTTON} disabled={busy} onClick={() => onRevert(ids)}>
            {t("chat.edits.revert")}
          </Button>
        )}
      </div>
      {stale.length > 0 && !onlyStale && <p className={MUTED}>{t("chat.edits.stale")}</p>}
      {!canEdit && applied.length > 0 && <p className={MUTED}>{t("chat.edits.noAccess")}</p>}
      {reason !== "" && <p className={MUTED}>{reason}</p>}
      {group.leftOut > 0 && <p className={MUTED}>{t("chat.edits.leftOut", { count: group.leftOut })}</p>}
      <Alerts
        lines={[
          ...(stale.some((p) => regenerate.gone.has(p.id)) ? [t("chat.edits.gone")] : []),
          ...(regenerate.errorKeys === null ? [] : [t(regenerate.errorKeys)]),
          ...revertErrors(revert, group, t),
        ]}
      />
    </div>
  );
}

function NoteRow({ group, withoutText, linkState, revert, onRevert }: CardProps & { group: ChatNoteEditsDto }) {
  const { t } = useTranslation();
  const note = group.note;
  if (note === undefined) return <li className="border-t border-border px-4 py-3 text-muted-foreground">{t("chat.edits.hidden")}</li>;
  const pending = inState(group, "pending");
  const applied = inState(group, "applied");
  const count =
    !group.applying && pending.length === 0 && applied.length > 0
      ? t("chat.edits.places", { count: applied.length })
      : !group.applying && pending.length > 0 && applied.length === 0
        ? t("chat.edits.placesWaiting", { count: pending.length })
        : statusText(group, t);
  const where = note.own ? t("chat.note.mine") : (note.groupName ?? t("sidebar.shared"));
  const blockId = (pending[0] ?? applied[0])?.blockId;
  const ids = revertable(group);
  const reason = reasonText(group, t);
  const names = withoutText ? sectionNames(group, t) : null;
  return (
    <li className="flex items-center gap-3 border-t border-border px-4 py-2">
      <div className="min-w-0 flex-1">
        <p>
          <ChangeLink note={note} blockId={blockId} linkState={linkState} className={TEXT_LINK}>
            <bdi>{sentenceNoteTitle(note.title, t)}</bdi>
          </ChangeLink>
        </p>
        <p className={MUTED}>
          <bdi>{where}</bdi> · {count}
          {names !== null && <> · {names}</>}
        </p>
        {!note.canEdit && (pending.length > 0 || applied.length > 0) && <p className={MUTED}>{t("chat.edits.noAccess")}</p>}
        {reason !== "" && <p className={MUTED}>{reason}</p>}
        {group.leftOut > 0 && <p className={MUTED}>{t("chat.edits.leftOut", { count: group.leftOut })}</p>}
        <Alerts lines={revertErrors(revert, group, t)} />
      </div>
      {ids.length > 0 && (
        <Button type="button" variant="ghost" size="sm" className={BUTTON} disabled={revert.isPending || group.applying === true} onClick={() => onRevert(ids)}>
          {t("chat.edits.revert")}
        </Button>
      )}
      {/* The title is the link for the keyboard and screen readers; this is a second place to press. */}
      <ChangeLink note={note} blockId={blockId} linkState={linkState} hidden className="shrink-0 py-2 text-muted-foreground">
        <ChevronRight aria-hidden="true" className="h-4 w-4" />
      </ChangeLink>
    </li>
  );
}

function ListHeading({ edits }: { edits: ChatNoteEditsDto[] }) {
  const { t } = useTranslation();
  const count = (state: ChatEditState) => edits.filter((group) => inState(group, state).length > 0).length;
  const changed = count("applied");
  const waiting = count("pending");
  const writing = edits.some((group) => group.applying);
  const lines = writing
    ? [t("chat.edits.writing")]
    : [
        ...(changed > 0 ? [t("chat.edits.notesChanged", { count: changed })] : []),
        ...(waiting > 0 ? [t("chat.edits.notesWaiting", { count: waiting })] : []),
      ];
  if (lines.length === 0) lines.push(t(count("reverted") > 0 ? "chat.edits.reverted" : "chat.edits.dropped"));
  return (
    <div className="flex min-w-40 flex-1 items-center gap-2">
      {waiting > 0 || writing ? (
        <PenLine aria-hidden="true" className="h-4 w-4 shrink-0 text-brand" />
      ) : (
        changed > 0 && <CircleCheck aria-hidden="true" className="h-4 w-4 shrink-0 text-brand" />
      )}
      <div aria-live="polite">
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </div>
  );
}

interface ChatEditsCardProps {
  edits: ChatNoteEditsDto[];
  /** The model wrote nothing with the changes, so the card says how many there are and where. */
  withoutText?: boolean;
  linkState?: ChatEditsLinkState;
  /** The changes of an answer that ended in this tab, as its end reported them. */
  fresh?: ChatNoteEditsDto[];
}

/** The changes to notes an answer made or suggested. Deciding a suggestion happens in the note. */
export function ChatEditsCard({ edits, withoutText = false, linkState, fresh }: ChatEditsCardProps) {
  const { t } = useTranslation();
  useMarkWritten(fresh);
  const revert = useEditAction();
  const cardRef = useRef<HTMLDivElement>(null);
  // The pressed button is disabled or replaced: without this the focus would end up on the page.
  const focusCard = () => cardRef.current?.focus({ preventScroll: true });
  const onRevert = (ids: string[]) => {
    focusCard();
    revert.mutate({ action: "revert", ids });
  };
  const props = { withoutText, linkState, revert, onRevert, focusCard };
  const all = edits.flatMap(revertable);
  return (
    <div ref={cardRef} tabIndex={-1} className={CARD}>
      {edits.length === 1 ? (
        <OneNote group={edits[0]!} {...props} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
            <ListHeading edits={edits} />
            {all.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={BUTTON}
                disabled={revert.isPending || edits.some((group) => group.applying)}
                onClick={() => onRevert(all)}
              >
                {t("chat.edits.revertAll")}
              </Button>
            )}
          </div>
          <ul>
            {edits.map((group, i) => (
              <NoteRow key={group.note?.id ?? `hidden-${i}`} group={group} {...props} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
