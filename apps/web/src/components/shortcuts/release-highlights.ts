/**
 * No imports: the help dialog chunk reads this file and must not pull other chunks in.
 * `RELEASE_HIGHLIGHTS` lists the three latest released versions, newest first. The release PR adds an entry for the new version
 * on top and drops the oldest; each item (`id`) has bilingual strings at `helpGuide.whatsNew.items.<id>.title`/`.desc` in
 * `i18n/shortcuts.*.json`, removed together with the item (`release-highlights.guard.test.ts` requires both languages and flags leftover strings).
 * `topic` links an item to a Features topic; `guide` is a docs page (anchor allowed) for a "Full guide" link.
 * Admin-only features set `adminOnly: true` and are filtered out for other users by `visibleHighlightItems`.
 * The newest `version` must not be below `apps/web/package.json`'s version, and versions must descend.
 */
export interface HighlightItem {
  id: string;
  adminOnly?: boolean;
  topic?: "knowledge" | "references" | "comments";
  guide?: string;
}

export interface ReleaseHighlights {
  version: string;
  items: readonly HighlightItem[];
}

export const RELEASE_HIGHLIGHTS: readonly ReleaseHighlights[] = [
  {
    version: "0.21.0",
    items: [{ id: "references", topic: "references", guide: "references.md" }, { id: "browserNotifications", guide: "browser-notifications.md" }, { id: "copyButton" }],
  },
  {
    version: "0.20.0",
    items: [{ id: "tableImages", guide: "table-images.md" }, { id: "math", guide: "math.md" }, { id: "shareNotices", topic: "comments" }],
  },
  {
    version: "0.19.0",
    items: [{ id: "knowledgeStatus", topic: "knowledge" }, { id: "comments", topic: "comments" }, { id: "fileBlocks" }, { id: "searchKeywords" }],
  },
];

export function visibleHighlightItems(items: readonly HighlightItem[], isSiteAdmin: boolean): HighlightItem[] {
  return items.filter((item) => isSiteAdmin || item.adminOnly !== true);
}
