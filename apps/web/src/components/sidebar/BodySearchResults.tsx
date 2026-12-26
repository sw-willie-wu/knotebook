import { useEffect, useState, type MouseEvent } from "react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useLocation, useNavigate } from "react-router";
import { canonicalNotePath, TOP_SECTION_ID, type NoteDto, type NoteSearchAttachmentDto, type NoteSearchMatchDto, type NoteSearchReferenceDto } from "@knotebook/shared";
import { spaceTagsKey } from "@/api/tag-keys";
import { useBodySearch, type BodySearchState } from "@/api/search";
import { setPendingFileTarget } from "@/components/file-preview/pending-target";
import { isPlainLeftClick, useWikilinkActivate } from "@/components/wikilink/useWikilinkClick";
import { clearSearchMark } from "@/hooks/search-mark";
import { FIND_STATE_KEY } from "@/hooks/useBlockAnchor";
import "@/i18n/search-results-strings";
import { useActiveNote } from "@/lib/active-note";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import { findOpenNotePage, useOpenNotePages } from "@/lib/note-page-bridge";
import type { OpenReferencesState } from "@/lib/note-page-controls";
import { useCloseSidebarDrawer } from "@/lib/sidebar-drawer";
import { cn } from "@/lib/utils";
import { lowerSearchTerms } from "@/lib/search-match";
import { displaySnippet } from "./body-snippet";
import { flattenRows, matchKey, mergeSearchRows } from "./search-merge";
import { highlightTitle, searchMetaLineClass, SearchRow, SearchTitleLine } from "./SearchResults";
import type { FilterSpaceRef } from "./search-tags";
import { noteLocationLabel, type LocationContext } from "./tree";

/**
 * Merged list (lazy chunk; sole entry `BodySearchLazy.tsx`): one row per matching paragraph (the server returns only the first hit per paragraph, at most 3 per note), plus title-only rows.
 * Body hits show only ids present in `notes` (already loaded by `SearchResults`) and link via that `NoteDto`: the query cache lives 30 s, during which a rename, move or trash must not yield a stale path.
 * Snippet cropping and highlighting use `forQuery` (the query that produced the batch); title highlighting uses the current query (titles are filtered live on the client).
 * Every click closes the drawer: clicking the current note leaves the pathname unchanged, so AppShell's close-on-navigate doesn't fire.
 * The sidebar may hold only one `role="status"` (an e2e locates it with a strict locator), which lives in `SearchResults`; this component reports its row count via `onStatus`, and its own `aria-live` reads only pending/error.
 */
export interface BodySearchProps {
  query: string;
  debounced: string;
  titleNotes: NoteDto[];
  titleLowerTerms: readonly string[];
  notes: NoteDto[];
  location: LocationContext;
  onStatus?: (status: { count: number; more: boolean } | null) => void;
  /** Tag ids of the search tokens; all in one space. */
  tagIds?: readonly string[];
  /** Space of the tag ids; when the server says the tags don't exist (any more) for this user, the lists they came from are refreshed. */
  tagSpace?: FilterSpaceRef | null;
}

export function BodySearchResults({ query, debounced, tagIds, tagSpace, ...rest }: BodySearchProps) {
  const state = useBodySearch({ query, debounced, tagIds });
  const queryClient = useQueryClient();
  const invalid = state.kind === "error" && state.invalidTags;
  const tagKey = (tagIds ?? []).join(",");
  // Once per tag set: if the refetched lists still carry the tags the error stays visible instead of looping.
  const [refreshedFor, setRefreshedFor] = useState<string | null>(null);
  const refetching = useIsFetching({ predicate: (q) => q.queryKey[0] === "notes" || q.queryKey[0] === "tags" }) > 0;
  useEffect(() => {
    if (!invalid || refreshedFor === tagKey) return;
    setRefreshedFor(tagKey);
    void queryClient.invalidateQueries({ queryKey: ["notes"] });
    if (tagSpace != null) void queryClient.invalidateQueries({ queryKey: spaceTagsKey(tagSpace.kind === "personal" ? tagSpace : { kind: "group", groupId: tagSpace.groupId }) });
  }, [invalid, tagKey, tagSpace, queryClient, refreshedFor]);
  // While the lists are being refreshed the failure may already be out of date, so it is not shown yet.
  const shown: BodySearchState = invalid && (refreshedFor !== tagKey || refetching) ? { kind: "pending" } : state;
  return <BodySearchView state={shown} {...rest} />;
}

export function BodySearchView({
  state,
  titleNotes,
  titleLowerTerms,
  notes,
  location,
  onStatus,
}: {
  state: BodySearchState;
  titleNotes: NoteDto[];
  titleLowerTerms: readonly string[];
  notes: NoteDto[];
  location: LocationContext;
  onStatus?: BodySearchProps["onStatus"];
}) {
  const { t } = useTranslation();
  const { setActiveNoteId, activeNoteId } = useActiveNote();
  const closeDrawer = useCloseSidebarDrawer();
  const activate = useWikilinkActivate();
  const navigate = useNavigate();
  const { open: openNote } = useNoteNavigation();
  const routeLocation = useLocation();
  const openPages = useOpenNotePages();

  const ready = state.kind === "ready";
  const items = flattenRows(mergeSearchRows(titleNotes, ready ? state.hits : [], notes));
  const forQuery = ready ? state.forQuery : "";
  const lowerTerms = lowerSearchTerms(forQuery);
  const more = ready && state.hasMore;
  // Stale (debouncing or a new query in flight): don't report, or old body hits would be counted in "N results".
  const reportable = ready && !state.stale;

  const currentSeen = new Set<string>();
  const count = items.length;
  useEffect(() => {
    onStatus?.(reportable ? { count, more } : null);
    return () => onStatus?.(null);
  }, [onStatus, reportable, count, more]);

  const statusText =
    state.kind === "pending"
      ? t("sidebar.bodySearching")
      : state.kind === "error"
        ? t(state.rateLimited ? "sidebar.bodySearchRateLimited" : "sidebar.bodySearchFailed")
        : "";
  const noMatch = ready && !state.stale && items.length === 0;

  const onTitleClick = (note: NoteDto) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (isPlainLeftClick(event) && !event.defaultPrevented) {
      setActiveNoteId(note.id);
      setPendingFileTarget(null);
    }
    closeDrawer();
  };
  // A replace changes `location.key`, which is what closes the phone search layer, without adding a history entry or scrolling the open note.
  const replaceWithoutFind = () => {
    const { [FIND_STATE_KEY]: _find, ...rest } = (routeLocation.state ?? {}) as Record<string, unknown>;
    void navigate({ search: routeLocation.search, hash: "" }, { replace: true, state: Object.keys(rest).length === 0 ? null : rest });
  };
  const onMatchClick = (note: NoteDto, match: NoteSearchMatchDto, href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    // A hit in the second note focuses it; the highlight stays on the first.
    if (findOpenNotePage(openPages, note.id)?.side !== "second") setActiveNoteId(note.id);
    closeDrawer();
    setPendingFileTarget(null);
    // broken is always false: hits are cross-checked against the sidebar list, so they resolve.
    activate({
      href,
      targetNoteId: note.id,
      anchorBlockId: match.sectionId === TOP_SECTION_ID ? "" : match.sectionId,
      broken: false,
      findText: forQuery,
    });
  };
  const onAttachmentClick = (note: NoteDto, attachment: NoteSearchAttachmentDto, href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    setActiveNoteId(note.id);
    closeDrawer();
    clearSearchMark();
    setPendingFileTarget({ noteId: note.id, file: { upload: attachment.uploadId }, kind: attachment.kind, number: attachment.number });
    if (findOpenNotePage(openPages, note.id)) replaceWithoutFind();
    else activate({ href, targetNoteId: note.id, anchorBlockId: "", broken: false });
  };
  const onReferenceClick = (note: NoteDto) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    setActiveNoteId(note.id);
    closeDrawer();
    clearSearchMark();
    setPendingFileTarget(null);
    const page = findOpenNotePage(openPages, note.id);
    if (page) {
      page.openReferences();
      replaceWithoutFind();
    } else {
      openNote({ href: canonicalNotePath(note), noteId: note.id, state: { openReferences: true } satisfies OpenReferencesState });
    }
  };
  const onReferenceTextClick = (note: NoteDto, ref: ReferenceTextDto) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    setActiveNoteId(note.id);
    closeDrawer();
    clearSearchMark();
    // Set before opening: a panel takes a waiting target as soon as it mounts.
    setPendingFileTarget({ noteId: note.id, file: { item: ref.itemId }, kind: ref.kind, number: ref.number });
    const page = findOpenNotePage(openPages, note.id);
    if (page) {
      page.openReferences();
      replaceWithoutFind();
    } else {
      openNote({ href: canonicalNotePath(note), noteId: note.id, state: { openReferences: true } satisfies OpenReferencesState });
    }
  };

  return (
    <section aria-label={t("sidebar.resultsRegion")} data-testid="sidebar-search-results" className="pb-2">
      <p aria-live="polite" className={statusText === "" ? "sr-only" : "px-2 py-1 text-[11px] text-muted-foreground"}>
        {statusText}
      </p>
      {items.length > 0 && (
        <ul className="space-y-0.5">
          {items.map((item) => {
            const label = noteLocationLabel(item.note, location, t);
            const active = activeNoteId === item.note.id;
            // Only the first row of a note gets aria-current="page": screen readers shouldn't read several "current page".
            const current = active && !currentSeen.has(item.note.id);
            if (active) currentSeen.add(item.note.id);
            return item.kind === "title" ? (
              <TitleOnlyItem
                key={`${item.note.id}:title`}
                note={item.note}
                label={label}
                titleLowerTerms={titleLowerTerms}
                active={active}
                onClick={onTitleClick(item.note)}
              />
            ) : (
              <MatchItem
                key={`${item.note.id}:${matchKey(item.match)}`}
                note={item.note}
                match={item.match}
                label={label}
                titleLowerTerms={titleLowerTerms}
                lowerTerms={lowerTerms}
                active={active}
                current={current}
                onMatchClick={onMatchClick}
                onAttachmentClick={onAttachmentClick}
                onReferenceClick={onReferenceClick}
                onReferenceTextClick={onReferenceTextClick}
              />
            );
          })}
        </ul>
      )}
      {ready && state.moreError !== null && (
        <p className="px-2 py-1 text-[11px] text-destructive">
          {t(state.moreError.rateLimited ? "sidebar.bodySearchRateLimited" : "sidebar.bodySearchFailed")}
        </p>
      )}
      {ready && state.hasMore && (
        <button
          type="button"
          onClick={state.loadMore}
          disabled={state.loadingMore}
          className="mx-2 mt-1 rounded-md px-2 py-1 text-[12px] text-brand hover:bg-brand-soft disabled:opacity-60"
        >
          {t(state.loadingMore ? "sidebar.bodyLoadingMore" : "sidebar.bodyLoadMore")}
        </button>
      )}
      {noMatch && <p className="px-2 py-2 text-sm text-muted-foreground">{t("sidebar.noMatch")}</p>}
    </section>
  );
}

function TitleOnlyItem({
  note,
  label,
  titleLowerTerms,
  active,
  onClick,
}: {
  note: NoteDto;
  label: string;
  titleLowerTerms: readonly string[];
  active: boolean;
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <li data-node-kind="note" data-node-id={note.id} data-testid="search-hit">
      <SearchRow note={note} label={label} lowerTerms={titleLowerTerms} active={active} onClick={onClick} />
    </li>
  );
}

function MatchItem({
  note,
  match,
  label,
  titleLowerTerms,
  lowerTerms,
  active,
  current,
  onMatchClick,
  onAttachmentClick,
  onReferenceClick,
  onReferenceTextClick,
}: {
  note: NoteDto;
  match: NoteSearchMatchDto;
  label: string;
  titleLowerTerms: readonly string[];
  lowerTerms: readonly string[];
  active: boolean;
  current: boolean;
  onMatchClick: (note: NoteDto, match: NoteSearchMatchDto, href: string) => (event: MouseEvent<HTMLAnchorElement>) => void;
  onAttachmentClick: (note: NoteDto, attachment: NoteSearchAttachmentDto, href: string) => (event: MouseEvent<HTMLAnchorElement>) => void;
  onReferenceClick: (note: NoteDto) => (event: MouseEvent<HTMLAnchorElement>) => void;
  onReferenceTextClick: (note: NoteDto, ref: ReferenceTextDto) => (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const { t } = useTranslation();
  const path = canonicalNotePath(note);
  const { attachment, reference } = match;
  const href = attachment !== undefined || reference !== undefined || match.sectionId === TOP_SECTION_ID ? path : `${path}#b-${match.sectionId}`;
  const textRef = isReferenceText(reference) ? reference : undefined;
  const onClick =
    attachment !== undefined
      ? onAttachmentClick(note, attachment, href)
      : textRef !== undefined
        ? onReferenceTextClick(note, textRef)
        : reference !== undefined
          ? onReferenceClick(note)
          : onMatchClick(note, match, href);
  return (
    <li data-node-kind="note" data-node-id={note.id} data-testid="search-hit">
      <a
        href={href}
        data-testid="body-match"
        data-section-id={match.sectionId}
        onClick={onClick}
        aria-current={current ? "page" : undefined}
        className={cn(
          "group block min-w-0 rounded-md px-2 py-1.5 hover:bg-brand-soft hover:text-brand-on-soft active:bg-brand-soft-strong",
          active && "bg-brand-soft text-brand-on-soft hover:bg-brand-soft-strong",
        )}
      >
        <SearchTitleLine note={note} lowerTerms={titleLowerTerms} active={active} />
        <div className={cn("mt-0.5", searchMetaLineClass(active))} title={label}>
          {label}
        </div>
        {attachment !== undefined && (
          <div className={cn("mt-0.5", searchMetaLineClass(active))}>
            <span data-match-origin="">{attachmentOrigin(t, attachment)}</span>
            {attachment.machineRecognized === true && (
              <>
                {" · "}
                <span data-machine-recognized="">{t("searchResults.machineRecognized")}</span>
              </>
            )}
          </div>
        )}
        {textRef !== undefined && (
          <div className={cn("mt-0.5", searchMetaLineClass(active))}>
            <span data-match-origin="">{referenceTextOrigin(t, textRef)}</span>
            {textRef.machineRecognized === true && (
              <>
                {" · "}
                <span data-machine-recognized="">{t("searchResults.machineRecognized")}</span>
              </>
            )}
          </div>
        )}
        {reference !== undefined && textRef === undefined && (
          <div className={cn("mt-0.5", searchMetaLineClass(active))}>
            <span data-match-origin="">{highlightTitle(t("searchResults.reference", { name: reference.name }), lowerTerms)}</span>
          </div>
        )}
        {(reference === undefined || textRef !== undefined) && <div className="mt-0.5 line-clamp-2 text-[12px] break-words">{highlightTitle(displaySnippet(match.snippet, lowerTerms), lowerTerms)}</div>}
      </a>
    </li>
  );
}

type ReferenceTextDto = NoteSearchReferenceDto & Required<Pick<NoteSearchReferenceDto, "kind" | "number">>;
const isReferenceText = (r: NoteSearchReferenceDto | undefined): r is ReferenceTextDto => r !== undefined && r.kind !== undefined && r.number !== undefined;

function attachmentOrigin(t: TFunction, attachment: NoteSearchAttachmentDto): string {
  const { name, number, label } = attachment;
  switch (attachment.kind) {
    case "page":
      return t("searchResults.attachmentPage", { name, number });
    case "slide":
      return t("searchResults.attachmentSlide", { name, number });
    case "sheet":
      return label === undefined ? t("searchResults.attachmentSheetNumber", { name, number }) : t("searchResults.attachmentSheet", { name, label });
    case "section":
      return t("searchResults.attachmentSection", { name, number });
  }
}

function referenceTextOrigin(t: TFunction, ref: ReferenceTextDto): string {
  const { name, number, label } = ref;
  switch (ref.kind) {
    case "page":
      return t("searchResults.referenceTextPage", { name, number });
    case "slide":
      return t("searchResults.referenceTextSlide", { name, number });
    case "sheet":
      return label === undefined ? t("searchResults.referenceTextSheetNumber", { name, number }) : t("searchResults.referenceTextSheet", { name, label });
    case "section":
      return t("searchResults.referenceTextSection", { name, number });
  }
}
