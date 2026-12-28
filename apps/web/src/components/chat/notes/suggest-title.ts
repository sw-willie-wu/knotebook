import { parseAnswerTree } from "../answer-markdown";
import type { MdBlock, MdInline } from "../answer-tree";
import { segmentChatText } from "../chat-text";

const SUGGESTED_TITLE_MAX = 60;

function inlineText(nodes: readonly MdInline[], origin: string): string {
  return nodes
    .map((n) => {
      if (n.k === "br") return "\n";
      if (n.k === "code") return n.text;
      if (n.k === "text") {
        return segmentChatText(n.text, origin, n.before)
          .map((s) => s.text)
          .join("");
      }
      return inlineText(n.children, origin);
    })
    .join("");
}

function firstLine(text: string): string {
  const lines = text.split(/[\r\n\v\f\u0085\u2028\u2029]/).map((line) => line.replace(/\s+/g, " ").trim());
  return lines.find((line) => line !== "") ?? "";
}

function firstOf<T>(items: readonly T[], lineOf: (item: T) => string): string {
  for (const item of items) {
    const line = lineOf(item);
    if (line !== "") return line;
  }
  return "";
}

function blockLine(block: MdBlock, origin: string): string {
  switch (block.k) {
    case "p":
    case "h":
      return firstLine(inlineText(block.children, origin));
    case "code":
    case "source":
      return firstLine(block.text);
    case "quote":
      return firstOf(block.children, (b) => blockLine(b, origin));
    case "list":
      return firstOf(block.items.flat(), (b) => blockLine(b, origin));
    case "table":
      return firstOf([block.head, ...block.rows].flat(), (cell) => firstLine(inlineText(cell, origin)));
    case "hr":
      return "";
  }
}

/** The answer's first heading, else its first line, without Markdown marks. */
export function suggestTitle(text: string, origin: string = window.location.origin): string {
  const blocks = parseAnswerTree(text)?.blocks.map((b) => b.block);
  const line =
    blocks === undefined
      ? firstLine(text)
      : firstOf([...blocks.filter((b) => b.k === "h"), ...blocks], (b) => blockLine(b, origin));
  return Array.from(line).slice(0, SUGGESTED_TITLE_MAX).join("").trim();
}
