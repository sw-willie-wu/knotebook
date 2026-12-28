import { useContext, useEffect, useRef, useState, type JSX } from "react";
import { BLOCK_ANCHOR_RE, type FileTextStateDto } from "@knotebook/shared";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { collapsedAncestors } from "@/hooks/block-find";
import { flashElement, scrollToBlock } from "@/hooks/useBlockAnchor";
import { isPhone } from "@/lib/layout-tiers";
import { PhoneBrowseContext } from "@/lib/phone-list";
import { loadedFilePreview, loadFilePreview, prefetchFilePreview } from "./file-preview-chunk";
import {
  FILE_NAME_LINK,
  FILE_PREVIEW_LINK,
  filePreviewKind,
  isPlainClick,
  isSiteUploadUrl,
  isSpaceItemLinkFor,
  isUploadLinkFor,
  PREVIEW_LINK_ATTR,
  previewNameOf,
  uploadedFileId,
  withPdfPage,
  type FilePreviewRequest,
} from "./file-preview-target";
import { onPendingFileTarget, PENDING_TARGET_WAIT_MS, takePendingFileTarget, type PendingFileTarget, type PendingFileWhich } from "./pending-target";

function requestFor(target: EventTarget | null): FilePreviewRequest | null {
  const link = target instanceof Element ? target.closest<HTMLAnchorElement>(FILE_PREVIEW_LINK) : null;
  if (!link) return null;
  const url = link.getAttribute("href") ?? "";
  const name = previewNameOf(link);
  const kind = filePreviewKind(name);
  return kind !== null && isSiteUploadUrl(url) ? { kind, url, name, origin: link } : null;
}

function openPendingItemTarget(container: HTMLElement, target: PendingFileTarget, itemId: string, waitMs: number, open: (request: FilePreviewRequest) => void, done: () => void): () => void {
  let alive = true;
  let observer: MutationObserver | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelFlash: (() => void) | null = null;
  const stopWaiting = () => {
    observer?.disconnect();
    observer = null;
    if (waitTimer !== undefined) clearTimeout(waitTimer);
    waitTimer = undefined;
  };
  const findLink = () =>
    Array.from(container.querySelectorAll<HTMLAnchorElement>(`a[href][${PREVIEW_LINK_ATTR}]`)).find((a) => isSpaceItemLinkFor(a.getAttribute("href") ?? "", itemId)) ?? null;
  const reach = (link: HTMLAnchorElement) => {
    stopWaiting();
    const row = link.closest<HTMLElement>("li") ?? link;
    row.scrollIntoView({ block: "nearest" });
    cancelFlash = flashElement(container, row, itemId);
    const found = requestFor(link);
    if (target.kind !== "page" || found?.kind !== "pdf" || isPhone()) {
      done();
      return;
    }
    loadFilePreview().then(
      () => {
        if (!alive) return;
        done();
        open({ ...found, url: withPdfPage(found.url, target.number) });
      },
      () => {
        if (alive) done();
      },
    );
  };
  const link = findLink();
  if (link) reach(link);
  else {
    observer = new MutationObserver(() => {
      const appeared = findLink();
      if (appeared) reach(appeared);
    });
    observer.observe(container, { childList: true, subtree: true });
    waitTimer = setTimeout(() => {
      stopWaiting();
      done();
    }, waitMs);
  }
  return () => {
    alive = false;
    stopWaiting();
    cancelFlash?.();
  };
}

function openPendingTarget(container: HTMLElement, target: PendingFileTarget, waitMs: number, open: (request: FilePreviewRequest) => void, done: () => void): () => void {
  if (!("upload" in target.file)) return openPendingItemTarget(container, target, target.file.item, waitMs, open, done);
  const uploadId = target.file.upload;
  let alive = true;
  let observer: MutationObserver | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelScroll: (() => void) | null = null;
  const stopWaiting = () => {
    observer?.disconnect();
    observer = null;
    if (waitTimer !== undefined) clearTimeout(waitTimer);
    waitTimer = undefined;
  };
  const findLink = () =>
    Array.from(container.querySelectorAll<HTMLAnchorElement>(FILE_NAME_LINK)).find((a) => isUploadLinkFor(a.getAttribute("href") ?? "", uploadId)) ?? null;
  const reach = (link: HTMLAnchorElement) => {
    stopWaiting();
    const outer = link.closest<HTMLElement>(".bn-block-outer[data-id]");
    const blockId = outer?.dataset.id ?? "";
    if (!outer || !BLOCK_ANCHOR_RE.test(blockId) || collapsedAncestors(container, outer).length > 0) {
      done();
      return;
    }
    cancelScroll = scrollToBlock(container, blockId);
    const found = requestFor(link);
    if (target.kind !== "page" || found?.kind !== "pdf" || isPhone()) {
      done();
      return;
    }
    loadFilePreview().then(
      () => {
        if (!alive) return;
        done();
        open({ ...found, url: withPdfPage(found.url, target.number) });
      },
      // No window.open: this is no longer inside the click's user gesture, so it would be blocked as a pop-up.
      () => {
        if (alive) done();
      },
    );
  };
  const link = findLink();
  if (link) reach(link);
  else {
    observer = new MutationObserver(() => {
      const appeared = findLink();
      if (appeared) reach(appeared);
    });
    observer.observe(container, { childList: true, subtree: true });
    waitTimer = setTimeout(() => {
      stopWaiting();
      done();
    }, waitMs);
  }
  return () => {
    alive = false;
    stopWaiting();
    cancelScroll?.();
  };
}

/**
 * Mount in the React tree of the editor it serves: a modal rendered elsewhere counts as "outside" an enclosing Radix dialog
 * (the version compare dialog) and dismisses it.
 */
export function FilePreviewLayer({
  container,
  pendingFor,
  pendingWhich = "upload",
  onPendingTake,
  textStates,
  onRetryText,
}: {
  container: HTMLElement | null;
  pendingFor?: string;
  pendingWhich?: PendingFileWhich;
  onPendingTake?: () => void;
  /** By `uploadedFileId`. */
  textStates?: ReadonlyMap<string, FileTextStateDto>;
  /** Only where the person may have a file's text read again. */
  onRetryText?: (id: string) => Promise<void>;
}): JSX.Element | null {
  const [request, setRequest] = useState<FilePreviewRequest | null>(null);
  // Read through a ref so a caller's new function identity does not rerun the pending effect and cancel a running scroll.
  const onPendingTakeRef = useRef(onPendingTake);
  onPendingTakeRef.current = onPendingTake;
  // The phone search layer hides the note, and AppShell restores the page's scroll position when it closes.
  const layerOpen = useContext(PhoneBrowseContext)?.searchOpen === true;
  // Taking consumes the target, and StrictMode runs the effect twice: the second run resumes what the first one took.
  const heldRef = useRef<{ noteId: string; target: PendingFileTarget; until: number } | null>(null);

  useEffect(() => {
    if (!container) return;
    let alive = true;
    const onClick = (event: MouseEvent) => {
      // An inner layer (a version preview inside the note column) already took it.
      if (event.defaultPrevented || !isPlainClick(event)) return;
      const found = requestFor(event.target);
      // Phone browsers render only a framed PDF's first page, or nothing.
      if (!found || (found.kind === "pdf" && isPhone())) return;
      event.preventDefault();
      loadFilePreview().then(
        () => {
          if (alive) setRequest(found);
        },
        () => {
          window.open(found.url, "_blank", "noopener");
        },
      );
    };
    const onApproach = (event: Event) => {
      if (requestFor(event.target)) prefetchFilePreview();
    };
    container.addEventListener("click", onClick);
    container.addEventListener("pointerover", onApproach);
    container.addEventListener("focusin", onApproach);
    return () => {
      alive = false;
      container.removeEventListener("click", onClick);
      container.removeEventListener("pointerover", onApproach);
      container.removeEventListener("focusin", onApproach);
    };
  }, [container]);

  useEffect(() => {
    const held = heldRef.current;
    heldRef.current = null;
    if (pendingFor === undefined || !container || layerOpen) return;
    let stop: (() => void) | null = null;
    const start = (target: PendingFileTarget, until: number) => {
      const job = { noteId: pendingFor, target, until };
      heldRef.current = job;
      stop = openPendingTarget(container, target, until - Date.now(), setRequest, () => {
        if (heldRef.current === job) heldRef.current = null;
      });
    };
    const take = () => {
      stop?.();
      stop = null;
      heldRef.current = null;
      const target = takePendingFileTarget(pendingFor, pendingWhich);
      if (!target) return;
      onPendingTakeRef.current?.();
      start(target, Date.now() + PENDING_TARGET_WAIT_MS);
    };
    if (held && held.noteId === pendingFor && Date.now() < held.until) start(held.target, held.until);
    else take();
    const off = onPendingFileTarget(take);
    return () => {
      off();
      stop?.();
    };
  }, [pendingFor, pendingWhich, container, layerOpen]);

  // Rendered only once the chunk has loaded, so nothing suspends; the boundary is for render errors.
  const Dialog = request === null ? null : loadedFilePreview()?.FilePreviewDialog;
  if (request === null || !Dialog) return null;
  const fileId = uploadedFileId(request.url);
  return (
    <SidebarLazyBoundary chunk="filePreview" fallback={null} errorClassName="p-2">
      <Dialog
        request={request}
        textState={fileId === null ? undefined : textStates?.get(fileId)}
        onRetryText={fileId === null || onRetryText === undefined ? undefined : () => onRetryText(fileId)}
        onClose={() => setRequest(null)}
      />
    </SidebarLazyBoundary>
  );
}
