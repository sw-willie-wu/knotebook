import type { TFunction } from "i18next";
import { SEARCH_QUERY_MAX, SEARCH_TERMS_MAX } from "@knotebook/shared";
import type { SearchProblem } from "@/api/search";
import "@/i18n/search-results-strings";

export function searchProblemText(t: TFunction, problem: SearchProblem): string {
  return t(`searchResults.problem.${problem}`, { max: problem === "too_long" ? SEARCH_QUERY_MAX : SEARCH_TERMS_MAX });
}
