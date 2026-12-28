import "@/i18n/file-text-strings";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FileTextStateDto } from "@knotebook/shared";
import { fileTextSentence } from "./file-text-copy";

export interface WatchedFile {
  id: string;
  name: string;
  state?: FileTextStateDto;
}

const FIRST_DELAY_MS = 4_000;
const DELAY_GROWTH = 1.5;
const MAX_DELAY_MS = 60_000;

/** Asks again while a file's text is still to be read, and announces how it ended. */
export function FileTextWatch({
  files,
  refetch,
  minIntervalMs = 0,
  unanswered = false,
}: {
  files: readonly WatchedFile[];
  refetch: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
  minIntervalMs?: number;
  /** The last request failed, so the states may be missing: ask again even if no file is known to be pending. */
  unanswered?: boolean;
}) {
  const { t } = useTranslation();
  const [message, setMessage] = useState({ text: "", key: 0 });
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  const [restarts, setRestarts] = useState(0);
  const [rounds, setRounds] = useState(0);
  const last = useRef<ReadonlyMap<string, FileTextStateDto["state"]>>(new Map());
  // A ref: `unanswered` goes off and on again with every failed try, and the delay has to keep growing across them.
  const delay = useRef(FIRST_DELAY_MS);
  const wasHidden = useRef(false);
  const latest = useRef({ refetch, minIntervalMs });
  latest.current = { refetch, minIntervalMs };

  useEffect(() => {
    const before = last.current;
    last.current = new Map(files.flatMap((file) => (file.state ? [[file.id, file.state.state] as const] : [])));
    if (files.some((file) => file.state?.state === "pending" && before.get(file.id) !== "pending")) {
      delay.current = FIRST_DELAY_MS;
      setRestarts((n) => n + 1);
    }
    const news = files.flatMap(({ id, name, state }) => {
      if (!state || state.state === "pending" || before.get(id) !== "pending") return [];
      const text = fileTextSentence(t, state);
      return [text === null ? t("fileText.announce.done", { name }) : t("fileText.announce.problem", { name, text })];
    });
    if (news.length > 0) setMessage(({ key }) => ({ text: news.join(" "), key: key + 1 }));
  }, [files, t]);

  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  const active = unanswered || files.some((file) => file.state?.state === "pending");
  useEffect(() => {
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    const back = wasHidden.current;
    wasHidden.current = false;
    if (!active) return;
    const ask = () => {
      // The default would cancel a request in flight, such as the next page of the library.
      const next = () => setRounds((n) => n + 1);
      latest.current.refetch({ cancelRefetch: false }).then(next, next);
    };
    if (back) {
      delay.current = FIRST_DELAY_MS;
      ask();
      return;
    }
    const timer = setTimeout(() => {
      delay.current = Math.min(delay.current * DELAY_GROWTH, MAX_DELAY_MS);
      ask();
    }, Math.max(delay.current, latest.current.minIntervalMs));
    return () => clearTimeout(timer);
  }, [active, visible, restarts, rounds]);

  // aria-live spelled out: the file viewer hides the rest of the page from assistive technology but leaves `[aria-live]` elements readable.
  return (
    <div role="status" aria-live="polite" className="sr-only">
      {/* A new element each time: the same words twice would change nothing in the page and go unheard. */}
      {message.text !== "" && <span key={message.key}>{message.text}</span>}
    </div>
  );
}
