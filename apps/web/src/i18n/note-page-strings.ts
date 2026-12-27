import i18n from "@/i18n";
import en from "./note-page.en.json";
import zhTW from "./note-page.zh-TW.json";

// Lazy bundle (an entry-bundle import fails scripts/check-bundle-size.mjs via NOTE_PAGE_I18N_MARKER): strings for UI that is only reachable through the
// note page chunk or the transfer dialog. Import it from `pages/note-view/NoteView.tsx` and `components/share/GroupTransferDialog.tsx`
// only; a component reachable from the entry bundle must keep its keys in the main JSON.
// addResourceBundle mutates the main JSON module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const NOTE_PAGE_STRINGS_READY = true;
