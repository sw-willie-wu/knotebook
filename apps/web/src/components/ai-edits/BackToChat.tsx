import { useRef, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router";
import { ChevronLeft } from "@/components/ui/icons";
import { isPlainLeftClick } from "@/components/wikilink/useWikilinkClick";
import "@/i18n/note-page-strings";
import { chatPath } from "@/lib/chat-path";
import { chatHistoryIdx, readFromChat } from "@/lib/chat-return";

/** Phone only, where the conversation isn't beside the note. Nothing when the note wasn't opened from one. */
export function BackToChat() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { state } = useLocation();
  const pressed = useRef(false);
  const source = readFromChat(state);
  if (source === null) return null;
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainLeftClick(event)) return;
    const here = chatHistoryIdx();
    // The link itself then puts the conversation in the note's place.
    if (source.idx === null || here === null || source.idx >= here) return;
    event.preventDefault();
    // A second press before the history has moved would go back one entry too many.
    if (pressed.current) return;
    pressed.current = true;
    void navigate(source.idx - here);
  };
  return (
    <Link to={chatPath(source.id)} replace onClick={onClick} className="order-first flex min-h-11 shrink-0 items-center gap-1 pl-2.5 pr-1 text-sm text-brand-on-soft">
      <ChevronLeft aria-hidden="true" className="h-4 w-4" />
      {t("editSuggestions.backToChat")}
    </Link>
  );
}
