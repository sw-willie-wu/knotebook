import i18n from "@/i18n";
import en from "./search-help.en.json";
import zhTW from "./search-help.zh-TW.json";

// Lazy bundle: import only from `components/sidebar/SearchHelp.tsx`.
i18n.addResourceBundle("en", "translation", en, true, false);
i18n.addResourceBundle("zh-TW", "translation", zhTW, true, false);
