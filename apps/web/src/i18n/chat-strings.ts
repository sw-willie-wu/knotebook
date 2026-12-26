import i18n from "@/i18n";
import en from "./chat.en.json";
import zhTW from "./chat.zh-TW.json";

// Lazy bundle: imported only by the chat chunk, never from an entry-bundle file. addResourceBundle mutates the main JSON
// module objects (i18next doesn't clone resources), so tests read the main JSON via `?raw`.
// `true, false`: deep merge, never overwriting main keys (idempotent).
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const CHAT_STRINGS_READY = true;
