import type { BlockNoteEditor } from "@blocknote/core";
import { isTextSelection } from "@tiptap/core";
import { INLINE_IMAGE_DEFAULT_WIDTH } from "@knotebook/shared";
import type { EditorView } from "prosemirror-view";
import type { EditorRef } from "@/components/wikilink/menu";
import { asUndoStep } from "@/collab/columns/undo-step";
import { startCellImageUpload, type CreateUploadFileOptions } from "@/uploads/upload-file";
import { insertInlineImages, isInTableParagraph } from "./insert";
import { newUploadKey } from "./upload-key";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;
type ResolvedPos = EditorView["state"]["selection"]["$from"];

// A batch with any other file is left whole to the existing file-block insertion after the table.
function imageFiles(data: DataTransfer | null | undefined): File[] | null {
  const files = data?.files ? Array.from(data.files as ArrayLike<File>) : [];
  return files.length > 0 && files.every((file) => file.type.startsWith("image/")) ? files : null;
}

function tableBlockId($cell: ResolvedPos): string {
  for (let depth = $cell.depth; depth > 0; depth--) {
    const node = $cell.node(depth);
    if (node.type.name === "blockContainer") return String(node.attrs.id);
  }
  return "";
}

// The paste and drop handlers check the target before calling this: `asUndoStep` sets undo boundaries even when nothing is inserted,
// which would split the typing before an ordinary image paste.
export function placeAndUpload(editor: AnyEditor, deps: CreateUploadFileOptions, at: number | null, $target: ResolvedPos, files: File[]): boolean {
  const keys = files.map(() => newUploadKey());
  const items = files.map((file, i) => ({ url: "", name: file.name, width: INLINE_IMAGE_DEFAULT_WIDTH, uploadKey: keys[i]! }));
  if (!asUndoStep(editor, () => insertInlineImages(editor, at, items))) return false;
  const tableId = tableBlockId($target);
  files.forEach((file, i) => startCellImageUpload(deps, file, tableId, keys[i]!));
  return true;
}

// The inner handlers run first: a transfer the media blocking refuses never becomes a placeholder.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- handlers type `view` differently (`unknown` / EditorView); this only passes it through
export function withCellImageFiles<T extends { paste: (view: any, e: ClipboardEvent) => boolean; drop: (view: any, e: DragEvent) => boolean }>(
  editorRef: EditorRef,
  deps: CreateUploadFileOptions,
  events: T,
): T {
  return {
    ...events,
    paste: (view: EditorView | null, event: ClipboardEvent) => {
      if (events.paste(view, event)) return true;
      const editor = editorRef.current;
      if (!editor || !view || !editor.isEditable || !view.editable) return false;
      const files = imageFiles(event.clipboardData);
      const { selection } = view.state;
      if (!files || !isTextSelection(selection) || !isInTableParagraph(selection.$from) || !selection.$from.sameParent(selection.$to)) return false;
      if (!placeAndUpload(editor, deps, null, selection.$from, files)) return false;
      event.preventDefault();
      return true;
    },
    drop: (view: EditorView | null, event: DragEvent) => {
      if (events.drop(view, event)) return true;
      const editor = editorRef.current;
      if (!editor || !view || !editor.isEditable || !view.editable || view.dragging != null) return false;
      const files = imageFiles(event.dataTransfer);
      if (!files) return false;
      let pos: number | undefined;
      try {
        pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
      } catch {
        return false;
      }
      if (pos === undefined) return false;
      const $pos = view.state.doc.resolve(pos);
      if (!isInTableParagraph($pos) || !placeAndUpload(editor, deps, pos, $pos, files)) return false;
      event.preventDefault();
      view.focus();
      return true;
    },
  };
}
