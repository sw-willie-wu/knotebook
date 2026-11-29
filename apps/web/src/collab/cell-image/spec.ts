import { createInlineImageNode, createInlineImageSpec } from "@knotebook/shared";
import { createCellImageNodeView } from "./node-view";

const node = createInlineImageNode(window.location.href).extend({
  addNodeView() {
    // BlockNote configures every inline content node with `{ editor }`, so the BlockNote editor (not tiptap's) is in the options.
    return (props) => createCellImageNodeView(props, this.options.editor);
  },
});

export const inlineImageSpec = createInlineImageSpec(window.location.href, node);
