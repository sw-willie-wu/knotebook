import { useEffect, useRef, useState, type JSX } from "react";
import { createReactBlockSpec, type ReactCustomBlockRenderProps } from "@blocknote/react";
import { FRAME_LANGUAGE, frameBlockConfig } from "@knotebook/shared";
import { consumeFrameEdit, peekFrameEdit } from "./auto-edit";
import { FrameView } from "./FrameView";

export { FRAME_LANGUAGE, frameBlockConfig };

/**
 * The source is a JSX text child, so React escapes it and nothing in it becomes markup. Must stay byte-identical to the
 * headless spec in `note-schema-config.ts` (class, then `data-language`), which the server's Markdown read uses.
 */
export function FrameExternalHTML({ html }: { html: unknown }): JSX.Element {
  return (
    <pre>
      <code className={`language-${FRAME_LANGUAGE}`} data-language={FRAME_LANGUAGE}>
        {typeof html === "string" ? html : ""}
      </code>
    </pre>
  );
}

type FrameRenderProps = ReactCustomBlockRenderProps<typeof frameBlockConfig>;

/** `updateBlock` throws if a remote peer deleted the block meanwhile; swallowed because there is nowhere left to write. */
export function commitFrameProps(
  editor: FrameRenderProps["editor"],
  block: FrameRenderProps["block"],
  props: { html?: string; height?: number },
): void {
  try {
    editor.updateBlock(block, { props });
  } catch {
    /* block deleted remotely */
  }
}

function FrameBlock({ block, editor }: FrameRenderProps): JSX.Element {
  const [initiallyEditing] = useState(() => peekFrameEdit(block.id));
  useEffect(() => consumeFrameEdit(block.id), [block.id]);
  // Only the editor that opened by itself hands focus back: the textarea took it from the note, and Esc would otherwise leave it on the page body.
  const returnFocus = useRef(initiallyEditing);
  return (
    <FrameView
      html={block.props.html}
      height={block.props.height}
      editable={editor.isEditable}
      initiallyEditing={initiallyEditing}
      onClose={(viaEscape) => {
        const handBack = returnFocus.current && viaEscape;
        returnFocus.current = false;
        if (handBack) editor.focus();
      }}
      onChange={(html) => commitFrameProps(editor, block, { html })}
      onResize={(height) => commitFrameProps(editor, block, { height })}
    />
  );
}

// Factory, like `mermaidSpec`: call it when registering in `collab/schema.ts` (`frame: frameSpec()`).
// Deliberately no `parse` rule for `pre > code.language-frame`: a frame made from that form would already carry the
// default height, and the height carried across Markdown rewrites only applies to frames that arrive without one. The
// fence restore is the one place a frame comes from Markdown (`spec.test.tsx` pins that this form stays a code block).
export const frameSpec = createReactBlockSpec(frameBlockConfig, {
  render: FrameBlock,
  toExternalHTML: ({ block }: FrameRenderProps) => <FrameExternalHTML html={block.props.html} />,
});
