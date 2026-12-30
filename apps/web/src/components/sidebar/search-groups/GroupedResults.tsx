import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { parseSearchQuery, SEARCH_GROUP_KINDS, type NoteDto, type SearchGroupDto, type SearchGroupKind, type SearchResultDto } from "@knotebook/shared";
import { searchProblem, useGroupedSearch, useMoreResults, type KindSearch } from "@/api/search";
import { spaceTagsKey } from "@/api/tag-keys";
import { FilePreviewLayer } from "@/components/file-preview/FilePreviewLayer";
import { ChevronDown } from "@/components/ui/icons";
import { CircleAlert } from "@/components/ui/icons-extra";
import { useActiveNote } from "@/lib/active-note";
import { useIsPhone } from "@/lib/layout-tiers";
import { searchProblemText } from "@/lib/search-problem-text";
import { lowerPlaceWords, lowerSearchWords } from "@/lib/search-words";
import { useSidebarQuery } from "@/lib/sidebar-query";
import { cn } from "@/lib/utils";
import { bodySearchGate } from "../body-search-gate";
import { PHONE_LIST_SCROLLER } from "../phone-bar";
import type { FilterSpaceRef } from "../search-tags";
import type { LocationContext } from "../tree";
import { FoundDoc, LessButton, troubleText } from "./FoundDoc";
import { chipStateLabel, KindChips, type ChipState } from "./KindChips";
import { useFoundLink } from "./use-found-link";
import { useReveal } from "./use-reveal";

const SKELETON_DELAY_MS = 200;
const DOCS_AT_FIRST = 10;
/** With one kind on there is room for all that the first page brought. */
const DOCS_AT_FIRST_ALONE = 20;
const SKELETON_ROWS: Record<SearchGroupKind, number> = { note: 3, attachment: 2, library: 2 };

const HEADING_STICKY = "sticky top-0 z-[3] max-sm:top-[calc(3rem+env(safe-area-inset-top)+var(--search-chips-h,0px))]";
const SECTION_SCROLL_MARGIN = "scroll-mt-0 max-sm:scroll-mt-[calc(3rem+env(safe-area-inset-top)+var(--search-chips-h,0px))]";
const OUTLINE_BUTTON =
  "flex items-center justify-center gap-1.5 rounded-md border border-input text-xs font-medium hover:bg-brand-soft hover:text-brand-on-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:opacity-60";

export interface GroupedResultsProps {
  /** Trimmed. */
  query: string;
  debounced: string;
  notes: readonly NoteDto[];
  location: LocationContext;
  /** What the search has come to, for the sidebar's one live region; null while the text is still being typed. */
  onStatus?: (status: string | null) => void;
  /** Tag ids of the search tokens; all in one space. */
  tagIds?: readonly string[];
  tagSpace?: FilterSpaceRef | null;
}

const NO_TAG_IDS: readonly string[] = [];

/** True once `key` has been waiting long enough; a search that is quicker never shows that it was going. */
function useSlow(waiting: boolean, key: string): boolean {
  const [slowKey, setSlowKey] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlowKey(key), SKELETON_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setSlowKey(null);
    };
  }, [waiting, key]);
  return waiting && slowKey === key;
}

/** The server refuses tags that no longer exist for this person: the lists they came from are read again, once for each set of tags. */
function useTagRefresh(invalid: boolean, tagIds: readonly string[], tagSpace: FilterSpaceRef | null): boolean {
  const queryClient = useQueryClient();
  const tagKey = tagIds.join(",");
  const [refreshedFor, setRefreshedFor] = useState<string | null>(null);
  const refetching = useIsFetching({ predicate: (q) => q.queryKey[0] === "notes" || q.queryKey[0] === "tags" }) > 0;
  useEffect(() => {
    if (!invalid || refreshedFor === tagKey) return;
    setRefreshedFor(tagKey);
    void queryClient.invalidateQueries({ queryKey: ["notes"] });
    if (tagSpace !== null) void queryClient.invalidateQueries({ queryKey: spaceTagsKey(tagSpace.kind === "personal" ? tagSpace : { kind: "group", groupId: tagSpace.groupId }) });
  }, [invalid, tagKey, tagSpace, queryClient, refreshedFor]);
  // Meanwhile the failure may already be out of date.
  return invalid && (refreshedFor !== tagKey || refetching);
}

/**
 * Results link by the sidebar's own copy of a note, which a rename or a move since the search has already reached. One that has
 * left the sidebar's list since is dropped; one that was never in it (shared a moment ago) stays.
 */
function useCurrentNotes(notes: readonly NoteDto[]): (results: readonly SearchResultDto[]) => SearchResultDto[] {
  const seen = useRef(new Set<string>());
  const byId = new Map(notes.map((n) => [n.id, n]));
  useEffect(() => {
    for (const n of notes) seen.current.add(n.id);
  }, [notes]);
  const isGone = (id: string) => seen.current.has(id) && !byId.has(id);
  return (results) =>
    results.flatMap((r): SearchResultDto[] => {
      if (r.kind === "note") return isGone(r.note.id) ? [] : [{ ...r, note: byId.get(r.note.id) ?? r.note }];
      return r.kind === "attachment" && isGone(r.noteId) ? [] : [r];
    });
}

function chipState(s: KindSearch, notApplicable: boolean): ChipState {
  if (notApplicable) return "notApplicable";
  if (s.state !== "found") return s.state;
  return s.group.timedOut === true ? "partial" : { count: s.group.total };
}

export function GroupedResults({ query, debounced, notes, location, onStatus, tagIds = NO_TAG_IDS, tagSpace = null }: GroupedResultsProps) {
  const { t } = useTranslation();
  const problem = searchProblem(query);
  const search = useGroupedSearch({ text: debounced, tagIds, enabled: bodySearchGate(debounced) === "search" });
  const refreshingTags = useTagRefresh(search.invalidTags, tagIds, tagSpace);
  const { hiddenKinds, setHiddenKinds } = useSidebarQuery();
  const { activeNoteId } = useActiveNote();
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const chips = useRef(new Map<SearchGroupKind, HTMLButtonElement>());
  const current = useCurrentNotes(notes);
  const linkOf = useFoundLink(debounced);

  const parsed = parseSearchQuery(debounced);
  const filesOnly = parsed.ok && parsed.query.fileTypes.length > 0;
  const searchKey = `${debounced}\n${tagIds.join(",")}`;
  const listRef = useRef<HTMLDivElement>(null);
  const phone = useIsPhone();
  const scrolledFor = useRef(searchKey);
  useLayoutEffect(() => {
    if (scrolledFor.current === searchKey) return;
    scrolledFor.current = searchKey;
    if (listRef.current !== null) listRef.current.scrollTop = 0;
    if (phone) window.scrollTo(0, 0);
  }, [searchKey, phone]);
  const slow = useSlow(search.waiting || refreshingTags, searchKey);
  const kinds = refreshingTags
    ? { note: SEARCHING, attachment: SEARCHING, library: SEARCHING }
    : search.kinds;

  const states = {
    note: chipState(kinds.note, filesOnly),
    attachment: chipState(kinds.attachment, false),
    library: chipState(kinds.library, false),
  };
  const usable = SEARCH_GROUP_KINDS.filter((k) => states[k] !== "notApplicable");
  const shown = usable.filter((k) => !hiddenKinds.includes(k));
  const isEmpty = (k: SearchGroupKind) => {
    const s = kinds[k];
    return s.state === "found" && s.group.timedOut !== true && s.group.total === 0;
  };
  const searching = usable.some((k) => kinds[k].state === "searching");
  const none = usable.every(isEmpty);
  const allFailed = usable.every((k) => kinds[k].state === "failed");

  const typing = query !== debounced || problem !== null;
  let status: string | null = null;
  if (!typing) {
    const done = usable.filter((k) => kinds[k].state !== "searching").map((k) => `${t(`searchResults.kind.${k}`)} ${chipStateLabel(t, states[k])}`);
    if (none) status = t("searchResults.none");
    else status = [...done, ...(searching && slow ? [t("searchResults.searching")] : [])].join(" · ");
  }
  useEffect(() => {
    onStatus?.(status);
    return () => onStatus?.(null);
  }, [onStatus, status]);

  const region = (body: ReactNode, chipRow: ReactNode = null) => (
    <section
      ref={setRoot}
      tabIndex={-1}
      aria-label={t("sidebar.resultsRegion")}
      aria-busy={problem === null && searching}
      data-testid="sidebar-search-results"
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {chipRow}
      <div ref={listRef} className={cn("min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 pb-2", PHONE_LIST_SCROLLER)}>{body}</div>
      <FilePreviewLayer container={root} />
    </section>
  );

  if (problem !== null) {
    return region(<Message big>{searchProblemText(t, problem)}</Message>);
  }

  const tail = (
    <>
      {filesOnly && <Message>{t("searchResults.filesOnly")}</Message>}
      {!search.fileText && <Message>{t("searchResults.noFileText")}</Message>}
      {tagIds.length > 0 && shown.includes("library") && !searching && <Message>{t("searchResults.taggedLibraryOnly")}</Message>}
    </>
  );
  if (none) {
    return region(
      <>
        <Message big>{t("searchResults.none")}</Message>
        {tail}
      </>,
    );
  }

  const chipRow = (
    <KindChips
      states={states}
      hidden={hiddenKinds}
      slow={slow}
      onToggle={(kind) => setHiddenKinds(hiddenKinds.includes(kind) ? hiddenKinds.filter((k) => k !== kind) : [...hiddenKinds, kind])}
      chipRef={(kind, el) => {
        if (el === null) chips.current.delete(kind);
        else chips.current.set(kind, el);
      }}
    />
  );
  const retry = () => {
    // The button that was pressed goes away.
    root?.focus({ preventScroll: true });
    search.retry();
  };
  const showAll = (
    <button
      type="button"
      className="rounded-md px-2 text-xs leading-[18px] text-brand hover:bg-brand-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:py-2.5"
      onClick={() => {
        chips.current.get(hiddenKinds.find((k) => usable.includes(k)) ?? "attachment")?.focus();
        setHiddenKinds([]);
      }}
    >
      {t("searchResults.showAll")}
    </button>
  );

  let body: ReactNode;
  if (shown.length === 0) {
    body = (
      <>
        <Message big>{t(filesOnly ? "searchResults.filesHidden" : "searchResults.allHidden")}</Message>
        {showAll}
      </>
    );
  } else if (allFailed) {
    const [first] = usable.map((k) => kinds[k]);
    body = <Failure rateLimited={first?.state === "failed" && first.rateLimited} onRetry={retry} />;
  } else if (shown.every(isEmpty)) {
    body = (
      <>
        <Message big>{t("searchResults.shownEmpty")}</Message>
        {showAll}
      </>
    );
  } else {
    body = shown.map((kind) => {
      const s = kinds[kind];
      const label = t(`searchResults.kind.${kind}`);
      if (s.state === "failed") {
        return (
          <KindSection key={kind} kind={kind} label={label}>
            <Failure name={label} rateLimited={s.rateLimited} onRetry={retry} />
          </KindSection>
        );
      }
      if (s.state === "searching" && slow) {
        return (
          <KindSection key={kind} kind={kind} label={label}>
            <Skeleton rows={SKELETON_ROWS[kind]} />
          </KindSection>
        );
      }
      const group = s.state === "found" ? s.group : s.before;
      if (group === null || (group.total === 0 && group.timedOut !== true)) return null;
      return (
        <KindResults
          // Opened lists close with the next search.
          key={`${kind}\n${s.state === "found" ? searchKey : ""}`}
          kind={kind}
          label={label}
          group={group}
          base={shown.length === 1 ? DOCS_AT_FIRST_ALONE : DOCS_AT_FIRST}
          text={debounced}
          tagIds={tagIds}
          current={current}
          doc={{ location, activeNoteId, picked, onPick: setPicked, linkOf }}
        />
      );
    });
  }
  return region(
    <>
      {body}
      {tail}
    </>,
    chipRow,
  );
}

const SEARCHING: KindSearch = { state: "searching", before: null };

function KindSection({ kind, label, action, children, boxRef, headRef }: { kind: SearchGroupKind; label: string; action?: ReactNode; children: ReactNode; boxRef?: Ref<HTMLElement>; headRef?: Ref<HTMLDivElement> }) {
  return (
    <section ref={boxRef} aria-label={label} data-search-kind={kind} className={SECTION_SCROLL_MARGIN}>
      <div ref={headRef} className={cn("flex h-[30px] items-start justify-between bg-card pt-2 pl-2", HEADING_STICKY)}>
        <h3 className="text-xs leading-[18px] font-semibold">{label}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function KindResults({
  kind,
  label,
  group,
  base,
  text,
  tagIds,
  current,
  doc,
}: {
  kind: SearchGroupKind;
  label: string;
  group: SearchGroupDto;
  base: number;
  text: string;
  tagIds: readonly string[];
  current: (results: readonly SearchResultDto[]) => SearchResultDto[];
  doc: Pick<Parameters<typeof FoundDoc>[0], "location" | "activeNoteId" | "picked" | "onPick" | "linkOf">;
}) {
  const { t } = useTranslation();
  const more = useMoreResults({ kind, text, tagIds, cursor: group.nextCursor });
  // A note edited between two pages can come back on the second.
  const found = [...new Map([...group.results, ...more.items].map((r) => [r.id, r])).values()];
  const items = current(found);
  const reveal = useReveal({ base, items, total: group.total - (found.length - items.length), more });
  const words = lowerSearchWords(text);
  const placeWords = lowerPlaceWords(text);
  return (
    <KindSection
      kind={kind}
      label={label}
      boxRef={reveal.boxRef}
      headRef={reveal.headRef as Ref<HTMLDivElement>}
      action={reveal.expanded && <LessButton name={label} onClick={reveal.onLess} className="max-sm:-mt-2" />}
    >
      {group.timedOut === true && (
        <p data-search-partial="" className="my-1 flex gap-[7px] rounded-md bg-muted px-2 py-[7px] text-xs leading-[18px]">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{t("searchResults.partial")}</span>
        </p>
      )}
      {reveal.shown.length > 0 && (
        <ul>
          {reveal.shown.map((result) => (
            <FoundDoc key={result.id} result={result} text={text} words={words} placeWords={placeWords} {...doc} />
          ))}
        </ul>
      )}
      {reveal.rest > 0 && (
        <>
          {more.trouble !== null && <p className="px-2 pt-1 text-[11px] text-destructive">{troubleText(t, more.trouble)}</p>}
          <button ref={reveal.moreRef} type="button" aria-disabled={more.fetching || undefined} onClick={reveal.onMore} className={cn(OUTLINE_BUTTON, "mt-1 mb-3 h-8 w-full max-sm:h-11 max-sm:text-[13px]")}>
            {more.fetching ? (
              t("searchResults.loadingMore")
            ) : (
              <>
                <ChevronDown aria-hidden="true" className="size-3.5" />
                {t(kind === "note" ? "searchResults.moreNotes" : "searchResults.moreFiles", { count: reveal.rest })}
              </>
            )}
          </button>
        </>
      )}
    </KindSection>
  );
}

function Message({ big = false, children }: { big?: boolean; children: ReactNode }) {
  return <p className={cn("p-2 text-muted-foreground", big ? "text-sm" : "text-[11px]")}>{children}</p>;
}

function Failure({ name, rateLimited, onRetry }: { name?: string; rateLimited: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  const label = t("searchResults.retry");
  return (
    <div data-search-failed="" className="flex flex-wrap items-center gap-2 px-2 py-1.5 text-xs">
      <span className="text-destructive">{t(rateLimited ? "searchResults.rateLimited" : "searchResults.failed")}</span>
      <button type="button" aria-label={name === undefined ? undefined : t("searchResults.retryKind", { kind: name })} onClick={onRetry} className={cn(OUTLINE_BUTTON, "h-7 px-2 max-sm:h-11 max-sm:px-3")}>
        {label}
      </button>
    </div>
  );
}

const SKELETON_WIDTHS = [
  ["w-[46%]", "w-[62%]", "w-[88%]"],
  ["w-[58%]", "w-[40%]", "w-[72%]"],
  ["w-[38%]", "w-[54%]", "w-[80%]"],
];

function Skeleton({ rows }: { rows: number }) {
  return (
    <div aria-hidden="true" data-search-skeleton="">
      {SKELETON_WIDTHS.slice(-rows).map(([name, where, snippet]) => (
        <div key={name} className="h-[79px] px-2 pt-1.5 motion-safe:animate-pulse max-sm:h-[85px]">
          <div className={cn("mt-1 h-[9px] rounded bg-muted-foreground/20", name)} />
          <div className={cn("mt-[9px] h-[9px] rounded bg-muted-foreground/20", where)} />
          <div className={cn("mt-[17px] h-[9px] rounded bg-muted-foreground/20", snippet)} />
        </div>
      ))}
    </div>
  );
}
