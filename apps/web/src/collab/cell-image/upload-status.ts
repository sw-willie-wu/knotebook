import "@/i18n/upload-block-strings";
import { INLINE_IMAGE_TYPE, type InlineImageAttrs } from "@knotebook/shared";
import i18n from "@/i18n";
import { drawStatus, hearUpload, uploadNoteOf, uploadStatusIcon } from "@/collab/upload-block-status";
import { dropUnplaceableUpload, getUploadItems, subscribeUploads, type UploadItem } from "@/uploads/upload-queue-store";
import type { CellImagePart, PMNode } from "./node-view";

type Drawn = UploadItem | "notUploaded" | "hidden";

function findItem(noteId: string, key: string): UploadItem | undefined {
  let found: UploadItem | undefined;
  for (const item of getUploadItems()) {
    if (item.noteId === noteId && item.inlineKey === key && item.status !== "unplaced") found = item;
  }
  return found;
}

function drawNotUploaded(root: HTMLElement): void {
  delete root.dataset.uploadState;
  const line = document.createElement("div");
  line.className = "flex min-w-0 items-center gap-2 text-muted-foreground";
  const text = document.createElement("span");
  text.className = "min-w-0 flex-1";
  text.textContent = i18n.t("cellImage.notUploaded");
  line.append(uploadStatusIcon("image"), text);
  root.replaceChildren(line);
}

function placeholderWaits(doc: PMNode, key: string): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.type.name === INLINE_IMAGE_TYPE && node.attrs.uploadKey === key && node.attrs.url === "") found = true;
  });
  return found;
}

export const uploadStatusPart: CellImagePart = (view) => {
  const root = document.createElement("span");
  root.setAttribute("data-kb-cell-image-part", "status");
  root.className = "block space-y-1 p-1 text-xs whitespace-normal";
  root.style.display = "none";
  view.dom.append(root);

  // Kept after the write clears the node's key: the item leaves the queue only after that, and its leaving is what announces the landing.
  let key = "";
  let heardItem: UploadItem | undefined;
  let drawn: Drawn = "hidden";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attrs = () => view.node().attrs as InlineImageAttrs;

  // Inside the placeholder's frame while there is one; the node view drops the frame, and this with it, when the url arrives.
  const place = () => {
    const host = view.status ?? view.dom;
    if (root.parentElement !== host) host.append(root);
  };

  const refresh = (force = false) => {
    let initial = false;
    const { uploadKey, url } = attrs();
    if (uploadKey !== "" && uploadKey !== key) {
      key = uploadKey;
      heardItem = undefined;
      initial = true;
    }
    const noteId = uploadNoteOf(view.editor);
    const item = noteId !== undefined && key !== "" ? findItem(noteId, key) : undefined;
    if (noteId !== undefined && key !== "" && (item !== heardItem || initial)) {
      heardItem = item;
      hearUpload(`${noteId}\n${key}`, item, () => attrs().url, initial);
    }
    place();
    const want: Drawn = uploadKey === "" || url !== "" ? "hidden" : (item ?? "notUploaded");
    if (want === drawn && !force) return;
    drawn = want;
    clearTimeout(timer);
    timer = undefined;
    if (want === "hidden") {
      root.style.display = "none";
      root.replaceChildren();
      delete root.dataset.uploadState;
      return;
    }
    root.style.display = "";
    if (want === "notUploaded") {
      drawNotUploaded(root);
      return;
    }
    const redrawIn = drawStatus(root, want, "image");
    if (redrawIn !== null) timer = setTimeout(() => refresh(true), redrawIn);
  };

  refresh();
  const unsubscribe = subscribeUploads(() => refresh());

  return {
    update() {
      refresh();
    },
    destroy() {
      unsubscribe();
      clearTimeout(timer);
      const noteId = uploadNoteOf(view.editor);
      const gone = key;
      if (noteId === undefined || gone === "") return;
      // A move or a re-render destroys the node view too, and leaving the note destroys it with the placeholder still in the document.
      queueMicrotask(() => {
        // Unmounted: tiptap then serves the state it last cached while mounted, which can predate the placeholder.
        if (view.editor.headless) return;
        try {
          if (placeholderWaits(view.editor.prosemirrorState.doc, gone)) return;
        } catch {
          return;
        }
        for (const item of getUploadItems()) if (item.noteId === noteId && item.inlineKey === gone) dropUnplaceableUpload(item.id);
      });
    },
  };
};
