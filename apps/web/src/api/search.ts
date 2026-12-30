import { useEffect, useRef } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  parseSearchQuery,
  SEARCH_GROUP_KINDS,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_PLACES_LIMIT_DEFAULT,
  SEARCH_QUERY_MAX,
  type NoteDto,
  type SearchGroupDto,
  type SearchGroupKind,
  type SearchGroupsDto,
  type SearchPlaceDto,
  type SearchPlacesDto,
  type SearchResultDto,
  type SearchSyntaxProblem,
  type UserDto,
} from "@knotebook/shared";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { ApiFail, api, apiFailFromBody } from "./client";

// Keep this module, and the search syntax parser it brings, out of the main bundle.

const NDJSON = "application/x-ndjson";
const NO_TAG_IDS: readonly string[] = [];

export const isRateLimited = (err: unknown) => err instanceof ApiFail && err.status === 429;
const isInvalidTags = (err: unknown) => err instanceof ApiFail && err.code === "invalid_tags";

export type SearchProblem = SearchSyntaxProblem | "too_long";

/** Why the server would refuse the text; null when it wouldn't. */
export function searchProblem(text: string): SearchProblem | null {
  const q = text.trim();
  if (q.length > SEARCH_QUERY_MAX) return "too_long";
  const parsed = parseSearchQuery(q);
  return parsed.ok ? null : parsed.reason;
}

interface GroupsRequest {
  q: string;
  kinds: readonly SearchGroupKind[];
  tagIds: readonly string[];
  limit: number;
  cursor?: string;
}

function groupsPath({ q, kinds, tagIds, limit, cursor }: GroupsRequest): string {
  const params = new URLSearchParams({ q, kinds: kinds.join(","), limit: String(limit) });
  if (tagIds.length > 0) params.set("tags", tagIds.join(","));
  if (cursor !== undefined) params.set("cursor", cursor);
  return `/api/search/groups?${params.toString()}`;
}

async function readLines(body: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) if (line.trim() !== "") onLine(line);
  }
}

/** Resolves when the reply ends, whether or not every kind has arrived. */
async function streamGroups(request: GroupsRequest, signal: AbortSignal, on: { group: (g: SearchGroupDto) => void; fileText: (yes: boolean) => void }): Promise<void> {
  const response = await fetch(groupsPath(request), { headers: { Accept: NDJSON }, credentials: "include", signal });
  if (!response.ok) throw apiFailFromBody(response.status, await response.json().catch(() => undefined));
  if (response.body === null || response.headers.get("Content-Type")?.includes(NDJSON) !== true) {
    const whole = (await response.json()) as SearchGroupsDto;
    whole.groups.forEach(on.group);
    on.fileText(whole.fileText);
    return;
  }
  await readLines(response.body, (text) => {
    const line = JSON.parse(text) as { group?: SearchGroupDto; done?: true; fileText?: boolean };
    if (line.group !== undefined) on.group(line.group);
    else if (line.done === true) on.fileText(line.fileText !== false);
  });
}

interface FoundGroups {
  groups: Partial<Record<SearchGroupKind, SearchGroupDto>>;
  fileText: boolean;
}

const isMissing = (g: SearchGroupDto | undefined) => g === undefined || g.failed === true;
const missingKinds = (found: FoundGroups) => SEARCH_GROUP_KINDS.filter((k) => isMissing(found.groups[k]));

export type KindSearch =
  /** `before`: what the previous search found, until this one has something to show. */
  | { state: "searching"; before: SearchGroupDto | null }
  | { state: "found"; group: SearchGroupDto }
  | { state: "failed"; rateLimited: boolean };

export interface GroupedSearch {
  kinds: Record<SearchGroupKind, KindSearch>;
  fileText: boolean;
  /** A request is out and some kind is still missing. */
  waiting: boolean;
  invalidTags: boolean;
  /** Searches the kinds that failed again. */
  retry: () => void;
}

/**
 * Debouncing is done by the caller. Each kind goes into the cache when its line arrives, so the kinds show in the order they
 * are done. `retry: false` and no focus or reconnect refetch: every request counts against the search rate limit. The key has
 * the user id because logging out doesn't clear the cache.
 */
export function useGroupedSearch({ text, tagIds = NO_TAG_IDS, enabled: wanted = true }: { text: string; tagIds?: readonly string[]; enabled?: boolean }): GroupedSearch {
  const queryClient = useQueryClient();
  const userId = queryClient.getQueryData<UserDto | null>(SESSION_QUERY_KEY)?.id ?? null;
  const queryKey = ["searchGroups", userId, text, [...tagIds].sort().join(",")];
  const enabled = wanted && searchProblem(text) === null;
  const q = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<FoundGroups> => {
      const old = queryClient.getQueryData<FoundGroups>(queryKey);
      const missing = old === undefined ? [] : missingKinds(old);
      let found: FoundGroups = { groups: { ...old?.groups }, fileText: old?.fileText ?? true };
      const put = (next: Partial<FoundGroups>) => {
        if (signal.aborted) return;
        found = { ...found, ...next };
        queryClient.setQueryData(queryKey, found);
      };
      if (missing.length > 0) {
        const kept = { ...found.groups };
        for (const k of missing) delete kept[k];
        put({ groups: kept });
      }
      const arrived = new Set<SearchGroupKind>();
      try {
        await streamGroups({ q: text, kinds: missing.length > 0 ? missing : SEARCH_GROUP_KINDS, tagIds, limit: SEARCH_LIMIT_DEFAULT }, signal, {
          group: (g) => {
            arrived.add(g.kind);
            put({ groups: { ...found.groups, [g.kind]: g } });
          },
          fileText: (fileText) => put({ fileText }),
        });
      } catch (err) {
        // Cut off halfway: what arrived stays, and the kinds that didn't show as failed.
        if (signal.aborted || arrived.size === 0) throw err;
      }
      return found;
    },
    enabled,
    staleTime: (query) => (query.state.data !== undefined && missingKinds(query.state.data).length === 0 ? 30_000 : 0),
    retry: false,
    // Paused while offline, it would look like a search that never ends.
    networkMode: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { data, isFetching, error, refetch } = q;
  const lastRef = useRef<FoundGroups | null>(null);
  useEffect(() => {
    if (data !== undefined && !isFetching) lastRef.current = data;
  }, [data, isFetching]);

  const over = enabled && !isFetching && (data !== undefined || error !== null);
  const kindOf = (kind: SearchGroupKind): KindSearch => {
    const group = data?.groups[kind];
    if (group !== undefined && group.failed !== true) return { state: "found", group };
    if (over) return { state: "failed", rateLimited: isRateLimited(error) };
    const before = lastRef.current?.groups[kind];
    return { state: "searching", before: before === undefined || before.failed === true ? null : before };
  };
  const kinds = { note: kindOf("note"), attachment: kindOf("attachment"), library: kindOf("library") };
  return {
    kinds,
    fileText: data?.fileText ?? true,
    waiting: enabled && SEARCH_GROUP_KINDS.some((k) => kinds[k].state === "searching"),
    invalidTags: isInvalidTags(error) && !isFetching,
    retry: () => void refetch(),
  };
}

export type MoreTrouble = "timedOut" | "rateLimited" | "failed" | "outdated";

/** The pages after the ones a list came with; nothing is asked for until `fetchMore`. */
export interface More<T> {
  items: T[];
  hasMore: boolean;
  fetching: boolean;
  /** Why the last `fetchMore` brought nothing; it can be called again, except when "outdated": only a new search helps then. */
  trouble: MoreTrouble | null;
  fetchMore: () => void;
}

interface MorePage<T> {
  items: T[];
  nextCursor: string | null;
  trouble: MoreTrouble | null;
}

/** The cursor, a tag or the document is no longer valid for this person. */
const isOutdated = (err: unknown) => err instanceof ApiFail && (err.status === 400 || err.status === 404);

function troubleOf(err: unknown): MoreTrouble {
  if (isRateLimited(err)) return "rateLimited";
  return isOutdated(err) ? "outdated" : "failed";
}

function useMore<T>(key: readonly unknown[], cursor: string | null, load: (cursor: string, signal: AbortSignal) => Promise<MorePage<T>>): More<T> {
  const queryClient = useQueryClient();
  const userId = queryClient.getQueryData<UserDto | null>(SESSION_QUERY_KEY)?.id ?? null;
  const q = useInfiniteQuery({
    queryKey: ["searchMore", userId, ...key, cursor],
    queryFn: async ({ pageParam, signal }) => {
      try {
        return await load(pageParam, signal);
      } catch (err) {
        // So that typing the same search again really searches again.
        if (isOutdated(err)) void queryClient.invalidateQueries({ queryKey: ["searchGroups", userId], refetchType: "none" });
        throw err;
      }
    },
    initialPageParam: cursor ?? "",
    getNextPageParam: (last) => last.nextCursor,
    enabled: false,
    retry: false,
    networkMode: "always",
  });
  const pages = q.data?.pages ?? [];
  const last = pages.at(-1);
  return {
    items: pages.flatMap((p) => p.items),
    hasMore: (last === undefined ? cursor : last.nextCursor) !== null,
    fetching: q.isFetching,
    trouble: q.isFetching ? null : q.isError ? troubleOf(q.error) : (last?.trouble ?? null),
    fetchMore: () => void q.fetchNextPage(),
  };
}

export function useMoreResults({ kind, text, tagIds, cursor }: { kind: SearchGroupKind; text: string; tagIds: readonly string[]; cursor: string | null }): More<SearchResultDto> {
  return useMore(["results", kind, text, [...tagIds].sort().join(",")], cursor, async (from, signal) => {
    const { groups } = await api<SearchGroupsDto>(groupsPath({ q: text, kinds: [kind], tagIds, limit: SEARCH_LIMIT_DEFAULT, cursor: from }), { signal });
    const group = groups.find((g) => g.kind === kind);
    if (group === undefined || group.failed === true) return { items: [], nextCursor: from, trouble: "failed" };
    // A list of name matches only is `timedOut` on every page, so only a page that brought nothing is worth a word.
    return { items: group.results, nextCursor: group.nextCursor, trouble: group.timedOut === true && group.results.length === 0 ? "timedOut" : null };
  });
}

export function useMorePlaces({ kind, id, text, cursor }: { kind: SearchGroupKind; id: string; text: string; cursor: string | null }): More<SearchPlaceDto> {
  return useMore(["places", kind, id, text], cursor, async (from, signal) => {
    const params = new URLSearchParams({ q: text, kind, id, limit: String(SEARCH_PLACES_LIMIT_DEFAULT), cursor: from });
    const page = await api<SearchPlacesDto>(`/api/search/places?${params.toString()}`, { signal });
    return { items: page.places, nextCursor: page.nextCursor, trouble: page.timedOut === true ? "timedOut" : null };
  });
}

const PICKER_RETRY_MS = 500;

/** `searchNotes` has already asked again after a 429, and a search the server gave up on (503) would take as long again. */
export function retryNoteSearch(failures: number, err: unknown): boolean {
  return failures < 3 && !(err instanceof ApiFail && (err.status === 429 || err.status === 503));
}

/** For the pickers: the notes that match, best first. Text the server would refuse finds nothing. */
export async function searchNotes(text: string, signal?: AbortSignal): Promise<NoteDto[]> {
  if (searchProblem(text) !== null) return [];
  const path = groupsPath({ q: text, kinds: ["note"], tagIds: NO_TAG_IDS, limit: SEARCH_LIMIT_MAX });
  const send = () => api<SearchGroupsDto>(path, signal ? { signal } : {});
  let found: SearchGroupsDto;
  try {
    found = await send();
  } catch (err) {
    // A newer search by the same person, in the sidebar or another tab, takes the place of one still waiting for its turn.
    if (!isRateLimited(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, PICKER_RETRY_MS));
    if (signal?.aborted) throw err;
    found = await send();
  }
  const group = found.groups.find((g) => g.kind === "note");
  if (group === undefined || group.failed === true || group.timedOut === true) throw new ApiFail(503, "internal", "The notes weren't fully searched");
  return group.results.flatMap((r) => (r.kind === "note" ? [r.note] : []));
}
