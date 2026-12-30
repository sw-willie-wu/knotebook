/** Every number the grouped search can be tuned with. */
export interface SearchGroupsTuning {
  /** One kind's statements together. */
  groupMs: number;
  /** The whole request, from when its first kind starts. */
  requestMs: number;
  /** The second look at a kind's file names alone, after its text ran out of time. */
  fileNamesMs: number;
  /** With less than this left a statement isn't started. */
  minStatementMs: number;
  /** PostgreSQL's own `work_mem`. At its default the bitmap of a reader with very many pages turns lossy, and every row of every block is checked again. */
  workMem: string;
  /** How long to look into how common the words are. Running out counts as rare: the disk is slow then, and the index reads less of it. */
  probeMs: number;
  /**
   * Words in at least this share of the parts the reader can see are looked for by reading all of those, not through the
   * trigram index: each part the index finds is lower-cased again by the slow default collation, at about four times the
   * cost of reading it.
   */
  scanShare: number;
  /** Table blocks, picked at random, from which that share is estimated. */
  sampleBlocks: number;
}

export const SEARCH_GROUPS_TUNING: Readonly<SearchGroupsTuning> = {
  groupMs: 10_000,
  requestMs: 15_000,
  fileNamesMs: 2_000,
  minStatementMs: 100,
  workMem: "32MB",
  probeMs: 500,
  scanShare: 0.25,
  sampleBlocks: 200,
};

export interface SearchGateLimits {
  /** Kinds being searched at once, each on a connection of its own. */
  concurrency: number;
  perUser: number;
  waitMs: number;
}

/** At most 8 however large the pool is, because each one may use several times `workMem`. */
export function searchGateLimits(databasePoolMax: number): SearchGateLimits {
  const concurrency = Math.min(8, Math.max(1, Math.floor(databasePoolMax * 0.4)));
  // All three kinds of one search, but never every place: with fewer, one person's kinds run one after another.
  return { concurrency, perUser: Math.min(3, Math.max(1, concurrency - 1)), waitMs: SEARCH_GROUPS_TUNING.requestMs };
}
