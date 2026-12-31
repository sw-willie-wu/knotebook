import i18n from "@/i18n";
import en from "./header-buttons.en.json";
import zhTW from "./header-buttons.zh-TW.json";

// Kept out of the entry bundle: only the settings page reads these. The navigation label is in the main JSON.
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
export const HEADER_BUTTONS_STRINGS_READY = true;
