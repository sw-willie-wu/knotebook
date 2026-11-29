import { INLINE_IMAGE_DEFAULT_WIDTH } from "@knotebook/shared";
import { asUndoStep } from "@/collab/columns/undo-step";
import type { PasteTargetEditor } from "@/collab/paste";
import { insertInlineImages, isInTableParagraph } from "./insert";

type AnyEditor = Parameters<typeof insertInlineImages>[0];

// Must run before BlockNote parses the paste: its `transformPasted` drops an image block pasted into a table cell.
export function pasteImageBlockIntoCell(editor: PasteTargetEditor, data: DataTransfer | null): boolean {
  if (!data || !Array.from(data.types ?? []).includes("blocknote/html")) return false;
  if (!editor.transact(({ selection }) => isInTableParagraph(selection.$from))) return false;

  const blocks = editor.tryParseHTMLToBlocks(data.getData("blocknote/html"));
  if (blocks.length !== 1) return false;
  const [block] = blocks;
  const url = block?.props?.url;
  if (block?.type !== "image" || typeof url !== "string" || url === "" || (block.children?.length ?? 0) > 0) return false;
  const name = typeof block.props?.name === "string" ? block.props.name : "";

  const target = editor as unknown as AnyEditor;
  // The natural width of a pasted image isn't known yet.
  return asUndoStep(target, () => insertInlineImages(target, null, [{ url, name, width: INLINE_IMAGE_DEFAULT_WIDTH }]));
}
