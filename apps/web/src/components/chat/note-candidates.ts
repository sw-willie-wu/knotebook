import type { TFunction } from "i18next";
import { SEARCH_LIMIT_MAX } from "@knotebook/shared";
import { retryNoteSearch, searchProblem } from "@/api/search";
import type { ReferencesOwner } from "@/components/references/owner";
import { searchProblemText } from "@/lib/search-problem-text";

/** What the note pickers that use `searchNotes` have in common. */
export function searchedNoteCandidates(t: TFunction): Omit<ReferencesOwner["noteCandidates"], "queryKey" | "fetch"> {
  return {
    limit: SEARCH_LIMIT_MAX,
    needsQuery: true,
    retry: retryNoteSearch,
    problemOf: (q) => {
      const problem = searchProblem(q);
      return problem === null ? null : searchProblemText(t, problem);
    },
  };
}
