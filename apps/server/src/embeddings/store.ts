import { and, asc, eq, gt, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { noteEmbeddings, noteSearchState, notes } from "../db/schema.js";
import { TopK, decodeVector, dot, encodeVector } from "./vector.js";

export interface SectionVector {
  sectionId: string;
  /** Already unit length (see `normalize`). */
  vector: Float32Array;
}

export interface VectorHit {
  noteId: string;
  sectionId: string;
  /** Cosine similarity, -1..1. */
  score: number;
}

export interface VectorSearchOptions {
  limit: number;
  /** Restricts the search to these notes. The caller applies access control and passes the notes the user may see; the store knows nothing about permissions. */
  noteIds?: readonly string[];
}

/** Seam for replacing the self-computed cosine search with pgvector later; callers must not depend on how vectors are stored or scanned. */
export interface VectorStore {
  /**
   * Replaces every vector of one note for one model, but only while the note's search index still has `sourceHash`; returns false (nothing written) when the note changed or is gone, so the next scan embeds the new content.
   * An empty `items` clears the note.
   */
  replaceNote(modelId: string, noteId: string, sourceHash: string, items: readonly SectionVector[]): Promise<boolean>;
  deleteNote(modelId: string, noteId: string): Promise<void>;
  deleteModel(modelId: string): Promise<void>;
  /** `query` must be unit length and from the same model as the stored vectors. */
  search(modelId: string, query: Float32Array, opts: VectorSearchOptions): Promise<VectorHit[]>;
  /** Drops vectors of every model not in `keep`: the old model after a switch, a cancelled target, and leftovers of a crash between a state change and its cleanup. */
  deleteModelsExcept(keep: readonly string[]): Promise<void>;
  /** Vector length of a model's stored vectors, null when it has none. */
  dimensionsOf(modelId: string): Promise<number | null>;
  countSections(modelId: string): Promise<number>;
}

const SEARCH_PAGE = 500;

/** Reads vectors in pages, so memory stays bounded however many sections there are; one scan costs O(sections x dims) in the main process, which is the agreed approach for notes in the low thousands. */
export class PgVectorStore implements VectorStore {
  constructor(private readonly db: Db) {}

  async replaceNote(modelId: string, noteId: string, sourceHash: string, items: readonly SectionVector[]): Promise<boolean> {
    return this.db.transaction(async tx => {
      // Notes KEY SHARE first, as `notes/tx/search-index.ts` does: otherwise holding the state row while a note DELETE cascades into it and waits for our embedding rows is a deadlock cycle.
      const [note] = await tx.select({ id: notes.id }).from(notes).where(eq(notes.id, noteId)).for("key share");
      if (!note) return false;
      // FOR SHARE: a concurrent index rewrite (which updates this row) waits for us or we see its new hash; either way no stale vector survives under a fresh hash.
      const [state] = await tx
        .select({ contentHash: noteSearchState.contentHash })
        .from(noteSearchState)
        .where(eq(noteSearchState.noteId, noteId))
        .for("share");
      if (!state || state.contentHash !== sourceHash) return false;
      await tx.delete(noteEmbeddings).where(and(eq(noteEmbeddings.modelId, modelId), eq(noteEmbeddings.noteId, noteId)));
      if (items.length > 0) {
        await tx.insert(noteEmbeddings).values(
          items.map(item => ({ modelId, noteId, sectionId: item.sectionId, sourceHash, dims: item.vector.length, vector: encodeVector(item.vector) })),
        );
      }
      return true;
    });
  }

  async deleteNote(modelId: string, noteId: string): Promise<void> {
    await this.db.delete(noteEmbeddings).where(and(eq(noteEmbeddings.modelId, modelId), eq(noteEmbeddings.noteId, noteId)));
  }

  async deleteModel(modelId: string): Promise<void> {
    await this.db.delete(noteEmbeddings).where(eq(noteEmbeddings.modelId, modelId));
  }

  async deleteModelsExcept(keep: readonly string[]): Promise<void> {
    await this.db.delete(noteEmbeddings).where(keep.length === 0 ? undefined : notInArray(noteEmbeddings.modelId, [...keep]));
  }

  async dimensionsOf(modelId: string): Promise<number | null> {
    const [row] = await this.db.select({ dims: noteEmbeddings.dims }).from(noteEmbeddings).where(eq(noteEmbeddings.modelId, modelId)).limit(1);
    return row?.dims ?? null;
  }

  async countSections(modelId: string): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(noteEmbeddings).where(eq(noteEmbeddings.modelId, modelId));
    return row?.n ?? 0;
  }

  async search(modelId: string, query: Float32Array, opts: VectorSearchOptions): Promise<VectorHit[]> {
    if (opts.noteIds !== undefined && opts.noteIds.length === 0) return [];
    const top = new TopK<{ noteId: string; sectionId: string }>(opts.limit);
    let after: { noteId: string; sectionId: string } | null = null;
    for (;;) {
      const page: { noteId: string; sectionId: string; dims: number; vector: Buffer }[] = await this.db
        .select({ noteId: noteEmbeddings.noteId, sectionId: noteEmbeddings.sectionId, dims: noteEmbeddings.dims, vector: noteEmbeddings.vector })
        .from(noteEmbeddings)
        .where(
          and(
            eq(noteEmbeddings.modelId, modelId),
            opts.noteIds === undefined ? undefined : inArray(noteEmbeddings.noteId, [...opts.noteIds]),
            after === null
              ? undefined
              : or(gt(noteEmbeddings.noteId, after.noteId), and(eq(noteEmbeddings.noteId, after.noteId), gt(noteEmbeddings.sectionId, after.sectionId))),
          ),
        )
        .orderBy(asc(noteEmbeddings.noteId), asc(noteEmbeddings.sectionId))
        .limit(SEARCH_PAGE);
      for (const row of page) {
        // A different dimension means the row belongs to another model's configuration; skip rather than throw.
        if (row.dims !== query.length) continue;
        top.push({ noteId: row.noteId, sectionId: row.sectionId }, dot(query, decodeVector(row.vector)));
      }
      if (page.length < SEARCH_PAGE) break;
      const last = page[page.length - 1]!;
      after = { noteId: last.noteId, sectionId: last.sectionId };
    }
    return top.result().map(r => ({ ...r.item, score: r.score }));
  }
}
