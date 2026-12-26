import { Extension } from "@tiptap/core";
import { FRAME_LANGUAGE } from "@knotebook/shared";
import { requestFrameEdit } from "@/components/frame/auto-edit";
import { convertTypedFence, type TypedFence } from "./mermaid-fence";
import { createPmPlugin } from "./pm-plugin";

const FRAME_FENCE: TypedFence = { language: FRAME_LANGUAGE, nodeName: FRAME_LANGUAGE, requestEdit: requestFrameEdit };

export function createFrameFenceExtension(): Extension {
  return Extension.create({
    name: "knotebookFrameFence",
    addProseMirrorPlugins() {
      return [createPmPlugin({ appendTransaction: (trs, oldState, newState) => convertTypedFence(FRAME_FENCE, trs, oldState, newState) }) as never];
    },
  });
}
