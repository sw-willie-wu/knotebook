import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { formatBytes, linkHostLabel, type SpaceItemDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import type { ReferenceTargetBody } from "@/api/references";
import { useSpaceItems, type SpaceRef } from "@/api/space-items";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useDebounced } from "@/lib/useDebounced";
import "@/i18n/references-strings";
import type { ReferencesOwner } from "./owner";

const SEARCH_DEBOUNCE_MS = 250;
// Matches MAX_TARGETS_PER_REQUEST on the server; a larger batch is refused whole.
const MAX_PICKS = 50;
// Matches the server's limit on `q`.
const SEARCH_MAX_LENGTH = 200;

interface PickRow {
  key: string;
  target: ReferenceTargetBody;
  main: string;
  sub: string | null;
  added: boolean;
}

function PickerShell({
  title,
  query,
  onQuery,
  rows,
  status,
  loadMore,
  owner,
  hint,
  toolbar,
  resetKey,
  onClose,
}: {
  title: string;
  query: string;
  onQuery: (q: string) => void;
  rows: PickRow[];
  status: "loading" | "error" | "ready";
  loadMore: { hasMore: boolean; fetching: boolean; failed: boolean; fetch: () => void };
  owner: Pick<ReferencesOwner, "useAdd">;
  hint?: string;
  toolbar?: ReactNode;
  /** A new value drops the picks and the error: they belong to the list that was on screen. */
  resetKey?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const add = owner.useAdd();
  const [picked, setPicked] = useState<Map<string, ReferenceTargetBody>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [seenResetKey, setSeenResetKey] = useState(resetKey);
  if (seenResetKey !== resetKey) {
    setSeenResetKey(resetKey);
    setPicked(new Map());
    setError(null);
  }
  const errorId = useId();
  const listRef = useRef<HTMLUListElement | null>(null);
  const sentinelRef = useRef<HTMLLIElement | null>(null);
  const canObserve = typeof IntersectionObserver !== "undefined";
  const { hasMore, fetching, failed, fetch: fetchMore } = loadMore;

  useEffect(() => {
    const sentinel = sentinelRef.current;
    // A failed page leaves the sentinel in view: observing again would fire at once and retry forever.
    if (!canObserve || !sentinel || !hasMore || fetching || failed) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && fetchMore(), { root: listRef.current });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canObserve, hasMore, fetching, failed, fetchMore, rows.length]);

  const full = picked.size >= MAX_PICKS;
  const toggle = (row: PickRow) => {
    setError(null);
    setPicked((prev) => {
      const next = new Map(prev);
      if (next.has(row.key)) next.delete(row.key);
      else if (next.size < MAX_PICKS) next.set(row.key, row.target);
      return next;
    });
  };

  const confirm = () => {
    if (picked.size === 0 || add.isPending) return;
    setError(null);
    add.mutate([...picked.values()], {
      onSuccess: onClose,
      onError: (err) => {
        if (err instanceof ApiFail && err.status === 404) setError(t("references.picker.unreadable"));
        else setError(err instanceof ApiFail ? t(`errors.${err.code}`, { defaultValue: t("references.picker.failed") }) : t("references.picker.failed"));
      },
    });
  };

  let body: ReactNode;
  if (status === "error") body = <p className="px-1 py-3 text-sm text-muted-foreground">{t("references.picker.loadFailed")}</p>;
  else if (status === "loading") body = null;
  else if (rows.length === 0) body = <p className="px-1 py-3 text-sm text-muted-foreground">{t("references.picker.empty")}</p>;
  else {
    body = (
      <ul ref={listRef} className="m-0 max-h-[50dvh] list-none overflow-y-auto p-0">
        {rows.map((row) => (
          <li key={row.key}>
            <label className={`flex items-center gap-2.5 rounded-md px-1 py-1.5 ${row.added ? "opacity-60" : "cursor-pointer hover:bg-accent"}`}>
              <Checkbox checked={row.added || picked.has(row.key)} disabled={row.added || (full && !picked.has(row.key))} onCheckedChange={() => toggle(row)} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{row.main}</span>
                {row.sub !== null && <span className="block truncate text-[11px] text-muted-foreground">{row.sub}</span>}
              </span>
              {row.added && <span className="shrink-0 text-[11px] text-muted-foreground">{t("references.picker.added")}</span>}
            </label>
          </li>
        ))}
        {hasMore && (
          <li ref={sentinelRef} className="flex justify-center py-1">
            {(!canObserve || failed) && (
              <Button type="button" variant="ghost" size="sm" disabled={fetching} onClick={fetchMore}>
                {t("references.picker.loadMore")}
              </Button>
            )}
          </li>
        )}
      </ul>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !add.isPending && onClose()}>
      <DialogContent dismissOnOutside={false} closeDisabled={add.isPending}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{title}</DialogDescription>
        </DialogHeader>
        {toolbar}
        <Input type="search" autoFocus value={query} onChange={(e) => onQuery(e.target.value)} placeholder={t("references.picker.search")} aria-label={t("references.picker.search")} maxLength={SEARCH_MAX_LENGTH} />
        {hint !== undefined && <p className="text-xs text-muted-foreground">{hint}</p>}
        {full && <p className="text-xs text-muted-foreground">{t("references.picker.pickLimit")}</p>}
        {body}
        {error !== null && (
          <p id={errorId} role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={onClose} disabled={add.isPending}>
            {t("references.picker.cancel")}
          </Button>
          <Button type="button" onClick={confirm} disabled={picked.size === 0 || add.isPending}>
            {t("references.picker.confirm", { count: picked.size })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NotePickerDialog({ owner, onClose }: { owner: Pick<ReferencesOwner, "useAdd" | "noteCandidates" | "pickNotesLabel">; onClose: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const q = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const { queryKey, fetch: fetchCandidates, limit, needsQuery } = owner.noteCandidates;
  const candidates = useQuery({ queryKey: queryKey(q), queryFn: ({ signal }) => fetchCandidates(q, signal), enabled: !needsQuery || q !== "" });
  const rows: PickRow[] = (candidates.data ?? []).map((n) => ({
    key: n.id,
    target: { kind: "note", noteId: n.id },
    main: n.title,
    sub: n.path,
    added: n.referenced,
  }));
  const status = candidates.isError ? "error" : candidates.data === undefined ? "loading" : "ready";
  return (
    <PickerShell
      title={owner.pickNotesLabel ?? t("references.pickNotes")}
      query={query}
      onQuery={setQuery}
      rows={rows}
      status={status}
      loadMore={{ hasMore: false, fetching: false, failed: false, fetch: () => {} }}
      owner={owner}
      hint={rows.length >= limit ? t("references.picker.searchHint") : undefined}
      onClose={onClose}
    />
  );
}

export function LibraryPickerDialog({
  kind: initialKind,
  kindSwitch = false,
  space,
  owner,
  addedItemIds,
  onClose,
}: {
  kind: "file" | "link";
  /** Shows a Files / External links switch; `kind` is the one shown when the dialog opens. */
  kindSwitch?: boolean;
  space: SpaceRef;
  owner: Pick<ReferencesOwner, "useAdd">;
  addedItemIds: ReadonlySet<string>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState(initialKind);
  const kind = kindSwitch ? chosen : initialKind;
  const [query, setQuery] = useState("");
  const switchKind = (next: "file" | "link") => {
    if (next === kind) return;
    setChosen(next);
    setQuery("");
  };
  const q = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const items = useSpaceItems(space, { kind, q: query.trim() === "" ? "" : q, sort: "created" }, true);
  const all: SpaceItemDto[] = (items.data?.pages ?? []).flatMap((page) => page.items);
  const rows: PickRow[] = all.map((item) => ({
    key: item.id,
    target: { kind: "item", itemId: item.id },
    main: item.kind === "file" ? (item.fileName ?? t("references.unnamedFile")) : (item.title ?? item.url),
    sub: item.kind === "file" ? formatBytes(item.size) : item.title === null ? null : linkHostLabel(item.url),
    added: addedItemIds.has(item.id),
  }));
  // A failed next page keeps the pages already loaded on screen.
  const status = items.data !== undefined ? "ready" : items.isError ? "error" : "loading";
  return (
    <PickerShell
      title={t(kind === "file" ? "references.picker.fileTitle" : "references.picker.linkTitle")}
      query={query}
      onQuery={setQuery}
      rows={rows}
      status={status}
      resetKey={kind}
      toolbar={
        kindSwitch ? (
          <div role="group" aria-label={t("references.picker.kindSwitch")} className="flex gap-1.5">
            {(["file", "link"] as const).map((k) => (
              <Button key={k} type="button" size="sm" variant={k === kind ? "default" : "outline"} aria-pressed={k === kind} onClick={() => switchKind(k)}>
                {t(`references.${k}`)}
              </Button>
            ))}
          </div>
        ) : undefined
      }
      loadMore={{ hasMore: items.hasNextPage, fetching: items.isFetchingNextPage, failed: items.isFetchNextPageError, fetch: () => void items.fetchNextPage() }}
      owner={owner}
      onClose={onClose}
    />
  );
}
