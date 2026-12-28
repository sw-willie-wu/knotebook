import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { formatBytes, isSafeLinkUrl, isSpaceLibraryMember, linkHostLabel, normalizeLinkTitle, normalizeLinkUrl, type SpaceFileDto, type SpaceLinkDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import {
  spaceItemFileUrl,
  spaceItemsKey,
  uploadLibraryFile,
  useAddLibraryLink,
  useDeleteSpaceItem,
  useItemReferrers,
  useRenameLink,
  useRetryItemText,
  useSpaceItems,
  type SpaceRef,
} from "@/api/space-items";
import { FileTextMark } from "@/components/file-text/FileTextMark";
import { FileTextWatch } from "@/components/file-text/FileTextWatch";
import { useTextRetry } from "@/components/file-text/use-text-retry";
import { useGroupOutlet } from "@/components/groups/group-outlet";
import { useSpaceFileUploads } from "@/components/references/use-space-file-uploads";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ChevronDown, ChevronRight, Pencil, Plus, Trash, X } from "@/components/ui/icons";
import { RotateCw } from "@/components/ui/icons-extra";
import { Input } from "@/components/ui/input";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { useDebounced } from "@/lib/useDebounced";
import { trashPreviewPath } from "@/lib/phone-list";
import { cn } from "@/lib/utils";
import { createPrecheckCtxProvider } from "@/uploads/precheck";
import { SettingsPage } from "./SettingsLayout";
import "@/i18n/file-text-strings";
import "@/i18n/space-library-strings";

type Tab = "files" | "links";
type Translate = (key: string, opts?: Record<string, unknown>) => string;

const SEARCH_DEBOUNCE_MS = 250;

function errorText(t: Translate, err: unknown): string {
  if (err instanceof ApiFail) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  return t("errors.fallback");
}

function ReferrersList({ itemId }: { itemId: string }) {
  const { t } = useTranslation();
  const referrers = useItemReferrers(itemId, true);
  if (referrers.isPending) return <p className="text-xs text-muted-foreground">{t("spaceLibrary.item.referrersLoading")}</p>;
  if (referrers.isError) return <p role="alert" className="text-xs text-destructive">{errorText(t, referrers.error)}</p>;
  const notes = referrers.data.pages.flatMap((p) => p.notes);
  const hiddenCount = referrers.data.pages.reduce((sum, p) => sum + p.hiddenCount, 0);
  if (notes.length === 0 && hiddenCount === 0) return <p className="text-xs text-muted-foreground">{t("spaceLibrary.item.referrersNone")}</p>;
  return (
    <>
      <ul className="space-y-1 text-sm">
        {notes.map((n) => (
          <li key={n.id} className="flex min-w-0 items-center gap-2">
            <Link to={n.trashed ? trashPreviewPath(n.id) : n.path} className="min-w-0 truncate underline-offset-2 hover:underline">
              {n.title}
            </Link>
            {n.trashed && <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{t("spaceLibrary.item.trashBadge")}</span>}
          </li>
        ))}
        {hiddenCount > 0 && (
          // Later pages can hold more hidden notes, and the delete dialog must not understate them.
          <li className="text-xs text-muted-foreground">{t(referrers.hasNextPage ? "spaceLibrary.item.hiddenAtLeast" : "spaceLibrary.item.hidden", { count: hiddenCount })}</li>
        )}
      </ul>
      <MoreButton query={referrers} />
    </>
  );
}

function DeleteItemDialog({ itemId, name, onClose }: { itemId: string; name: string; onClose: () => void }) {
  const { t } = useTranslation();
  const del = useDeleteSpaceItem();
  function confirm(): void {
    del.mutate(itemId, {
      onSuccess: onClose,
      onError: (err) => toast({ title: errorText(t, err), variant: "destructive" }),
    });
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("spaceLibrary.delete.title", { name })}
      description={t("spaceLibrary.delete.description")}
      cancelLabel={t("spaceLibrary.delete.cancel")}
      confirmLabel={t("spaceLibrary.delete.confirm")}
      variant="destructive"
      confirmDisabled={del.isPending}
      onConfirm={confirm}
    >
      <div className="space-y-2">
        <p className="text-sm font-medium">{t("spaceLibrary.delete.referrersTitle")}</p>
        <ReferrersList itemId={itemId} />
      </div>
    </ConfirmDialog>
  );
}

function ItemRow({
  itemId,
  name,
  canDelete,
  main,
  actions,
}: {
  itemId: string;
  name: string;
  canDelete: boolean;
  main: ReactNode;
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const panelId = useId();
  return (
    <li className="py-2.5">
      <div className="flex items-center gap-2">
        <RowIconButton
          label={expanded ? t("spaceLibrary.item.hideReferrers") : t("spaceLibrary.item.referrers")}
          aria-expanded={expanded}
          aria-controls={panelId}
          icon={expanded ? <ChevronDown aria-hidden="true" className="size-4" /> : <ChevronRight aria-hidden="true" className="size-4" />}
          onClick={() => setExpanded((v) => !v)}
        />
        <div className="min-w-0 flex-1">{main}</div>
        {actions}
        {canDelete && (
          <RowIconButton
            label={`${t("spaceLibrary.item.delete")}: ${name}`}
            tone="destructive"
            icon={<Trash aria-hidden="true" className="size-4" />}
            onClick={() => setDeleting(true)}
          />
        )}
      </div>
      {expanded && (
        <div id={panelId} className="mt-2 pl-10">
          <ReferrersList itemId={itemId} />
        </div>
      )}
      {deleting && <DeleteItemDialog itemId={itemId} name={name} onClose={() => setDeleting(false)} />}
    </li>
  );
}

function useDebouncedSearch() {
  const [text, setText] = useState("");
  return { text, setText, q: useDebounced(text.trim(), SEARCH_DEBOUNCE_MS) };
}

function MoreButton({ query }: { query: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown } }) {
  const { t } = useTranslation();
  if (!query.hasNextPage) return null;
  return (
    <div className="pt-3">
      <Button type="button" variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
        {t("spaceLibrary.more")}
      </Button>
    </div>
  );
}

const TYPE_VALUES = ["all", "document", "image", "media", "other"] as const;
const TEXT_VALUES = ["all", "unread"] as const;

type Uploads = ReturnType<typeof useSpaceFileUploads>;

function FileRow({ file, retryText }: { file: SpaceFileDto; retryText: (itemId: string) => Promise<void> }) {
  const { t } = useTranslation();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const markRef = useRef<HTMLButtonElement>(null);
  const { canRetry, sending, retry } = useTextRetry(file.textState, () => retryText(file.id), () => markRef.current ?? linkRef.current);
  const name = file.fileName ?? t("spaceLibrary.files.unnamed");
  return (
    <ItemRow
      itemId={file.id}
      name={name}
      canDelete={file.canDelete}
      main={
        <>
          <div className="flex items-center gap-1">
            <a
              ref={linkRef}
              href={spaceItemFileUrl(file.id, null)}
              target="_blank"
              rel="noopener noreferrer"
              title={t("spaceLibrary.item.openNewTab")}
              className={cn("min-w-0 truncate text-sm font-medium underline-offset-2 hover:underline", (!file.textState || file.textState.state === "done") && "flex-1")}
            >
              {name}
            </a>
            <FileTextMark ref={markRef} state={file.textState} />
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {[formatBytes(file.size), file.createdByHandle, new Date(file.createdAt).toLocaleDateString()].filter(Boolean).join(" · ")}
          </p>
        </>
      }
      actions={
        canRetry && (
          <RowIconButton label={t("fileText.retryNamed", { name })} icon={<RotateCw className="size-4" />} softDisabled={sending} onClick={retry} />
        )
      }
    />
  );
}

function FilesTab({ space, uploads }: { space: SpaceRef; uploads: Uploads }) {
  const { t } = useTranslation();
  const { text, setText, q } = useDebouncedSearch();
  const [type, setType] = useState<(typeof TYPE_VALUES)[number]>("all");
  const [sort, setSort] = useState<"created" | "size">("created");
  const [textFilter, setTextFilter] = useState<(typeof TEXT_VALUES)[number]>("all");
  const [hasTextStates, setHasTextStates] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const items = useSpaceItems(space, { kind: "file", q, type: type === "all" ? undefined : type, text: textFilter === "all" ? undefined : textFilter, sort }, true);
  const retryText = useRetryItemText(space);
  const pages = items.data?.pages;
  // Kept in state: another filter's list has no data while it loads, and the select must not go then.
  const answered = pages && pages[0]?.textStates === true;
  if (answered !== undefined && answered !== hasTextStates) {
    setHasTextStates(answered);
    if (!answered) setTextFilter("all");
  }
  const files = useMemo(() => (pages?.flatMap((p) => p.items) ?? []).filter((i): i is SpaceFileDto => i.kind === "file"), [pages]);
  const watched = useMemo(() => files.map((file) => ({ id: file.id, name: file.fileName ?? t("spaceLibrary.files.unnamed"), state: file.textState })), [files, t]);
  const filtered = q !== "" || type !== "all" || textFilter !== "all";

  return (
    <div className="space-y-3">
      {/* A refetch asks for every loaded page. */}
      <FileTextWatch files={watched} refetch={items.refetch} minIntervalMs={(pages?.length ?? 0) * 3000} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={() => inputRef.current?.click()}>
          <Plus aria-hidden="true" className="size-4" />
          {t("spaceLibrary.files.upload")}
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          data-testid="library-file-input"
          onChange={(e) => {
            uploads.enqueue(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <Input
          type="search"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("spaceLibrary.files.search")}
          aria-label={t("spaceLibrary.files.searchLabel")}
          className="w-full min-w-40 flex-1 sm:w-auto"
          maxLength={200}
        />
        <Select
          variant="field"
          value={type}
          onValueChange={(v) => setType(v as (typeof TYPE_VALUES)[number])}
          aria-label={t("spaceLibrary.files.typeLabel")}
          className="w-36"
          options={TYPE_VALUES.map((v) => ({ value: v, label: t(`spaceLibrary.files.types.${v}`) }))}
        />
        {hasTextStates && (
          <Select
            variant="field"
            value={textFilter}
            onValueChange={(v) => setTextFilter(v as (typeof TEXT_VALUES)[number])}
            aria-label={t("spaceLibrary.files.textLabel")}
            className="w-48 sm:w-44"
            options={TEXT_VALUES.map((v) => ({ value: v, label: t(`spaceLibrary.files.texts.${v}`) }))}
          />
        )}
        <Select
          variant="field"
          value={sort}
          onValueChange={(v) => setSort(v as "created" | "size")}
          aria-label={t("spaceLibrary.files.sortLabel")}
          className="w-36"
          options={(["created", "size"] as const).map((v) => ({ value: v, label: t(`spaceLibrary.files.sorts.${v}`) }))}
        />
      </div>

      {uploads.rows.length > 0 && (
        <ul aria-label={t("spaceLibrary.files.upload")} className="space-y-1.5">
          {uploads.rows.map((row) => (
            <li key={row.id} className="flex items-center gap-2 rounded-md border border-border px-3 py-1.5 text-sm">
              <div className="min-w-0 flex-1">
                {row.status === "failed" ? (
                  <p role="alert" className="text-destructive">
                    {t("spaceLibrary.files.uploadFailed", { name: row.fileName, reason: row.error ?? "" })}
                  </p>
                ) : (
                  <>
                    <p className="truncate">{row.status === "uploading" ? t("spaceLibrary.files.uploading", { name: row.fileName }) : `${row.fileName} · ${t("spaceLibrary.files.queued")}`}</p>
                    <progress className="mt-1 h-1.5 w-full" value={row.loaded} max={Math.max(row.total, 1)} aria-label={row.fileName} />
                  </>
                )}
              </div>
              <RowIconButton label={`${t("spaceLibrary.files.dismiss")}: ${row.fileName}`} icon={<X aria-hidden="true" className="size-4" />} onClick={() => uploads.dismiss(row.id)} />
            </li>
          ))}
        </ul>
      )}

      {items.isError && items.data === undefined ? (
        <p role="alert" className="text-sm text-destructive">{errorText(t, items.error)}</p>
      ) : items.isPending ? null : files.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">{filtered ? t("spaceLibrary.files.noMatch") : t("spaceLibrary.files.empty")}</p>
      ) : (
        <ul className="divide-y divide-border">
          {files.map((file) => (
            <FileRow key={file.id} file={file} retryText={retryText} />
          ))}
        </ul>
      )}
      <MoreButton query={items} />
    </div>
  );
}

const LINK_URL_ERROR_KEY = {
  invalid: "spaceLibrary.links.invalid",
  scheme: "spaceLibrary.links.scheme",
  credentials: "spaceLibrary.links.credentials",
  too_long: "spaceLibrary.links.tooLong",
} as const;

function AddLinkForm({ space }: { space: SpaceRef }) {
  const { t } = useTranslation();
  const add = useAddLibraryLink(space);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const urlId = useId();
  const titleId = useId();

  function submit(event: FormEvent): void {
    event.preventDefault();
    setNotice(null);
    const normalized = normalizeLinkUrl(url);
    if (!normalized.ok) {
      setError(t(LINK_URL_ERROR_KEY[normalized.reason]));
      return;
    }
    const cleanTitle = normalizeLinkTitle(title);
    if (!cleanTitle.ok) {
      setError(t("spaceLibrary.links.titleInvalid"));
      return;
    }
    setError(null);
    add.mutate(
      { url: normalized.url, title: cleanTitle.title },
      {
        onSuccess: (res) => {
          setNotice(res.created ? t("spaceLibrary.links.added") : t("spaceLibrary.links.reused"));
          setUrl("");
          setTitle("");
          setOpen(false);
        },
        onError: (err) => setError(errorText(t, err)),
      },
    );
  }

  return (
    <div className="space-y-2">
      {!open && (
        <Button type="button" size="sm" onClick={() => setOpen(true)}>
          <Plus aria-hidden="true" className="size-4" />
          {t("spaceLibrary.links.add")}
        </Button>
      )}
      {open && (
        <form onSubmit={submit} noValidate className="space-y-3 rounded-md border border-border p-3">
          <div className="space-y-1">
            <label htmlFor={urlId} className="text-sm font-medium">{t("spaceLibrary.links.url")}</label>
            <Input id={urlId} type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} autoFocus />
          </div>
          <div className="space-y-1">
            <label htmlFor={titleId} className="text-sm font-medium">{t("spaceLibrary.links.title")}</label>
            <Input id={titleId} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("spaceLibrary.links.titlePlaceholder")} />
          </div>
          <p className="text-xs text-muted-foreground">{t("spaceLibrary.links.hint")}</p>
          {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => { setOpen(false); setError(null); }}>
              {t("spaceLibrary.links.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={add.isPending || url.trim() === ""}>
              {t("spaceLibrary.links.submit")}
            </Button>
          </div>
        </form>
      )}
      {notice !== null && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    </div>
  );
}

function RenameLinkForm({ link, onDone }: { link: SpaceLinkDto; onDone: () => void }) {
  const { t } = useTranslation();
  const rename = useRenameLink();
  const [title, setTitle] = useState(link.title ?? "");
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  function submit(event: FormEvent): void {
    event.preventDefault();
    rename.mutate(
      { itemId: link.id, title: title.trim() === "" ? null : title },
      { onSuccess: onDone, onError: (err) => setError(errorText(t, err)) },
    );
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
      <Input
        ref={ref}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={t("spaceLibrary.links.titlePlaceholder")}
        aria-label={t("spaceLibrary.links.renameLabel", { name: link.title ?? link.url })}
        className="min-w-40 flex-1"
      />
      <Button type="submit" size="sm" disabled={rename.isPending}>{t("spaceLibrary.links.save")}</Button>
      <Button type="button" variant="outline" size="sm" onClick={onDone}>{t("spaceLibrary.links.cancel")}</Button>
      {error !== null && <p role="alert" className="w-full text-sm text-destructive">{error}</p>}
    </form>
  );
}

function LinkRow({ link }: { link: SpaceLinkDto }) {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const name = link.title ?? link.url;
  return (
    <ItemRow
      itemId={link.id}
      name={name}
      canDelete={link.canDelete}
      main={
        renaming ? (
          <RenameLinkForm link={link} onDone={() => setRenaming(false)} />
        ) : (
          <>
            {isSafeLinkUrl(link.url) ? (
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                title={t("spaceLibrary.item.openNewTab")}
                className="block truncate text-sm font-medium underline-offset-2 hover:underline"
              >
                {name}
              </a>
            ) : (
              <span className="block truncate text-sm font-medium">{name}</span>
            )}
            <p className="truncate text-xs text-muted-foreground">
              {[link.title !== null ? linkHostLabel(link.url) : null, link.createdByHandle, new Date(link.createdAt).toLocaleDateString()].filter(Boolean).join(" · ")}
            </p>
          </>
        )
      }
      actions={
        !renaming && (
          <RowIconButton
            label={`${t("spaceLibrary.links.rename")}: ${name}`}
            icon={<Pencil aria-hidden="true" className="size-4" />}
            onClick={() => setRenaming(true)}
          />
        )
      }
    />
  );
}

function LinksTab({ space }: { space: SpaceRef }) {
  const { t } = useTranslation();
  const { text, setText, q } = useDebouncedSearch();
  const [sort, setSort] = useState<"created" | "title">("created");
  const items = useSpaceItems(space, { kind: "link", q, sort }, true);
  const links = (items.data?.pages.flatMap((p) => p.items) ?? []).filter((i): i is SpaceLinkDto => i.kind === "link");
  return (
    <div className="space-y-3">
      <AddLinkForm space={space} />
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("spaceLibrary.links.search")}
          aria-label={t("spaceLibrary.links.searchLabel")}
          className="w-full min-w-40 flex-1 sm:w-auto"
          maxLength={200}
        />
        <Select
          variant="field"
          value={sort}
          onValueChange={(v) => setSort(v as "created" | "title")}
          aria-label={t("spaceLibrary.links.sortLabel")}
          className="w-36"
          options={(["created", "title"] as const).map((v) => ({ value: v, label: t(`spaceLibrary.links.sorts.${v}`) }))}
        />
      </div>
      {items.isError && items.data === undefined ? (
        <p role="alert" className="text-sm text-destructive">{errorText(t, items.error)}</p>
      ) : items.isPending ? null : links.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">{q !== "" ? t("spaceLibrary.links.noMatch") : t("spaceLibrary.links.empty")}</p>
      ) : (
        <ul className="divide-y divide-border">
          {links.map((link) => (
            <LinkRow key={link.id} link={link} />
          ))}
        </ul>
      )}
      <MoreButton query={items} />
    </div>
  );
}

export function SpaceLibrarySection({ space }: { space: SpaceRef }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>("files");
  const tabId = useId();
  const queryClient = useQueryClient();
  const groupId = space.kind === "group" ? space.groupId : null;
  const precheckRef = useRef<ReturnType<typeof createPrecheckCtxProvider> | null>(null);
  precheckRef.current ??= createPrecheckCtxProvider(queryClient, { groupId, canViewUsage: groupId === null });
  // Lives above the tabs: the tab panels unmount on a switch, which would abort the running upload.
  const uploads = useSpaceFileUploads((file, onProgress, signal) => uploadLibraryFile(space, file, onProgress, signal), {
    onUploaded: () => void queryClient.invalidateQueries({ queryKey: spaceItemsKey(space) }),
    precheckCtx: () => precheckRef.current!(),
  });
  return (
    <SettingsPage title={t("settings.nav.references")} description={t("spaceLibrary.description")}>
      <div className="space-y-4 pt-4">
        <div role="tablist" aria-label={t("spaceLibrary.tabs.label")} className="flex gap-1 border-b border-border">
          {(["files", "links"] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`${tabId}-${id}`}
              aria-selected={tab === id}
              aria-controls={`${tabId}-panel`}
              onClick={() => setTab(id)}
              className={
                "-mb-px border-b-2 px-3 py-1.5 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring " +
                (tab === id ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground")
              }
            >
              {t(`spaceLibrary.tabs.${id}`)}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${tab}`}>
          {tab === "files" ? <FilesTab space={space} uploads={uploads} /> : <LinksTab space={space} />}
        </div>
      </div>
    </SettingsPage>
  );
}

export function PersonalReferencesSection() {
  return <SpaceLibrarySection space={{ kind: "user" }} />;
}

export function GroupReferencesSection() {
  const { t } = useTranslation();
  const group = useGroupOutlet();
  // The navigation item is hidden for other roles, but the address can still be typed.
  if (group.myRole === null || !isSpaceLibraryMember(group.myRole.permissions)) {
    return (
      <SettingsPage title={t("settings.nav.references")}>
        <p role="alert" className="pt-4 text-sm text-destructive">{t("errors.forbidden")}</p>
      </SettingsPage>
    );
  }
  return <SpaceLibrarySection key={group.id} space={{ kind: "group", groupId: group.id }} />;
}
