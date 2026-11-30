import { Extension } from "@tiptap/core";
import { INLINE_IMAGE_TYPE } from "@knotebook/shared";
import type { EditorView } from "prosemirror-view";
import { createPmPlugin } from "@/collab/pm-plugin";
import { peekDropPoint, peekDropPointMoved } from "@/collab/columns/paste-rule";
import { isInTableParagraph } from "./insert";

type PMNode = EditorView["state"]["doc"];
type Slice = ReturnType<PMNode["slice"]>;
type Fragment = PMNode["content"];

type SliceCtor = new (content: Fragment, openStart: number, openEnd: number) => Slice;
type FragmentCtor = { from(nodes: PMNode[]): Fragment };

// A cell image's parent inside the slice: whole tables (copied or dragged) keep `tableParagraph`, while text copied out of a cell parses as `paragraph`.
const leavesCell = (node: PMNode, parent: PMNode | null) =>
  node.type.name === INLINE_IMAGE_TYPE && node.attrs.url !== "" && parent?.type.name !== "tableParagraph";

function linkLabel(node: PMNode): string {
  const name = node.attrs.name as string;
  if (name !== "") return name;
  const url = node.attrs.url as string;
  return url.split(/[?#]/)[0]!.split("/").filter(Boolean).pop() ?? url;
}

function hasLeavingImage(fragment: Fragment): boolean {
  let found = false;
  fragment.descendants((node, _pos, parent) => {
    if (!found && leavesCell(node, parent)) found = true;
    return !found;
  });
  return found;
}

function linkImages(fragment: Fragment, parent: PMNode | null, view: EditorView): Fragment {
  const { schema } = view.state;
  const nodes: PMNode[] = [];
  fragment.forEach((node) => {
    if (leavesCell(node, parent)) {
      const link = schema.marks.link!.create({ href: node.attrs.url });
      nodes.push(schema.text(linkLabel(node), link.addToSet(node.marks)));
    } else {
      nodes.push(node.isLeaf || node.isText ? node : node.copy(linkImages(node.content, node, view)));
    }
  });
  return (fragment.constructor as unknown as FragmentCtor).from(nodes);
}

/**
 * A drag of a text selection inside one cell carries `selection.content()`, so its images keep their `tableParagraph` parent although only
 * that paragraph's inline content lands outside the cell. A selection crossing the cell edge isn't unwrapped: PM rebuilds the table from it.
 */
function insideOneCellParagraph(slice: Slice): Fragment | null {
  if (slice.openStart === 0 || slice.openStart !== slice.openEnd) return null;
  let content = slice.content;
  let parent: PMNode | null = null;
  for (let depth = 0; depth < slice.openStart; depth++) {
    if (content.childCount !== 1) return null;
    parent = content.firstChild!;
    content = parent.content;
  }
  return parent?.type.name === "tableParagraph" ? content : null;
}

const isLoneImage = (content: Fragment | null): boolean => content?.childCount === 1 && leavesCell(content.firstChild!, null);

export function cellImagesLeavingCells(slice: Slice, view: EditorView): Slice {
  // Peek, not take: the columns paste rule runs next and needs the same drop point.
  const target = view.state.doc.resolve(peekDropPoint() ?? view.state.selection.from);
  const inner = insideOneCellParagraph(slice);
  // A gutter drop's point is moved onto the nearest block, possibly into another table's cell, while the pointer and the drop cursor were
  // outside any cell; so a lone image leaves as an image block there. Text with images still lands at the moved point, as text alone does.
  const lone = isLoneImage(inner ?? (slice.openStart === 0 && slice.openEnd === 0 ? slice.content : null));
  if (isInTableParagraph(target) && !(lone && peekDropPointMoved())) return slice;
  if (inner && hasLeavingImage(inner)) slice = new (slice.constructor as SliceCtor)(inner, 0, 0);
  else if (!hasLeavingImage(slice.content)) return slice;

  const newSlice = (content: Fragment) => new (slice.constructor as SliceCtor)(content, slice.openStart, slice.openEnd);
  const only = slice.content.firstChild;
  if (slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1 && only && leavesCell(only, null)) {
    const { nodes } = view.state.schema;
    const image = nodes.image!.create({ url: only.attrs.url, name: only.attrs.name, previewWidth: only.attrs.width });
    return newSlice((slice.content.constructor as unknown as FragmentCtor).from([nodes.blockContainer!.create(null, image)]));
  }
  return newSlice(linkImages(slice.content, null, view));
}

export function createCellImageLeaveExtension(): Extension {
  return Extension.create({
    name: "knotebookCellImageLeave",
    addProseMirrorPlugins() {
      return [createPmPlugin({ props: { transformPasted: cellImagesLeavingCells } }) as never];
    },
  });
}
