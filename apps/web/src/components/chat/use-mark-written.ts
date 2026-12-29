import { useContext, useEffect } from "react";
import { BLOCK_ANCHOR_RE, type ChatNoteEditsDto } from "@knotebook/shared";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { ANCHOR_WAIT_MS, flashElement } from "@/hooks/useBlockAnchor";
import { sameNoteId } from "@/lib/note-id";

/** By the list the answer ended with: a card that mounts again, or much later, must not mark it anew. */
const marked = new WeakMap<ChatNoteEditsDto[], { at: number; done: Set<string> }>();

/** Briefly marks, in the note open beside the answer, the places an answer that just ended wrote. */
export function useMarkWritten(fresh: ChatNoteEditsDto[] | undefined): void {
  const { currentNoteId } = useContext(BlockAnchorContext);
  useEffect(() => {
    if (fresh === undefined) return;
    let seen = marked.get(fresh);
    if (seen === undefined) marked.set(fresh, (seen = { at: Date.now(), done: new Set() }));
    if (currentNoteId === null || Date.now() - seen.at > ANCHOR_WAIT_MS) return;
    const { done } = seen;
    const wanted = fresh
      .filter((group) => group.note !== undefined && sameNoteId(group.note.id, currentNoteId))
      .flatMap((group) => group.places)
      .flatMap((place) => (place.state === "applied" && place.blockId !== null && BLOCK_ANCHOR_RE.test(place.blockId) ? [place.blockId] : []));
    const mark = (): boolean => {
      for (const id of wanted) {
        if (done.has(id)) continue;
        const el = document.querySelector<HTMLElement>(`.bn-block-outer[data-id="${id}"]`);
        if (el === null) continue;
        done.add(id);
        // The overlay removes itself, so nothing here has to outlive the card.
        flashElement(document.body, el, id);
      }
      return wanted.every((id) => done.has(id));
    };
    if (mark()) return;
    // The written blocks arrive through the collaboration connection, which can be after the answer's end.
    const observer = new MutationObserver(() => {
      if (mark()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = setTimeout(() => observer.disconnect(), ANCHOR_WAIT_MS);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [fresh, currentNoteId]);
}
