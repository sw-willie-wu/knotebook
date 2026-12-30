import { forwardRef, lazy, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { DEFAULT_NOTE_HEADER_BUTTONS, type NoteDto, type NoteHeaderButton } from "@knotebook/shared";
import { useFolders } from "@/api/folders";
import { useGroups } from "@/api/groups";
import { useSession } from "@/auth/useSession";
import { FavoriteToggle } from "@/components/FavoriteToggle";
import type { NoteMenuActions } from "@/components/NoteMenu";
import { NoteHeaderButtonIcon } from "@/components/note-header-button-icon";
import { NoteWidthToggle } from "@/components/NoteWidthToggle";
import {
  CASCADE_CONTENT_CLASS,
  CascadeItems,
  DestinationLevelItems,
  NO_STEPS,
  type DestinationPick,
  type GroupTransferKind,
} from "@/components/share/GroupTransfer";
import {
  buildDestinationLevel,
  isEmptyDestination,
  livePath,
  noteDestSource,
  type DestPathStep,
  type DestTarget,
} from "@/components/sidebar/destination-level";
import { indexFolders } from "@/components/sidebar/folder-index";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { Settings } from "@/components/ui/icons";
import { useCompareOffered } from "@/lib/compare-offered";
import { headerControl } from "@/lib/header-control";
import { fitHeaderButtons, knownHeaderButtons, useHeaderRoom } from "@/lib/header-fit";
import { useIsPhone } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";
import { useWidePointer } from "@/lib/wide-pointer";
import { preloadPresentation } from "@/present/lazy";

const loadExportItems = () => import("@/components/NoteExportMenuItems");
const NoteExportFormatItems = lazy(() => loadExportItems().then((m) => ({ default: m.NoteExportFormatItems })));

type HeaderButtonProps = Omit<ComponentPropsWithoutRef<typeof Button>, "id" | "children"> & { id: NoteHeaderButton; label: string };

const HeaderButton = forwardRef<HTMLButtonElement, HeaderButtonProps>(({ id, label, ...props }, ref) => (
  <Button
    ref={ref}
    type="button"
    variant="ghost"
    size="icon"
    className={cn("shrink-0 text-brand hover:text-brand data-[state=open]:bg-accent", HEADER_ICON_HIT)}
    aria-label={label}
    title={label}
    {...headerControl(id)}
    {...props}
  >
    <NoteHeaderButtonIcon id={id} />
  </Button>
));
HeaderButton.displayName = "HeaderButton";

interface HeaderMenuProps {
  id: NoteHeaderButton;
  label: string;
  /** False once the button is folded into ⋮: an open menu would be left hanging from nothing. */
  shown: boolean;
  onPreload?: () => void;
  /** Returns true when it took the Escape for itself. */
  onEscape?: () => boolean;
  onOpenChange?: () => void;
  children: (close: () => void, button: () => HTMLElement | null) => ReactNode;
}

/** Opens straight on the level that ⋮ has behind the item of the same name. */
function HeaderMenu({ id, label, shown, onPreload, onEscape, onOpenChange, children }: HeaderMenuProps) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);
  return (
    <DropdownMenu
      phoneSheet
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange?.();
      }}
    >
      <DropdownMenuTrigger asChild>
        <HeaderButton ref={buttonRef} id={id} label={label} onPointerEnter={onPreload} onFocus={onPreload} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sheetTitle={label}
        className={CASCADE_CONTENT_CLASS}
        onEscapeKeyDown={(event) => {
          if (onEscape?.()) event.preventDefault();
        }}
      >
        {children(
          () => setOpen(false),
          () => buttonRef.current,
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type DestinationProps = Omit<DestinationPick, "target"> & { note: NoteDto; path: readonly DestPathStep[]; onPathChange: (path: readonly DestPathStep[]) => void; onPick: (target: DestTarget) => void; onModeChange: () => void };

function DestinationItems({ note, kind, groups, index, path, onPathChange, onPick, onModeChange }: DestinationProps) {
  const { t } = useTranslation();
  const wide = useWidePointer();
  const openedWide = useRef(wide);
  useEffect(() => {
    if (openedWide.current !== wide) onModeChange();
  }, [wide, onModeChange]);
  const source = noteDestSource(note, kind, groups);
  if (wide) return <CascadeItems source={source} path={NO_STEPS} index={index} onPick={onPick} />;
  const items = buildDestinationLevel({ source, path, index, t });
  const nested = items[0]?.kind === "back";
  const back = () => {
    if (nested) onPathChange(livePath(source, path, index, t).slice(0, -1));
  };
  return (
    <DestinationLevelItems
      level={{ items, path, nested, drill: (step) => onPathChange([...livePath(source, path, index, t), step]), back, pick: onPick }}
      onLeft={back}
    />
  );
}

function DestinationMenu({ id, kind, label, shown, note, groups, index, onPick }: { id: NoteHeaderButton; kind: GroupTransferKind; label: string; shown: boolean; note: NoteDto; onPick: NoteMenuActions["pickDestination"] } & Pick<DestinationPick, "groups" | "index">) {
  const [path, setPath] = useState<readonly DestPathStep[]>(NO_STEPS);
  return (
    <HeaderMenu
      id={id}
      label={label}
      shown={shown}
      onOpenChange={() => setPath(NO_STEPS)}
      onEscape={() => {
        if (path.length === 0) return false;
        setPath(NO_STEPS);
        return true;
      }}
    >
      {(close, button) => (
        <DestinationItems
          note={note}
          kind={kind}
          groups={groups}
          index={index}
          path={path}
          onPathChange={setPath}
          onModeChange={close}
          onPick={(target) => {
            close();
            setPath(NO_STEPS);
            onPick({ kind, target, groups, index }, button());
          }}
        />
      )}
    </HeaderMenu>
  );
}

/** The person's own choice of buttons, before Share. What doesn't fit stays in ⋮ (see `useShownInHeader`). */
export function NoteHeaderButtons({ note, actions, onOpenEdits }: { note: NoteDto; actions: NoteMenuActions; onOpenEdits: (opener: HTMLElement) => void }) {
  const { t } = useTranslation();
  const { user } = useSession();
  const phone = useIsPhone();
  const compareOffered = useCompareOffered();
  const groupsData = useGroups().data;
  const groups = useMemo(() => groupsData ?? [], [groupsData]);
  const folders = useFolders().data;
  const index = useMemo(() => indexFolders(folders ?? []), [folders]);
  const ref = useRef<HTMLDivElement>(null);
  const room = useHeaderRoom(ref, phone);

  const hasDestination = (kind: GroupTransferKind) => !isEmptyDestination(noteDestSource(note, kind, groups), index, t);
  const { addTag, compare } = actions;
  const missing: Partial<Record<NoteHeaderButton, boolean>> = {
    width: phone,
    add_tag: addTag === undefined,
    compare: compare === undefined || !compareOffered,
    move_to: !hasDestination("move"),
    copy_to: !hasDestination("copy"),
  };
  // Left out before the room is shared out, so they don't use up one of a phone's places.
  const usable = knownHeaderButtons(user?.noteHeaderButtons ?? DEFAULT_NOTE_HEADER_BUTTONS).filter((id) => !missing[id]);
  const fitting = new Set(fitHeaderButtons(usable, room));

  function render(id: NoteHeaderButton, shown: boolean): ReactNode {
    switch (id) {
      case "favorite":
        return <FavoriteToggle note={note} />;
      case "width":
        return <NoteWidthToggle noteId={note.id} />;
      case "copy_link":
        return <HeaderButton id={id} label={t("share.copyLink")} onClick={actions.copyLink} />;
      case "add_tag":
        return <HeaderButton id={id} label={t("tags.entry.menuItem")} onClick={(event) => addTag?.(event.currentTarget)} />;
      case "present":
        return <HeaderButton id={id} label={t("note.menu.present")} onPointerEnter={preloadPresentation} onFocus={preloadPresentation} onClick={actions.present} />;
      case "compare":
        return <HeaderButton id={id} label={t("note.compare")} onClick={(event) => compare?.(event.currentTarget)} />;
      case "ai_edits":
        return <HeaderButton id={id} label={t("note.menu.aiEdits")} onClick={(event) => onOpenEdits(event.currentTarget)} />;
      case "export":
        return (
          <HeaderMenu id={id} label={t("note.export.label")} shown={shown} onPreload={() => void loadExportItems().catch(() => {})}>
            {(close) => (
              <SidebarLazyBoundary chunk="exportMenu" fallback={<DropdownMenuItem disabled>{t("app.loading")}</DropdownMenuItem>} errorClassName="px-2 py-1.5 text-xs">
                <NoteExportFormatItems noteId={note.id} noteTitle={note.title} onCloseMenu={close} separated />
              </SidebarLazyBoundary>
            )}
          </HeaderMenu>
        );
      case "move_to":
      case "copy_to": {
        const kind = id === "move_to" ? "move" : "copy";
        return <DestinationMenu id={id} kind={kind} label={t(`note.menu.${kind}To`)} shown={shown} note={note} groups={groups} index={index} onPick={actions.pickDestination} />;
      }
    }
  }

  return (
    <div ref={ref} data-testid="note-header-buttons" className="contents">
      {/* Kept mounted when they don't fit: a confirmation the star opened must survive the header getting narrower. */}
      {usable.map((id) => (
        <span key={id} className={fitting.has(id) ? "contents" : "hidden"}>
          {render(id, fitting.has(id))}
        </span>
      ))}
    </div>
  );
}

export function CustomizeHeaderButtonsItem() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <DropdownMenuItem
      className="text-muted-foreground"
      onSelect={() => void navigate("/settings/header-buttons", { state: { backgroundLocation: location } })}
    >
      <Settings className="mr-2 h-4 w-4" />
      {t("note.menu.customizeButtons")}
    </DropdownMenuItem>
  );
}
