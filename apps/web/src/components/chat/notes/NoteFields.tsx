import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { ChatNoteDto } from "@knotebook/shared";
import { useGroupRoles } from "@/api/groups";
import { CircleAlert } from "@/components/ui/icons-extra";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { NotePlace } from "./note-place";
import { NotePlaceField } from "./NotePlaceField";

// The server's limit, in UTF-16 units like `maxLength`.
const NOTE_TITLE_MAX = 200;

/** How many people can read a note there, the person included; null for My notes and until it is known. */
export function useReaders(place: NotePlace, known: ChatNoteDto["group"] = null): number | null {
  const groupId = place.group?.id ?? null;
  const isKnown = groupId !== null && groupId === known?.id;
  const roles = useGroupRoles(groupId === null || isKnown ? "" : groupId).data;
  if (groupId === null) return null;
  if (isKnown) return known.members;
  return roles === undefined ? null : roles.reduce((n, r) => (r.permissions.read ? n + r.memberCount : n), 0);
}

/** Beside each other the two fields are rows of their own; one above the other they share the columns, so the inputs line up whatever the labels say. */
const WIDE_ROW = "sm:flex sm:min-w-0 sm:items-center sm:gap-3";
const LABEL = "min-w-7 shrink-0 text-sm text-muted-foreground max-sm:min-w-8";

interface NoteFieldsProps {
  title: string;
  onTitle: (title: string) => void;
  place: NotePlace;
  onPlace: (place: NotePlace) => void;
  readers: number | null;
  disabled?: boolean;
  /** Title and location side by side where there is room. */
  wide?: boolean;
}

export function NoteFields({ title, onTitle, place, onPlace, readers, disabled, wide = false }: NoteFieldsProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const placeId = useId();
  return (
    <div className={cn("grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2", wide && "sm:flex sm:flex-wrap sm:gap-x-6")}>
      <div className={cn("contents", wide && WIDE_ROW, wide && "sm:flex-1")}>
        <label htmlFor={titleId} className={LABEL}>
          {t("chat.note.title")}
        </label>
        <Input
          id={titleId}
          value={title}
          maxLength={NOTE_TITLE_MAX}
          autoComplete="off"
          disabled={disabled}
          onChange={(e) => onTitle(e.target.value)}
          className="min-w-0 flex-1 font-medium max-sm:h-9"
        />
      </div>
      <div className={cn("contents", wide && WIDE_ROW)}>
        <span id={placeId} className={LABEL}>
          {t("chat.note.place")}
        </span>
        <NotePlaceField labelId={placeId} value={place} onChange={onPlace} disabled={disabled} className="w-70 max-w-full max-sm:w-auto max-sm:flex-1" />
      </div>
      {/* Always there, so that picking a group is read out. */}
      <div aria-live="polite" className={wide ? "col-span-2 sm:basis-full sm:pl-10" : "col-span-2 sm:col-span-1 sm:col-start-2"}>
        {place.group !== null && readers !== null && (
          <p className="flex gap-1.5 text-xs text-muted-foreground">
            <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
            <span>{t("chat.note.groupWarning", { count: readers })}</span>
          </p>
        )}
      </div>
    </div>
  );
}
