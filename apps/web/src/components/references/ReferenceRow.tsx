import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { formatBytes, isSafeLinkUrl, linkHostLabel, type NoteReferenceDto } from "@knotebook/shared";
import { PREVIEW_LINK_ATTR } from "@/components/file-preview/file-preview-target";
import { FileTextMark } from "@/components/file-text/FileTextMark";
import { X } from "@/components/ui/icons";
import { ExternalLink } from "@/components/ui/icons-extra";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import type { ReferencesOwner } from "./owner";

const ICON_BUTTON = "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md p-0 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
  + " group-data-touch/refs:h-11 group-data-touch/refs:w-11";
const OPEN_BUTTON = "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md p-0 text-brand-on-soft hover:bg-accent"
  + " group-data-touch/refs:h-11 group-data-touch/refs:w-11";

export function ReferenceRow({
  reference,
  owner,
  canEdit,
  onRemove,
  removeDisabled,
}: {
  reference: NoteReferenceDto;
  owner: Pick<ReferencesOwner, "fileHref" | "noteLinkState">;
  canEdit: boolean;
  onRemove: (refId: string) => void;
  removeDisabled: boolean;
}) {
  const { t } = useTranslation();
  const { link } = useNoteNavigation();
  const remove = canEdit && (
    <button type="button" aria-label={t("references.remove")} title={t("references.remove")} disabled={removeDisabled} onClick={() => onRemove(reference.id)} className={ICON_BUTTON}>
      <X aria-hidden="true" className="h-[15px] w-[15px]" />
    </button>
  );

  let main: string;
  let sub: string | null = null;
  let open: React.ReactNode = null;
  let muted = false;

  if (!reference.accessible) {
    main = t(reference.kind === "note" ? "references.inaccessibleNote" : reference.kind === "file" ? "references.inaccessibleFile" : "references.inaccessibleLink");
    muted = true;
  } else if (reference.kind === "note") {
    main = reference.title;
    const noteLink = link({ href: reference.path, noteId: reference.noteId, state: owner.noteLinkState });
    open = (
      <Link to={noteLink.to} state={noteLink.state} onClick={noteLink.onClick} aria-label={t("references.open")} title={t("references.open")} className={OPEN_BUTTON}>
        <ExternalLink aria-hidden="true" className="h-[15px] w-[15px]" />
      </Link>
    );
  } else if (reference.kind === "file") {
    const name = reference.fileName ?? t("references.unnamedFile");
    main = name;
    sub = formatBytes(reference.size);
    open = (
      <a
        href={owner.fileHref(reference.itemId)}
        {...{ [PREVIEW_LINK_ATTR]: "" }}
        data-file-preview-name={name}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={t("references.open")}
        title={t("references.open")}
        className={OPEN_BUTTON}
      >
        <ExternalLink aria-hidden="true" className="h-[15px] w-[15px]" />
      </a>
    );
  } else {
    main = reference.title ?? reference.url;
    sub = reference.title === null ? null : linkHostLabel(reference.url);
    // A stored address is re-checked here: an unsafe scheme never becomes a clickable href.
    if (isSafeLinkUrl(reference.url)) {
      open = (
        <a href={reference.url} target="_blank" rel="noopener noreferrer" aria-label={t("references.openInNewTab")} title={t("references.openInNewTab")} className={OPEN_BUTTON}>
          <ExternalLink aria-hidden="true" className="h-[15px] w-[15px]" />
        </a>
      );
    }
  }

  return (
    <li className="flex items-center gap-1 py-1.5 pl-[34px] pr-2">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <div className={`min-w-0 truncate text-[13px] ${muted ? "text-muted-foreground" : ""}`} title={muted ? undefined : main}>
            {main}
          </div>
          {reference.accessible && reference.kind === "file" && <FileTextMark state={reference.textState} />}
        </div>
        {sub !== null && <div className="truncate text-[11px] text-muted-foreground">{sub}</div>}
      </div>
      {open}
      {remove}
    </li>
  );
}
