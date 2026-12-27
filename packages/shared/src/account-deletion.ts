export interface AccountDeletionPreviewNote {
  id: string;
  title: string;
  folderId: string | null;
  trashed: boolean;
  /** ISO. Null when the note isn't in the trash or trash retention is unlimited. */
  purgeAt: string | null;
  sharedWith: number;
  publicLink: boolean;
  /** Counts a trashed note's attachments too: they move with the note if it is kept. */
  uploadBytes: number;
  /** References from notes the person doesn't own. */
  referencedBy: number;
}

export interface AccountDeletionPreviewFolder {
  id: string;
  parentId: string | null;
  name: string;
  noteCount: number;
}

export interface AccountDeletionPreviewLibraryItem {
  id: string;
  kind: "file" | "link";
  name: string;
  /** Null for a file. */
  url: string | null;
  /** Bytes; null for a link. */
  size: number | null;
  /** References from notes the person doesn't own. */
  referencedBy: number;
  /** References from the person's own notes: deleting the item removes them even from notes that are kept. */
  referencedByOwn: number;
}

export interface AccountDeletionPreviewDto {
  user: { id: string; email: string; handle: string; displayName: string; disabled: boolean };
  /** The top folder may get a " (2)" suffix if a folder with this name exists when the deletion runs. */
  topFolderName: string;
  notes: AccountDeletionPreviewNote[];
  folders: AccountDeletionPreviewFolder[];
  library: AccountDeletionPreviewLibraryItem[];
  /** The person's rows on notes they don't own, which stay without an author. */
  anonymised: { comments: number; aiEdits: number; referenceEvents: number };
  removed: {
    sharedWithUser: number;
    groups: Array<{ id: string; name: string }>;
    apiTokens: number;
    aiConversations: number;
    aiActions: number;
    favorites: number;
    tags: number;
  };
  /** The deletion is refused while this is not empty. */
  soleAdminGroups: Array<{ id: string; name: string }>;
  /** The caller's space, which receives everything kept. Only for a warning: the deletion is never refused for space. `callerQuotaBytes` null: unlimited. */
  room: { callerUsedBytes: number; callerQuotaBytes: number | null };
}

export interface AccountDeletionChoices {
  keep: string[];
  delete: string[];
}

/** Per kind, keep and delete together must be exactly the ids the account owns when the deletion locks them, each once; otherwise 409 `deletion_preview_stale`. */
export interface AccountDeletionBody {
  notes: AccountDeletionChoices;
  folders: AccountDeletionChoices;
  library: AccountDeletionChoices;
}
