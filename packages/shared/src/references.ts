import type { AvatarRef } from "./avatar.js";
import type { FileTextStateDto } from "./extraction.js";
import type { GroupRolePermissions } from "./groups.js";
import type { NoteDto } from "./note-dto.js";

export const MAX_NOTE_REFERENCES = 200;
export const MAX_SPACE_LINKS = 10_000;
export const REFERENCE_EVENTS_RETENTION = 500;
export const LINK_URL_MAX = 2000;
export const LINK_TITLE_MAX = 200;
export const MAX_REFERENCE_PREVIEW_NOTES = 5_000;
export const MAX_REUSE_COPIES = 1_000;

export type ReferenceKind = "note" | "file" | "link";

const UNSTORABLE = /\u0000|\p{Surrogate}/u;

export type NormalizeLinkUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: "invalid" | "scheme" | "credentials" | "too_long" };

/** The length cap is measured on the normalized form: the parser percent-encodes spaces and punycodes hosts. */
export function normalizeLinkUrl(raw: string): NormalizeLinkUrlResult {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (u.username !== "" || u.password !== "") return { ok: false, reason: "credentials" };
  if (u.href.length > LINK_URL_MAX) return { ok: false, reason: "too_long" };
  return { ok: true, url: u.href };
}

/** NUL and lone surrogates cannot be stored in PostgreSQL text (22021). Length is in code points, the same unit as the DB `length()`. */
export function normalizeLinkTitle(raw: string | null | undefined): { ok: true; title: string | null } | { ok: false } {
  const t = (raw ?? "").trim();
  if (t === "") return { ok: true, title: null };
  if (UNSTORABLE.test(t) || [...t].length > LINK_TITLE_MAX) return { ok: false };
  return { ok: true, title: t };
}

export function isSafeLinkUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

export function linkHostLabel(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function isSpaceLibraryMember(p: Pick<GroupRolePermissions, "read" | "edit" | "manageGroup">): boolean {
  return p.edit || (p.manageGroup && p.read);
}

export type NoteReferenceDto =
  | { id: string; kind: "note"; accessible: true; noteId: string; title: string; path: string }
  | { id: string; kind: "file"; accessible: true; itemId: string; fileName: string | null; mime: string; size: number; textState?: FileTextStateDto }
  | { id: string; kind: "link"; accessible: true; itemId: string; url: string; title: string | null }
  | { id: string; kind: ReferenceKind; accessible: false };

export type NoteSpaceDto = { kind: "user" | "group"; id: string };

export interface NoteReferencesDto {
  references: NoteReferenceDto[];
  canEdit: boolean;
  isLibraryMember: boolean;
  space: NoteSpaceDto;
}

export interface SpaceFileDto {
  id: string;
  kind: "file";
  fileName: string | null;
  mime: string;
  size: number;
  textState?: FileTextStateDto;
  createdAt: string;
  createdByHandle: string | null;
  canDelete: boolean;
}

export interface SpaceLinkDto {
  id: string;
  kind: "link";
  url: string;
  title: string | null;
  createdAt: string;
  createdByHandle: string | null;
  canDelete: boolean;
}

export type SpaceItemDto = SpaceFileDto | SpaceLinkDto;

export interface SpaceItemsPageDto {
  items: SpaceItemDto[];
  nextCursor: string | null;
  /** Only when the site has an extractor set up; without one no file carries a `textState`. */
  textStates?: true;
}

export interface SpaceItemReferrersDto {
  notes: Array<{ id: string; title: string; path: string; trashed: boolean }>;
  /** Referencing notes on this page that you can't see. */
  hiddenCount: number;
  nextCursor: string | null;
}

export type ReferenceEventAction = "add" | "remove" | "upload" | "add_link" | "revert";
export type ReferenceEventSource = "web" | "mcp" | "transfer";

export type ReferenceTargetView =
  | { kind: ReferenceKind; state: "visible"; id: string; label: string }
  | { kind: ReferenceKind; state: "inaccessible" }
  | { kind: ReferenceKind; state: "deleted" };

export interface ReferenceEventDto {
  id: string;
  action: ReferenceEventAction;
  source: ReferenceEventSource;
  byHandle: string;
  agentLabel: string | null;
  avatar: AvatarRef | null;
  createdAt: string;
  target: ReferenceTargetView;
  revertOf: string | null;
  revertedAt: string | null;
}

export interface ReferenceEventsPageDto {
  events: ReferenceEventDto[];
  nextCursor: string | null;
}

export interface AddLinkReferenceResultDto {
  reference: NoteReferenceDto & { accessible: true; kind: "link" };
  created: boolean;
  alreadyReferenced: boolean;
}

export interface SpaceFileUploadResultDto {
  item: SpaceFileDto;
  reference: { id: string };
}

export interface SpaceLibraryFileUploadResultDto {
  item: SpaceFileDto;
}

export interface SpaceLibraryLinkAddResultDto {
  item: SpaceLinkDto;
  created: boolean;
}

export interface ReferenceCopyPreviewDto {
  /** Distinct readable files outside the target space. */
  files: number;
  fileBytes: number;
  /** Distinct addresses outside the target space, including ones it already has. */
  links: number;
  /** Counts references, not distinct items, so a batch never reveals that two notes share a hidden item. */
  unreadable: number;
  notes: number;
  blocked: "storage" | "links" | null;
}

export interface CopiedFileRef {
  fromItemId: string;
  toItemId: string;
}

export interface ReferenceCopiesDto {
  /** Copied now or reused from an earlier copy. */
  files: CopiedFileRef[];
  /** Rows in the target space's library. */
  linkItemIds: string[];
  /** References still pointing at another space's item. */
  left: number;
}

export type NoteTransferResultDto = NoteDto & { referenceCopies?: ReferenceCopiesDto };
