import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import {
  useAdminUsers,
  useDeleteAdminUser,
  useDeletionPreview,
  type AdminUserDto,
  type DeletionChoice,
  type DeletionDecisions,
  type DeletionPreviewDto,
} from "@/api/admin";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Trash } from "@/components/ui/icons";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import "@/i18n/management-strings";

type Choices = Record<string, DeletionChoice | undefined>;

function errorMessage(t: (key: string, opts?: Record<string, unknown>) => string, err: unknown): string {
  if (err instanceof ApiFail) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  return t("errors.fallback");
}

/** `default` is the majority so the body stays small; the server applies it to anything created after the preview. */
function toDecisions(ids: readonly string[], choices: Choices, fallback: DeletionChoice): DeletionDecisions {
  const transfer = ids.filter((id) => choices[id] === "transfer").length;
  const remove = ids.filter((id) => choices[id] === "delete").length;
  const def: DeletionChoice = transfer + remove === 0 ? fallback : transfer >= remove ? "transfer" : "delete";
  const overrides: Record<string, DeletionChoice> = {};
  for (const id of ids) {
    const choice = choices[id];
    if (choice !== undefined && choice !== def) overrides[id] = choice;
  }
  return { default: def, overrides };
}

function count(ids: readonly string[], choices: Choices, choice: DeletionChoice | undefined): number {
  return ids.filter((id) => choices[id] === choice).length;
}

/** Two buttons in a radio group: a native `<select>` per row would hide the choice, and 20 rows must be decidable in a glance. */
function ChoiceToggle({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: DeletionChoice | undefined;
  onChange: (next: DeletionChoice) => void;
  options: ReadonlyArray<{ value: DeletionChoice; label: string; disabled?: boolean }>;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex shrink-0 overflow-hidden rounded-md border border-input text-xs">
      {options.map((option) => {
        const checked = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "h-7 px-2.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
              checked
                ? option.value === "delete"
                  ? "bg-destructive/15 text-destructive"
                  : "bg-brand-soft text-brand-on-soft"
                : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function GroupHeader({
  title,
  summary,
  actions,
}: {
  title: string;
  summary: string;
  actions: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {summary}
        </p>
      </div>
      <div className="flex gap-2">{actions}</div>
    </div>
  );
}

function folderDepths(folders: DeletionPreviewDto["folders"]): Map<string, number> {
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
function inTreeOrder(folders: DeletionPreviewDto["folders"]): DeletionPreviewDto["folders"] {
  const children = new Map<string | null, DeletionPreviewDto["folders"]>();
  const ids = new Set(folders.map((f) => f.id));
  for (const f of folders) {
    const key = f.parentId !== null && ids.has(f.parentId) ? f.parentId : null;
    children.set(key, [...(children.get(key) ?? []), f]);
  }
  const out: DeletionPreviewDto["folders"] = [];
  const walk = (parent: string | null): void => {
    for (const f of children.get(parent) ?? []) {
      out.push(f);
      walk(f.id);
    }
  };
  walk(null);
  return out;
}

function DeleteUserBody({ row, preview, onDone, onClose }: { row: AdminUserDto; preview: DeletionPreviewDto; onDone: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const usersQuery = useAdminUsers();
  const deleteUser = useDeleteAdminUser();
  const [recipientId, setRecipientId] = useState("");
  const [noteChoices, setNoteChoices] = useState<Choices>({});
  const [folderChoices, setFolderChoices] = useState<Choices>({});
  const [library, setLibrary] = useState<DeletionChoice>("transfer");
  const [step, setStep] = useState<"decide" | "confirm">("decide");
  const [error, setError] = useState<string | null>(null);

  const recipients = (usersQuery.data ?? []).filter((u) => u.id !== row.id && u.disabledAt === null);
  const recipient = recipients.find((u) => u.id === recipientId);
  const noteIds = useMemo(() => preview.notes.map((n) => n.id), [preview.notes]);
  const orderedFolders = useMemo(() => inTreeOrder(preview.folders), [preview.folders]);
  const folderIds = useMemo(() => preview.folders.map((f) => f.id), [preview.folders]);
  const depths = useMemo(() => folderDepths(preview.folders), [preview.folders]);
  const hasLibrary = preview.library.files + preview.library.links > 0;

  const noteTransfer = count(noteIds, noteChoices, "transfer");
  const noteDelete = count(noteIds, noteChoices, "delete");
  const noteUndecided = noteIds.length - noteTransfer - noteDelete;
  const folderTransfer = count(folderIds, folderChoices, "transfer");
  const folderUndecided = folderIds.length - folderTransfer - count(folderIds, folderChoices, "delete");
  const needsRecipient = noteTransfer + folderTransfer > 0 || (hasLibrary && library === "transfer");
  const blocked = preview.soleAdminGroups.length > 0;
  const ready = !blocked && noteUndecided === 0 && folderUndecided === 0 && (!needsRecipient || recipient !== undefined);

  function setAll(setter: (next: Choices) => void, ids: readonly string[], choice: DeletionChoice): void {
    setter(Object.fromEntries(ids.map((id) => [id, choice])));
  }

  async function handleDelete(): Promise<void> {
    setError(null);
    try {
      await deleteUser.mutateAsync({
        userId: row.id,
        body: {
          transferTo: needsRecipient ? recipient!.id : null,
          notes: toDecisions(noteIds, noteChoices, needsRecipient ? "transfer" : "delete"),
          folders: toDecisions(folderIds, folderChoices, needsRecipient ? "transfer" : "delete"),
          library,
        },
      });
      onDone();
    } catch (err) {
      setError(t("admin.users.delete.failed", { reason: errorMessage(t, err) }));
      setStep("decide");
    }
  }

  if (step === "confirm") {
    return (
      <div className="space-y-4">
        <DialogHeader>
          <DialogTitle>{t("admin.users.delete.confirmTitle", { name: row.displayName })}</DialogTitle>
          <DialogDescription>{t("admin.users.delete.description", { name: row.displayName, handle: row.handle })}</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {(noteTransfer > 0 || folderTransfer > 0) && recipient && (
            <li>{t("admin.users.delete.confirmTransfer", { count: noteTransfer, folders: folderTransfer, recipient: recipient.displayName })}</li>
          )}
          {noteDelete > 0 && <li>{t("admin.users.delete.confirmDelete", { count: noteDelete })}</li>}
          {hasLibrary && (
            <li>{t("admin.users.delete.confirmLibrary", { choice: t(library === "transfer" ? "admin.users.delete.libraryTransferred" : "admin.users.delete.libraryDeleted") })}</li>
          )}
          <li>{t("admin.users.delete.cleanup", { shared: preview.cleanup.sharedWithUser, groups: preview.cleanup.groups, tokens: preview.cleanup.apiTokens })}</li>
        </ul>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" disabled={deleteUser.isPending} onClick={() => setStep("decide")}>
            {t("admin.users.delete.back")}
          </Button>
          <Button type="button" variant="destructive" disabled={deleteUser.isPending} onClick={() => void handleDelete()}>
            {deleteUser.isPending ? t("admin.users.delete.deleting") : t("admin.users.delete.confirm")}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  const recipientName = recipient?.displayName ?? "";
  const transferDisabled = recipient === undefined;
  return (
    <div className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t("admin.users.delete.title")}</DialogTitle>
        <DialogDescription>{t("admin.users.delete.description", { name: row.displayName, handle: row.handle })}</DialogDescription>
      </DialogHeader>

      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {blocked && (
        <p role="alert" className="text-sm text-destructive">
          {t("admin.users.delete.soleAdmin", { groups: preview.soleAdminGroups.map((g) => `“${g.name}”`).join(", ") })}
        </p>
      )}

      <div className="space-y-1">
        <label htmlFor="admin-delete-recipient" className="text-sm font-medium">
          {t("admin.users.delete.recipient")}
        </label>
        <Select
          variant="field"
          id="admin-delete-recipient"
          className="w-full"
          value={recipientId}
          placeholder={t("admin.users.delete.recipientPlaceholder")}
          onValueChange={setRecipientId}
          options={recipients.map((u) => ({ value: u.id, label: `${u.displayName} (@${u.handle})` }))}
        />
        <p className={cn("text-xs", needsRecipient && recipient === undefined ? "text-destructive" : "text-muted-foreground")}>
          {needsRecipient && recipient === undefined ? t("admin.users.delete.recipientNeeded") : t("admin.users.delete.recipientHint")}
        </p>
      </div>

      <section className="space-y-2" aria-label={t("admin.users.delete.notes.list")}>
        <GroupHeader
          title={t("admin.users.delete.notes.title", { count: noteIds.length })}
          summary={t("admin.users.delete.notes.summary", { transfer: noteTransfer, remove: noteDelete, undecided: noteUndecided })}
          actions={
            noteIds.length > 0 && (
              <>
                <Button type="button" variant="outline" size="sm" disabled={transferDisabled} title={transferDisabled ? t("admin.users.delete.recipientNeeded") : undefined} onClick={() => setAll(setNoteChoices, noteIds, "transfer")}>
                  {recipientName === "" ? t("admin.users.delete.notes.transferAll") : `${t("admin.users.delete.notes.transferAll")} → ${recipientName}`}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setAll(setNoteChoices, noteIds, "delete")}>
                  {t("admin.users.delete.notes.deleteAll")}
                </Button>
              </>
            )
          }
        />
        {noteIds.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("admin.users.delete.notes.empty")}</p>
        ) : (
          <ul className="max-h-[34dvh] divide-y divide-border overflow-y-auto rounded-md border border-border">
            {preview.notes.map((n) => {
              const title = n.title === "" ? t("admin.users.delete.notes.untitled") : n.title;
              return (
                <li key={n.id} className="flex items-center justify-between gap-3 px-3 py-1.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm">{title}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {[
                        n.trashed ? t("admin.users.delete.notes.trashed") : null,
                        n.sharedWith > 0 ? t("admin.users.delete.notes.sharedWith", { count: n.sharedWith }) : null,
                        n.uploadBytes > 0 ? formatBytes(n.uploadBytes) : null,
                      ]
                        .filter((x) => x !== null)
                        .join(" · ")}
                    </p>
                  </div>
                  <ChoiceToggle
                    label={t("admin.users.delete.notes.choiceFor", { title })}
                    value={noteChoices[n.id]}
                    onChange={(next) => setNoteChoices((prev) => ({ ...prev, [n.id]: next }))}
                    options={[
                      { value: "transfer", label: t("admin.users.delete.choice.transfer"), disabled: transferDisabled },
                      { value: "delete", label: t("admin.users.delete.choice.delete") },
                    ]}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {folderIds.length > 0 && (
        <section className="space-y-2" aria-label={t("admin.users.delete.folders.list")}>
          <GroupHeader
            title={t("admin.users.delete.folders.title", { count: folderIds.length })}
            summary={t("admin.users.delete.folders.summary", { transfer: folderTransfer, remove: count(folderIds, folderChoices, "delete"), undecided: folderUndecided })}
            actions={
              <>
                <Button type="button" variant="outline" size="sm" disabled={transferDisabled} title={transferDisabled ? t("admin.users.delete.recipientNeeded") : undefined} onClick={() => setAll(setFolderChoices, folderIds, "transfer")}>
                  {t("admin.users.delete.folders.transferAll")}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setAll(setFolderChoices, folderIds, "delete")}>
                  {t("admin.users.delete.folders.deleteAll")}
                </Button>
              </>
            }
          />
          <p className="text-xs text-muted-foreground">{t("admin.users.delete.folders.hint")}</p>
          <ul className="max-h-[20dvh] divide-y divide-border overflow-y-auto rounded-md border border-border">
            {orderedFolders.map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-3 px-3 py-1.5">
                <div className="min-w-0" style={{ paddingLeft: `${Math.min(depths.get(f.id) ?? 0, 6) * 0.75}rem` }}>
                  <p className="truncate text-sm">{f.name}</p>
                  <p className="text-xs text-muted-foreground">{t("admin.users.delete.folders.noteCount", { count: f.noteCount })}</p>
                </div>
                <ChoiceToggle
                  label={t("admin.users.delete.folders.choiceFor", { name: f.name })}
                  value={folderChoices[f.id]}
                  onChange={(next) => setFolderChoices((prev) => ({ ...prev, [f.id]: next }))}
                  options={[
                    { value: "transfer", label: t("admin.users.delete.choice.keep"), disabled: transferDisabled },
                    { value: "delete", label: t("admin.users.delete.choice.delete") },
                  ]}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {hasLibrary && (
        <section className="flex flex-wrap items-center justify-between gap-2" aria-label={t("admin.users.delete.library.title")}>
          <div>
            <h3 className="text-sm font-semibold">{t("admin.users.delete.library.title")}</h3>
            <p className="text-xs text-muted-foreground">
              {t("admin.users.delete.library.summary", { files: preview.library.files, size: formatBytes(preview.library.bytes), links: preview.library.links })}
            </p>
            <p className="text-xs text-muted-foreground">{t("admin.users.delete.library.hint")}</p>
          </div>
          <ChoiceToggle
            label={t("admin.users.delete.library.choiceFor")}
            value={library}
            onChange={setLibrary}
            options={[
              { value: "transfer", label: t("admin.users.delete.choice.transfer"), disabled: transferDisabled },
              { value: "delete", label: t("admin.users.delete.choice.delete") },
            ]}
          />
        </section>
      )}

      <p className="text-xs text-muted-foreground">
        {t("admin.users.delete.cleanup", { shared: preview.cleanup.sharedWithUser, groups: preview.cleanup.groups, tokens: preview.cleanup.apiTokens })}
      </p>

      {/* Sticky: with many notes the lists push the footer below the dialog's visible part, and the way forward must stay in sight. */}
      <DialogFooter className="sticky -bottom-6 -mx-6 -mb-6 gap-2 border-t border-border bg-popover px-6 py-3 sm:space-x-0">
        <Button type="button" variant="outline" onClick={onClose}>
          {t("home.cancel")}
        </Button>
        <Button type="button" variant="brandDeep" disabled={!ready} onClick={() => setStep("confirm")}>
          {t("admin.users.delete.review")}
        </Button>
      </DialogFooter>
    </div>
  );
}

/** The preview is fetched only while the dialog is open (`gcTime: 0`), so table rows don't each read their account's notes. Disabled accounts only: the server refuses an enabled one. */
export function DeleteUserAction({ row, onError }: { row: AdminUserDto; onError: (message: string | null) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const preview = useDeletionPreview(row.id, open);
  const enabled = row.disabledAt === null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) onError(null);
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
      <DialogContent dismissOnOutside={false} className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
        {preview.isPending ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("admin.users.delete.title")}</DialogTitle>
              <DialogDescription>{t("admin.users.delete.loading")}</DialogDescription>
            </DialogHeader>
          </>
        ) : preview.isError ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("admin.users.delete.title")}</DialogTitle>
              <DialogDescription role="alert">{errorMessage(t, preview.error)}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  {t("home.cancel")}
                </Button>
              </DialogClose>
            </DialogFooter>
          </>
        ) : (
          <DeleteUserBody row={row} preview={preview.data} onDone={() => setOpen(false)} onClose={() => setOpen(false)} />
        )}
      </DialogContent>
    </Dialog>
  );
}
