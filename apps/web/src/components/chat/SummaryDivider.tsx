import { Fragment, useId, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ChatSummaryDto } from "@knotebook/shared";
import { ChevronDown } from "@/components/ui/icons";
import { CircleAlert } from "@/components/ui/icons-extra";
import type { OpenChatState } from "@/lib/note-page-controls";
import { cn } from "@/lib/utils";
import { AnswerText, NoteSourceLink, useNoteLinks, useNoteTitles } from "./ChatMessage";
import "./usage.css";

const LINE = "flex w-full items-center justify-center gap-2 text-center text-xs leading-[18px] text-muted-foreground";

/** Where the earlier conversation was condensed; opens to show the summary the AI is given instead. */
export function SummaryDivider({ summary, linkState, onToggle }: { summary: ChatSummaryDto; linkState: OpenChatState | undefined; onToggle(): void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const boxId = useId();
  const { onNavigate } = useNoteLinks(linkState);
  const noteTitles = useNoteTitles(summary.sources);
  const sources = [
    ...summary.sources.map((source) => <NoteSourceLink key={source.noteId} source={source} linkState={linkState} />),
    ...summary.fileNames.map((name) => <bdi key={`file:${name}`}>{name}</bdi>),
  ];

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? boxId : undefined}
        onClick={() => {
          // `onToggle` measures the list with the summary already added or removed.
          flushSync(() => setOpen(!open));
          onToggle();
        }}
        className={cn(
          LINE,
          "min-h-8 cursor-pointer rounded-sm outline-none before:h-px before:flex-[1_1_8px] before:bg-border after:h-px after:flex-[1_1_8px] after:bg-border hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
        )}
      >
        <span className="min-w-0">{t("chat.summary.divider")}</span>
        <ChevronDown aria-hidden="true" className={cn("size-3.5 shrink-0", open && "rotate-180")} />
      </button>
      {open && (
        <div id={boxId} className="mt-1.5 space-y-1.5 rounded-lg border border-border px-3 py-2.5 text-muted-foreground [overflow-wrap:anywhere]">
          <AnswerText text={summary.text} onNavigate={onNavigate} noteTitles={noteTitles} className="text-[13px] leading-5 [&_:is(p,pre,table)]:text-[length:inherit] [&_:is(p,pre,table)]:leading-5" />
          {sources.length > 0 && (
            <p className="text-xs">
              {t("chat.summary.sources")}
              {sources.map((source, i) => (
                <Fragment key={source.key}>
                  {i > 0 && t("chat.summary.sourceSeparator")}
                  {source}
                </Fragment>
              ))}
            </p>
          )}
          {summary.skipped > 0 && <p className="text-xs">{t("chat.summary.skipped", { count: summary.skipped })}</p>}
        </div>
      )}
    </div>
  );
}

/** The newest of the messages that were left out because they couldn't be condensed is just above this. */
export function OmittedLine({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <p className={LINE}>
      <CircleAlert className="size-3.5 shrink-0 text-(--kb-usage-mid)" />
      <span className="min-w-0">{t("chat.summary.omitted", { count })}</span>
    </p>
  );
}
