import { memo, useCallback, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatBytes,
  type AccountDeletionBody,
  type AccountDeletionChoices,
  type AccountDeletionPreviewDto,
  type AccountDeletionPreviewLibraryItem,
} from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useDeleteAdminUser, useDeletionPreview, type AdminUserDto } from "@/api/admin";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Trash } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { cn } from "@/lib/utils";
import "@/i18n/management-strings";

type Choice = "keep" | "delete";
type Choices = Record<string, Choice | undefined>;
type Translate = (key: string, opts?: Record<string, unknown>) => string;

function errorMessage(t: Translate, err: unknown): string {
  if (err instanceof ApiFail) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  return t("errors.fallback");
}

function tally(ids: readonly string[], choices: Choices): { keep: number; remove: number; undecided: number } {
  let keep = 0;
  let remove = 0;
  for (const id of ids) {
    if (choices[id] === "keep") keep++;
    else if (choices[id] === "delete") remove++;
  }
  return { keep, remove, undecided: ids.length - keep - remove };
}

/** Lists follow the preview's order; the server needs each id in exactly one list, so this is only called with nothing undecided. */
function toChoices(ids: readonly string[], choices: Choices): AccountDeletionChoices {
  return { keep: ids.filter((id) => choices[id] === "keep"), delete: ids.filter((id) => choices[id] === "delete") };
}

function setAll(ids: readonly string[], choice: Choice): Choices {
  return Object.fromEntries(ids.map((id) => [id, choice]));
}

/** What the admin's space takes in with the current choices: attachments of kept notes (trashed ones too) and kept library files. */
function incomingBytes(preview: AccountDeletionPreviewDto, noteChoices: Choices, libraryChoices: Choices): number {
  let total = 0;
  for (const n of preview.notes) if (noteChoices[n.id] === "keep") total += n.uploadBytes;
  for (const item of preview.library) if (libraryChoices[item.id] === "keep") total += item.size ?? 0;
  return total;
}

function overLimit(preview: AccountDeletionPreviewDto, incoming: number): { over: number; room: number; alreadyOver: boolean } | null {
  const { callerUsedBytes: used, callerQuotaBytes: quota } = preview.room;
  if (quota === null || incoming === 0 || used + incoming <= quota) return null;
  return { over: used + incoming - quota, room: Math.max(0, quota - used), alreadyOver: used >= quota };
}

function joinList(language: string, texts: string[]): string {
  return new Intl.ListFormat(language, { type: "conjunction" }).format(texts);
}

/** Parts such as "2 notes" and "1 folder" joined the way the language writes a list; zero counts are left out. */
function countList(t: Translate, language: string, parts: ReadonlyArray<readonly [key: string, count: number]>): string {
  return joinList(
    language,
    parts.filter(([, count]) => count > 0).map(([key, count]) => t(key, { count })),
  );
}

function folderDepths(folders: AccountDeletionPreviewDto["folders"]): Map<string, number> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const depths = new Map<string, number>();
  for (const f of folders) {
    let d = 0;
    for (let p = f.parentId === null ? undefined : byId.get(f.parentId); p && d < 20; p = p.parentId === null ? undefined : byId.get(p.parentId)) d++;
    depths.set(f.id, d);
  }
  return depths;
}

/** Folders in tree order (children under their parent), so the indentation reads as a tree. */
function inTreeOrder(folders: AccountDeletionPreviewDto["folders"]): AccountDeletionPreviewDto["folders"] {
  const children = new Map<string | null, AccountDeletionPreviewDto["folders"]>();
  const ids = new Set(folders.map((f) => f.id));
  for (const f of folders) {
    const key = f.parentId !== null && ids.has(f.parentId) ? f.parentId : null;
    children.set(key, [...(children.get(key) ?? []), f]);
  }
  const out: AccountDeletionPreviewDto["folders"] = [];
  const walk = (parent: string | null): void => {
    for (const f of children.get(parent) ?? []) {
      out.push(f);
      walk(f.id);
    }
  };
  walk(null);
  return out;
}

/** Two buttons in a radio group: a native `<select>` per row would hide the choice, and 20 rows must be decidable in a glance. */
function ChoiceToggle({ label, value, onChange, describedBy }: { label: string; value: Choice | undefined; onChange: (next: Choice) => void; describedBy?: string }) {
  const { t } = useTranslation();
  return (
    <div role="radiogroup" aria-label={label} aria-describedby={describedBy} className="inline-flex shrink-0 overflow-hidden rounded-md border border-input text-xs">
      {(["keep", "delete"] as const).map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={() => onChange(option)}
          className={cn(
            "h-7 px-2.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            value === option
              ? option === "delete"
                ? "bg-destructive/15 text-destructive"
                : "bg-brand-soft text-brand-on-soft"
              : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
          )}
        >
          {t(`admin.users.delete.choice.${option}`)}
        </button>
      ))}
    </div>
  );
}

function ListSection({
  title,
  listLabel,
  ids,
  choices,
  onChoices,
  keepAllLabel,
  deleteAllLabel,
  hint,
  maxHeight,
  children,
}: {
  title: string;
  listLabel: string;
  ids: readonly string[];
  choices: Choices;
  onChoices: (next: Choices) => void;
  keepAllLabel: string;
  deleteAllLabel: string;
  hint?: string;
  maxHeight: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { keep, remove, undecided } = tally(ids, choices);
  return (
    <section className="space-y-2" aria-label={listLabel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">{title}</h3>
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {t("admin.users.delete.summary", { keep, remove, undecided })}
          </p>
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onChoices(setAll(ids, "keep"))}>
            {keepAllLabel}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => onChoices(setAll(ids, "delete"))}>
            {deleteAllLabel}
          </Button>
        </div>
      </div>
      {hint !== undefined && <p className="text-xs text-muted-foreground">{hint}</p>}
      <ul className={cn("divide-y divide-border overflow-y-auto rounded-md border border-border", maxHeight)}>{children}</ul>
    </section>
  );
}

function Row({
  id,
  name,
  meta,
  label,
  value,
  onChoose,
  indent = 0,
}: {
  id: string;
  name: string;
  meta: string;
  label: string;
  value: Choice | undefined;
  onChoose: (id: string, choice: Choice) => void;
  indent?: number;
}) {
  const metaId = useId();
  return (
    <li className="flex items-center justify-between gap-3 px-3 py-1.5">
      <div className="min-w-0" style={indent > 0 ? { paddingLeft: `${indent * 0.75}rem` } : undefined}>
        <p className="truncate text-sm">{name}</p>
        {meta !== "" && (
          <p id={metaId} className="text-xs text-muted-foreground">
            {meta}
          </p>
        )}
      </div>
      <ChoiceToggle label={label} value={value} onChange={(next) => onChoose(id, next)} describedBy={meta !== "" ? metaId : undefined} />
    </li>
  );
}

/** Memoised: a click on one row would otherwise re-render thousands of rows on a large account. */
const NoteRow = memo(function NoteRow({
  note,
  folderName,
  dateFormat,
  value,
  onChoose,
}: {
  note: AccountDeletionPreviewDto["notes"][number];
  folderName: string | undefined;
  dateFormat: Intl.DateTimeFormat;
  value: Choice | undefined;
  onChoose: (id: string, choice: Choice) => void;
}) {
  const { t } = useTranslation();
  const title = note.title === "" ? t("admin.users.delete.notes.untitled") : note.title;
  const meta = [
    folderName !== undefined ? t("admin.users.delete.notes.inFolder", { name: folderName }) : null,
    note.trashed
      ? note.purgeAt === null
        ? t("admin.users.delete.notes.trashed")
        : t("admin.users.delete.notes.trashedUntil", { date: dateFormat.format(new Date(note.purgeAt)) })
      : null,
    note.sharedWith > 0 ? t("admin.users.delete.notes.sharedWith", { count: note.sharedWith }) : null,
    note.publicLink ? t("admin.users.delete.notes.publicLink") : null,
    note.referencedBy > 0 ? t("admin.users.delete.notes.referencedBy", { count: note.referencedBy }) : null,
    note.uploadBytes > 0 ? formatBytes(note.uploadBytes) : null,
  ]
    .filter((x) => x !== null)
    .join(" · ");
  return <Row id={note.id} name={title} meta={meta} label={t("admin.users.delete.notes.choiceFor", { title })} value={value} onChoose={onChoose} />;
});

const FolderRow = memo(function FolderRow({
  folder,
  depth,
  value,
  onChoose,
}: {
  folder: AccountDeletionPreviewDto["folders"][number];
  depth: number;
  value: Choice | undefined;
  onChoose: (id: string, choice: Choice) => void;
}) {
  const { t } = useTranslation();
  return (
    <Row
      id={folder.id}
      name={folder.name}
      meta={t("admin.users.delete.folders.noteCount", { count: folder.noteCount })}
      label={t("admin.users.delete.folders.choiceFor", { name: folder.name })}
      value={value}
      onChoose={onChoose}
      indent={Math.min(depth, 6)}
    />
  );
});

const LibraryRow = memo(function LibraryRow({
  item,
  value,
  onChoose,
}: {
  item: AccountDeletionPreviewLibraryItem;
  value: Choice | undefined;
  onChoose: (id: string, choice: Choice) => void;
}) {
  const { t } = useTranslation();
  const name = libraryItemName(t, item);
  const meta = [
    item.kind === "file" ? (item.size === null ? null : formatBytes(item.size)) : item.name === "" ? null : item.url,
    item.referencedBy > 0 ? t("admin.users.delete.library.referencedBy", { count: item.referencedBy }) : null,
    item.referencedByOwn > 0 ? t("admin.users.delete.library.referencedByOwn", { count: item.referencedByOwn }) : null,
  ]
    .filter((x) => x !== null && x !== "")
    .join(" · ");
  return <Row id={item.id} name={name} meta={meta} label={t("admin.users.delete.library.choiceFor", { name })} value={value} onChoose={onChoose} />;
});

function libraryItemName(t: Translate, item: AccountDeletionPreviewLibraryItem): string {
  if (item.name !== "") return item.name;
  return item.kind === "file" ? t("admin.users.delete.library.unnamedFile") : (item.url ?? "");
}

function DeleteUserBody({
  row,
  preview,
  refreshing,
  pending,
  notice,
  onDelete,
  onClose,
}: {
  row: AdminUserDto;
  preview: AccountDeletionPreviewDto;
  refreshing: boolean;
  pending: boolean;
  notice: string | null;
  /** Resolves true once the account is gone; false when the request failed and the choices stay. */
  onDelete: (body: AccountDeletionBody) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [noteChoices, setNoteChoices] = useState<Choices>({});
  const [folderChoices, setFolderChoices] = useState<Choices>({});
  const [libraryChoices, setLibraryChoices] = useState<Choices>({});
  const [confirmOpen, setConfirmOpen] = useState(false);

  const noteIds = useMemo(() => preview.notes.map((n) => n.id), [preview.notes]);
  const folderIds = useMemo(() => preview.folders.map((f) => f.id), [preview.folders]);
  const libraryIds = useMemo(() => preview.library.map((i) => i.id), [preview.library]);
  const orderedFolders = useMemo(() => inTreeOrder(preview.folders), [preview.folders]);
  const depths = useMemo(() => folderDepths(preview.folders), [preview.folders]);
  const folderNames = useMemo(() => new Map(preview.folders.map((f) => [f.id, f.name])), [preview.folders]);
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(i18n.language), [i18n.language]);
  const chooseNote = useCallback((id: string, choice: Choice) => setNoteChoices((prev) => ({ ...prev, [id]: choice })), []);
  const chooseFolder = useCallback((id: string, choice: Choice) => setFolderChoices((prev) => ({ ...prev, [id]: choice })), []);
  const chooseItem = useCallback((id: string, choice: Choice) => setLibraryChoices((prev) => ({ ...prev, [id]: choice })), []);

  const notes = tally(noteIds, noteChoices);
  const folders = tally(folderIds, folderChoices);
  const library = tally(libraryIds, libraryChoices);
  const blocked = preview.soleAdminGroups.length > 0;
  const ready = !blocked && !refreshing && notes.undecided + folders.undecided + library.undecided === 0;
  const incoming = incomingBytes(preview, noteChoices, libraryChoices);
  const limit = overLimit(preview, incoming);
  const language = i18n.language;

  const anonymised = countList(t, language, [
    ["admin.users.delete.anonymisedPart.comments", preview.anonymised.comments],
    ["admin.users.delete.anonymisedPart.aiEdits", preview.anonymised.aiEdits],
    ["admin.users.delete.anonymisedPart.referenceEvents", preview.anonymised.referenceEvents],
  ]);
  const removed = joinList(language, [
    ...(
      [
        ["sharedWithUser", preview.removed.sharedWithUser],
        ["groups", preview.removed.groups.length],
        ["apiTokens", preview.removed.apiTokens],
        ["aiConversations", preview.removed.aiConversations],
        ["aiActions", preview.removed.aiActions],
        ["favorites", preview.removed.favorites],
        ["tags", preview.removed.tags],
      ] as const
    )
      .filter(([, n]) => n > 0)
      .map(([key, n]) => t(`admin.users.delete.removedPart.${key}`, { count: n })),
    t("admin.users.delete.removedPart.sessions"),
  ]);

  const keptTrashed = preview.notes.reduce((n, note) => (note.trashed && noteChoices[note.id] === "keep" ? n + 1 : n), 0);
  const keptNotesAndFolders = countList(t, language, [
    ["admin.users.delete.count.notes", notes.keep - keptTrashed],
    ["admin.users.delete.count.folders", folders.keep],
  ]);
  const keptInTrash = countList(t, language, [["admin.users.delete.count.notes", keptTrashed]]);
  const keptItems = countList(t, language, [["admin.users.delete.count.items", library.keep]]);
  const deleted = countList(t, language, [
    ["admin.users.delete.count.notes", notes.remove],
    ["admin.users.delete.count.folders", folders.remove],
    ["admin.users.delete.count.items", library.remove],
  ]);

  async function submit(): Promise<void> {
    const done = await onDelete({
      notes: toChoices(noteIds, noteChoices),
      folders: toChoices(folderIds, folderChoices),
      library: toChoices(libraryIds, libraryChoices),
    });
    if (!done) setConfirmOpen(false);
  }

  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t("admin.users.delete.title")}</DialogTitle>
        <DialogDescription>{t("admin.users.delete.description", { name: row.displayName, handle: row.handle })}</DialogDescription>
      </DialogHeader>

      {notice !== null && (
        <p role="alert" className="text-sm text-destructive">
          {notice}
        </p>
      )}
      {blocked && (
        <p role="alert" className="text-sm text-destructive">
          {t("admin.users.delete.soleAdmin", { groups: preview.soleAdminGroups.map((g) => `“${g.name}”`).join(", ") })}
        </p>
      )}

      <p className="text-sm">{t("admin.users.delete.destination", { name: preview.topFolderName })}</p>

      <ListSection
        title={t("admin.users.delete.notes.title", { count: noteIds.length })}
        listLabel={t("admin.users.delete.notes.list")}
        ids={noteIds}
        choices={noteChoices}
        onChoices={setNoteChoices}
        keepAllLabel={t("admin.users.delete.notes.keepAll")}
        deleteAllLabel={t("admin.users.delete.notes.deleteAll")}
        maxHeight="max-h-[34dvh]"
      >
        {preview.notes.length === 0 && <li className="px-3 py-1.5 text-sm text-muted-foreground">{t("admin.users.delete.notes.empty")}</li>}
        {preview.notes.map((n) => (
          <NoteRow
            key={n.id}
            note={n}
            folderName={n.folderId === null ? undefined : folderNames.get(n.folderId)}
            dateFormat={dateFormat}
            value={noteChoices[n.id]}
            onChoose={chooseNote}
          />
        ))}
      </ListSection>

      {folderIds.length > 0 && (
        <ListSection
          title={t("admin.users.delete.folders.title", { count: folderIds.length })}
          listLabel={t("admin.users.delete.folders.list")}
          ids={folderIds}
          choices={folderChoices}
          onChoices={setFolderChoices}
          keepAllLabel={t("admin.users.delete.folders.keepAll")}
          deleteAllLabel={t("admin.users.delete.folders.deleteAll")}
          hint={t("admin.users.delete.folders.hint")}
          maxHeight="max-h-[20dvh]"
        >
          {orderedFolders.map((f) => (
            <FolderRow key={f.id} folder={f} depth={depths.get(f.id) ?? 0} value={folderChoices[f.id]} onChoose={chooseFolder} />
          ))}
        </ListSection>
      )}

      {libraryIds.length > 0 && (
        <ListSection
          title={t("admin.users.delete.library.title", { count: libraryIds.length })}
          listLabel={t("admin.users.delete.library.list")}
          ids={libraryIds}
          choices={libraryChoices}
          onChoices={setLibraryChoices}
          keepAllLabel={t("admin.users.delete.library.keepAll")}
          deleteAllLabel={t("admin.users.delete.library.deleteAll")}
          maxHeight="max-h-[24dvh]"
        >
          {preview.library.map((item) => (
            <LibraryRow key={item.id} item={item} value={libraryChoices[item.id]} onChoose={chooseItem} />
          ))}
        </ListSection>
      )}

      {limit !== null && (
        <p role="status" className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
          {t("admin.users.delete.overLimit", {
            over: formatBytes(limit.over),
            incoming: formatBytes(incoming),
            room: limit.alreadyOver ? t("admin.users.delete.alreadyOver") : formatBytes(limit.room),
          })}
        </p>
      )}

      {anonymised !== "" && <p className="text-xs text-muted-foreground">{t("admin.users.delete.anonymised", { what: anonymised })}</p>}
      <p className="text-xs text-muted-foreground">{t("admin.users.delete.removed", { what: removed })}</p>

      {/* Sticky: with many rows the lists push the footer below the dialog's visible part, and the way forward must stay in sight. */}
      <DialogFooter className="sticky -bottom-6 -mx-6 -mb-6 gap-2 border-t border-border bg-popover px-6 py-3 sm:space-x-0">
        <Button type="button" variant="outline" onClick={onClose}>
          {t("home.cancel")}
        </Button>
        <Button type="button" variant="brandDeep" disabled={!ready} onClick={() => setConfirmOpen(true)}>
          {refreshing ? t("admin.users.delete.refreshing") : t("admin.users.delete.review")}
        </Button>
      </DialogFooter>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t("admin.users.delete.confirmTitle", { name: row.displayName })}
        description={t("admin.users.delete.confirmDescription")}
        confirmLabel={pending ? t("admin.users.delete.deleting") : t("admin.users.delete.confirm")}
        variant="destructive"
        pending={pending}
        dismissOnOutside={false}
        onConfirm={() => void submit()}
      >
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {keptNotesAndFolders !== "" && <li>{t("admin.users.delete.confirmKeepNotes", { what: keptNotesAndFolders, name: preview.topFolderName })}</li>}
          {keptInTrash !== "" && <li>{t("admin.users.delete.confirmKeepTrashed", { what: keptInTrash, name: preview.topFolderName })}</li>}
          {keptItems !== "" && <li>{t("admin.users.delete.confirmKeepLibrary", { what: keptItems })}</li>}
          {keptNotesAndFolders === "" && keptInTrash === "" && keptItems === "" && <li>{t("admin.users.delete.confirmNothing")}</li>}
          {deleted !== "" && <li>{t("admin.users.delete.confirmDelete", { what: deleted })}</li>}
        </ul>
      </ConfirmDialog>
    </div>
  );
}

/** The preview is fetched only while the dialog is open (`gcTime: 0`), so table rows don't each read their account's notes. Disabled accounts only: the server refuses an enabled one. */
export function DeleteUserAction({ row, onError }: { row: AdminUserDto; onError: (message: string | null) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const deleted = useRef(false);
  const focusHeading = (): void => {
    const heading = returnFocus.current;
    if (!heading?.isConnected) return;
    heading.tabIndex = -1;
    heading.focus();
  };
  const preview = useDeletionPreview(row.id, open);
  const deleteUser = useDeleteAdminUser();
  const enabled = row.disabledAt === null;
  const gone = preview.isError && preview.error instanceof ApiFail && preview.error.status === 404;

  async function handleDelete(body: AccountDeletionBody): Promise<boolean> {
    setNotice(null);
    try {
      await deleteUser.mutateAsync({ userId: row.id, body });
      toast({ title: t("admin.users.delete.done", { name: row.displayName }) });
      deleted.current = true;
      setOpen(false);
      // The row goes away with the account; if it is already gone the dialog closes without refocusing anything, so move focus on the next tick as well.
      setTimeout(focusHeading, 0);
      return true;
    } catch (err) {
      if (err instanceof ApiFail && (err.code === "deletion_preview_stale" || err.code === "server_busy" || err.code === "sole_group_admin")) {
        // The refetch keeps the admin's choices: they are keyed by id, and ids that vanished simply stop being listed.
        setNotice(errorMessage(t, err));
        void preview.refetch();
      } else if (err instanceof ApiFail && err.status === 413) {
        setNotice(t("admin.users.delete.tooLarge"));
      } else if (err instanceof ApiFail && err.status === 404) {
        setNotice(t("admin.users.delete.gone"));
      } else if (!(err instanceof ApiFail) || err.status >= 500) {
        // A proxy timeout can come while the deletion is still running and then commits, so neither outcome can be claimed.
        setNotice(t("admin.users.delete.unknownOutcome"));
        void preview.refetch();
      } else {
        setNotice(t("admin.users.delete.failed", { reason: errorMessage(t, err) }));
      }
      return false;
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && deleteUser.isPending) return;
        if (next) {
          onError(null);
          setNotice(null);
          const opener = document.activeElement;
          returnFocus.current = opener instanceof HTMLElement ? (opener.closest('[role="dialog"]')?.querySelector<HTMLElement>("h1, h2") ?? null) : null;
        }
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <RowIconButton
          label={t("admin.users.delete.action", { email: row.email })}
          tone="destructive"
          icon={<Trash className="h-4 w-4" />}
          softDisabled={enabled}
          softDisabledReason={t("admin.users.delete.needsDisable")}
        />
      </DialogTrigger>
      <DialogContent
        dismissOnOutside={false}
        closeDisabled={deleteUser.isPending}
        onCloseAutoFocus={(event) => {
          if (!deleted.current) return;
          event.preventDefault();
          focusHeading();
        }}
        className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl"
      >
        {gone || preview.data === undefined ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("admin.users.delete.title")}</DialogTitle>
              {gone ? (
                <DialogDescription role="alert">{t("admin.users.delete.gone")}</DialogDescription>
              ) : preview.isPending ? (
                <DialogDescription>{t("admin.users.delete.loading")}</DialogDescription>
              ) : (
                <DialogDescription role="alert">{errorMessage(t, preview.error)}</DialogDescription>
              )}
            </DialogHeader>
            {!preview.isPending && (
              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="outline">
                    {t("home.cancel")}
                  </Button>
                </DialogClose>
              </DialogFooter>
            )}
          </>
        ) : (
          <DeleteUserBody
            row={row}
            preview={preview.data}
            refreshing={preview.isFetching}
            pending={deleteUser.isPending}
            notice={notice}
            onDelete={handleDelete}
            onClose={() => setOpen(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
