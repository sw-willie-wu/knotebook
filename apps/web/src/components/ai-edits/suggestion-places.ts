import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import type { EditSuggestionDto } from "@knotebook/shared";
import { captureAnchor } from "@/ai/anchor";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = BlockNoteEditor<any, any, any>;

export const REREAD_DELAY_MS = 500;

function topLevelIds(editor: AnyEditor): string[] {
  const ids: string[] = [];
  editor.prosemirrorState.doc.firstChild?.forEach((node) => void ids.push(node.attrs.id as string));
  return ids;
}

function isOnlyAnEmptyParagraph(editor: AnyEditor, ids: readonly string[]): boolean {
  const block = ids.length === 1 ? editor.getBlock(ids[0]!) : undefined;
  return block !== undefined && block.type === "paragraph" && Array.isArray(block.content) && block.content.length === 0 && block.children.length === 0;
}

/** Null when the note doesn't have the place: the same conditions under which the server refuses to apply it. */
function placeSnapshot(editor: AnyEditor, ids: readonly string[], s: EditSuggestionDto): string | null {
  if (s.kind === "insert") {
    if (s.prevId === null && s.nextId === null) return ids.length === 0 || isOnlyAnEmptyParagraph(editor, ids) ? "" : null;
    const prev = s.prevId === null ? -1 : ids.indexOf(s.prevId);
    if (s.prevId !== null && prev < 0) return null;
    return (ids[prev + 1] ?? null) === s.nextId ? "" : null;
  }
  const from = ids.indexOf(s.baseIds[0] ?? "");
  if (from < 0 || s.baseIds.some((id, i) => ids[from + i] !== id)) return null;
  return captureAnchor(editor, "", s.baseIds).snapshots.join("\n");
}

/** Where the place's preview goes. Empty when the note has no block to put it next to. */
export function overlayTarget(editor: AnyEditor, s: EditSuggestionDto): { blockIds: string[]; fade: boolean; before: boolean } {
  if (s.kind !== "insert") return { blockIds: s.baseIds, fade: true, before: false };
  if (s.prevId !== null) return { blockIds: [s.prevId], fade: false, before: false };
  if (s.nextId !== null) return { blockIds: [s.nextId], fade: false, before: true };
  return { blockIds: topLevelIds(editor).slice(0, 1), fade: false, before: false };
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Keeps an entry's object while its content is the same. The query's structural sharing compares by position, so deciding one
 * place would otherwise replace every later object and rebuild its preview.
 * One in `awaited` stays, where it was, though the list leaves it out: the server doesn't list what it is writing.
 */
export function useStableSuggestions(suggestions: readonly EditSuggestionDto[], awaited = NONE): EditSuggestionDto[] {
  const known = useRef(new Map<string, { key: string; suggestion: EditSuggestionDto }>());
  return useMemo(() => {
    const next = new Map<string, { key: string; suggestion: EditSuggestionDto }>();
    const all = [...suggestions];
    let at = 0;
    for (const { suggestion } of known.current.values()) {
      const index = all.findIndex((s) => s.id === suggestion.id);
      if (index >= 0) at = index + 1;
      else if (awaited.has(suggestion.id)) all.splice(at++, 0, suggestion);
    }
    for (const suggestion of all) {
      const key = JSON.stringify(suggestion);
      const old = known.current.get(suggestion.id);
      next.set(suggestion.id, old?.key === key ? old : { key, suggestion });
    }
    known.current = next;
    return Array.from(next.values(), (entry) => entry.suggestion);
  }, [suggestions, awaited]);
}

/**
 * Ids of the suggestions whose place in the note is still as it was when they were first read. One that no longer is asks for
 * the list again, which says whether it can still be applied; undoing the change brings it back, after another reading if the list already called it stale.
 * One in `awaited` asks for nothing: a write to it changes it too, and the list is read again with its outcome.
 */
export function useIntactPlaces(editor: AnyEditor, suggestions: readonly EditSuggestionDto[], reread: () => void, awaited = NONE): ReadonlySet<string> {
  const captured = useRef(new Map<string, { suggestion: EditSuggestionDto; snapshot: string }>());
  const [intact, setIntact] = useState(NONE);
  const rereadRef = useRef(reread);
  rereadRef.current = reread;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const listed = new Set(suggestions.map((s) => s.id));
    for (const id of captured.current.keys()) if (!listed.has(id)) captured.current.delete(id);
    const check = () => {
      const now = new Set<string>();
      let outdated = false;
      const ids = topLevelIds(editor);
      for (const s of suggestions) {
        const snapshot = placeSnapshot(editor, ids, s);
        const old = captured.current.get(s.id);
        if (s.stale) {
          // Only the server can say that it fits again.
          outdated ||= snapshot !== null && old?.snapshot === snapshot;
          continue;
        }
        if (snapshot === null) {
          outdated ||= !awaited.has(s.id);
          continue;
        }
        if (old?.suggestion !== s) captured.current.set(s.id, { suggestion: s, snapshot });
        else if (old.snapshot !== snapshot) {
          outdated ||= !awaited.has(s.id);
          continue;
        }
        now.add(s.id);
      }
      setIntact((prev) => (prev.size === now.size && [...now].every((id) => prev.has(id)) ? prev : now));
      clearTimeout(timer.current);
      if (outdated) timer.current = setTimeout(() => rereadRef.current(), REREAD_DELAY_MS);
    };
    check();
    return editor.onChange(check);
  }, [editor, suggestions, awaited]);
  return intact;
}

/** The place to be on now: the same one while it is there, else the one that followed it. */
export function nextCurrent(before: readonly string[], current: string | null, now: readonly string[]): string | null {
  if (current !== null && now.includes(current)) return current;
  const from = current === null ? -1 : before.indexOf(current);
  return before.slice(from + 1).find((id) => now.includes(id)) ?? now[from < 0 ? 0 : now.length - 1] ?? null;
}
