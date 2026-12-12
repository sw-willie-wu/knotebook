# Spec: reclaiming uploads no note references (#225)

Status: draft, for review. No code ships with this document.

## Problem

An `uploads` row and its file on disk are removed only when the whole note is permanently deleted (`apps/server/src/notes/tx/delete-notes.ts`). Deleting an image block, or an AI/MCP rewrite dropping `![](/api/uploads/<id>)`, leaves the file in place. It keeps counting toward the space quota (which sums `uploads` rows), and the disk is never reclaimed.

## Goals and non-goals

- Goal: delete uploads that no note has referenced for a grace period, freeing quota and disk.
- Goal: never delete an upload that any live note, version, trash entry or AI-edit snapshot still shows.
- Non-goal: orphan disk files without a row (existing "Uploaded file cleanup is not automatic" limitation); a later sweep can reuse the same job.
- Non-goal: immediate deletion when a block is removed.

## Where references live

An upload is referenced by the URL `/api/uploads/<id>` (it contains no note id) in:

1. The note's Y.Doc: `image`, `file` (and video/audio) block `url` props. Persisted state is the stored update; live state may be newer in a collaboration room that has not saved yet.
2. Version snapshots, which can restore an image.
3. AI edit history (`note_ai_edits`), whose revert can bring a block back.
4. Other notes: a block copy-pasted from note A into note B points at A's upload. Whole-note copy duplicates the rows, so it is safe.
5. Trashed notes (still restorable until retention ends).

## Design: mark, then sweep after a grace period

### Data

Add `uploads.unreferenced_since timestamptz NULL` (database-side default NULL, so the previous release still runs on the migrated DB; describe the rollback in the CHANGELOG). NULL means "last seen referenced or never checked".

### Reference scan (pure function)

`extractUploadIds(update): Set<string>` walks block props for `/api/uploads/<uuid>` using the same URL parsing as the renderer. Unit-tested with image, file, nested blocks and foreign URLs. The same function is reused for versions and AI-edit snapshots.

### Mark phase (on note save)

When a note's persisted update is written, compute its referenced set R and compare with the note's own uploads U:

- For `u` in U not in R: set `unreferenced_since = now()` if NULL.
- For `u` in U and in R: set `unreferenced_since = NULL` (undo, revert or restore brought it back).

Only the note's own rows are touched, so the mark is cheap and local.

### Sweep phase (periodic background job)

Runs on a timer in the server (default every 6 hours, single runner via an advisory lock). For each upload with `unreferenced_since < now() - GRACE` (default 30 days, configurable, never shorter than the longest of version retention and the AI-edit revert window):

1. Cross-note check: skip if any other note's current Y.Doc, any retained version, or any retained AI-edit snapshot still references the id (use a reverse index, see open questions, rather than scanning every note).
2. In one transaction: lock the owning note `FOR UPDATE` (same lock order as `deleteNotesInTx`, notes first), re-check `unreferenced_since`, then `DELETE ... RETURNING id`.
3. After commit, unlink files best-effort (same as note deletion).

A note in the trash is never swept; its marks are frozen until restore or permanent deletion.

### Live rooms

The sweep skips any note whose collaboration room is open or whose last save is newer than the mark, and asks the room for its in-memory references before deleting. This covers unsaved content.

### Read paths

Public share pages, exports and MCP image reads resolve `/api/uploads/<id>` through the `uploads` row, so they stay consistent: after a sweep the URL returns 404 everywhere. The grace period plus the version/AI-edit check prevents a still-reachable snapshot from pointing at a deleted file.

### Quota

Quota sums `uploads` rows, so a swept row frees space with no extra accounting. The mark phase does not change usage; only the sweep does. No new UI in the first version.

## Rollout slices

1. `extractUploadIds` plus tests (no behaviour change).
2. Migration and mark-on-save, with a dry-run log of what would be swept.
3. Sweep job behind a config flag, default off; enable by default after one release.
4. Update `docs/known-limitations/uploads.md`, `docs/known-limitations/mcp.md` and `docs/limitations.md`.

## Open questions

- Grace period default (30 days vs. tied to version retention)?
- Reverse reference index (`upload_refs(upload_id, note_id)` maintained on save) versus scanning at sweep time. The index makes the cross-note check exact and cheap but adds a write on every save.
- Do version snapshots and AI-edit history have bounded retention today? If unbounded, they pin uploads forever and the feature degrades to "delete only never-snapshotted images".
- Should users be able to trigger "empty unused files" manually, and see a per-note unused size?
- Transfer-token uploads (#200) that were never referenced: mark at creation with a shorter grace?
