import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useBlockNoteEditor } from "@blocknote/react";
import type { EditActionResult, EditSuggestionDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { toast } from "@/components/ui/toast";
import "@/i18n/note-page-strings";
import { useChatHolder } from "@/lib/chat-holder";
import { useIsPhone } from "@/lib/layout-tiers";
import { visibleHeightOf } from "@/lib/page-scroll";
import { editKeys, isUnreachable, rereadEdits, streamRegenerate, useEditAction, type EditAction } from "./edits-api";
import { nextCurrent, useIntactPlaces, useStableSuggestions } from "./suggestion-places";
import { SuggestionBar } from "./SuggestionBar";
import { SuggestionPlace } from "./SuggestionPlace";

export interface EditSuggestionsLayerProps {
  noteId: string;
  suggestions: readonly EditSuggestionDto[];
  /** Under the note's title row; null while the live note is hidden. */
  barSlot: HTMLElement | null;
  scrollRoot: HTMLElement | null;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/** The person's undecided suggestions, drawn in the note as decorations: the shared document is never written. */
export function EditSuggestionsLayer({ noteId, suggestions: listed, barSlot, scrollRoot }: EditSuggestionsLayerProps) {
  const { t } = useTranslation();
  const editor = useBlockNoteEditor();
  const queryClient = useQueryClient();
  const userId = useChatHolder().userId ?? "";
  const phone = useIsPhone();
  /** Being applied from here, without an outcome so far. */
  const [awaited, setAwaited] = useState<ReadonlySet<string>>(new Set());
  const suggestions = useStableSuggestions(listed, awaited);
  const intact = useIntactPlaces(
    editor,
    suggestions,
    useCallback(() => void queryClient.invalidateQueries({ queryKey: editKeys.list(noteId, userId) }), [queryClient, noteId, userId]),
    awaited,
  );

  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [ready, setReady] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => suggestions.filter((s) => intact.has(s.id) || drafts.has(s.id)).map((s) => s.id), [suggestions, intact, drafts]);

  const [tracked, setTracked] = useState<{ order: string[]; current: string | null }>({ order: [], current: null });
  const current = nextCurrent(tracked.order, tracked.current, shown);
  if (current !== tracked.current || !sameList(tracked.order, shown)) setTracked({ order: shown, current });
  const currentRef = useRef(current);
  currentRef.current = current;
  const makeCurrent = useCallback((id: string) => setTracked((prev) => ({ ...prev, current: id })), []);

  const hosts = useRef(new Map<string, HTMLElement>());
  const onHost = useCallback((id: string, host: HTMLElement | null) => {
    if (host === null) hosts.current.delete(id);
    else hosts.current.set(id, host);
  }, []);
  const onReady = useCallback((id: string, value: boolean) => {
    setReady((prev) => {
      if (prev.has(id) === value) return prev;
      const next = new Set(prev);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const errorText = useCallback(
    (err: unknown, action: "apply" | "drop" | "regenerate") => {
      if (isUnreachable(err)) return t(`editSuggestions.unreachable.${action}`);
      const code = err instanceof ApiFail ? err.code : "";
      if (code === "changed" || code === "gone") return t("ai.box.stale");
      return t(`errors.${code}`, { defaultValue: t("errors.fallback") });
    },
    [t],
  );

  /** Puts the focus back where the person was working when the button they pressed is gone. */
  const restoreFocus = useCallback(() => {
    requestAnimationFrame(() => {
      if (document.activeElement !== null && document.activeElement !== document.body) return;
      const host = hosts.current.get(currentRef.current ?? "");
      if (host !== undefined) host.focus({ preventScroll: true });
      // On a phone the focus would open the keyboard.
      else if (!phone && editor.prosemirrorView !== undefined) editor.focus();
    });
  }, [editor, phone]);

  const { mutateAsync } = useEditAction();
  const act = useCallback(
    async (action: Exclude<EditAction, "revert">, ids: string[]) => {
      setBusy((prev) => new Set([...prev, ...ids]));
      if (action === "apply") setAwaited((prev) => new Set([...prev, ...ids]));
      const settle = (done: string[]) => setAwaited((prev) => new Set([...prev].filter((id) => !done.includes(id))));
      const focused = document.activeElement;
      const hadFocus = barSlot?.contains(focused) === true || ids.some((id) => hosts.current.get(id)?.contains(focused));
      let results: EditActionResult[] = [];
      try {
        results = await mutateAsync({ action, ids, onReread: settle });
      } catch (err) {
        toast({ title: errorText(err, action), variant: "destructive" });
      }
      // A place that is gone or decided elsewhere has nothing left to drop.
      const failed = results.filter((r) => !r.ok && (action === "apply" || (r.code !== "not_found" && r.code !== "already_decided"))).length;
      if (failed > 0) toast({ title: action === "apply" ? t("editSuggestions.partial", { count: failed }) : t("errors.fallback"), variant: "destructive" });
      settle(ids);
      setBusy((prev) => new Set([...prev].filter((id) => !ids.includes(id))));
      if (hadFocus) restoreFocus();
    },
    [barSlot, mutateAsync, errorText, restoreFocus, t],
  );

  const running = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const all = running.current;
    return () => {
      for (const controller of all.values()) controller.abort();
      all.clear();
    };
  }, []);
  const removeDraft = useCallback((id: string) => {
    setDrafts((prev) => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }, []);
  const stop = useCallback(
    (id: string) => {
      running.current.get(id)?.abort();
      running.current.delete(id);
      removeDraft(id);
    },
    [removeDraft],
  );
  const regenerate = useCallback(
    async (id: string) => {
      if (running.current.has(id)) return;
      const controller = new AbortController();
      running.current.set(id, controller);
      makeCurrent(id);
      setDrafts((prev) => new Map(prev).set(id, ""));
      const onDelta = (text: string) => {
        if (!controller.signal.aborted) setDrafts((prev) => new Map(prev).set(id, (prev.get(id) ?? "") + text));
      };
      try {
        const made = await streamRegenerate(id, { onDelta }, controller.signal);
        // If the reread fails, the earlier text must not stay on screen: applying would write this one.
        queryClient.setQueryData<EditSuggestionDto[]>(editKeys.list(noteId, userId), (list) => list?.map((s) => (s.id === id ? made : s)));
      } catch (err) {
        if (!controller.signal.aborted) toast({ title: errorText(err, "regenerate"), variant: "destructive" });
      }
      await rereadEdits(queryClient, userId);
      // Stopped, and possibly started once more, while this one was finishing.
      if (running.current.get(id) !== controller) return;
      running.current.delete(id);
      removeDraft(id);
    },
    [makeCurrent, errorText, queryClient, noteId, userId, removeDraft],
  );

  const apply = useCallback((id: string) => (makeCurrent(id), void act("apply", [id])), [act, makeCurrent]);
  const drop = useCallback((id: string) => (makeCurrent(id), void act("drop", [id])), [act, makeCurrent]);
  const onRegenerate = useCallback((id: string) => void regenerate(id), [regenerate]);

  const step = (by: 1 | -1) => {
    const index = shown.indexOf(current ?? "");
    const id = shown[(index + by + shown.length) % shown.length];
    if (id === undefined) return;
    makeCurrent(id);
    const host = hosts.current.get(id);
    if (host === undefined) return;
    const tall = scrollRoot !== null && host.getBoundingClientRect().height > visibleHeightOf(scrollRoot);
    host.scrollIntoView({ block: tall ? "start" : "center" });
  };

  const decidable = shown.filter((id) => !drafts.has(id));
  const anyBusy = busy.size > 0;
  return (
    <>
      {suggestions
        .filter((s) => !s.stale || drafts.has(s.id))
        .map((s) => (
          <SuggestionPlace
            key={s.id}
            noteId={noteId}
            suggestion={s}
            shown={intact.has(s.id)}
            position={shown.indexOf(s.id) + 1}
            total={shown.length}
            highlighted={shown.length > 1 && s.id === current}
            busy={busy.has(s.id)}
            draft={drafts.get(s.id)}
            onApply={apply}
            onDrop={drop}
            onRegenerate={onRegenerate}
            onStop={stop}
            onHost={onHost}
            onReady={onReady}
          />
        ))}
      {barSlot !== null &&
        shown.length > 1 &&
        createPortal(
          <SuggestionBar
            position={shown.indexOf(current ?? "") + 1}
            total={shown.length}
            onStep={step}
            onApplyAll={() => void act("apply", decidable)}
            onDropAll={() => {
              for (const id of drafts.keys()) stop(id);
              void act("drop", shown);
            }}
            applyDisabled={anyBusy || decidable.length === 0 || !decidable.every((id) => ready.has(id))}
            dropDisabled={anyBusy}
          />,
          barSlot,
        )}
    </>
  );
}
