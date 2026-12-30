import { useLayoutEffect, useState, type RefObject } from "react";
import { NOTE_HEADER_BUTTONS, type NoteHeaderButton } from "@knotebook/shared";

export const PHONE_HEADER_BUTTONS = 2;
const NEVER_ON_PHONE: ReadonlySet<NoteHeaderButton> = new Set(["width", "compare"]);

/** What a phone can show of a choice, for a note where the person may do everything. */
export function phoneHeaderButtons(chosen: readonly NoteHeaderButton[]): NoteHeaderButton[] {
  return chosen.filter((id) => !NEVER_ON_PHONE.has(id)).slice(0, PHONE_HEADER_BUTTONS);
}

/** After a rollback and an upgrade, a stored list can hold names this version doesn't know. */
export function knownHeaderButtons(stored: readonly NoteHeaderButton[]): NoteHeaderButton[] {
  return stored.filter((id) => NOTE_HEADER_BUTTONS.includes(id));
}

export interface HeaderRoom {
  count: number;
  /** False below the width where Wide and Standard look the same, and where the width button hides itself. */
  width: boolean;
}

const ANY_ROOM: HeaderRoom = { count: Infinity, width: true };

/** The width button gives way first, then the buttons from the end. */
export function fitHeaderButtons(chosen: readonly NoteHeaderButton[], room: HeaderRoom): NoteHeaderButton[] {
  const usable = room.width ? [...chosen] : chosen.filter((id) => id !== "width");
  return usable.length <= room.count ? usable : usable.filter((id) => id !== "width").slice(0, room.count);
}

/** In rem. `WIDTH_BUTTON_FROM` must match the container query in NoteWidthToggle. */
const WIDTH_BUTTON_FROM = 43.5;
/** Below this even one button would push Share or ⋮ out of the header. */
const FIRST_BUTTON_FROM = 18;
/** Must match the title's `basis-40` in TitleInput; the last-edited label shrinks before it. */
const TITLE_ROOM = 10;
const BUTTON = 2;

const px = (value: string) => parseFloat(value) || 0;

function measureRoom(header: HTMLElement, buttons: HTMLElement, phone: boolean): HeaderRoom {
  const style = getComputedStyle(header);
  const inner = header.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
  if (inner <= 0) return ANY_ROOM;
  const rem = px(getComputedStyle(document.documentElement).fontSize) || 16;
  const first = inner >= FIRST_BUTTON_FROM * rem;
  if (phone) return { count: first ? PHONE_HEADER_BUTTONS : 0, width: false };
  const gap = px(style.columnGap);
  let taken = TITLE_ROOM * rem;
  for (const child of header.children) {
    if (child === buttons || child.matches("h1, input")) continue;
    const { display, position } = getComputedStyle(child);
    if (display === "none" || position === "absolute") continue;
    // The last-edited label gives up its whole width before anything is pushed out.
    taken += gap + (child.matches("[data-testid=last-edited]") ? 0 : child.getBoundingClientRect().width);
  }
  const count = Math.max(Math.floor((inner - taken) / (BUTTON * rem + gap)), first ? 1 : 0);
  return { count, width: inner >= WIDTH_BUTTON_FROM * rem };
}

/** `buttonsRef` is the element around the buttons, a direct child of the header (on a phone, of its title row). Before layout and without one, everything has room. */
export function useHeaderRoom(buttonsRef: RefObject<HTMLElement | null>, phone: boolean): HeaderRoom {
  const [room, setRoom] = useState(ANY_ROOM);
  useLayoutEffect(() => {
    const buttons = buttonsRef.current;
    const header = buttons?.closest("header");
    if (!buttons || !header) return;
    const measure = () => {
      const next = measureRoom(header, buttons, phone);
      setRoom((prev) => (prev.count === next.count && prev.width === next.width ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(header);
      for (const child of header.children) if (child !== buttons) sizes.observe(child);
    };
    watch();
    // People joining and the last-edited label come and go as children, without the header itself changing size.
    const children = new MutationObserver(() => {
      watch();
      measure();
    });
    children.observe(header, { childList: true });
    return () => {
      sizes.disconnect();
      children.disconnect();
    };
  }, [buttonsRef, phone]);
  return room;
}
