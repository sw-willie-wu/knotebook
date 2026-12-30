import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons-extra";
import { cn } from "@/lib/utils";
import { readsOf, stepRows } from "./step-rows";
import { stepSentence, stepText } from "./step-text";
import type { ChatRun, ChatRunActivity } from "./store";
import { plainSentenceWithValue, sentenceNoteTitle, sentenceWithValue } from "./value-sentence";
import "./run-progress.css";

const TICK_MS = 1_000;
const ELAPSED_AFTER_MS = 5_000;
// Five times the server's repeat interval for the same activity, so a late event doesn't look like silence.
const SILENT_AFTER_MS = 15_000;
const MIN_SHOWN_MS = 800;

type Progress = ChatRunActivity["state"] | "sending" | "creating" | "silent";

const SERVER_AT_WORK: ReadonlySet<Progress> = new Set<Progress>(["reading", "preparing"]);
// What is written is the news then, not what was read for it.
const WITHOUT_READ: ReadonlySet<Progress> = new Set<Progress>(["sending", "writing", "drafting", "preparing", "creating"]);

function progressOf({ phase, activity, reportsActivity }: ChatRun, now: number): Progress {
  if (phase === "sending") return "sending";
  // Before the first request to the model there is nothing it could answer, and during a read or a note's creation the server is the one at work.
  if (activity === null) return "waiting";
  // A server from before activity events never says that a read has started.
  if (reportsActivity === true && !SERVER_AT_WORK.has(activity.state) && now - activity.at >= SILENT_AFTER_MS) return "silent";
  return activity.state === "preparing" && activity.title !== undefined ? "creating" : activity.state;
}

/** Follows `target`, but keeps each value on screen for a moment so that short states don't flicker. */
function useSteady(target: Progress | null): Progress | null {
  const [shown, setShown] = useState(target);
  const since = useRef(performance.now());
  // Before paint: "no response for 0 s" must not be drawn when the model answers again.
  useLayoutEffect(() => {
    if (shown === target) return;
    const swap = () => {
      since.current = performance.now();
      setShown(target);
    };
    const left = shown === null || target === null || shown === "silent" ? 0 : MIN_SHOWN_MS - (performance.now() - since.current);
    if (left <= 0) {
      swap();
      return;
    }
    const timer = setTimeout(swap, left);
    return () => clearTimeout(timer);
  }, [shown, target]);
  return shown;
}

function duration(ms: number, t: TFunction): string {
  const total = Math.floor(ms / 1000);
  return total < 60 ? t("chat.progress.seconds", { seconds: total }) : t("chat.progress.minutes", { minutes: Math.floor(total / 60), seconds: total % 60 });
}

const ICON = "mt-[3px] size-3.5 shrink-0 overflow-visible";
const STROKE = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function ThinkingDots({ className }: { className: string }) {
  return (
    <svg data-icon="thinking-dots" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className={className}>
      <circle className="kb-chat-dot" cx="4" cy="12" r="2.75" />
      <circle className="kb-chat-dot" cx="12" cy="12" r="2.75" />
      <circle className="kb-chat-dot" cx="20" cy="12" r="2.75" />
    </svg>
  );
}

function ProgressIcon({ progress }: { progress: Progress }) {
  switch (progress) {
    case "sending":
    case "waiting":
      return <LoaderCircle className={`${ICON} motion-safe:animate-spin`} />;
    case "thinking":
    case "condensing":
      return <ThinkingDots className={ICON} />;
    case "reading":
      // Adapted from lucide `search` (ISC), as `pencil` below: the moving parts need elements of their own.
      return (
        <svg data-icon="search" aria-hidden="true" viewBox="0 0 24 24" {...STROKE} className={ICON}>
          <g className="kb-chat-magnifier">
            <circle cx="11" cy="11" r="7" />
            <path d="m21 21-4.3-4.3" />
          </g>
        </svg>
      );
    case "writing":
    case "drafting":
    case "preparing":
    case "creating":
      return (
        <svg data-icon="pencil" aria-hidden="true" viewBox="0 0 24 24" {...STROKE} className={ICON}>
          <g className="kb-chat-pencil-move">
            <g className="kb-chat-pencil-sway">
              <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
              <path d="m15 5 4 4" />
            </g>
          </g>
        </svg>
      );
    case "silent":
      return <CircleAlert className={`${ICON} text-amber-700 dark:text-amber-300`} />;
  }
}

/** Condensing by hand: the times are on the `performance.now()` clock. */
interface Condensing {
  startedAt: number;
  at: number;
}

/** The line above the question box while its conversation is being answered or condensed. It keeps its height when there is nothing to say, so the box and the messages stay where they are. */
export function RunProgress({ run, condensing }: { run: ChatRun | null; condensing?: Condensing }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => performance.now());
  const running = run !== null || condensing !== undefined;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(performance.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [running]);
  const target = run !== null ? progressOf(run, now) : condensing === undefined ? null : now - condensing.at >= SILENT_AFTER_MS ? "silent" : "condensing";
  const shown = useSteady(target);
  const title = run?.activity?.title;
  const line = !running ? null : shown === "creating" && title === undefined ? "preparing" : shown;
  // A silent condensing doesn't end an answer: the server gives up condensing and answers without it.
  const silent = run === null || run.activity?.state === "condensing" ? "chat.condense.silent" : "chat.progress.silent";
  const heardAt = run === null ? condensing?.at : run.activity?.at;
  const creating = line === "creating" && title !== undefined ? sentenceNoteTitle(title, t) : null;
  const state = line === null || line === "silent" || line === "creating" ? "" : t(line === "sending" ? "chat.input.sending" : `chat.progress.${line}`);
  const read = run === null || line === null || WITHOUT_READ.has(line) ? undefined : readsOf(stepRows(run.steps, t)).at(-1)?.display;
  const startedAt = run === null ? condensing?.startedAt : run.startedAt;
  const elapsed = startedAt === undefined ? 0 : now - startedAt;

  return (
    <div data-testid="run-progress" className="@container mb-2 min-h-5 px-[18px] text-xs leading-5 text-muted-foreground">
      {/* The visible line changes every second, so only these are read out. */}
      <p aria-live="polite" className="sr-only">
        {run?.phase === "sending" ? t("chat.input.sending") : line === "silent" ? t(`${silent}Brief`) : null}
      </p>
      {line !== null && (
        <div className="flex items-start gap-1.5">
          <ProgressIcon progress={line} />
          {line === "silent" ? (
            <p className="min-w-0 tabular-nums break-words">{t(silent, { time: duration(now - (heardAt ?? now), t) })}</p>
          ) : (
            <p
              title={creating !== null ? plainSentenceWithValue(t, "chat.progress.creating", "title", creating) : read && `${state} · ${stepText(read, t)}`}
              className="flex min-w-0 flex-1 tabular-nums">
              {/* The read gives way first; in a narrow panel the state would leave it nothing, so there it gives way too. */}
              <span className={cn("min-w-0 truncate", read && "@max-[19rem]:max-w-[45%]")}>{creating !== null ? sentenceWithValue(t, "chat.progress.creating", "title", creating) : state}</span>
              {read && (
                <span data-testid="newest-read" className="min-w-0 shrink-[9999] overflow-hidden text-ellipsis whitespace-pre">
                  {" · "}
                  {stepSentence(read, t)}
                </span>
              )}
              {elapsed >= ELAPSED_AFTER_MS && <span className="ml-2 shrink-0 whitespace-nowrap">{duration(elapsed, t)}</span>}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
