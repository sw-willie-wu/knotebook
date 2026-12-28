import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ChatPanelContextValue } from "@/lib/chat-panel-context";
import type { CommentsContextValue } from "@/lib/comments-context";
import type { SplitSide } from "@/lib/note-page-controls";
import type { ReferencesContextValue } from "@/lib/references-context";
import { useSplitPanelHost, type CarriedCommentDraft, type NotePanels, type OpenNotePanel, type SplitPanelHost } from "@/lib/split-panel-host";
import type { VersionsContextValue } from "@/lib/versions-context";

interface HandedPanel {
  side: SplitSide;
  noteId: string;
  /** The note that view showed when the panel was handed: it still shows it until its note changes. */
  from: string | null | undefined;
  panel: OpenNotePanel;
  commentDraft: CarriedCommentDraft | null;
}

// Outside the compare view's state: closing the first note ends the compare view before the second note reaches the first view.
let handed: HandedPanel | null = null;

const otherSide = (side: SplitSide): SplitSide => (side === "first" ? "second" : "first");

/** On a swap the open panel goes with its note to the other view. The ownership moves at once, so the layout keeps counting the panel. */
export function swapPanel(host: SplitPanelHost): void {
  const owner = host.panelOwner;
  if (owner === null) return;
  const from = host.panelsOf(owner);
  const panel = from?.current() ?? null;
  if (from === undefined || from.noteId === null || panel === null) return;
  const to = otherSide(owner);
  const commentDraft = panel.kind === "comments" ? from.takeCommentDraft() : null;
  from.closeAll();
  host.claimPanel(to);
  handed = { side: to, noteId: from.noteId, from: host.panelsOf(to)?.noteId, panel, commentDraft };
}

/** The first note closes, or is gone, and the second note takes its place: the first note's panel closes, the second's reopens there. */
export function leaveFirstPanel(host: SplitPanelHost | null): void {
  if (host === null) return;
  if (host.panelOwner === "first") {
    host.panelsOf("first")?.closeAll();
    return;
  }
  if (host.panelOwner !== "second") return;
  const second = host.panelsOf("second");
  const panel = second?.current() ?? null;
  if (second === undefined || second.noteId === null || panel === null) return;
  handed = {
    side: "first",
    noteId: second.noteId,
    from: host.panelsOf("first")?.noteId,
    panel,
    commentDraft: panel.kind === "comments" ? second.takeCommentDraft() : null,
  };
}

interface ViewPanels {
  versions: VersionsContextValue;
  comments: CommentsContextValue;
  references: ReferencesContextValue;
  chat: ChatPanelContextValue;
}

function openPanelOf({ versions, comments, references, chat }: ViewPanels): OpenNotePanel | null {
  if (versions.panelOpen) return { kind: "versions", conversationId: null };
  if (comments.panelOpen) return { kind: "comments", conversationId: null };
  if (references.panelOpen) return { kind: "references", conversationId: null };
  if (chat.panelOpen) return { kind: "chat", conversationId: chat.conversationId };
  return null;
}

/**
 * A note view's part in the one panel of the compare view: the panel open beside a note belongs to that note's view, and one handed
 * over by a swap or by closing the first note opens here once this view shows that note. The opener claims the panel itself, in the
 * controllers' `onOpen`, which closes the other view's.
 */
export function useSplitViewPanels({
  side,
  noteId,
  loaded,
  connectionCurrent,
  rightsKnown,
  panels: current,
}: {
  side: SplitSide;
  noteId: string | undefined;
  /** This view's note has loaded: before that its controllers report every panel closed, and nothing may be released. */
  loaded: boolean;
  /** The connection state is this note's: on the commit that changes the note it is still the previous note's. */
  connectionCurrent: boolean;
  /** The connection has settled the note's role: a panel still unavailable then stays so. */
  rightsKnown: boolean;
  panels: ViewPanels;
}): void {
  const host = useSplitPanelHost();
  const latest = useRef(current);
  latest.current = current;
  const anyOpen = openPanelOf(current) !== null;

  const panels = useMemo<NotePanels>(
    () => ({
      noteId: noteId ?? null,
      current: () => openPanelOf(latest.current),
      closeAll: () => {
        const { versions, comments, references, chat } = latest.current;
        versions.close();
        comments.close();
        references.close();
        chat.close();
      },
      takeCommentDraft: () => {
        if (noteId === undefined) return null;
        const { comments } = latest.current;
        const draft = comments.readDraft();
        const anchor = comments.draftAnchor;
        if (draft.text === "" && draft.replyTo === null && anchor === null) return null;
        comments.takeDraft(noteId);
        return { draft, anchor };
      },
    }),
    [noteId],
  );
  const register = host?.registerPanels;
  useLayoutEffect(() => register?.(side, panels), [register, side, panels]);
  useEffect(
    () => () => {
      if (handed?.side === side) handed = null;
    },
    [side],
  );

  const owner = host?.panelOwner ?? null;
  const adopt = host?.adoptPanel;
  const release = host?.releasePanel;
  const wasOpenRef = useRef(false);
  const { versions, comments, references, chat } = current;
  useLayoutEffect(() => {
    if (noteId === undefined || !loaded) return;
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = anyOpen;
    let handedDropped = false;
    if (handed !== null && handed.side === side) {
      if (handed.noteId === noteId) {
        // `enabled` and `rightsKnown` come from that state: a deleted or unreadable previous note would drop the panel, its role open or refuse it.
        if (!connectionCurrent) return;
        const { panel, commentDraft } = handed;
        const target = latest.current[panel.kind];
        // Waits for the note's rights: `open` does nothing while its panel is unavailable.
        if (!(panel.kind === "chat" ? latest.current.chat.canStay : target.enabled)) { if (!rightsKnown) return; handed = null; if (owner === side) release?.(side); return; }
        handed = null;
        if (panel.kind === "chat") latest.current.chat.open(panel.conversationId ?? undefined);
        else if (panel.kind === "comments" && commentDraft !== null) {
          const { comments } = latest.current;
          comments.saveDraft(commentDraft.draft);
          comments.open(commentDraft.anchor === null ? undefined : { draftAnchor: commentDraft.anchor });
          // The passage came with the note, not from a pick: the composer must not take the focus.
          comments.takeAnchorFocus();
        } else target.open();
        return;
      }
      if (handed.from !== noteId) {
        handed = null;
        handedDropped = true;
      }
    }
    if (adopt === undefined || release === undefined) return;
    if (anyOpen) {
      if (owner === null) adopt(side);
    } else if (owner === side && (wasOpen || handedDropped)) {
      release(side);
    }
  }, [noteId, loaded, connectionCurrent, rightsKnown, anyOpen, owner, adopt, release, side, versions.enabled, comments.enabled, references.enabled, chat.canStay]);
}
