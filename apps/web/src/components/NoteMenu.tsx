import { lazy, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { canonicalNotePath, type NoteDto } from "@knotebook/shared";
import { errorMessage, useAddFavorite, useFavoriteStatus, useRemoveFavorite } from "@/api/favorites";
import { useDeleteNote } from "@/api/notes";
import { isTerminal, type CollabState } from "@/collab/connection";
import { copyText } from "@/lib/clipboard";
import { useShownInHeader } from "@/lib/header-control";
import { captureRemoveContext, focusAfterRemoveLater, type RemoveContext } from "@/lib/favorite-focus";
import { placeNoteWithUndo } from "@/lib/note-place";
import type { NotePageControls, OpenEditsState } from "@/lib/note-page-controls";
import { findOpenNotePage, useOpenNotePages } from "@/lib/note-page-bridge";
import { useCompareOffered } from "@/lib/compare-offered";
import { useOpenAlongside } from "@/lib/note-navigation-context";
import { useCloseSidebarDrawer } from "@/lib/sidebar-drawer";
import { showTrashedToast } from "@/lib/trash-undo";
import { useIsOutlineCompact, useIsPhone } from "@/lib/layout-tiers";
import { useVersions } from "@/lib/versions-context";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { HEADER_ICON_HIT, ROW_ICON_HIT } from "@/components/ui/hit-area";
import { hoverReveal, NOTE_MENU_COLLAPSE } from "@/components/ui/reveal";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { NoteWidthItemsControl } from "@/components/NoteWidthMenuItems";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuMainLevel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { preloadPresentation } from "@/present/lazy";
import { EllipsisVertical, History, Link as LinkIcon, Library, ListTree, MessageCircle, MessagesSquare, PanelLeft, Presentation, Star, StickyNote, Tag, Trash } from "@/components/ui/icons";
import { useOutlineMenu, type OutlineMenuValue } from "@/components/outline/outline-menu-context";
import { FavoriteRemoveDialog } from "@/components/FavoriteRemoveDialog";
import { ManualCopyField } from "@/components/ManualCopyField";
import {
  EMPTY_DEST_PATHS,
  GroupTransferMenuItems,
  isSameSpaceMove,
  transferTargetOf,
  type DestinationPick,
  type DestPaths,
  type GroupTransferKind,
  type GroupTransferPick,
} from "@/components/share/GroupTransfer";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { destinationShortLabel } from "@/components/sidebar/destination-level";
import { toast } from "@/components/ui/toast";
import { usePresentEntry } from "@/present/usePresentEntry";
import { tourTarget } from "@/lib/tour-targets";

const GroupTransferDialog = lazy(() => import("@/components/share/GroupTransferDialog").then((m) => ({ default: m.GroupTransferDialog })));
// The menu-open preload and `lazy` share one import so a failed chunk reaches the boundary; a failure is forgotten so a retry fetches again.
let exportMenuItemsImport: Promise<typeof import("@/components/NoteExportMenuItems")> | null = null;
const loadExportMenuItems = () =>
  (exportMenuItemsImport ??= import("@/components/NoteExportMenuItems").catch((err: unknown) => {
    exportMenuItemsImport = null;
    throw err;
  }));
const NoteExportMenuItems = lazy(() => loadExportMenuItems().then((m) => ({ default: m.NoteExportMenuItems })));

export interface NoteMenuProps {
  note: NoteDto;
  state: CollabState;
  /** Shared with NotePage: collab `deleted` and "delete from ⋮" are two leave paths; one gate avoids double toast and navigation. Required on purpose (as is `state`) so NotePage cannot forget it; do not make it optional. */
  leavingRef: RefObject<boolean>;
  /** The view's own exit, for when this note is gone: the menu never picks the destination. Required for the same reason as `leavingRef`. */
  onLeave: () => void;
  onOpenEdits: () => void;
  /** Fallback focus target when the full-page version history closes. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /** Passed in by NotePage so this shared file (sidebar imports it) has no static dependency. */
  widthItems?: (control: NoteWidthItemsControl) => ReactNode;
  /** Header only; undefined (the viewer cannot change tags, and every sidebar row) leaves the item out. Runs inside the select event: see the item's comment. */
  onAddTag?: (returnFocus: () => void) => void;
  /** Header only, from NotePage, so the comments context stays out of this shared file; undefined leaves the phone item out. */
  onOpenComments?: () => void;
  /** As `onOpenComments`. */
  onOpenReferences?: () => void;
  /** As `onOpenComments`; given only while chat is available for this note. */
  onOpenChat?: () => void;
  /** False for the second note of the compare view: presenting in place belongs to the routed note, so it presents as the single note. */
  presentInPlace?: boolean;
  /** The first note's picker for the compare view, passed in so this shared file has no static dependency on it; undefined leaves the item out. */
  comparePicker?: ComparePickerSlot;
  /** What stands before ⋮ in the header and runs the same actions; passed in for the same reason as `widthItems`. */
  leading?: (actions: NoteMenuActions) => ReactNode;
  /** The last item, below Delete; passed in for the same reason as `widthItems`. */
  lastItem?: ReactNode;
}

type ComparePickerSlot = (onClose: () => void, returnFocusRef: RefObject<HTMLElement | null>) => ReactNode;

/** For the header's own buttons. `opener` is the pressed button: it gets the focus back when what it opened closes. */
export interface NoteMenuActions {
  copyLink: () => void;
  /** Call within the click itself: iOS raises the keyboard only for focus given during the gesture. */
  addTag?: (opener: HTMLElement) => void;
  /** Call within the click itself: fullscreen needs a user gesture. */
  present: () => void;
  compare?: (opener: HTMLElement) => void;
  /** The menu it was picked in must close in the same update, or its focus trap fights the dialog's. */
  pickDestination: (pick: DestinationPick, opener: HTMLElement | null) => void;
}

/**
 * Focus trap: Radix DropdownMenu is modal and fights Dialog FocusScope; `lib/clipboard.ts` `execCommand` fallback only accepts `[role="dialog"],[role="menu"]` hosts. So the copy item calls `event.preventDefault()`, awaits `copyText` while the menu still has focus, and only then closes the menu manually (`DropdownMenu` is therefore controlled).
 * Delete vs collaboration `deleted` terminal state: the server closes the initiator connection first, so `close(NOTE_DELETED)` can arrive before the DELETE response. The handler sets `leavingRef` before awaiting. On failure in a terminal state the view's terminal effect will never fire (it is gated by `leavingRef`), so this handler must reproduce its exit (kicked -> `note.accessRevoked`, else `note.deleted`, destructive toast, the view's `leave()`). On failure otherwise, reset `leavingRef` to false so the error toast is not swallowed. Terminal state is read from `stateRef.current`, not the closure `state`, which is likely still `connected`.
 * Sidebar rows decide "the open note" from the open note views (`useOpenNotePages`), not `useActiveNote`: `activeNoteId` is set optimistically on click, before a view holds that note's `leavingRef`. Open note: same leave path as header; AI history opens the dialog directly without navigating (a different canonical path would re-resolve and tear down collaboration). Other note: delete only toasts; AI history navigates with `state.openEdits`, which NotePage reads and `replace`s away.
 */

type PageExit = Pick<NotePageControls, "state" | "leavingRef" | "leave">;

interface NoteMenuCoreProps {
  note: NoteDto;
  trigger: "header" | "sidebar";
  onOpenEdits: () => void;
  /** Called synchronously in onSelect: fullscreen needs a user gesture. */
  onPresent: () => void;
  page: PageExit | null;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  widthItems?: (control: NoteWidthItemsControl) => ReactNode;
  onAddTag?: (returnFocus: () => void) => void;
  onOpenComments?: () => void;
  /** As `onOpenComments`. */
  onOpenReferences?: () => void;
  onOpenChat?: () => void;
  comparePicker?: ComparePickerSlot;
  leading?: (actions: NoteMenuActions) => ReactNode;
  lastItem?: ReactNode;
  onOpenAlongside?: () => void;
}

export function NoteMenu({ note, state, leavingRef, onLeave, onOpenEdits, triggerRef, widthItems, onAddTag, onOpenComments, onOpenReferences, onOpenChat, presentInPlace = true, comparePicker, leading, lastItem }: NoteMenuProps) {
  const { presentHere, presentNote } = usePresentEntry();
  return (
    <NoteMenuCore
      note={note}
      trigger="header"
      onOpenEdits={onOpenEdits}
      onPresent={presentInPlace ? presentHere : () => presentNote(canonicalNotePath(note))}
      page={{ state, leavingRef, leave: onLeave }}
      triggerRef={triggerRef}
      widthItems={widthItems}
      onAddTag={onAddTag}
      onOpenComments={onOpenComments}
      onOpenReferences={onOpenReferences}
      onOpenChat={onOpenChat}
      comparePicker={comparePicker}
      leading={leading}
      lastItem={lastItem}
    />
  );
}

export function SidebarNoteMenu({ note }: { note: NoteDto }) {
  const navigate = useNavigate();
  const pages = useOpenNotePages();
  const page = findOpenNotePage(pages, note.id);
  const closeDrawer = useCloseSidebarDrawer();
  const { presentHere, presentNote } = usePresentEntry();
  const openAlongside = useOpenAlongside();
  return (
    <NoteMenuCore
      note={note}
      trigger="sidebar"
      // Presenting in place belongs to the routed note; any other note is presented as the single note.
      onPresent={page?.side === "first" ? presentHere : () => presentNote(canonicalNotePath(note))}
      page={page ?? null}
      // Only beside a routed note, and never for a note already open on either side.
      onOpenAlongside={page === undefined && pages.some((open) => open.side === "first") ? () => openAlongside({ href: canonicalNotePath(note), noteId: note.id }) : undefined}
      onOpenEdits={
        page
          ? () => {
              closeDrawer(); // close the drawer first when pressed inside it (the other-note path is closed by AppShell's pathname effect)
              page.openEdits();
            }
          : () => void navigate(canonicalNotePath(note), { state: { openEdits: true } satisfies OpenEditsState })
      }
    />
  );
}

/** Version history and comments, phone only (below 640px; other widths have the CornerStack bubbles, which read the same `useIsPhone()`, so each width has exactly one entry). The hook lives in this child so sidebar rows do not each subscribe. Conditional render, not `sm:hidden`: a display:none Radix item stays in the collection, so arrow keys and typeahead stop on an invisible item. */
function PhoneMenuItem({ icon, label, onActivate }: { icon: ReactNode; label: string; onActivate: () => void }) {
  const phone = useIsPhone();
  if (!phone) return null;
  return (
    <DropdownMenuItem
      onSelect={(event) => {
        event.preventDefault();
        onActivate();
      }}
    >
      {icon}
      {label}
    </DropdownMenuItem>
  );
}

/** Inside the menu content, so a sidebar row subscribes to the window size only while its menu is open; conditional render as in `PhoneMenuItem`. */
function CompareMenuItem({ label, onActivate }: { label: string; onActivate: () => void }) {
  const offered = useCompareOffered();
  if (!offered) return null;
  return (
    <DropdownMenuItem
      onSelect={(event) => {
        event.preventDefault();
        onActivate();
      }}
    >
      {/* Mirrored: the panel on the right. */}
      <PanelLeft className="mr-2 h-4 w-4 -scale-x-100" />
      {label}
    </DropdownMenuItem>
  );
}

/** Phones only show the bubble while scrolling and screen readers cannot reach it, so the menu has an entry too. Renders only below 768px when the note has headings and is not in version preview; sidebar rows sit outside `OutlineMenuContext` (default: no entry). */
function OutlineMenuItem({ onActivate }: { onActivate: (open: OutlineMenuValue["open"]) => void }) {
  const { t } = useTranslation();
  const compact = useIsOutlineCompact();
  const { available, open } = useOutlineMenu();
  if (!compact || !available) return null;
  return (
    <DropdownMenuItem
      onSelect={(event) => {
        event.preventDefault();
        onActivate(open);
      }}
    >
      <ListTree className="mr-2 h-4 w-4" />
      {t("note.outline.label")}
    </DropdownMenuItem>
  );
}

/** `aria-disabled` + no-op select, not `disabled`: keyboard open focuses the first enabled item and `disabled` would leave focus on the second. `useFavoriteStatus` is called inside the content so rows do not subscribe while closed. Inert until the status is ready and while a toggle is pending; since the item stays enabled for focus, focus is not moved once it becomes active. */
function FavoriteMenuItem({ noteId, onAdd, onRemove }: { noteId: string; onAdd: () => void; onRemove: () => void }) {
  const { t } = useTranslation();
  const { ready, favorite, pending } = useFavoriteStatus(noteId);
  const unavailable = !ready || pending;
  return (
    <DropdownMenuItem
      aria-disabled={unavailable ? true : undefined}
      className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      onSelect={(event) => {
        event.preventDefault();
        if (unavailable) return;
        if (favorite) onRemove();
        else onAdd();
      }}
    >
      <Star className="mr-2 h-4 w-4" fill={favorite ? "currentColor" : "none"} />
      {favorite ? t("note.menu.removeFavorite") : t("note.menu.addFavorite")}
    </DropdownMenuItem>
  );
}

const NO_HEADER: RefObject<null> = { current: null };

/** Inside the menu content, so the header is observed only while the menu is open; items are left out rather than hidden, as in `PhoneMenuItem`. `onShown` must be stable. */
function UnlessShownInHeader({ triggerRef, onShown, children }: { triggerRef: RefObject<HTMLButtonElement | null>; onShown: (shown: ReadonlySet<string>) => void; children: (shown: ReadonlySet<string>) => ReactNode }) {
  const shown = useShownInHeader(triggerRef);
  // Without this an expanded state outlives the item it belongs to, and the next Esc collapses nothing instead of closing the menu.
  useEffect(() => onShown(shown), [shown, onShown]);
  return <>{children(shown)}</>;
}

function NoteMenuCore({ note, trigger, onOpenEdits, onPresent, page, triggerRef: externalTriggerRef, widthItems, onAddTag, onOpenComments, onOpenReferences, onOpenChat, comparePicker, onOpenAlongside, leading, lastItem }: NoteMenuCoreProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const deleteNote = useDeleteNote();
  const addFavorite = useAddFavorite();
  const removeFavorite = useRemoveFavorite();
  const versions = useVersions();
  const phone = useIsPhone();

  // Read the latest value in the catch branch (stale closure).
  const stateRef = useRef(page?.state);
  stateRef.current = page?.state;

  const [menuOpen, setMenuOpen] = useState(false);
  const ownTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? ownTriggerRef;
  /** What opened the move/copy or compare dialog (⋮ or a header button). They have no DialogTrigger, so Radix would drop focus to body when they close. */
  const openerRef = useRef<HTMLElement | null>(null);
  /** Skip returning focus to the trigger on close: it is about to be inside the inert AppShell (the presentation layer focuses its own root), or a note opened alongside takes it for its title. */
  const keepFocusRef = useRef(false);
  /** Same, for the tag input: it takes focus itself, so it must not be pulled back to ⋮. */
  const addingTagRef = useRef(false);
  const [transfer, setTransfer] = useState<GroupTransferPick | null>(null);
  const [pickingCompare, setPickingCompare] = useState(false);
  const [groupExpanded, setGroupExpanded] = useState<GroupTransferKind | null>(null);
  const [paths, setPaths] = useState<DestPaths>(EMPTY_DEST_PATHS);
  const [widthExpanded, setWidthExpanded] = useState(false);
  const [exportExpanded, setExportExpanded] = useState(false);
  const collapseShown = useCallback((shown: ReadonlySet<string>) => {
    if (shown.has("width")) setWidthExpanded(false);
    if (shown.has("export")) setExportExpanded(false);
    setGroupExpanded((kind) => (kind !== null && shown.has(`${kind}_to`) ? null : kind));
  }, []);
  const resetMenu = () => {
    setGroupExpanded(null);
    setPaths(EMPTY_DEST_PATHS);
    setWidthExpanded(false);
    setExportExpanded(false);
  };
  // Programmatic close does not call `onOpenChange(false)`, so reset here.
  const closeAndReset = () => {
    setMenuOpen(false);
    resetMenu();
  };
  const [manualCopyUrl, setManualCopyUrl] = useState<string | null>(null);
  const [removing, setRemoving] = useState<RemoveContext | null>(null);

  async function handleAddFavorite(): Promise<void> {
    setMenuOpen(false);
    try {
      await addFavorite.mutateAsync({ noteId: note.id });
      toast({ title: t("note.favorite.added") });
    } catch (err) {
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
  }

  /** Close/toast/focus happen after the await: in the favourites tab the row (and this dialog) unmounts after the 204, so a `mutate` onSuccess would not fire. */
  async function handleConfirmRemove(ctx: RemoveContext): Promise<void> {
    try {
      await removeFavorite.mutateAsync({ noteId: note.id });
      setRemoving(null);
      toast({ title: t("note.favorite.removed") });
    } catch (err) {
      setRemoving(null);
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
    focusAfterRemoveLater(ctx);
  }

  function handlePick(pick: DestinationPick, opener: HTMLElement | null): void {
    openerRef.current = opener;
    setGroupExpanded(null);
    setPaths(EMPTY_DEST_PATHS);
    setMenuOpen(false);
    // The menu is already closed here so the confirm dialog's FocusScope doesn't fight it.
    const target = transferTargetOf(note, pick, t);
    if (target !== null) {
      setTransfer({ kind: pick.kind, target });
      return;
    }
    if (!isSameSpaceMove(note, pick) || pick.target.kind !== "place") return;
    const { folder } = pick.target;
    void placeNoteWithUndo({
      noteId: note.id,
      from: note.folderId,
      to: { folderId: folder?.id ?? null, name: destinationShortLabel(folder, t) },
      index: pick.index,
      queryClient,
      t,
    });
  }

  async function handleCopyLink(): Promise<void> {
    const url = `${window.location.origin}${canonicalNotePath(note)}`;
    const copied = await copyText(url);
    setMenuOpen(false);
    if (copied) {
      toast({ title: t("share.linkCopied") });
      return;
    }
    setManualCopyUrl(url);
  }

  async function handleTrash(): Promise<void> {
    if (page === null) {
      try {
        await deleteNote.mutateAsync(note.id);
        showTrashedToast({ notes: [note], queryClient, navigate, t, reopen: false });
      } catch (err) {
        toast({ title: errorMessage(t, err), variant: "destructive" });
      }
      return;
    }
    const { leavingRef, leave } = page;
    leavingRef.current = true;
    try {
      await deleteNote.mutateAsync(note.id);
      showTrashedToast({ notes: [note], queryClient, navigate, t, reopen: true });
      leave();
    } catch (err) {
      const currentState = stateRef.current;
      if (currentState !== undefined && isTerminal(currentState)) {
        // The terminal effect is gated by `leavingRef` (set above) and will not fire again: reproduce its exit here.
        toast({
          title: currentState.phase === "kicked" ? t("note.accessRevoked") : t("note.deleted"),
          variant: "destructive",
        });
        leave();
        return;
      }
      leavingRef.current = false;
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
  }

  const hasPhonePanels = phone && (versions.enabled || onOpenComments !== undefined || onOpenReferences !== undefined || onOpenChat !== undefined);

  const favoriteItem = (
    <FavoriteMenuItem
      noteId={note.id}
      onAdd={() => void handleAddFavorite()}
      onRemove={() => {
        setMenuOpen(false);
        setRemoving(captureRemoveContext(triggerRef.current));
      }}
    />
  );

  const pickCompare = (opener: HTMLElement | null) => {
    openerRef.current = opener;
    setPickingCompare(true);
  };

  return (
    <>
      {leading?.({
        copyLink: () => void handleCopyLink(),
        addTag: onAddTag && ((opener) => flushSync(() => onAddTag(() => opener.focus()))),
        present: onPresent,
        compare: comparePicker && pickCompare,
        pickDestination: handlePick,
      })}
      <DropdownMenu
        phoneSheet
        open={menuOpen}
        onOpenChange={(open) => {
          if (open) void loadExportMenuItems().catch(() => {});
          setMenuOpen(open);
          resetMenu();
        }}
      >
        <DropdownMenuTrigger asChild>
          {trigger === "header" ? (
            <Button
              ref={triggerRef}
              type="button"
              variant="ghost"
              size="icon"
              className={cn("shrink-0", HEADER_ICON_HIT)}
              aria-label={t("note.menu.label")}
              {...tourTarget("noteMenu")}
            >
              <EllipsisVertical className="h-4 w-4" />
            </Button>
          ) : (
            // Sidebar 24px exception (header of button.tsx); hover reveal, "+" and group ⋮ share ui/reveal.ts.
            <Button
              ref={triggerRef}
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("note.menu.labelFor", { title: note.title })}
              className={cn("h-6 w-6 shrink-0", ROW_ICON_HIT, hoverReveal("noterow"), NOTE_MENU_COLLAPSE)}
            >
              <EllipsisVertical aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          )}
        </DropdownMenuTrigger>
        {/* bottom sheet on phones: title line is the note title, group name while drilled */}
        <DropdownMenuContent
          align="end"
          sheetTitle={groupExpanded === "move" ? t("note.menu.moveTo") : groupExpanded === "copy" ? t("note.menu.copyTo") : note.title}
          // A whole group can be in the header, so a line shows only between two groups that have items.
          className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[min(20rem,calc(100vw-1rem))] overflow-y-auto [&>[role=separator]:first-child]:hidden [&>[role=separator]+[role=separator]]:hidden"
          onEscapeKeyDown={(event) => {
            if (widthExpanded) {
              event.preventDefault();
              setWidthExpanded(false);
            } else if (exportExpanded) {
              event.preventDefault();
              setExportExpanded(false);
            } else if (groupExpanded !== null) {
              event.preventDefault();
              setGroupExpanded(null);
              setPaths(EMPTY_DEST_PATHS);
            }
          }}
          onCloseAutoFocus={(event) => {
            if (addingTagRef.current) {
              addingTagRef.current = false;
              event.preventDefault();
              return;
            }
            if (!keepFocusRef.current) return;
            keepFocusRef.current = false;
            event.preventDefault();
          }}
        >
          <UnlessShownInHeader triggerRef={trigger === "header" ? triggerRef : NO_HEADER} onShown={collapseShown}>
          {(shown) => (
          <>
          {/* drilled phone sheet shows only the submenu */}
          <DropdownMenuMainLevel drilled={groupExpanded !== null}>
            {!shown.has("favorite") && favoriteItem}
            {!shown.has("copy_link") && (
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  void handleCopyLink();
                }}
              >
                <LinkIcon className="mr-2 h-4 w-4" />
                {t("share.copyLink")}
              </DropdownMenuItem>
            )}
            {onAddTag && !shown.has("add_tag") && (
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  addingTagRef.current = true;
                  // Two steps inside this user event, because iOS only raises the keyboard for focus given within the gesture: the menu's focus trap lets go only once it has closed,
                  // and until then it would pull focus back from the input that mounts (and focuses itself) in the second step.
                  flushSync(() => setMenuOpen(false));
                  flushSync(() => onAddTag(() => triggerRef.current?.focus()));
                }}
              >
                <Tag className="mr-2 h-4 w-4" />
                {t("tags.entry.menuItem")}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {/* onPresent requests fullscreen inside this user event (usePresentEntry) */}
            {!shown.has("present") && (
              <DropdownMenuItem
                onPointerEnter={preloadPresentation}
                onFocus={preloadPresentation}
                onSelect={(event) => {
                  event.preventDefault();
                  keepFocusRef.current = true;
                  setMenuOpen(false);
                  onPresent();
                }}
              >
                <Presentation className="mr-2 h-4 w-4" />
                {t("note.menu.present")}
              </DropdownMenuItem>
            )}
            {comparePicker !== undefined && !shown.has("compare") && (
              <CompareMenuItem
                label={t("note.compare")}
                onActivate={() => {
                  setMenuOpen(false);
                  pickCompare(triggerRef.current);
                }}
              />
            )}
            {onOpenAlongside && (
              <CompareMenuItem
                label={t("note.openAlongside")}
                onActivate={() => {
                  keepFocusRef.current = true;
                  setMenuOpen(false);
                  onOpenAlongside();
                }}
              />
            )}
            {/* no trigger button: focus returns to the ⋮ trigger on close */}
            {trigger === "header" && (
              <OutlineMenuItem
                onActivate={(open) => {
                  setMenuOpen(false);
                  open(triggerRef.current);
                }}
              />
            )}
            {/* header only, and not on phones (the article column is already full width) */}
            {trigger === "header" && !phone && !shown.has("width") &&
              widthItems?.({ expanded: widthExpanded, onExpandedChange: setWidthExpanded, onModeChange: closeAndReset })}
            {hasPhonePanels && <DropdownMenuSeparator />}
            {/* only in NotePage VersionsProvider; sidebar rows get the no-op default */}
            {versions.enabled && (
              <PhoneMenuItem
                icon={<History className="mr-2 h-4 w-4" />}
                label={t("note.menu.versions")}
                onActivate={() => {
                  setMenuOpen(false);
                  versions.open();
                }}
              />
            )}
            {onOpenComments && (
              <PhoneMenuItem
                icon={<StickyNote className="mr-2 h-4 w-4" />}
                label={t("note.menu.comments")}
                onActivate={() => {
                  setMenuOpen(false);
                  onOpenComments();
                }}
              />
            )}
            {onOpenReferences && (
              <PhoneMenuItem
                icon={<Library className="mr-2 h-4 w-4" />}
                label={t("note.menu.references")}
                onActivate={() => {
                  setMenuOpen(false);
                  onOpenReferences();
                }}
              />
            )}
            {onOpenChat && (
              <PhoneMenuItem
                icon={<MessagesSquare className="mr-2 h-4 w-4" />}
                label={t("note.menu.chat")}
                onActivate={() => {
                  setMenuOpen(false);
                  onOpenChat();
                }}
              />
            )}
            {/* Keep `preventDefault` (focus-trap rule above); no test guards this line. */}
            {!shown.has("ai_edits") && (
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  setMenuOpen(false);
                  onOpenEdits();
                }}
              >
                <MessageCircle className="mr-2 h-4 w-4" />
                {t("note.menu.aiEdits")}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
          </DropdownMenuMainLevel>
          {/* wide: stacked Radix submenus; narrow/touch: in-place levels */}
          <GroupTransferMenuItems
            note={note}
            leaveOut={shown}
            expanded={groupExpanded}
            onExpandedChange={setGroupExpanded}
            paths={paths}
            onPathChange={(kind, path) => setPaths((prev) => (prev[kind] === path ? prev : { ...prev, [kind]: path }))}
            onPick={(pick) => handlePick(pick, triggerRef.current)}
            onModeChange={closeAndReset}
          />
          {!shown.has("export") && (
            <DropdownMenuMainLevel drilled={groupExpanded !== null}>
              <SidebarLazyBoundary
                chunk="exportMenu"
                fallback={
                  <DropdownMenuItem disabled>
                    <span aria-hidden="true" className="mr-2 inline-block h-4 w-4 shrink-0" />
                    {t("note.export.label")}
                  </DropdownMenuItem>
                }
                errorClassName="px-2 py-1.5 text-xs"
              >
                <NoteExportMenuItems
                  noteId={note.id}
                  noteTitle={note.title}
                  expanded={exportExpanded}
                  onExpandedChange={(open) => {
                    setExportExpanded(open);
                    if (open) setWidthExpanded(false);
                  }}
                  onCloseMenu={closeAndReset}
                  onModeChange={closeAndReset}
                />
              </SidebarLazyBoundary>
            </DropdownMenuMainLevel>
          )}
          {/* `permissions.delete`, not `role`: a group note's role is never owner, and `can_delete` members must be able to delete. No confirmation: the toast offers undo (#181); undo lives in `lib/trash-undo.ts`, not this component, because the menu has usually unmounted by then. Disabled while deleting so it cannot be sent twice. */}
          {note.permissions.delete && (
            <DropdownMenuMainLevel drilled={groupExpanded !== null}>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                disabled={deleteNote.isPending}
                onSelect={(event) => {
                  event.preventDefault();
                  setMenuOpen(false);
                  void handleTrash();
                }}
              >
                <Trash className="mr-2 h-4 w-4" />
                {t("note.menu.delete")}
              </DropdownMenuItem>
            </DropdownMenuMainLevel>
          )}
          {lastItem !== undefined && (
            <DropdownMenuMainLevel drilled={groupExpanded !== null}>
              <DropdownMenuSeparator />
              {lastItem}
            </DropdownMenuMainLevel>
          )}
          </>
          )}
          </UnlessShownInHeader>
        </DropdownMenuContent>
      </DropdownMenu>

      {removing !== null && (
        <FavoriteRemoveDialog
          title={note.title}
          open
          pending={removeFavorite.isPending}
          onConfirm={() => void handleConfirmRemove(removing)}
          onOpenChange={(open) => {
            if (open) return;
            setRemoving(null);
            focusAfterRemoveLater(removing);
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
        />
      )}

      {transfer !== null && (
        <SidebarLazyBoundary chunk="transferDialog" fallback={null} errorClassName="p-2">
          <GroupTransferDialog note={note} pick={transfer} onClose={() => setTransfer(null)} returnFocusRef={openerRef} />
        </SidebarLazyBoundary>
      )}

      {pickingCompare && comparePicker?.(() => setPickingCompare(false), openerRef)}

      {/* DialogTitle reuses share.copyLink (Radix requires a title) */}
      <Dialog open={manualCopyUrl !== null} onOpenChange={(open) => !open && setManualCopyUrl(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("share.copyLink")}</DialogTitle>
          </DialogHeader>
          {manualCopyUrl !== null && <ManualCopyField value={manualCopyUrl} />}
        </DialogContent>
      </Dialog>
    </>
  );
}
