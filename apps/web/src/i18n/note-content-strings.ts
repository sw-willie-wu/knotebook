import i18n from "@/i18n";
import en from "./note-content.en.json";
import zhTW from "./note-content.zh-TW.json";

// Lazy bundle (an entry-bundle import fails scripts/check-bundle-size.mjs): controls drawn in or over a note's content (diagrams, zoom, outline,
// block and link toolbars, presentation) on the note page, the public page and the trash preview. Every file that reads one of these keys
// imports this module itself (pinned by lazy-packs-copy.test.ts), because those pages load the same components through different chunks.
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const NOTE_CONTENT_STRINGS_READY = true;
