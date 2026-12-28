import { codeForLoadingDiagrams, dropOutsideMedia, framesToCode, onlyEmptyParagraphs, wikilinkHref, wikilinkPropsFromLink, type ChatNoteDto } from "@knotebook/shared";
import type { NewNoteVia } from "../../../notes/editing/write-service.js";

export const CHAT_AGENT_LABEL = "AI-chat";

export type ChatNoteSource = ChatNoteDto["sources"][number];

type Block = Exclude<ReturnType<NewNoteVia["rewrite"]>, "empty">[number];

const text = (t: string) => ({ type: "text", text: t, styles: {} });

/** A block and not Markdown, so neither an unclosed fence in the content nor Markdown in a title can change it. */
function sourceLine(sources: readonly ChatNoteSource[], title: string): Block {
  const chinese = /\p{Script=Han}/u.test(title);
  const links = sources.flatMap((s, i) => {
    const link = { type: "wikilink", props: wikilinkPropsFromLink({ text: s.title, href: wikilinkHref(s.noteId, ""), target: { id: s.noteId, title: s.title }, anchorBlockId: "" }) };
    return i === 0 ? [link] : [text(chinese ? "、" : ", "), link];
  });
  return { type: "paragraph", content: [text(chinese ? "整理自：" : "Sources: "), ...links], children: [] };
}

/**
 * How chat writes a new note. `sources`: only notes the person can read now. `groupId`: the group the note goes into; sources from elsewhere aren't named in it, since its readers may not know of them.
 * `leftOut` is the number of outside media removed, known once the note has been written or refused.
 */
export function chatNoteVia(input: { sources: readonly ChatNoteSource[]; title: string; groupId: string | null; base: string }): { via: NewNoteVia; leftOut(): number } {
  const groupId = input.groupId?.toLowerCase() ?? null;
  const named = groupId === null ? input.sources : input.sources.filter(s => s.groupId === groupId);
  let leftOut = 0;
  return {
    via: {
      agentLabel: CHAT_AGENT_LABEL,
      rewrite: parsed => {
        const { blocks, dropped } = dropOutsideMedia(parsed, input.base);
        leftOut = dropped;
        // Not `dropped > 0`: media without an address is removed uncounted.
        if (blocks !== parsed && onlyEmptyParagraphs(blocks)) return "empty";
        const safe = codeForLoadingDiagrams(framesToCode(blocks));
        return named.length === 0 ? safe : [...safe, sourceLine(named, input.title)];
      },
    },
    leftOut: () => leftOut,
  };
}
