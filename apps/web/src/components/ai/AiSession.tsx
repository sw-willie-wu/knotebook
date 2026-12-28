import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Block, BlockNoteEditor } from "@blocknote/core";
import { ShowSelectionExtension } from "@blocknote/core/extensions";
import { INSTRUCTION_MAX_CODE_POINTS, truncateCodePoints, type AiActionDto, type AiActionKind, type PersonalAiActionDto, type UserDto } from "@knotebook/shared";
import { fetchAiActions, streamAiAction } from "@/api/ai";
import { fetchPersonalAiActions, personalAiActionsKey } from "@/api/personalAiActions";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { ApiFail } from "@/api/client";
import { useNotes } from "@/api/notes";
import { sameNoteId } from "@/lib/note-id";
import { fetchKnowledgeMemberHandles, fetchKnowledgeMemberIds } from "@/api/knowledge-members";
import {
  aiKnowledgeContext,
  aiRequestMemberIds,
  aiResultMemberTokens,
  anchorPlacement,
  applyAiResult,
  expandAnchorForColumns,
  finishAiResult,
  hasNonTextBlock,
  parseAiResult,
  replacesKnowledge,
  revertAiResult,
  type ParsedAiResult,
  type PreparedResult,
} from "@/ai/apply";
import { captureAnchor, verifyAnchor, type AiAnchor } from "@/ai/anchor";
import { estimateBlocksBytes } from "@/lib/note-size-guard";
import { aiMarkdownOf } from "@/ai/note-markdown";
import { layoutNoticeOf, restoreLayout, type LayoutNotice } from "@/ai/layout-restore";
import { buildPreview, isNoChange, stripTextWrapper, type AiPreview } from "@/ai/preview";
import { selectionFocus, selectionInsideAnchor, toolbarWouldShow, trimEdgeBlocks } from "@/ai/selection";
import { KnowledgeFieldsContext, knowledgeStatusOnlyView, type KnowledgeFieldsValue } from "@/components/knowledge/fields-context";
import { toast } from "@/components/ui/toast";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote editor generic triple; repo convention is any
type AnyEditor = BlockNoteEditor<any, any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above, Block's generic triple
type AnyBlock = Block<any, any, any>;

export interface AiTarget {
  anchor: AiAnchor;
  /** Selected substring at `open()`; `""` when whole blocks are selected. */
  focus: string;
}

/** Resent unchanged by `retry()`; `kind`/`applyMode` are copied from the action list at `start()`; completion decides auto-apply from these copies. */
export interface AiRequest {
  actionId: string;
  actionName: string;
  kind: AiActionKind;
  applyMode: "direct" | "preview";
  /** Same serialization as MCP reads (`aiMarkdownOf`), so colors, columns and widths are carried. */
  text: string;
  /** Instruct only. Trimmed, cut to 500 code points. */
  instruction?: string;
  /** Name of the saved action this request was started from; never sent to the server. */
  label?: string;
}

export interface AiApplied {
  insertedAnchor: AiAnchor;
  replacedSnapshot: AnyBlock[];
}

export type AiSessionState =
  | { phase: "idle" }
  | { phase: "input"; target: AiTarget }
  | { phase: "streaming"; target: AiTarget; request: AiRequest; partial: string }
  | {
      phase: "done";
      target: AiTarget;
      request: AiRequest;
      prepared: PreparedResult;
      preview: AiPreview;
      applied: AiApplied | null;
      layoutNotice: LayoutNotice | null;
    }
  | { phase: "error"; target: AiTarget; request: AiRequest; code: string };

/** Use this, not `target`, for positioning, width measurement, auto-close and anchor invalidation: after auto-apply it is the inserted blocks. */
export function activeAnchorOf(state: AiSessionState): AiAnchor | null {
  if (state.phase === "idle") return null;
  if (state.phase === "done" && state.applied) return state.applied.insertedAnchor;
  return state.target.anchor;
}

export interface AiSessionValue {
  actions: AiActionDto[];
  /** The signed-in user's saved instructions; empty unless they loaded and the site has an Instruct action. */
  personalActions: PersonalAiActionDto[];
  state: AiSessionState;
  editable: boolean;
  open(): void;
  /** start/apply/retry return true only when they took effect; RunWithFocus skips its focus move on false. */
  start(actionId: string, instruction?: string, label?: string): boolean;
  apply(previewReady: boolean): boolean;
  revert(): void;
  cancel(): void;
  retry(): boolean;
  close(): void;
}

/** Separate key from BlockNote's own link button, so the two don't affect each other. */
export const SELECTION_AI_HIGHLIGHT_KEY = "selection-ai";

const AiSessionContext = createContext<AiSessionValue | null>(null);

export function useAiSession(): AiSessionValue {
  const value = useContext(AiSessionContext);
  if (!value) throw new Error("useAiSession must be used within an AiSessionProvider");
  return value;
}

const IDLE_STATE: AiSessionState = { phase: "idle" };
const MEMBER_LOOKUP_TIMEOUT_MS = 10_000;
const EMPTY_ACTIONS: AiActionDto[] = [];
const EMPTY_PERSONAL_ACTIONS: PersonalAiActionDto[] = [];

type GuardedApply =
  | { ok: true; insertedAnchor: AiAnchor; replacedSnapshot: AnyBlock[] }
  | { ok: false; reason: "missing" | "changed" | "noteMismatch" };

function aiGrowthBytes(editor: AnyEditor, anchor: AiAnchor, prepared: PreparedResult): number {
  // Missing anchor blocks are skipped: the apply guard rejects that case anyway.
  const replaced = anchor.blockIds.map(id => editor.getBlock(id)).filter((b): b is NonNullable<typeof b> => b !== undefined);
  return estimateBlocksBytes(prepared.blocks) - estimateBlocksBytes(replaced);
}

function runGuardedApply(editor: AnyEditor, noteId: string, anchor: AiAnchor, prepared: PreparedResult): GuardedApply {
  if (anchor.noteId !== noteId) return { ok: false, reason: "noteMismatch" };
  const outcome = applyAiResult(editor, anchor, prepared);
  if (!outcome.ok) return outcome;
  return { ok: true, insertedAnchor: captureAnchor(editor, noteId, outcome.insertedIds), replacedSnapshot: outcome.replacedSnapshot };
}

/**
 * Holds `flag` true during the box's own writes (auto-apply, manual apply, revert): `replaceBlocks` shifts the selection after the target and fires selection change
 * synchronously, which auto-close would otherwise take for the user selecting elsewhere.
 */
function withSelfWrite<T>(flag: { current: boolean }, fn: () => T): T {
  flag.current = true;
  try {
    return fn();
  } finally {
    flag.current = false;
  }
}

export function AiSessionProvider(props: {
  editor: AnyEditor;
  noteId: string;
  editable: boolean;
  children: ReactNode;
  /** Test only: called on auto-close (`close` itself can't serve as the hook). */
  onAutoClose?: () => void;
  /** Returns true when the content would exceed the note size limit; it has already shown the notice. Omit to skip the check. */
  sizeGuard?: (incomingBytes: number) => boolean;
}): JSX.Element {
  const { editor, noteId, editable, children, onAutoClose, sizeGuard } = props;
  const sizeGuardRef = useRef(sizeGuard);
  sizeGuardRef.current = sizeGuard;
  const { t } = useTranslation();

  const actionsQuery = useQuery({ queryKey: ["ai-actions"], queryFn: fetchAiActions });
  // `?? []` is a new array every render; a module constant + useMemo keeps the identity stable (exhaustive-deps warnings fail lint).
  const actions = useMemo(() => actionsQuery.data ?? EMPTY_ACTIONS, [actionsQuery.data]);
  const hasInstruct = actions.some((action) => action.kind === "instruct");
  // Read from the cache: useSession() would add an observer on the stale session query and refetch /api/auth/me on every note editor mount.
  const userId = useQueryClient().getQueryData<UserDto | null>(SESSION_QUERY_KEY)?.id;
  const personalEnabled = userId !== undefined && editable && hasInstruct;
  const personalQuery = useQuery({
    queryKey: personalAiActionsKey(userId ?? ""),
    queryFn: fetchPersonalAiActions,
    enabled: personalEnabled,
  });
  // A disabled query still returns what the settings page cached; after a failed refetch TanStack keeps the previous `data` next to `isError`.
  const personalData = personalEnabled && !personalQuery.isError ? personalQuery.data : undefined;
  const personalActions = useMemo(() => personalData ?? EMPTY_PERSONAL_ACTIONS, [personalData]);
  const notesQuery = useNotes();

  const [state, setState] = useState<AiSessionState>(IDLE_STATE);

  // Read the latest value without making it a callback dependency: stream continuations and selection callbacks need "now".
  const stateRef = useRef(state);
  stateRef.current = state;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const notesRef = useRef(notesQuery.data ?? []);
  notesRef.current = notesQuery.data ?? [];
  // Case-insensitive id match: old documents may store `targetNoteId` in uppercase; the list is lowercase.
  const titleOf = useCallback((id: string) => notesRef.current.find((n) => sameNoteId(n.id, id))?.title, []);
  const noteIdRef = useRef(noteId);
  noteIdRef.current = noteId;
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const tRef = useRef(t);
  tRef.current = t;
  const onAutoCloseRef = useRef(onAutoClose);
  onAutoCloseRef.current = onAutoClose;
  const knowledgeFields = useContext(KnowledgeFieldsContext);
  const knowledgeFieldsRef = useRef(knowledgeFields);
  knowledgeFieldsRef.current = knowledgeFields;
  // A result is checked against the settings its request was written with: a field missing from the request reads as cleared.
  const requestFieldsRef = useRef(new WeakMap<AiRequest, KnowledgeFieldsValue>());
  // The handles a request wrote members with: the result writing one back means the stored member, not a name to resolve.
  const requestHandlesRef = useRef(new WeakMap<AiRequest, ReadonlyMap<string, string>>());

  // Doubles as the "is this continuation still current" token: close / a new run replaces it, so a stale continuation no-ops.
  const abortRef = useRef<AbortController | null>(null);
  const partialRef = useRef("");
  const selfWriteRef = useRef(false);

  useEffect(() => () => abortRef.current?.abort(), []);

  const closeInternal = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setState(IDLE_STATE);
  }, []);

  const complete = useCallback((target: AiTarget, request: AiRequest, markdown: string, parsed: ParsedAiResult, idOf: ReadonlyMap<string, string>, rewrapped: boolean) => {
    const ed = editorRef.current;
    const fields = requestFieldsRef.current.get(request)!;
    const fieldsReady = fields.status === "ready";
    // Without the settings no field may take a value (one the site turned off must not be set); headings without a
    // comment still keep every stored field.
    const members = { handleOf: requestHandlesRef.current.get(request) ?? new Map<string, string>(), idOf };
    const knowledge = aiKnowledgeContext(ed, noteIdRef.current, target.anchor.blockIds, fieldsReady ? fields.view : knowledgeStatusOnlyView(), members);
    const prepared = finishAiResult(parsed, knowledge);
    if ("empty" in prepared) {
      setState({ phase: "error", target, request, code: "empty_result" });
      return;
    }
    if ("invalid" in prepared) {
      setState({ phase: "error", target, request, code: prepared.invalid });
      return;
    }
    // Preview before auto-apply: applying replaces the anchor blocks the preview reads.
    const preview = buildPreview(ed, target.anchor.blockIds, prepared.blocks, isNoChange(markdown, request.text));
    const layoutNotice = layoutNoticeOf(knowledge.replaced, prepared.blocks, rewrapped);
    let applied: AiApplied | null = null;
    let notice: "ai.box.rebindNotice" | "ai.box.applyGuardFailed" | null = null;
    // Ignored knowledge is listed in the preview, which has to be seen before anything is applied. Without the settings,
    // a range holding knowledge was sent without its comments, so its result is shown before it replaces that knowledge.
    // Rebuilt rows can put a block in the wrong column, and lost columns or sizes need a look before they go.
    const autoApply =
      layoutNotice === null &&
      (fieldsReady || !replacesKnowledge(knowledge.replaced)) &&
      prepared.ignoredKnowledge.length === 0 &&
      request.kind === "quick" &&
      request.applyMode === "direct" &&
      !hasNonTextBlock(ed, target.anchor.blockIds) &&
      !preview.noChange;
    // Over the note size limit (the guard has shown the notice): skip auto-apply; the box still reaches done with the
    // preview, and manual apply checks again.
    const sizeBlocked = autoApply && sizeGuardRef.current?.(aiGrowthBytes(ed, target.anchor, prepared)) === true;
    if (autoApply && !sizeBlocked) {
      // Read noteIdRef, not target.anchor.noteId: the note may change while streaming, which noteMismatch must see.
      const outcome = withSelfWrite(selfWriteRef, () => runGuardedApply(ed, noteIdRef.current, target.anchor, prepared));
      if (outcome.ok) {
        applied = { insertedAnchor: outcome.insertedAnchor, replacedSnapshot: outcome.replacedSnapshot };
        if (prepared.unboundCount > 0) notice = "ai.box.rebindNotice";
      } else {
        notice = "ai.box.applyGuardFailed";
      }
    }
    // Enter done before toasting: the revert entry lives in done, and a later throw must not turn it into error.
    setState({ phase: "done", target, request, prepared, preview, applied, layoutNotice });
    if (notice !== null) toast({ title: tRef.current(notice) });
    if (applied !== null && prepared.leftOut > 0) toast({ title: tRef.current("ai.box.leftOut", { count: prepared.leftOut }) });
  }, []);

  const finish = useCallback((target: AiTarget, request: AiRequest, raw: string) => {
    const ed = editorRef.current;
    const markdown = stripTextWrapper(raw);
    const original = target.anchor.blockIds.map((id) => ed.getBlock(id)).filter((b): b is AnyBlock => b !== undefined);
    const result = parseAiResult(ed, markdown, { notes: notesRef.current, placement: anchorPlacement(ed, target.anchor.blockIds), replaced: original });
    if ("empty" in result) {
      setState({ phase: "error", target, request, code: "empty_result" });
      return;
    }
    if ("invalid" in result) {
      setState({ phase: "error", target, request, code: result.invalid }); // columns: same validation as MCP
      return;
    }
    // Before knowledge is resolved: it only reads top-level headings, so it has to see the rebuilt rows.
    const layout = restoreLayout(original, result.blocks, { actionId: request.actionId });
    const parsed: ParsedAiResult = { ...result, blocks: layout.blocks };
    // Every request is built by start(), which records its settings.
    const fields = requestFieldsRef.current.get(request)!;
    // Every token is looked up, a stored member's too: the AI may have moved that member to another heading.
    const tokens = aiResultMemberTokens(parsed, fields.status === "ready" ? fields.view : knowledgeStatusOnlyView());
    if (tokens.length === 0) {
      complete(target, request, markdown, parsed, new Map(), layout.rewrapped);
      return;
    }
    // Still streaming as far as the box is concerned, so cancel and close reach this lookup through the controller.
    const controller = new AbortController();
    abortRef.current = controller;
    const timer = setTimeout(() => controller.abort(), MEMBER_LOOKUP_TIMEOUT_MS);
    const settle = (idOf: ReadonlyMap<string, string>) => {
      clearTimeout(timer);
      if (abortRef.current !== controller) return;
      abortRef.current = null;
      try {
        complete(target, request, markdown, parsed, idOf, layout.rewrapped);
      } catch {
        setState((prev) => (prev.phase === "streaming" ? { phase: "error", target, request, code: "internal" } : prev));
      }
    };
    // A failed or timed-out lookup leaves every named member unresolved, which the preview then lists.
    fetchKnowledgeMemberIds(target.anchor.noteId, tokens, controller.signal).then(settle, () => settle(new Map()));
  }, [complete]);

  const run = useCallback(
    (target: AiTarget, request: AiRequest) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      partialRef.current = "";
      setState({ phase: "streaming", target, request, partial: "" });
      streamAiAction({
        actionId: request.actionId,
        noteId: target.anchor.noteId,
        text: request.text,
        ...(request.instruction !== undefined ? { instruction: request.instruction } : {}),
        // Send focus only for Instruct and not when empty: the server answers 400 for it on other kinds.
        ...(request.kind === "instruct" && target.focus !== "" ? { focus: target.focus } : {}),
        signal: controller.signal,
        onDelta: (delta) => {
          if (abortRef.current !== controller) return;
          partialRef.current += delta;
          setState((prev) => (prev.phase === "streaming" ? { ...prev, partial: prev.partial + delta } : prev));
        },
      }).then(
        () => {
          if (abortRef.current !== controller) return;
          abortRef.current = null;
          try {
            finish(target, request, partialRef.current);
          } catch {
            // Failure callbacks below don't see a throw from here: still streaming -> error; already done -> keep the revert entry.
            setState((prev) => (prev.phase === "streaming" ? { phase: "error", target, request, code: "internal" } : prev));
          }
        },
        (err: unknown) => {
          if (abortRef.current !== controller) return;
          abortRef.current = null;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setState({ phase: "error", target, request, code: err instanceof ApiFail ? err.code : "internal" });
        },
      );
    },
    [finish],
  );

  const open = useCallback(() => {
    if (!editableRef.current) return;
    if (stateRef.current.phase === "streaming") return;
    if (stateRef.current.phase !== "idle") closeInternal();
    const ed = editorRef.current;
    const blocks = ed.getSelection()?.blocks;
    if (!blocks || blocks.length === 0) return; // empty selection and NodeSelection both give undefined
    const touched = ed.transact((tr) => trimEdgeBlocks(tr, blocks));
    const blockIds = expandAnchorForColumns(ed, touched); // columns: widen to the whole top-level row for sending and applying
    const anchor = captureAnchor(ed, noteIdRef.current, blockIds);
    const focus = ed.transact((tr) => selectionFocus(tr, blockIds, titleOf));
    setState({ phase: "input", target: { anchor, focus } });
  }, [closeInternal, titleOf]);

  const start = useCallback(
    (actionId: string, instruction?: string, label?: string): boolean => {
      const current = stateRef.current;
      if (current.phase !== "input") return false;
      const action = actionsRef.current.find((candidate) => candidate.id === actionId);
      if (!action) return false;
      const ed = editorRef.current;
      if (verifyAnchor(ed, current.target.anchor) !== "ok") return false;
      let trimmed: string | undefined;
      if (action.kind === "instruct") {
        trimmed = truncateCodePoints((instruction ?? "").trim(), INSTRUCTION_MAX_CODE_POINTS);
        if (trimmed === "") return false;
      }
      const blocks = current.target.anchor.blockIds
        .map((id) => ed.getBlock(id))
        .filter((block): block is AnyBlock => block !== undefined);
      const fields = knowledgeFieldsRef.current;
      const withKnowledge = fields.status === "ready" && anchorPlacement(ed, current.target.anchor.blockIds) === "top";
      const target = current.target;
      const memberIds = withKnowledge ? aiRequestMemberIds(blocks, fields.view) : [];
      const requestOf = (text: string, handleOf: ReadonlyMap<string, string>): AiRequest => {
        const request: AiRequest = {
          actionId: action.id,
          actionName: action.name,
          kind: action.kind,
          applyMode: action.applyMode,
          text,
          ...(trimmed !== undefined ? { instruction: trimmed } : {}),
          ...(label !== undefined ? { label } : {}),
        };
        requestFieldsRef.current.set(request, fields);
        requestHandlesRef.current.set(request, handleOf);
        return request;
      };
      const markdownWith = (handleOf: ReadonlyMap<string, string>) => aiMarkdownOf(blocks, titleOf, withKnowledge ? { knowledge: { fields: fields.view, handleOf } } : {});
      if (memberIds.length === 0) {
        run(target, requestOf(markdownWith(new Map()), new Map()));
        return true;
      }
      // Members go to the AI by handle, so those are looked up before the request is written; a failed or timed-out lookup
      // writes user:<id>. The box shows streaming meanwhile, and cancel or close abort the lookup through the controller.
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const timer = setTimeout(() => controller.abort(), MEMBER_LOOKUP_TIMEOUT_MS);
      setState({ phase: "streaming", target, request: requestOf("", new Map()), partial: "" });
      const send = (handleOf: ReadonlyMap<string, string>) => {
        clearTimeout(timer);
        if (abortRef.current !== controller) return;
        run(target, requestOf(markdownWith(handleOf), handleOf));
      };
      fetchKnowledgeMemberHandles(target.anchor.noteId, memberIds, controller.signal).then(send, () => send(new Map()));
      return true;
    },
    [run, titleOf],
  );

  const retry = useCallback((): boolean => {
    const current = stateRef.current;
    if (current.phase !== "error" && !(current.phase === "done" && current.applied === null)) return false;
    if (verifyAnchor(editorRef.current, current.target.anchor) !== "ok") return false;
    run(current.target, current.request);
    return true;
  }, [run]);

  const apply = useCallback((previewReady: boolean): boolean => {
    const current = stateRef.current;
    // Invariant lives in the state machine, not only in the disabled apply button. previewReady (the box derives it from
    // `readyFor === state.preview`) is passed in because the machine doesn't own the preview child's lifecycle.
    if (!previewReady || current.phase !== "done" || current.applied !== null || current.preview.noChange) return false;
    const ed = editorRef.current;
    if (sizeGuardRef.current?.(aiGrowthBytes(ed, current.target.anchor, current.prepared)) === true) return false; // guard has shown the notice
    const outcome = withSelfWrite(selfWriteRef, () => runGuardedApply(ed, noteIdRef.current, current.target.anchor, current.prepared));
    if (!outcome.ok) {
      toast({ title: tRef.current("ai.box.applyGuardFailed") });
      return false;
    }
    if (current.prepared.unboundCount > 0) toast({ title: tRef.current("ai.box.rebindNotice") });
    setState(IDLE_STATE); // a manual apply closes the box; undo is Ctrl+Z
    return true;
  }, []);

  const revert = useCallback(() => {
    const current = stateRef.current;
    if (current.phase !== "done" || !current.applied) return;
    const { insertedAnchor, replacedSnapshot } = current.applied;
    const outcome = withSelfWrite(selfWriteRef, () => revertAiResult(editorRef.current, insertedAnchor, replacedSnapshot));
    if (outcome === "stale") toast({ title: tRef.current("ai.box.revertStale") });
    setState({ ...current, applied: null });
  }, []);

  const cancel = useCallback(() => {
    if (stateRef.current.phase !== "streaming") return;
    closeInternal();
  }, [closeInternal]);

  const close = useCallback(() => {
    if (stateRef.current.phase === "idle") return;
    closeInternal();
  }, [closeInternal]);

  // Hooked on onSelectionChange, not the toolbar store: the store is false during pointerdown and turns true on pointerup
  // without another selection change, so mouse drags would be missed. Not re-evaluated on phase change: streaming->done fires
  // no selection event, so finishing with the selection outside the target never closes. onSelectionChange excludes remote
  // (y-sync) selection changes by default.
  useEffect(
    () =>
      editor.onSelectionChange(() => {
        if (selfWriteRef.current) return;
        const current = stateRef.current;
        if (current.phase === "idle" || current.phase === "streaming") return;
        const anchor = activeAnchorOf(current);
        if (!anchor) return;
        const outside = editor.transact((tr) => toolbarWouldShow(tr) && !selectionInsideAnchor(tr, anchor.blockIds));
        if (!outside) return;
        onAutoCloseRef.current?.();
        closeInternal();
      }),
    [editor, closeInternal],
  );

  // Highlight follows the current selection: after the user clicks elsewhere it moves away while the box stays pinned to
  // the block; accepted. Not called for the initial idle: BlockNoteView may not have mounted the editor yet, and
  // showSelection dispatches.
  const highlight = state.phase !== "idle";
  const highlightRef = useRef(false);
  useEffect(() => {
    if (highlightRef.current === highlight) return;
    highlightRef.current = highlight;
    editor.getExtension(ShowSelectionExtension)?.showSelection(highlight, SELECTION_AI_HIGHLIGHT_KEY);
  }, [editor, highlight]);

  // In practice editable turns false on a demotion to viewer or when the outdated-client gate (#269) trips.
  useEffect(() => {
    if (!editable) closeInternal();
  }, [editable, closeInternal]);

  const prevNoteIdRef = useRef(noteId);
  useEffect(() => {
    if (prevNoteIdRef.current === noteId) return;
    prevNoteIdRef.current = noteId;
    closeInternal();
  }, [noteId, closeInternal]);

  const value = useMemo<AiSessionValue>(
    () => ({ actions, personalActions, state, editable, open, start, apply, revert, cancel, retry, close }),
    [actions, personalActions, state, editable, open, start, apply, revert, cancel, retry, close],
  );

  return <AiSessionContext.Provider value={value}>{children}</AiSessionContext.Provider>;
}
