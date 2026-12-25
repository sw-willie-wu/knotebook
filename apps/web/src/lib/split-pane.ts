/**
 * #579 first slice: the secondary (right-hand) note pane is encoded in the URL as `?pane=<noteId>` so it survives reload and can be shared.
 * Only the note id is stored; the primary pane keeps its own route. Pure helpers, no router imports.
 */
export const SPLIT_PANE_PARAM = "pane";

/** Note ids are uuids; anything else is ignored so a hand-edited URL cannot make the pane fetch arbitrary paths. */
const NOTE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readPaneNoteId(search: string): string | null {
  const value = new URLSearchParams(search).get(SPLIT_PANE_PARAM);
  return value !== null && NOTE_ID_RE.test(value) ? value : null;
}

/** Returns a `?...` string with the pane set; other params are preserved. */
export function withPaneNoteId(search: string, noteId: string): string {
  const params = new URLSearchParams(search);
  params.set(SPLIT_PANE_PARAM, noteId);
  return `?${params.toString()}`;
}

/** Returns a `?...` string, or "" when nothing is left. */
export function withoutPane(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(SPLIT_PANE_PARAM);
  const rest = params.toString();
  return rest === "" ? "" : `?${rest}`;
}

/** Alt+click on a note link opens it in the secondary pane (plain, Ctrl/Cmd and Shift clicks keep their usual meaning). */
export function isOpenInPaneClick(event: { button: number; altKey: boolean; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): boolean {
  return event.button === 0 && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
}
