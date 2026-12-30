import type { AnchorHTMLAttributes, MouseEvent } from "react";
import { createPath, useLocation, useNavigate, type To } from "react-router";
import { canonicalNotePath, TOP_SECTION_ID, type SearchPlaceDto, type SearchResultDto } from "@knotebook/shared";
import { spaceItemFileUrl } from "@/api/space-items";
import { PREVIEW_LINK_ATTR, PREVIEW_NAME_ATTR, withPdfPage } from "@/components/file-preview/file-preview-target";
import { setPendingFileTarget, type PendingFileTarget } from "@/components/file-preview/pending-target";
import { isPlainLeftClick, useWikilinkActivate } from "@/components/wikilink/useWikilinkClick";
import { clearSearchMark } from "@/hooks/search-mark";
import { FIND_STATE_KEY } from "@/hooks/useBlockAnchor";
import { useActiveNote } from "@/lib/active-note";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import { findOpenNotePage, useOpenNotePages } from "@/lib/note-page-bridge";
import type { OpenReferencesState } from "@/lib/note-page-controls";
import { useCloseSidebarDrawer } from "@/lib/sidebar-drawer";

type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & Record<`data-${string}`, string | undefined>;

/**
 * Where a result, or one place in it, leads. Every click that opens a note closes the drawer: clicking the note that is open
 * leaves the pathname as it is, so the shell's own close-on-navigate doesn't run. A library file opens over the results, so
 * the drawer stays: it holds the viewer.
 */
export function useFoundLink(text: string): (result: SearchResultDto, place: SearchPlaceDto | null) => LinkProps {
  const { setActiveNoteId } = useActiveNote();
  const closeDrawer = useCloseSidebarDrawer();
  const activate = useWikilinkActivate();
  const navigate = useNavigate();
  const { open, link } = useNoteNavigation();
  const location = useLocation();
  const openPages = useOpenNotePages();

  // A replace changes `location.key`, which is what closes the phone search layer, without adding a history entry or scrolling the open note.
  const replaceWithoutFind = () => {
    const { [FIND_STATE_KEY]: _find, ...rest } = (location.state ?? {}) as Record<string, unknown>;
    void navigate({ search: location.search, hash: "" }, { replace: true, state: Object.keys(rest).length === 0 ? null : rest });
  };
  const isHere = (to: To) => {
    const urlOf = (address: string) => new URL(address, window.location.origin).href;
    return urlOf(typeof to === "string" ? to : createPath(to)) === urlOf(createPath(location));
  };
  const plain = (run: () => void) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    run();
  };
  const showFile = (noteId: string, file: PendingFileTarget["file"], place: SearchPlaceDto | null) => {
    setActiveNoteId(noteId);
    closeDrawer();
    clearSearchMark();
    // Before the note opens: a panel takes a waiting target as soon as it mounts.
    const part = place?.part;
    setPendingFileTarget(part === undefined ? { noteId, file } : { noteId, file, kind: part.kind, number: part.number });
  };

  return (result, place) => {
    if (result.kind === "note") {
      const { note } = result;
      const path = canonicalNotePath(note);
      if (place === null) {
        const noteLink = link({ href: path, noteId: note.id });
        return {
          href: path,
          onClick: (event) => {
            if (!isPlainLeftClick(event)) return;
            setPendingFileTarget(null);
            noteLink.onClick(event);
            if (!event.defaultPrevented) {
              event.preventDefault();
              setActiveNoteId(note.id);
              // As a link to the address one is at: no second history entry for it.
              if (isHere(noteLink.to)) void navigate(noteLink.to, { replace: true, state: noteLink.state });
              else open({ href: path, noteId: note.id });
            }
            closeDrawer();
          },
        };
      }
      const anchorBlockId = place.sectionId === TOP_SECTION_ID ? "" : place.sectionId;
      const href = anchorBlockId === "" ? path : `${path}#b-${anchorBlockId}`;
      return {
        href,
        onClick: plain(() => {
          // A hit in the second note focuses it; the highlight stays on the first.
          if (findOpenNotePage(openPages, note.id)?.side !== "second") setActiveNoteId(note.id);
          closeDrawer();
          setPendingFileTarget(null);
          activate({ href, targetNoteId: note.id, anchorBlockId, broken: false, findText: text });
        }),
      };
    }
    if (result.kind === "attachment") {
      const { noteId, notePath: href } = result;
      return {
        href,
        onClick: plain(() => {
          showFile(noteId, { upload: result.id }, place);
          if (findOpenNotePage(openPages, noteId)) replaceWithoutFind();
          else activate({ href, targetNoteId: noteId, anchorBlockId: "", broken: false });
        }),
      };
    }
    const { viaNote } = result;
    if (result.space === null && viaNote !== null) {
      return {
        href: viaNote.path,
        onClick: plain(() => {
          showFile(viaNote.id, { item: result.id }, place);
          const page = findOpenNotePage(openPages, viaNote.id);
          if (page) {
            page.openReferences();
            replaceWithoutFind();
          } else open({ href: viaNote.path, noteId: viaNote.id, state: { openReferences: true } satisfies OpenReferencesState });
        }),
      };
    }
    // The preview layer around the results takes the plain clicks on files it can show.
    const url = spaceItemFileUrl(result.id, null);
    return { href: place?.part?.kind === "page" ? withPdfPage(url, place.part.number) : url, target: "_blank", rel: "noopener", [PREVIEW_LINK_ATTR]: "", [PREVIEW_NAME_ATTR]: result.name };
  };
}
