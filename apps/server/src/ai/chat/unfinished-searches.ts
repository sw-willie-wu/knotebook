import { parseSearchQuery, SEARCH_GROUP_KINDS, searchQueryKey, type SearchGroupKind } from "@knotebook/shared";

/** `cursor` only with `fileId`. A search that didn't run has every kind it was to look at in `unfinished`; for one file whose kind isn't known, both kinds of file. */
export interface SearchDone { query: string; fileId?: string; cursor?: string; finished: readonly SearchGroupKind[]; unfinished: readonly SearchGroupKind[] }

/**
 * What one question's searches left not fully searched. Only the same search, run again and finished, settles it: other words, a file
 * type or a single file look at something else, and one the model got wrong isn't a search at all.
 */
export function createUnfinishedSearches() {
  const open = new Map<string, readonly SearchGroupKind[]>();
  let times = 0;
  return {
    /** `finished` only for a search whose result is sent to the model. */
    add({ query, fileId, cursor, finished, unfinished }: SearchDone): void {
      const parsed = parseSearchQuery(query);
      const search = parsed.ok ? searchQueryKey(parsed.query) : query;
      if (fileId === undefined) {
        const keyOf = (kind: SearchGroupKind) => JSON.stringify([search, kind]);
        for (const kind of finished) open.delete(keyOf(kind));
        for (const kind of unfinished) open.set(keyOf(kind), [kind]);
      } else {
        // The kind of a file may not have been known the last time.
        const key = JSON.stringify([search, fileId.toLowerCase(), cursor ?? null]);
        if (unfinished.length > 0) open.set(key, unfinished);
        else if (finished.length > 0) open.delete(key);
      }
      if (unfinished.length > 0) times += 1;
    },
    kinds(): SearchGroupKind[] {
      const left = new Set([...open.values()].flat());
      return SEARCH_GROUP_KINDS.filter(kind => left.has(kind));
    },
    /** How many searches weren't finished, settled later or not. */
    times: (): number => times,
  };
}
export type UnfinishedSearches = ReturnType<typeof createUnfinishedSearches>;
