import { useCallback } from "react";
import { useBlockNoteEditor, useComponentsContext, useDictionary, useEditorState } from "@blocknote/react";
import { isCellImageSelection } from "@/collab/cell-image/insert";
import { Trash } from "@/components/ui/icons";

export function KnotebookCellImageDeleteButton() {
  const dict = useDictionary();
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor();

  const editable = useEditorState({
    editor,
    selector: ({ editor: current }) => (current.isEditable ? true : undefined),
  });

  const onClick = useCallback(() => {
    editor.focus();
    editor.transact((tr) => {
      if (isCellImageSelection(tr)) tr.deleteSelection();
    });
  }, [editor]);

  if (editable === undefined) return null;
  const tooltip = dict.formatting_toolbar.file_delete.tooltip["image"];
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      data-kb-cell-image-delete=""
      label={tooltip}
      mainTooltip={tooltip}
      icon={<Trash className="h-4 w-4" />}
      onClick={onClick}
    />
  );
}
