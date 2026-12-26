import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ReferenceEventDto } from "@knotebook/shared";
import { useReferenceEvents } from "@/api/references";
import { Avatar } from "@/components/Avatar";
import { actorName } from "@/components/comments/comment-format";
import { Button } from "@/components/ui/button";
import { useReferences } from "@/lib/references-context";
import i18n from "@/i18n";

function targetText(t: (key: string) => string, event: ReferenceEventDto): string {
  const { target } = event;
  if (target.state === "visible") return target.label;
  if (target.state === "deleted") return t("references.log.deletedItem");
  return t(target.kind === "note" ? "references.inaccessibleNote" : target.kind === "file" ? "references.inaccessibleFile" : "references.inaccessibleLink");
}

function EventRow({ event }: { event: ReferenceEventDto }) {
  const { t } = useTranslation();
  const who = actorName(event.byHandle, event.agentLabel, t("references.log.deletedAccount"));
  return (
    <li data-testid={`reference-event-${event.id}`} className="flex items-start gap-2 rounded-md border border-border p-2">
      <Avatar name={event.byHandle || who} avatar={event.avatar} size={24} />
      <div className="min-w-0 flex-1 space-y-0.5">
        {/* handle and agent name are external strings: bidi-isolate */}
        <p dir="ltr" className="truncate text-sm [unicode-bidi:isolate]" data-testid="reference-event-who">
          {who}
        </p>
        <p className="text-sm">
          <span className="text-muted-foreground">{t(`references.log.action.${event.action}`)}</span>{" "}
          <bdi data-testid="reference-event-target" className="break-words">
            {targetText(t, event)}
          </bdi>
          {event.revertedAt !== null && (
            <span data-testid="reference-event-reverted" className="ml-1.5 rounded-sm bg-muted px-1 text-[11px] text-muted-foreground">
              {t("references.log.reverted")}
            </span>
          )}
        </p>
        <p className="text-xs text-muted-foreground">{new Date(event.createdAt).toLocaleString(i18n.language)}</p>
      </div>
    </li>
  );
}

export function ReferenceLog({ onBack, touch = false }: { onBack: () => void; touch?: boolean }) {
  const { t } = useTranslation();
  const { noteId } = useReferences();
  const events = useReferenceEvents(noteId ?? "", noteId !== null);
  const [sentinel, setSentinel] = useState<HTMLLIElement | null>(null);
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = events;
  const btnSize = touch ? "h-11" : "h-8";
  const canObserve = typeof IntersectionObserver !== "undefined";

  useEffect(() => {
    // After a failed page the observer would fire again on observe() and re-request forever; the button is the retry.
    if (sentinel === null || !canObserve || !hasNextPage || isError) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, canObserve, hasNextPage, isError, isFetchingNextPage, fetchNextPage]);

  const rows = events.data?.pages.flatMap((p) => p.events) ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="reference-log">
      <div className="px-3 pt-2">
        <Button type="button" variant="ghost" size="sm" className={`-ml-2 ${btnSize}`} onClick={onBack}>
          <span aria-hidden="true">‹</span> {t("references.log.back")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {events.isError && rows.length === 0 && <p className="py-3 text-xs text-muted-foreground">{t("references.log.loadFailed")}</p>}
        {events.isSuccess && rows.length === 0 && <p className="py-3 text-sm text-muted-foreground">{t("references.log.empty")}</p>}
        {rows.length > 0 && (
          <ul className="space-y-1.5 pt-1">
            {rows.map((event) => (
              <EventRow key={event.id} event={event} />
            ))}
            {hasNextPage && (
              <li ref={setSentinel} className="flex justify-center py-1">
                {(!canObserve || isError) && (
                  <Button type="button" variant="ghost" size="sm" className={touch ? "h-11" : undefined} disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
                    {isFetchingNextPage ? t("references.log.loading") : t("references.log.loadMore")}
                  </Button>
                )}
              </li>
            )}
          </ul>
        )}
        <p className="pt-3 text-[11px] leading-snug text-muted-foreground">{t("references.log.agentNote")}</p>
      </div>
    </div>
  );
}
