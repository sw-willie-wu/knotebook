// `before` is the character just before a text leaf in the answer, for `segmentChatText`. No `text` leaf is empty.
export type MdInline =
  | { k: "text"; text: string; before?: string }
  | { k: "code"; text: string }
  | { k: "em" | "strong" | "del"; children: MdInline[] }
  | { k: "br" };

// `source` is a block shown as written.
export type MdBlock =
  | { k: "p"; children: MdInline[] }
  | { k: "h"; level: 1 | 2 | 3 | 4 | 5 | 6; children: MdInline[] }
  | { k: "code"; text: string; info: string }
  | { k: "quote"; children: MdBlock[] }
  | { k: "list"; ordered: boolean; start: number | null; tight: boolean; items: MdBlock[][] }
  | { k: "hr" }
  | { k: "table"; align: ("left" | "center" | "right" | null)[]; head: MdInline[][]; rows: MdInline[][][] }
  | { k: "source"; text: string };

export interface AnswerTree {
  blocks: { src: string; block: MdBlock }[];
}
