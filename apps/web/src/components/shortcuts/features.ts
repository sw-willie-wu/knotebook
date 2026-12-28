/**
 * Topics of the Help window's Features section. Each topic has `i18n/shortcuts.*.json` strings at
 * `helpGuide.features.topics.<id>` (`name`, and one string per entry of `lines` under `lines.<line>`), and `guide` is the page under `docs/` its "Full guide" link opens.
 * Only imported by `ShortcutsLazy.tsx` and tests, so the topic data stays out of the entry bundle.
 */
export interface FeatureTopic {
  id: string;
  guide: string;
  lines: readonly string[];
}

export const FEATURE_TOPICS = [
  { id: "knowledge", guide: "knowledge.md", lines: ["status", "fields", "index", "admin"] },
  { id: "references", guide: "references.md", lines: ["what", "add", "remove", "library", "files"] },
  { id: "comments", guide: "comments.md", lines: ["thread", "passage", "keys", "notifications"] },
] as const satisfies readonly FeatureTopic[];

export type FeatureTopicId = (typeof FEATURE_TOPICS)[number]["id"];
