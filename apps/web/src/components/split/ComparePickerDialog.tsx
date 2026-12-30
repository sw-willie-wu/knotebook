import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { canonicalNotePath, type NoteDto } from "@knotebook/shared";
import "@/i18n/split-strings";
import { useFolders } from "@/api/folders";
import { useGroups } from "@/api/groups";
import { useNotes } from "@/api/notes";
import { useCompareOffered } from "@/lib/compare-offered";
import { useOpenAlongside } from "@/lib/note-navigation-context";
import { useOpenNotePages } from "@/lib/note-page-bridge";
import { lowerSearchWords, titleScore } from "@/lib/search-words";
import { readPaneNoteId } from "@/lib/split-pane";
import { Button } from "@/components/ui/button";
import { PickerDialog } from "@/components/ui/picker-dialog";
import { indexFolders } from "@/components/sidebar/folder-index";
import { highlightTitle } from "@/components/sidebar/SearchResults";
import { noteLocationLabel } from "@/components/sidebar/tree";

/**
 * Picks the second note for the compare view from the sidebar's own list, which holds only notes this person can open. A note
 * already open on either side is left out, as is the address's second note before its view has registered: one note is never
 * shown twice.
 */
export function ComparePickerDialog({ noteId, returnFocusRef, onClose }: { noteId: string; returnFocusRef: RefObject<HTMLElement | null>; onClose: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const notesQuery = useNotes();
  const groupsQuery = useGroups();
  const foldersQuery = useFolders();
  const folderIndex = useMemo(() => indexFolders(foldersQuery.data ?? []), [foldersQuery.data]);
  const pages = useOpenNotePages();
  const { search } = useLocation();
  const openAlongside = useOpenAlongside();
  const pickedRef = useRef(false);
  // A pick once the compare view is no longer offered would push an address the view drops at once.
  const offered = useCompareOffered();
  useEffect(() => {
    if (!offered) onClose();
  }, [offered, onClose]);

  const open = new Set([noteId, readPaneNoteId(search), ...pages.map((page) => page.noteId)].flatMap((id) => (id === null ? [] : [id.toLowerCase()])));
  const candidates = (notesQuery.data ?? []).filter((note) => !open.has(note.id.toLowerCase()));
  const lowerTerms = lowerSearchWords(query);
  const rows =
    query.trim() === ""
      ? candidates
      : candidates
          .map((note) => ({ note, score: titleScore(note.title, query) }))
          .filter((r) => r.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((r) => r.note);
  const location = { groupIds: new Set((groupsQuery.data ?? []).map((group) => group.id)), folders: folderIndex };

  const pick = (note: NoteDto) => {
    pickedRef.current = true;
    openAlongside({ href: canonicalNotePath(note), noteId: note.id });
    onClose();
  };

  let body: ReactNode;
  if (notesQuery.isError) {
    body = (
      <p role="alert" className="px-1 py-3 text-sm text-destructive">
        {t("errors.fallback")}
      </p>
    );
  } else if (notesQuery.data === undefined) body = <p className="px-1 py-3 text-sm text-muted-foreground">{t("app.loading")}</p>;
  else if (candidates.length === 0) body = <p className="px-1 py-3 text-sm text-muted-foreground">{t("split.pickEmpty")}</p>;
  else if (rows.length === 0) body = <p className="px-1 py-3 text-sm text-muted-foreground">{t("sidebar.noMatch")}</p>;
  else {
    body = (
      <ul className="m-0 max-h-[50dvh] list-none overflow-y-auto p-0">
        {rows.map((note) => {
          const label = noteLocationLabel(note, location, t);
          return (
            <li key={note.id}>
              <button type="button" className="block w-full min-w-0 rounded-md px-1 py-1.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none" onClick={() => pick(note)}>
                <span className="block truncate text-[13px]">{highlightTitle(note.title, lowerTerms)}</span>
                <span className="block truncate text-[11px] text-muted-foreground" title={label}>
                  {label}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <PickerDialog
      title={t("split.pickTitle")}
      query={query}
      onQuery={setQuery}
      searchLabel={t("sidebar.searchLabel")}
      onClose={onClose}
      onCloseAutoFocus={(event) => {
        // Radix would drop focus to the body (there is no trigger). After a pick, the second note's title takes it once it shows.
        event.preventDefault();
        if (!pickedRef.current) returnFocusRef.current?.focus();
      }}
      footer={
        <Button type="button" variant="outline" onClick={onClose}>
          {t("split.pickCancel")}
        </Button>
      }
    >
      {body}
    </PickerDialog>
  );
}
