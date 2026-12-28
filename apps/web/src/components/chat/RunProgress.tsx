import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons-extra";
import type { ChatRun, ChatRunActivity } from "./store";
import "./run-progress.css";

const TICK_MS = 1_000;
const ELAPSED_AFTER_MS = 5_000;
// Five times the server's repeat interval for the same activity, so a late event doesn't look like silence.
const SILENT_AFTER_MS = 15_000;
const MIN_SHOWN_MS = 800;

type Progress = ChatRunActivity["state"] | "sending" | "silent";

function progressOf({ phase, activity, reportsActivity }: ChatRun, now: number): Progress {
  if (phase === "sending") return "sending";
  // Before the first request to the model there is nothing it could answer, and during a read the server is the one at work.
  if (activity === null) return "waiting";
  // A server from before activity events never says that a read has started.
  if (reportsActivity === true && activity.state !== "reading" && now - activity.at >= SILENT_AFTER_MS) return "silent";
  return activity.state;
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

function ProgressIcon({ progress }: { progress: Progress }) {
  switch (progress) {
    case "sending":
    case "waiting":
      return <LoaderCircle className={`${ICON} motion-safe:animate-spin`} />;
    case "thinking":
      return (
        <svg data-icon="thinking-dots" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className={ICON}>
          <circle className="kb-chat-dot" cx="4" cy="12" r="2.75" />
          <circle className="kb-chat-dot" cx="12" cy="12" r="2.75" />
          <circle className="kb-chat-dot" cx="20" cy="12" r="2.75" />
        </svg>
      );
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

/** The line above the question box while its conversation is being answered. It keeps its height when there is nothing to say, so the box and the messages stay where they are. */
export function RunProgress({ run }: { run: ChatRun | null }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => performance.now());
  const running = run !== null;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(performance.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [running]);
  const shown = useSteady(run === null ? null : progressOf(run, now));
  const line = run === null ? null : shown;
  const elapsed = run === null ? 0 : now - run.startedAt;

  return (
    <div data-testid="run-progress" className="mb-2 min-h-5 px-[18px] text-xs leading-5 text-muted-foreground">
      {/* The visible line changes every second, so only these are read out. */}
      <p aria-live="polite" className="sr-only">
        {run?.phase === "sending" ? t("chat.input.sending") : line === "silent" ? t("chat.progress.silentBrief") : null}
      </p>
      {run !== null && line !== null && (
        <div className="flex items-start gap-1.5">
          <ProgressIcon progress={line} />
          <p className="min-w-0 tabular-nums break-words">
            {line === "silent" ? t("chat.progress.silent", { time: duration(now - (run.activity?.at ?? now), t) }) : t(line === "sending" ? "chat.input.sending" : `chat.progress.${line}`)}
            {line !== "silent" && elapsed >= ELAPSED_AFTER_MS && <span className="ml-2">{duration(elapsed, t)}</span>}
          </p>
        </div>
      )}
    </div>
  );
}
