import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import type { TFunction } from "i18next";
import {
  canonicalNotePath,
  parseSearchTerms,
  SEARCH_LIMIT_MAX,
  type AddLinkReferenceResultDto,
  type NoteReferenceDto,
  type SpaceLibraryLinkAddResultDto,
} from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { api, ApiFail } from "@/api/client";
import type { ReferenceTargetBody } from "@/api/references";
import { fetchNoteSearch } from "@/api/search";
import { uploadLibraryFile, type SpaceRef } from "@/api/space-items";
import { useComposerAdd, type ComposerAddControl, type ComposerAddOwner } from "@/components/chat/ComposerAddMenu";
import { createAndOpenConversation, type StartResult } from "@/components/chat/start-conversation";
import type { NoteCandidate } from "@/components/references/owner";
import type { SpaceFileUploadRow } from "@/components/references/use-space-file-uploads";
import { useChatHolder } from "@/lib/chat-holder";
import { useIsPhone } from "@/lib/layout-tiers";
import { storageQuotaDescription } from "@/lib/storage-quota-text";
import { uploadErrorKey } from "@/lib/upload-error-text";
import { createPrecheckCtxProvider, precheckMessage, precheckUpload } from "@/uploads/precheck";
import type { HomeAskOutcome, HomeAskRun, HomeAskState } from "./use-home-ask";

// The server takes only items of the asker's personal library as a conversation's files and links.
const PERSONAL_SPACE: SpaceRef = { kind: "user" };
const NO_ITEMS: ReadonlySet<string> = new Set();

type Start = (targets: ReferenceTargetBody[], onAddFailed: "open" | "deleteAndFail", run: HomeAskRun) => Promise<StartResult>;
type InDialog = <T>(task: (run: HomeAskRun) => Promise<T>) => Promise<T>;

function uploadFailure(err: unknown, file: File, t: TFunction): string {
  const key = uploadErrorKey(err, file);
  const message = key === undefined ? t("errors.fallback") : t(key, { defaultValue: t("errors.fallback") });
  return err instanceof ApiFail && err.code === "storage_quota_exceeded" ? `${message} ${storageQuotaDescription(err, t)}` : message;
}

function useHomeTargets(inDialog: InDialog, start: Start) {
  return useMutation<void, ApiFail, ReferenceTargetBody[]>({
    mutationFn: (targets) =>
      inDialog(async (run) => {
        // Nothing was saved for a pick, so a failed add deletes the new conversation and the picker says why.
        const result = await start(targets, "deleteAndFail", run);
        if (!result.ok) throw new ApiFail(0, result.code, result.message);
      }),
  });
}

function useHomeLink(inDialog: InDialog, start: Start, userId: string) {
  const queryClient = useQueryClient();
  return useMutation<AddLinkReferenceResultDto, ApiFail, { url: string; title: string | null }>({
    mutationFn: ({ url, title }) =>
      inDialog(async (run) => {
        const { item, created } = await api<SpaceLibraryLinkAddResultDto>("/api/spaces/me/items/links", { method: "POST", body: JSON.stringify({ url, title }) });
        void queryClient.invalidateQueries({ queryKey: ["space-items"] });
        const result = await start([{ kind: "item", itemId: item.id }], "open", run);
        // The link is saved either way; sending the form again finds it and reuses it.
        if (!result.ok) throw new ApiFail(0, "chat_saved_not_started", result.message);
        const added = queryClient
          .getQueryData<NoteReferenceDto[]>(chatKeys.references(userId, result.id))
          ?.find((r): r is AddLinkReferenceResultDto["reference"] => r.accessible && r.kind === "link" && r.itemId === item.id);
        // Without it the conversation opened anyway with the "not added" toast; the form only needs to close.
        return { reference: added ?? { id: "", kind: "link", accessible: true, itemId: item.id, url: item.url, title: item.title }, created, alreadyReferenced: false };
      }),
  });
}

export interface HomeAdd {
  control: ComposerAddControl;
  owner: ComposerAddOwner;
  addedItemIds: ReadonlySet<string>;
  onFiles(files: File[]): void;
  upload: SpaceFileUploadRow | null;
  cancelUpload(): void;
}

/**
 * The home page's "+": there is no conversation yet, so whatever is added first is saved where it needs to be, then a new
 * conversation is created with it and the typed text as its draft, and opened.
 */
export function useHomeAdd(ask: HomeAskState): HomeAdd {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const userId = holder.userId ?? "";
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const phone = useIsPhone();
  const control = useComposerAdd();
  const [upload, setUpload] = useState<SpaceFileUploadRow | null>(null);
  const uploadCtl = useRef<AbortController | null>(null);
  const refocusPlus = useRef(false);
  const precheckCtx = useMemo(() => createPrecheckCtxProvider(queryClient, { groupId: null, canViewUsage: true }), [queryClient]);

  useEffect(() => () => uploadCtl.current?.abort(), []);

  // "+" is disabled until the cancelled upload has settled, and focus can't land on a disabled button.
  useEffect(() => {
    if (ask.phase !== "idle" || !refocusPlus.current) return;
    refocusPlus.current = false;
    control.triggerRef.current?.focus();
  }, [ask.phase, control.triggerRef]);

  const start: Start = (targets, onAddFailed, run) => {
    const draft = run.text();
    return createAndOpenConversation(
      { holder, queryClient, navigate },
      {
        targets,
        referencesOnly: run.referencesOnly(),
        writeMode: run.writeMode(),
        draft: draft.trim() === "" ? undefined : draft,
        openReferences: !phone,
        onAddFailed,
        stillWanted: run.stillWanted,
      },
    );
  };

  function inDialog<T>(task: (run: HomeAskRun) => Promise<T>): Promise<T> {
    let value: T;
    let failure: unknown;
    const settled = ask.run("preparing", (run) =>
      task(run).then(
        (v): HomeAskOutcome => {
          value = v;
          return { ok: true };
        },
        // The picker or the form shows the failure in its own error line, so nothing goes under the box.
        (err: unknown): HomeAskOutcome => {
          failure = err;
          return { ok: false, message: null };
        },
      ),
    );
    if (settled === null) return Promise.reject(new ApiFail(0, "chat_busy", t("chat.start.pending")));
    return settled.then((outcome) => (outcome.ok ? value : Promise.reject(failure)));
  }

  const owner: ComposerAddOwner = {
    space: PERSONAL_SPACE,
    pickNotesLabel: t("chat.references.pickNotes"),
    noteCandidates: {
      queryKey: (q) => chatKeys.noteSearch(userId, "new", q),
      fetch: async (q, signal) => {
        // The search route refuses a query with no keyword left or too many keywords; asking would only fail and be retried.
        const terms = parseSearchTerms(q);
        if (terms === null || terms.length === 0) return [];
        const result = await fetchNoteSearch(q, { limit: SEARCH_LIMIT_MAX, match: "all", signal });
        return result.hits.map(({ note }): NoteCandidate => ({ id: note.id, title: note.title, path: canonicalNotePath(note), referenced: false }));
      },
      limit: SEARCH_LIMIT_MAX,
      needsQuery: true,
    },
    useAdd: () => useHomeTargets(inDialog, start),
    useAddLink: () => useHomeLink(inDialog, start, userId),
  };

  function onFiles(files: File[]): void {
    const [file] = files;
    if (file === undefined) return;
    const ctl = new AbortController();
    const failed = (reason: string) => {
      // "+" was disabled under the focus while the file was checked or sent; give it back unless the person moved on.
      if (document.activeElement === document.body || document.activeElement === control.triggerRef.current) refocusPlus.current = true;
      return { ok: false as const, message: t("chat.composer.uploadFailed", { name: file.name, reason }) };
    };
    void ask.run("uploading", async (run) => {
      uploadCtl.current = ctl;
      setUpload({ id: "home-upload", fileName: file.name, loaded: 0, total: file.size, status: "uploading", error: null });
      try {
        const verdict = precheckUpload(file, await precheckCtx());
        if (ctl.signal.aborted) return { ok: false, message: null };
        if (!verdict.ok) return failed(precheckMessage(file, verdict, t));
        let itemId: string;
        try {
          const { item } = await uploadLibraryFile(PERSONAL_SPACE, file, (loaded, total) => setUpload((row) => row && { ...row, loaded, total }), ctl.signal);
          itemId = item.id;
        } catch (err) {
          return ctl.signal.aborted ? { ok: false, message: null } : failed(uploadFailure(err, file, t));
        }
        void queryClient.invalidateQueries({ queryKey: ["space-items"] });
        // Cancelled as it finished: the file is saved, but the person no longer wants a conversation for it.
        if (ctl.signal.aborted) return { ok: false, message: null };
        setUpload(null);
        run.setPhase("preparing");
        const result = await start([{ kind: "item", itemId }], "open", run);
        if (!result.ok && (document.activeElement === document.body || document.activeElement === control.triggerRef.current)) refocusPlus.current = true;
        // The reason says what to do next (for example the conversation limit); without it a retry would only upload a second copy.
        return result.ok ? { ok: true } : { ok: false, message: `${t("errors.chat_saved_not_started")} ${result.message}` };
      } finally {
        if (uploadCtl.current === ctl) uploadCtl.current = null;
        setUpload(null);
      }
    });
  }

  function cancelUpload(): void {
    uploadCtl.current?.abort();
    setUpload(null);
    refocusPlus.current = true;
  }

  return { control, owner, addedItemIds: NO_ITEMS, onFiles, upload, cancelUpload };
}
