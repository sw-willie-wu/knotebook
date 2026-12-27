import { NO_BLOCK_ANCHOR } from "@/hooks/block-anchor-context";
import type { OpenNotePage } from "@/lib/note-page-bridge";

/** An open note view as the shell lists it; unspecified callbacks do nothing. */
export function openNotePage(page: Pick<OpenNotePage, "noteId"> & Partial<OpenNotePage>): OpenNotePage {
  return {
    side: "first",
    state: { phase: "connected", role: "owner" },
    leavingRef: { current: false },
    openEdits: () => {},
    openReferences: () => {},
    leave: () => {},
    anchors: NO_BLOCK_ANCHOR,
    ...page,
  };
}
