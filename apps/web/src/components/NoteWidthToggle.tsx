import "@/i18n/note-content-strings";
import { useTranslation } from "react-i18next";
import { NOTE_WIDTHS } from "@knotebook/shared";
import { useContentWidth, type WidthOwner } from "@/components/note-width";
import { Button } from "@/components/ui/button";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { NoteWidthIcon } from "@/components/ui/icons-extra";
import { tourTarget } from "@/lib/tour-targets";
import { cn } from "@/lib/utils";

/** Shown only when the header content box is wide enough (header is an `@container`) for the widths to differ: for a note >= 43.5rem, below which wide equals standard; for an AI chat conversation > 762px, below which `conversationColumn` gives the same column for all three (scroll area 792px = 42.5rem + 7rem; the header box is that plus the 10px scrollbar minus `px-5` twice). When hidden, the ⋮ menu sets the width. */
export function NoteWidthToggle(owner: WidthOwner) {
  const { t } = useTranslation();
  const [width, setWidth] = useContentWidth(owner);
  const next = NOTE_WIDTHS[(NOTE_WIDTHS.indexOf(width) + 1) % NOTE_WIDTHS.length]!;
  const name = t("note.width.cycle", { name: t(`note.width.${width}`), next: t(`note.width.${next}`) });
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={name}
      title={name}
      {...("noteId" in owner && tourTarget("noteWidth"))}
      onClick={() => setWidth(next)}
      className={cn("hidden shrink-0 text-brand hover:text-brand", "noteId" in owner ? "@min-[43.5rem]:inline-flex" : "@min-[47.6875rem]:inline-flex", HEADER_ICON_HIT)}
    >
      <NoteWidthIcon width={width} className="h-4 w-4" />
    </Button>
  );
}
