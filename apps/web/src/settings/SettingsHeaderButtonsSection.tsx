import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_NOTE_HEADER_BUTTONS, NOTE_HEADER_BUTTONS, type NoteHeaderButton } from "@knotebook/shared";
import "@/i18n/header-buttons-strings";
import { errorMessage } from "@/api/favorites";
import { useSaveNoteHeaderButtons } from "@/api/headerButtons";
import { useSession } from "@/auth/useSession";
import { NoteHeaderButtonIcon } from "@/components/note-header-button-icon";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ArrowUp } from "@/components/ui/icons";
import { ArrowDown, Grip } from "@/components/ui/icons-extra";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { knownHeaderButtons, PHONE_HEADER_BUTTONS, phoneHeaderButtons } from "@/lib/header-fit";
import { useIsPhone } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";
import { SettingsGroup, SettingsPage } from "./SettingsLayout";

const NOTED: ReadonlySet<NoteHeaderButton> = new Set(["width", "compare", "add_tag"]);

type RowControl = "check" | "up" | "down";

function moved(list: readonly NoteHeaderButton[], id: NoteHeaderButton, to: number): NoteHeaderButton[] {
  const rest = list.filter((other) => other !== id);
  return [...rest.slice(0, to), id, ...rest.slice(to)];
}

export function SettingsHeaderButtonsSection() {
  const { t } = useTranslation();
  const phone = useIsPhone();
  const { user } = useSession();
  const save = useSaveNoteHeaderButtons((err) => toast({ title: errorMessage(t, err), variant: "destructive" }));
  const rootRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ id: NoteHeaderButton; order: NoteHeaderButton[] } | null>(null);
  const stopDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDragRef.current?.(), []);

  const saved = knownHeaderButtons(user?.noteHeaderButtons ?? DEFAULT_NOTE_HEADER_BUTTONS);
  const pinned = drag?.order ?? saved;
  const rest = NOTE_HEADER_BUTTONS.filter((id) => !pinned.includes(id));
  const onPhone = phoneHeaderButtons(pinned);
  const order = pinned.join();
  const isDefault = order === DEFAULT_NOTE_HEADER_BUTTONS.join();

  // Ticking a box moves its row to the other list; the last step up or down, and Restore defaults, disable the button just pressed: all drop focus.
  const refocusRef = useRef<{ id: NoteHeaderButton; controls: RowControl[] } | null>(null);
  useLayoutEffect(() => {
    const refocus = refocusRef.current;
    if (!refocus) return;
    refocusRef.current = null;
    for (const control of refocus.controls) {
      const target = rootRef.current?.querySelector<HTMLButtonElement>(`[data-button-row="${refocus.id}"] [data-control="${control}"]`);
      if (target && !target.disabled) return target.focus({ preventScroll: true });
    }
  }, [order]);

  function change(id: NoteHeaderButton, next: NoteHeaderButton[], controls: RowControl[]): void {
    refocusRef.current = { id, controls };
    save(next);
  }

  function startDrag(event: ReactPointerEvent, id: NoteHeaderButton): void {
    if (event.button !== 0 || stopDragRef.current) return;
    event.preventDefault();
    const { pointerId } = event;
    let dragged = saved;
    setDrag({ id, order: dragged });
    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const rows = [...(rootRef.current?.querySelectorAll("[data-pinned] > [data-button-row]") ?? [])];
      const under = rows.findIndex((row) => move.clientY < row.getBoundingClientRect().bottom);
      dragged = moved(dragged, id, under === -1 ? rows.length - 1 : under);
      setDrag({ id, order: dragged });
    };
    const onEnd = (end: PointerEvent) => {
      if (end.pointerId !== pointerId) return;
      stopDragRef.current?.();
      if (end.type === "pointercancel" || dragged.join() === saved.join()) return setDrag(null);
      save(dragged);
      // The query cache tells the page in the next task; letting go now would show the old order for a frame.
      setTimeout(() => setDrag(null));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    stopDragRef.current = () => {
      stopDragRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }

  function renderRow(id: NoteHeaderButton, position: number) {
    const checked = position >= 0;
    const name = t(`headerButtons.names.${id}`);
    return (
      <li
        key={id}
        data-button-row={id}
        className={cn("flex min-h-11 items-center gap-2.5 border-b border-border last:border-b-0 max-sm:min-h-13", drag?.id === id && "rounded-md bg-brand-soft")}
      >
        {!phone && (
          <span
            aria-hidden="true"
            title={checked ? t("headerButtons.drag") : undefined}
            onPointerDown={checked ? (event) => startDrag(event, id) : undefined}
            className={cn("flex h-8 w-5 shrink-0 items-center justify-center text-muted-foreground", checked && "cursor-grab touch-none")}
          >
            {checked && <Grip className="h-4 w-4" />}
          </span>
        )}
        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 self-stretch">
          <Checkbox
            data-control="check"
            aria-label={name}
            checked={checked}
            onCheckedChange={() => change(id, checked ? pinned.filter((other) => other !== id) : [...pinned, id], ["check"])}
          />
          <NoteHeaderButtonIcon id={id} className="shrink-0" />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-sm">
            {name}
            {NOTED.has(id) && <small className="text-xs text-muted-foreground">{t(`headerButtons.notes.${id}`)}</small>}
          </span>
        </label>
        {onPhone.includes(id) && (
          <span className="shrink-0 rounded-full bg-brand-soft-strong px-2 text-xs leading-5 text-brand-on-soft">{t("headerButtons.onPhone")}</span>
        )}
        {checked && (
          <>
            <RowIconButton
              data-control="up"
              label={t("headerButtons.moveUp", { name })}
              icon={<ArrowUp className="h-4 w-4" />}
              disabled={position === 0}
              onClick={() => change(id, moved(pinned, id, position - 1), ["up", "down"])}
            />
            <RowIconButton
              data-control="down"
              label={t("headerButtons.moveDown", { name })}
              icon={<ArrowDown className="h-4 w-4" />}
              disabled={position === pinned.length - 1}
              onClick={() => change(id, moved(pinned, id, position + 1), ["down", "up"])}
            />
          </>
        )}
      </li>
    );
  }

  return (
    <div ref={rootRef}>
      <SettingsPage title={t("settings.nav.headerButtons")} description={t("headerButtons.description")}>
        <div className="space-y-8">
          <SettingsGroup
            title={t("headerButtons.inHeader")}
            labelledByTitle
            action={
              <Button type="button" variant="outline" size="sm" disabled={isDefault} onClick={() => change(DEFAULT_NOTE_HEADER_BUTTONS[0]!, [...DEFAULT_NOTE_HEADER_BUTTONS], ["check"])}>
                {t("headerButtons.reset")}
              </Button>
            }
          >
            {pinned.length > 0 ? <ul data-pinned="">{pinned.map(renderRow)}</ul> : <p className="py-3 text-sm text-muted-foreground">{t("headerButtons.empty")}</p>}
            <p className="mt-2 text-xs text-muted-foreground">{t("headerButtons.fit", { max: PHONE_HEADER_BUTTONS })}</p>
          </SettingsGroup>
          {rest.length > 0 && (
            <SettingsGroup title={t("headerButtons.inMenu")} labelledByTitle>
              <ul>{rest.map((id) => renderRow(id, -1))}</ul>
            </SettingsGroup>
          )}
        </div>
      </SettingsPage>
    </div>
  );
}
