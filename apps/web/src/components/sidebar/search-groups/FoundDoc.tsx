import type { ReactNode, Ref } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { SearchPlaceDto, SearchResultDto } from "@knotebook/shared";
import { useMorePlaces, type MoreTrouble } from "@/api/search";
import { ImageIcon, VideoIcon } from "@/components/ui/icons-extra";
import { cn } from "@/lib/utils";
import { displaySnippet } from "../body-snippet";
import { highlightTitle } from "../SearchResults";
import { TagDots } from "../TagDots";
import { noteLocationLabel, type LocationContext } from "../tree";
import type { useFoundLink } from "./use-found-link";
import { useReveal } from "./use-reveal";

const PLACES_AT_FIRST = 3;

// The heading row of a kind is 30px high.
const DOC_HEAD_STUCK = "sticky top-[30px] z-[2] rounded-none border-b border-border bg-card max-sm:top-[calc(3rem+env(safe-area-inset-top)+var(--search-chips-h,0px)+30px)]";
const DOC_SCROLL_MARGIN = "scroll-mt-[30px] max-sm:scroll-mt-[calc(3rem+env(safe-area-inset-top)+var(--search-chips-h,0px)+30px)]";
const ROW_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const ROW_HOVER = "hover:bg-brand-soft hover:text-brand-on-soft active:bg-brand-soft-strong";

export function LessButton({ name, onClick, className }: { name: string; onClick: () => void; className?: string }) {
  const { t } = useTranslation();
  return (
    <TextButton className={cn("shrink-0", className)} label={t("searchResults.ofName", { action: t("searchResults.less"), name })} onClick={onClick}>
      {t("searchResults.less")}
    </TextButton>
  );
}

function TextButton({ label, onClick, busy = false, className, children, ref }: { label: string; onClick: () => void; busy?: boolean; className?: string; children: ReactNode; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      aria-disabled={busy || undefined}
      onClick={onClick}
      className={cn("rounded-md px-2 text-xs leading-[18px] font-normal text-brand hover:bg-brand-soft aria-disabled:opacity-60 max-sm:py-2.5", ROW_FOCUS, className)}
    >
      {children}
    </button>
  );
}

export function troubleText(t: TFunction, trouble: MoreTrouble): string {
  return t({ timedOut: "searchResults.moreTimedOut", rateLimited: "searchResults.rateLimited", failed: "searchResults.moreFailed", outdated: "searchResults.moreOutdated" }[trouble]);
}

/** A note's places have none: a snippet says enough there. */
function placeLabel(t: TFunction, result: SearchResultDto, place: SearchPlaceDto): string {
  const { part } = place;
  const out: string[] = [];
  // An image is a single page.
  if (part !== undefined && !(result.kind !== "note" && result.mime.startsWith("image/"))) {
    if (part.kind === "sheet" && part.label === undefined) out.push(t("searchResults.sheetNumber", { number: part.number }));
    else out.push(t(`searchResults.${part.kind}`, { number: part.number, label: part.label }));
  }
  if (place.machineRecognized === true) out.push(t("searchResults.machineRecognized"));
  return out.join(" · ");
}

function whereOf(t: TFunction, result: SearchResultDto, location: LocationContext): string {
  if (result.kind === "note") return noteLocationLabel(result.note, location, t);
  if (result.kind === "attachment") return t("searchResults.inNote", { title: result.noteTitle || t("note.titlePlaceholder") });
  if (result.space?.kind === "group") return t("sidebar.locationGroup", { group: result.space.name });
  if (result.space === null && result.viaNote !== null) return t("searchResults.inNote", { title: result.viaNote.title || t("note.titlePlaceholder") });
  return t("searchResults.personalSpace");
}

function FileKindIcon({ mime }: { mime: string }) {
  const Icon = mime.startsWith("image/") ? ImageIcon : mime.startsWith("video/") ? VideoIcon : null;
  return Icon === null ? null : <Icon className="mr-1 inline-block size-3 align-[-2px]" />;
}

export function FoundDoc({
  result,
  text,
  words,
  placeWords,
  location,
  activeNoteId,
  picked,
  onPick,
  linkOf,
}: {
  result: SearchResultDto;
  /** The search these results are of. */
  text: string;
  words: readonly string[];
  /** Those of `words` that make a passage a place: a snippet is cut around the first of these. */
  placeWords: readonly string[];
  location: LocationContext;
  activeNoteId: string | null;
  picked: string | null;
  onPick: (key: string) => void;
  linkOf: ReturnType<typeof useFoundLink>;
}) {
  const { t } = useTranslation();
  const more = useMorePlaces({ kind: result.kind, id: result.id, text, cursor: result.nextPlaces });
  const reveal = useReveal({ base: PLACES_AT_FIRST, items: [...result.places, ...more.items], total: result.placeCount, more });
  const name = result.kind === "note" ? result.note.title || t("note.titlePlaceholder") : result.name || t("searchResults.unnamedFile");
  const where = whereOf(t, result, location);
  const noteId = result.kind === "note" ? result.note.id : result.kind === "attachment" ? result.noteId : (result.viaNote?.id ?? null);
  const docKey = `${result.kind}:${result.id}`;
  const headPicked = picked === docKey;
  const current = result.kind === "note" && activeNoteId === noteId;
  // The note that is open is marked at the place that was clicked, else at its name.
  const headOn = headPicked || (current && picked?.startsWith(`${docKey}:`) !== true);

  const linkProps = (place: SearchPlaceDto | null, key: string) => {
    const { onClick, ...rest } = linkOf(result, place);
    return {
      ...rest,
      onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
        onPick(key);
        onClick?.(event);
      },
    };
  };
  const rest = t("searchResults.morePlaces", { count: reveal.rest });
  const tags = result.kind === "note" ? (result.note.tags ?? []) : [];

  return (
    <li
      ref={reveal.boxRef as Ref<HTMLLIElement>}
      data-testid="search-hit"
      data-node-kind={result.kind}
      data-node-id={result.id}
      data-note-id={noteId ?? undefined}
      className={cn("pb-1.5", DOC_SCROLL_MARGIN)}
    >
      <div ref={reveal.headRef as Ref<HTMLDivElement>} className={cn("flex items-start gap-1.5", reveal.expanded && DOC_HEAD_STUCK)}>
        <a
          {...linkProps(null, docKey)}
          aria-current={current ? "page" : undefined}
          className={cn(
            "group block min-w-0 flex-1 rounded-md px-2 pt-1.5 pb-1 text-[11px] leading-[16.5px]",
            ROW_HOVER,
            ROW_FOCUS,
            headOn ? "bg-brand-soft text-brand-on-soft hover:bg-brand-soft-strong" : "text-muted-foreground",
          )}
        >
          <div className="flex min-w-0 items-center">
            <div className="min-w-0 flex-1 truncate font-semibold" title={name}>
              {result.kind !== "note" && <FileKindIcon mime={result.mime} />}
              {highlightTitle(name, words)}
            </div>
            {tags.length > 0 && <TagDots tags={tags} />}
          </div>
          <div className="mt-0.5 truncate" title={where}>
            {where}
          </div>
        </a>
        {reveal.expanded && <LessButton name={name} onClick={reveal.onLess} className="mt-1.5 max-sm:mt-0" />}
      </div>
      {reveal.shown.length > 0 && (
        <ul>
          {reveal.shown.map((place, i) => {
            // A sheet or slide can have two parts with one id only in a damaged file, and then the index keeps the keys apart.
            const key = `${docKey}:${place.sectionId}:${i}`;
            const label = placeLabel(t, result, place);
            const on = picked === key;
            return (
              <li key={key}>
                <a
                  {...linkProps(place, key)}
                  data-testid="body-match"
                  data-section-id={place.sectionId}
                  className={cn("group my-0.5 block rounded-md px-2 py-0.5 text-xs leading-[18px] max-sm:py-2", ROW_HOVER, ROW_FOCUS, on && "bg-brand-soft text-brand-on-soft")}
                >
                  <span className="line-clamp-2 [overflow-wrap:anywhere]">
                    {label !== "" && (
                      <>
                        <span data-match-origin="" className={cn("text-[11px]", on ? "text-brand-on-soft" : "text-muted-foreground group-hover:text-brand-on-soft")}>
                          {label}
                        </span>{" "}
                      </>
                    )}
                    {highlightTitle(displaySnippet(place.snippet, placeWords), words)}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {(reveal.rest > 0 || reveal.expanded) && (
        <div className="flex flex-wrap items-center gap-x-1">
          {reveal.rest > 0 && (
            <TextButton ref={reveal.moreRef} label={t("searchResults.ofName", { action: more.fetching ? t("searchResults.loadingMore") : rest, name })} busy={more.fetching} onClick={reveal.onMore}>
              {more.fetching ? t("searchResults.loadingMore") : rest}
            </TextButton>
          )}
          {reveal.expanded && <LessButton name={name} onClick={reveal.onLess} />}
          {more.trouble !== null && <span className="px-2 text-[11px] text-destructive">{troubleText(t, more.trouble)}</span>}
        </div>
      )}
    </li>
  );
}
