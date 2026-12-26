import "@/i18n/note-content-strings";
import i18n from "@/i18n";
import { BLOCK_COPY_ATTR, COPIED_FEEDBACK_MS, copyBlockSource } from "@/components/block-copy/copy-source";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple, repo convention
type AnyEditor = any;
type RenderOutput = {
  dom: HTMLElement | DocumentFragment;
  contentDOM?: HTMLElement;
  destroy?: () => void;
  stopEvent?: (event: Event) => boolean;
  ignoreMutation?: (mutation: MutationRecord | { type: "selection"; target: Node }) => boolean;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
type RenderableSpec = { implementation: { render: (this: any, block: any, editor: any) => any } };

const SVG_NS = "http://www.w3.org/2000/svg";
type Shape = [tag: string, attrs: Record<string, string>];
// Same shapes as `Copy` and `Check` in components/ui/icons.tsx (lucide, ISC).
const COPY_ICON: Shape[] = [
  ["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }],
  ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }],
];
const CHECK_ICON: Shape[] = [["path", { d: "M20 6 9 17l-5-5" }]];

function icon(shapes: Shape[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  const attrs = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  svg.setAttribute("class", "h-3.5 w-3.5");
  for (const [tag, shapeAttrs] of shapes) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(shapeAttrs)) shape.setAttribute(k, v);
    svg.append(shape);
  }
  return svg;
}

/** The code as stored in the document: the DOM would also hold co-editors' cursor labels. */
export function codeBlockText(editor: AnyEditor, blockId: string): string {
  let block: { content?: unknown } | undefined;
  try {
    block = editor.getBlock(blockId);
  } catch {
    return "";
  }
  if (!Array.isArray(block?.content)) return "";
  return block.content.map((item: { text?: unknown }) => (typeof item.text === "string" ? item.text : "")).join("");
}

export function createCodeCopyButton(getText: () => string): { button: HTMLButtonElement; destroy: () => void } {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "block-control";
  button.setAttribute(BLOCK_COPY_ATTR, "");
  let copied = false;
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const paint = () => {
    const label = i18n.t(copied ? "note.blockCopy.copied" : "note.blockCopy.copy");
    button.setAttribute("aria-label", label);
    button.title = label;
    button.replaceChildren(icon(copied ? CHECK_ICON : COPY_ICON));
  };
  paint();
  // A focused button would take focus, and with it the caret, away from the editor; a prevented mousedown is also one ProseMirror ignores.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    void copyBlockSource(getText()).then((ok) => {
      if (!ok || !alive) return;
      copied = true;
      paint();
      clearTimeout(timer);
      timer = setTimeout(() => {
        copied = false;
        paint();
      }, COPIED_FEEDBACK_MS);
    });
  });
  return {
    button,
    destroy: () => {
      alive = false;
      clearTimeout(timer);
    },
  };
}

/**
 * Adds the copy button (#634) to the code block's node view, after the language picker, whose wrapper becomes a
 * `.block-control-group` (`index.css` lays the two out). "dom" renders (clipboard HTML, export) get no button.
 */
export function withCodeBlockCopyButton<Spec extends RenderableSpec>(spec: Spec): Spec {
  const render = spec.implementation.render;
  return {
    ...spec,
    implementation: {
      ...spec.implementation,
      render(this: { renderType?: string } | undefined, block: { id: string }, editor: AnyEditor) {
        const output: RenderOutput = render.call(this, block, editor);
        if (this?.renderType !== "nodeView" || !(output.dom instanceof HTMLElement)) return output;
        let group = output.dom.querySelector<HTMLElement>(":scope > div");
        if (group === null) {
          group = document.createElement("div");
          group.contentEditable = "false";
          output.dom.prepend(group);
        }
        group.classList.add("block-control-group");
        const copy = createCodeCopyButton(() => codeBlockText(editor, block.id));
        group.append(copy.button);
        const inButton = (target: EventTarget | Node | null) => target instanceof Node && copy.button.contains(target);
        return {
          ...output,
          // Keeps the button's key presses and clicks away from the editor's own handlers (Enter would split the block).
          stopEvent: (event: Event) => inButton(event.target),
          // The icon and label swaps are not document changes; unignored, ProseMirror would re-read the block.
          ignoreMutation: (mutation: MutationRecord | { type: "selection"; target: Node }) => mutation.type !== "selection" && inButton(mutation.target),
          destroy: () => {
            copy.destroy();
            output.destroy?.();
          },
        };
      },
    },
  } as Spec;
}
