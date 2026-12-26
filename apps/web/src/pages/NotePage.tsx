import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NavigationType, useLocation, useNavigate, useNavigationType, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { canonicalNotePath, type NoteDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useNote, useNoteByGroupPath, useNoteByPath } from "@/api/notes";
import { useActiveNote } from "@/lib/active-note";
import {
  canonicalizedFrom,
  useHistoryLocation,
  useHistoryLocationKey,
  useRealLocation,
  useRealNavigationType,
  withCanonicalizedFrom,
} from "@/lib/real-location";
import { readOpenChat, type OpenEditsState, type OpenReferencesState } from "@/lib/note-page-controls";
import { noteParamsKey } from "@/lib/split-pane";
import { useAppShellInert } from "@/lib/app-shell-inert";
import { InTrashCard } from "@/components/InTrashCard";
import { useSplitNoteActions } from "@/components/split/use-split-note-actions";
import { toast } from "@/components/ui/toast";
import { exitOwnedFullscreen } from "@/present/fullscreen";
import { exitFullscreenIfLeftPresentation, isPresentingSearch } from "@/present/present-url";
import { NoteView, type NoteViewRequests } from "./note-view/NoteView";

export { scheduleTerminalReconcile } from "./note-view/NoteView";

const COMMENT_PARAM = "comment";

/** Same format and precedence as `paramsKey` and `canonicalNotePath`; null where `canonicalNotePath` would throw. */
function notePathKey(note: NoteDto): string | null {
  if (typeof note.groupId === "string") return `g:${note.groupId}/${note.slug}`;
  if (typeof note.ownerHandle === "string") return `n:${note.ownerHandle}/${note.slug}`;
  return null;
}

/**
 * The legacy `/notes/:ref` route (legacy slug, `<vanity>-<uuid>` or bare uuid; resolved server-side) is kept permanently alongside
 * `/n/:handle/:slug` (#122) and `/g/:groupId/:slug` (#175).
 * Two data layers: a resolve layer keyed by params (its 404 means "invalid link") and a resident layer keyed by id, which never goes stale on rename or invalidate, so its 404 means real deletion. `note` comes only from the resident layer.
 * The canonical-URL effect is the only URL writer.
 * Whether a note is the open one always goes through ActiveNoteContext's note.id (see `@/lib/active-note`).
 */
export default function NotePage() {
  const params = useParams<{ ref?: string; handle?: string; groupId?: string; slug?: string }>();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { leaveNote } = useSplitNoteActions("first");

  // Three forms: `n:` (/n/:handle/:slug), `g:` (/g/:groupId/:slug), `ref:` (/notes/:ref); don't credit the prefixes for cross-pattern
  // inequality, no test guards that. The three routes share this component and explicitly don't rely on a remount.
  // Never derive this from window.location.pathname: with the settings modal open it is `/settings/*` (the main tree uses the background location), and the background page would be resolved as another note.
  const form: "group" | "user" | "ref" =
    params.groupId !== undefined && params.slug !== undefined
      ? "group"
      : params.handle !== undefined && params.slug !== undefined
        ? "user"
        : "ref";
  // The compare view reads the same key from the pathname (`noteRouteParamsKey`) to tell whether the first view's registration is current.
  const paramsKey = noteParamsKey(params);
  // `knownKeys`: paramsKeys known to belong to this note during this mount (the resolve key plus every canonical params followed). Reset when the resident note changes.
  const [resolvedFor, setResolvedFor] = useState<{ key: string; id: string; knownKeys: readonly string[] } | null>(
    null,
  );

  // Resident layer (see `note` below). Declared before needsResolve, which reads its data to tell whether params point at this note's canonical.
  const noteQuery = useNote(resolvedFor?.id ?? "");
  // Params equal to the resident note's current canonical count as resolved: the convergence effect navigates through the router, which changes params, and treating that as a real navigation would gate note/noteId to undefined, drop collab and remount the editor.
  // By our latest data that URL is this note: another note's canonical can't be the same.
  const residentKey = noteQuery.data && resolvedFor ? notePathKey(noteQuery.data) : null;
  // Params this note passed through (`knownKeys`) don't re-resolve either, but only on POP. Case: open settings, close, rename (converging to a
  // new URL), then Back into `/settings/*`: that entry's backgroundLocation holds the pre-rename URL, which is neither resolvedFor.key nor the
  // canonical, and re-resolving would reconnect collab and remount the editor (or, if the old slug no longer resolves, report an invalid link
  // and go home). Old slugs aren't kept otherwise: after A is renamed foo -> bar, a new note B may get foo, and a PUSH (link, sidebar) to
  // /n/<me>/foo must re-resolve to B, not stay on A.
  // Real navigationType comes from AppRoutes: `useNavigationType()` in the main tree is always POP.
  const localNavigationType = useNavigationType();
  const navigationType = useRealNavigationType() ?? localNavigationType;
  const needsResolve =
    resolvedFor === null ||
    (resolvedFor.key !== paramsKey &&
      residentKey !== paramsKey &&
      !(navigationType === NavigationType.Pop && resolvedFor.knownKeys.includes(paramsKey)));
  // Follow `resolvedFor.key` to a canonical params and record it: otherwise the render after a title change (data first, URL later) matches neither the old key nor the new canonical and looks like a real navigation.
  useEffect(() => {
    if (needsResolve || !resolvedFor || resolvedFor.key === paramsKey) return;
    setResolvedFor({
      key: paramsKey,
      id: resolvedFor.id,
      knownKeys: resolvedFor.knownKeys.includes(paramsKey) ? resolvedFor.knownKeys : [...resolvedFor.knownKeys, paramsKey],
    });
  }, [needsResolve, paramsKey, resolvedFor]);

  // Only the matching resolve query is enabled; its key includes its params, so data always belongs to the current URL, provided useNote/useNoteByPath/useNoteByGroupPath never use placeholderData/keepPreviousData.
  // The two disabled queries never send a request.
  // 404 `in_trash` isn't retried: the result won't change and the default backoff (1+2+4 s) would delay the trash card by about 7 s. Other errors use the QueryClient defaults (global settings untouched).
  const resolveRetry = useMemo(() => {
    const base = queryClient.getDefaultOptions().queries?.retry ?? 3;
    return (failureCount: number, error: Error) => {
      if (error instanceof ApiFail && error.code === "in_trash") return false;
      if (typeof base === "function") return base(failureCount, error);
      return typeof base === "number" ? failureCount < base : base;
    };
  }, [queryClient]);
  const resolveByRef = useNote(params.ref ?? "", { enabled: needsResolve && form === "ref", retry: resolveRetry });
  const resolveByPath = useNoteByPath(params.handle ?? "", params.slug ?? "", {
    enabled: needsResolve && form === "user",
    retry: resolveRetry,
  });
  const resolveByGroupPath = useNoteByGroupPath(params.groupId ?? "", params.slug ?? "", {
    enabled: needsResolve && form === "group",
    retry: resolveRetry,
  });
  const resolveQuery = form === "group" ? resolveByGroupPath : form === "user" ? resolveByPath : resolveByRef;
  useEffect(() => {
    if (!needsResolve || !resolveQuery.data) return;
    // Seed the resident layer (`GET /api/notes/:ref` and `GET /api/notes/:id` share toNoteDto; server tests pin the shape). Not just to save a
    // blocking wait: link-sync's mount effect reads canEditRef only on the frame `[noteId, doc, provider]` changes, and without the seed `note`
    // is still undefined there, canEdit is false, and link-sync never starts. A background refetch still fires once; acceptable.
    // Known: reopening a note from another note via a dead old slug within the gc window (default 5 minutes) hits the stale resolve cache,
    // seeds and switches to that note (the background refetch then fixes the content), so the dead link doesn't reach linkInvalid within the
    // window. Accepted cache semantics, not a bug.
    // If the resolve cache points at the resident note but is older and refetching, wait: after A was renamed and B took the old slug, a PUSH to that slug would otherwise stay on A. The refetch decides (B: switch; A: seed; 404: linkInvalid). If the refetch fails or offline, react-query keeps the old data and isFetching drops to false, so seed anyway (possibly staying on A); the guarded cache write below keeps it from reverting the resident layer to the pre-rename DTO.
    if (
      resolveQuery.isFetching &&
      resolveQuery.data.id === resolvedFor?.id &&
      resolveQuery.dataUpdatedAt < noteQuery.dataUpdatedAt
    ) {
      return;
    }
    const id = resolveQuery.data.id;
    // Don't write when the resident layer has newer data (e.g. a renamed DTO): a stale resolve cache (kept by react-query after a failed
    // refetch, offline, or a 404) would overwrite it and the convergence effect would navigate back to the old URL.
    const residentUpdatedAt = queryClient.getQueryState(["note", id])?.dataUpdatedAt ?? 0;
    if (residentUpdatedAt <= resolveQuery.dataUpdatedAt) {
      queryClient.setQueryData(["note", id], resolveQuery.data);
    }
    // Accumulate when resolving to the same note; reset for another note.
    setResolvedFor((previous) => ({
      key: paramsKey,
      id,
      knownKeys:
        previous?.id === id
          ? previous.knownKeys.includes(paramsKey)
            ? previous.knownKeys
            : [...previous.knownKeys, paramsKey]
          : [paramsKey],
    }));
  }, [
    needsResolve,
    noteQuery.dataUpdatedAt,
    paramsKey,
    queryClient,
    resolveQuery.data,
    resolveQuery.dataUpdatedAt,
    resolveQuery.isFetching,
    resolvedFor?.id,
  ]);

  // Resident layer. During a transition (needsResolve) it still subscribes to the old id only to keep the cache fed; `note`/`noteId` are
  // undefined, which tears down collab, and the render gate hides the old content.
  const note = needsResolve ? undefined : noteQuery.data;
  const noteId = needsResolve ? undefined : resolvedFor?.id;

  // Final correction of the sidebar highlight (#122; NoteList sets it optimistically, reasons in the lib/active-note.tsx header). A direct
  // URL or bookmark highlights only after resolve: the late frame is an accepted trade-off.
  // Cleanup is conditional (only if current is this page): on a page change the new page's set may run first.
  const { setActiveNoteId, clearActiveNoteId } = useActiveNote();
  useEffect(() => {
    if (!noteId) return;
    setActiveNoteId(noteId);
    return () => clearActiveNoteId(noteId);
  }, [noteId, setActiveNoteId, clearActiveNoteId]);

  // Sidebar menu on another note navigates here with `{openEdits:true}`: NoteView opens the dialog on the first commit (the dialog waits for the note) and the state is replaced, or reload/back would reopen it (history.state.usr is read back). This is always during needsResolve, before the convergence effect writes the URL, so replacing with the router pathname is safe.
  const location = useLocation();
  // Presentation mode (#229) reads this page's own useLocation() (main tree, same source as the convergence effect).
  const presenting = isPresentingSearch(location.search);
  const openEditsRequested = (location.state as Partial<OpenEditsState> | null)?.openEdits === true;
  const consumeOpenEdits = useCallback(() => {
    void navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: null },
    );
  }, [location.pathname, location.search, location.hash, navigate]);
  const openReferencesRequested = (location.state as Partial<OpenReferencesState> | null)?.openReferences === true;
  // Only this key is dropped: the convergence effect may already have put its own marker in the same state.
  const consumeOpenReferences = useCallback(() => {
    const { openReferences: _requested, ...rest } = location.state as Record<string, unknown>;
    void navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: Object.keys(rest).length === 0 ? null : rest },
    );
  }, [location.state, location.pathname, location.search, location.hash, navigate]);
  // A link from a conversation names it: open it beside this note once, then drop the key so Back/Forward or a reload doesn't reopen it.
  const openChatRequested = readOpenChat(location.state);
  const consumeOpenChat = useCallback(() => {
    const { openChat: _requested, ...rest } = location.state as Record<string, unknown>;
    void navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: Object.keys(rest).length === 0 ? null : rest },
    );
  }, [location.state, location.pathname, location.search, location.hash, navigate]);
  // `?comment=<id>` (a notification's link) opens the thread at that comment; the parameter is then dropped so a reload doesn't reopen it.
  const commentParam = new URLSearchParams(location.search).get(COMMENT_PARAM);
  const consumeComment = useCallback(() => {
    const search = new URLSearchParams(location.search);
    search.delete(COMMENT_PARAM);
    const rest = search.toString();
    void navigate(
      { pathname: location.pathname, search: rest === "" ? "" : `?${rest}`, hash: location.hash },
      { replace: true, state: location.state },
    );
  }, [location.pathname, location.search, location.hash, location.state, navigate]);

  // The only URL writer. A stale `note` can't write during a re-resolve because `needsResolve` gates it to undefined; `note.id === resolvedFor.id` is just a backstop (unreachable today).
  // Uses router `navigate({ replace })` so the router location matches the address bar (`history.replaceState` left the settings modal's backgroundLocation on the old URL); compares against the router location (the background one while a modal is open), not window.location.
  // Normal: replace with the canonical path, keeping state plus a `canonicalizedFrom` marker (so AppShell doesn't treat it as a page change and close drawers).
  // Settings modal open (entry state has backgroundLocation): do nothing. Writing a note URL would close the modal, and rewriting backgroundLocation would make Back inside the modal mismatch resolvedFor.key and re-resolve. resolvedFor.key stays the old URL, so closing the modal doesn't re-resolve and then converges normally.
  // Search and hash are preserved (#229); only pathname is replaced and compared. Only writes when it differs, so history isn't touched every render.
  const realLocation = useRealLocation();
  const readHistoryKey = useHistoryLocationKey();
  // Last written (location.key, canonical): never write the same pair twice, or a navigate that doesn't take effect (blocked, router lagging) would loop.
  const lastWriteRef = useRef<string | null>(null);
  useEffect(() => {
    if (!note || note.id !== resolvedFor?.id) return;
    const canonical = canonicalNotePath(note);
    // Decode before comparing: canonicalNotePath returns unencoded text but real pathnames are percent-encoded for non-ASCII slugs, so "same, skip" would never match (a wasted replace per note change, no loop). try/catch: decodeURIComponent throws on malformed % sequences; browser pathnames never are, it only keeps the defensive comparison from throwing.
    let currentPath = location.pathname;
    try {
      currentPath = decodeURIComponent(currentPath);
    } catch {
      // compare the raw path; worst case is one extra replace
    }
    if (currentPath === canonical) return;
    if ((realLocation?.state as { backgroundLocation?: unknown } | null | undefined)?.backgroundLocation) return;
    // Skip while a navigation is in flight (history already moved, router location lagging; see useHistoryLocationKey): replacing now would clobber the new entry. The effect reruns once location changes.
    const historyKey = readHistoryKey();
    if (historyKey !== undefined && historyKey !== (realLocation ?? location).key) return;
    const write = `${location.key}\n${canonical}`;
    if (lastWriteRef.current === write) return;
    lastWriteRef.current = write;
    // Search and hash are URL state (`?present` for presentation, `#/<slide id>` for the current slide): when opening `/notes/:ref` directly or
    // renaming while presenting, only the pathname changes.
    void navigate(
      { pathname: canonical, search: location.search, hash: location.hash },
      { replace: true, state: withCanonicalizedFrom(location.state, location.pathname) },
    );
  }, [location, navigate, note, readHistoryKey, realLocation, resolvedFor]);

  // Gap when history has moved to another URL but this page isn't swapped yet: title input text would be saved to the old note. Same-note navigation doesn't count: own slug convergence (REPLACE with the marker equal to the current pathname; old entries reached by Back/Forward
  // don't count) or a search/hash-only change.
  const readHistoryLocation = useHistoryLocation();
  const isNavigatingAway = useCallback((): boolean => {
    const pending = readHistoryLocation();
    const rendered = realLocation ?? location;
    if (pending === undefined || pending.key === rendered.key) return false;
    if (pending.action === NavigationType.Replace && canonicalizedFrom(pending.state) === rendered.pathname) return false;
    return pending.pathname !== rendered.pathname;
  }, [location, readHistoryLocation, realLocation]);

  // One gate for two independent exit paths that can both hold (collab terminal and API 404 arrive back to back on delete), else a duplicate toast and double navigation. Needed, not just a safeguard: the component renders again after navigate.
  const leavingRef = useRef(false);
  // After restoring from the trash card (card unmounts, focus falls to body), focus the title input when the header mounts: same DOM position as the card, and screen readers announce the result (no success toast). Not the editor, to avoid typing into the body.
  // The flag holds the restored note's id and is consumed on each header mount: if the restore never landed, another note's header just clears it without taking focus.
  const focusTitleAfterRestoreRef = useRef<string | null>(null);

  // The sidebar shell is inert while presenting.
  useAppShellInert(presenting);

  // Three 404 exits with distinct copy (#122). Resolve-layer 404 = invalid link (slug renamed or never existed) -> `note.linkInvalid`. Reset
  // active before leaving: this page never set it and the unmount cleanup matches by id, so NoteList's optimistic set can only be cleared here.
  // Resolve-layer `in_trash` (with `noteId`; only people with trash rights get it) = card, no navigation or toast; without `noteId` it can't be restored, so treat it as an invalid link.
  // Resident-layer 404 = real deletion, handled by NoteView (`noteGone`).
  const inTrashId =
    needsResolve &&
    resolveQuery.isError &&
    resolveQuery.error instanceof ApiFail &&
    resolveQuery.error.status === 404 &&
    resolveQuery.error.code === "in_trash"
      ? (resolveQuery.error.noteId ?? null)
      : null;
  // A restore POST landing after switching notes belongs to a card no longer on screen.
  const shownInTrashIdRef = useRef<string | null>(null);
  useEffect(() => {
    shownInTrashIdRef.current = inTrashId;
  }, [inTrashId]);
  useEffect(() => {
    if (!inTrashId) return;
    setActiveNoteId(inTrashId);
    return () => clearActiveNoteId(inTrashId);
  }, [inTrashId, setActiveNoteId, clearActiveNoteId]);
  const linkInvalid =
    needsResolve &&
    resolveQuery.isError &&
    resolveQuery.error instanceof ApiFail &&
    resolveQuery.error.status === 404 &&
    inTrashId === null;
  useEffect(() => {
    if (!linkInvalid || leavingRef.current) return;
    leavingRef.current = true;
    exitOwnedFullscreen(); // exit the fullscreen we own before navigating (#229)
    setActiveNoteId(null);
    toast({ title: t("note.linkInvalid"), variant: "destructive" });
    leaveNote(undefined);
  }, [linkInvalid, leaveNote, setActiveNoteId, t]);

  // Fallback (#229): if the whole page unmounts and the URL no longer has present, exit the fullscreen we own.
  useEffect(() => () => exitFullscreenIfLeftPresentation(), []);

  let routeBody;
  if (needsResolve && inTrashId !== null) {
    // The in_trash preview renders inside AppShell children (its "go to trash" and sidebar button need shell contexts). After a restore, refetch the resolve layer: success seeds as usual; if permanently deleted it falls to the invalid-link exit.
    routeBody = (
      <InTrashCard
        noteId={inTrashId}
        onRestored={() => {
          // Card no longer on screen: set no focus flag and don't refetch (the resolve layer in this closure isn't the current note).
          if (shownInTrashIdRef.current !== inTrashId) return;
          focusTitleAfterRestoreRef.current = inTrashId;
          void resolveQuery.refetch();
        }}
        onPurged={() => {
          if (shownInTrashIdRef.current !== inTrashId) return;
          leaveNote(undefined);
        }}
        onNotFound={() => {
          if (shownInTrashIdRef.current !== inTrashId) return;
          void resolveQuery.refetch();
        }}
      />
    );
  }
  const resolveError: unknown = needsResolve && resolveQuery.isError && !linkInvalid ? resolveQuery.error : null;
  const requests: NoteViewRequests = {
    openEdits: openEditsRequested,
    openReferences: openReferencesRequested,
    openChat: openChatRequested,
    comment: commentParam,
    consumeOpenEdits,
    consumeOpenReferences,
    consumeOpenChat,
    consumeComment,
  };

  return (
    <NoteView
      side="first"
      noteId={noteId}
      routeBody={routeBody}
      resolveError={resolveError}
      paramsKey={paramsKey}
      resolveRef={params.ref}
      presenting={presenting}
      isNavigatingAway={isNavigatingAway}
      requests={requests}
      leavingRef={leavingRef}
      focusTitleAfterRestoreRef={focusTitleAfterRestoreRef}
    />
  );
}
