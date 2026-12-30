// Types only: `api/references.ts`, which is outside the lazy references chunk, imports from here with `import type`; a runtime export here would invite a value import that pulls code from this folder into the entry chunk.
import type { QueryKey, UseMutationResult } from "@tanstack/react-query";
import type { AddLinkReferenceResultDto, NoteReferenceDto, ReferenceKind } from "@knotebook/shared";
import type { ApiFail } from "@/api/client";
import type { ReferenceTargetBody } from "@/api/references";
import type { SpaceRef } from "@/api/space-items";
import type { PrecheckCtx } from "@/uploads/precheck";
import type { SpaceFileUploader } from "./use-space-file-uploads";

export interface NoteCandidate {
  id: string;
  title: string;
  path: string;
  referenced: boolean;
}

type OwnerMutation<TData, TVariables> = Pick<UseMutationResult<TData, ApiFail, TVariables>, "mutate" | "isPending">;

export interface ReferencesOwner {
  /** A form or picker opened for one owner is not shown for the next. */
  key: string;
  kinds: readonly ReferenceKind[];
  space: SpaceRef | null;
  list: { data?: { references: NoteReferenceDto[]; canEdit: boolean; isLibraryMember: boolean }; isError: boolean; refetch: (options?: { cancelRefetch?: boolean }) => Promise<unknown> };
  remove: OwnerMutation<unknown, string>;
  /**
   * Called unconditionally at the top of the picker and of the link form, never above them: a request still pending when one of them
   * unmounts must not run its callbacks (a toast, closing a form opened again since).
   */
  useAdd: () => OwnerMutation<unknown, ReferenceTargetBody[]>;
  useAddLink: () => OwnerMutation<AddLinkReferenceResultDto, { url: string; title: string | null }>;
  upload: { send: SpaceFileUploader; onUploaded: () => void; precheckCtx: () => Promise<PrecheckCtx> };
  /** `needsQuery`: nothing is fetched while the search box is empty. */
  noteCandidates: {
    queryKey: (q: string) => QueryKey;
    fetch: (q: string, signal: AbortSignal) => Promise<NoteCandidate[]>;
    limit: number;
    needsQuery: boolean;
    /** Omitted: the query client's own rule. */
    retry?: (failures: number, err: unknown) => boolean;
    /** Why this text can't be searched, shown in place of "no matches". */
    problemOf?: (q: string) => string | null;
  };
  fileHref: (itemId: string) => string;
  /** Only the chat owner gives one, so a note's own references panel navigates exactly as before. */
  noteLinkState?: unknown;
  /** The note whose waiting search target this owner's file rows take; `null` takes none. */
  pendingFor: string | null;
  /** Replaces the shared picker label for an owner whose note search is not limited to one space. */
  pickNotesLabel?: string;
  /** Set only for a note's own panel: an empty Files group also says that files here are shared by the space and that a file only this note needs can go into its text. */
  fileEmptyHint?: boolean;
}
