import { matchRoutes } from "react-router";
import { NOTE_ROUTE_PATTERNS } from "@/lib/phone-list";

export const SPLIT_PANE_PARAM = "pane";

/** Note ids are uuids; anything else is ignored so a hand-edited URL cannot make the pane fetch arbitrary paths. */
const NOTE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lower-cased: the collab server keys documents by this exact string, so another casing would open a second copy of the note. */
export function readPaneNoteId(search: string): string | null {
  const value = new URLSearchParams(search).get(SPLIT_PANE_PARAM);
  return value !== null && NOTE_ID_RE.test(value) ? value.toLowerCase() : null;
}

/** Returns a `?...` string with the pane set; other params are preserved. */
export function withPaneNoteId(search: string, noteId: string): string {
  const params = new URLSearchParams(search);
  params.set(SPLIT_PANE_PARAM, noteId);
  return `?${params.toString()}`;
}

export function paneAddress(here: { pathname: string; search: string; hash: string }, noteId: string): { pathname: string; search: string; hash: string } {
  return { pathname: here.pathname, search: withPaneNoteId(here.search, noteId), hash: here.hash };
}

/** Returns a `?...` string, or "" when nothing is left. */
export function withoutPane(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(SPLIT_PANE_PARAM);
  const rest = params.toString();
  return rest === "" ? "" : `?${rest}`;
}

/** The prefixes are defensive only: a `ref` can't contain `/`, so content alone tells the three route forms apart. */
export function noteParamsKey(params: { ref?: string; handle?: string; groupId?: string; slug?: string }): string {
  if (params.groupId !== undefined && params.slug !== undefined) return `g:${params.groupId}/${params.slug}`;
  if (params.handle !== undefined && params.slug !== undefined) return `n:${params.handle}/${params.slug}`;
  return `ref:${params.ref ?? ""}`;
}

const NOTE_ROUTES = NOTE_ROUTE_PATTERNS.map((path) => ({ path }));

/** Null off note routes. `matchRoutes` decodes the params as `<Routes>` does for the note page, so the key equals the page's. */
export function noteRouteParamsKey(pathname: string): string | null {
  const match = matchRoutes(NOTE_ROUTES, pathname)?.[0];
  return match ? noteParamsKey(match.params) : null;
}

const NOTE_ID_PATH_RE = /^\/notes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=[?#]|$)/i;

/** Lower-cased id of a `/notes/<id>` address; the other route forms name a note by slug, which says nothing about its id. */
export function noteIdOfHref(href: string): string | null {
  return NOTE_ID_PATH_RE.exec(href)?.[1]?.toLowerCase() ?? null;
}
