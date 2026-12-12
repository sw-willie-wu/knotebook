import i18n from "@/i18n";
import en from "./ai-edits.en.json";
import zhTW from "./ai-edits.zh-TW.json";

// Only `AiEditsDialog` uses these, and NotePage imports it statically, so the strings ride in the NotePage chunk instead of the entry
// (scripts/check-bundle-size.mjs fails when its marker reaches the entry). The ⋮ item stays in the main JSON as `note.menu.aiEdits`.
// Target labels repeat the references pack's wording under other key names: that pack's marker is a key name searched for in the
// NotePage chunk, so sharing a key name would look like the references pack leaking there.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const AI_EDITS_STRINGS_READY = true;
