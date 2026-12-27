import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiFail } from "@/api/client";
import { TITLE_DEBOUNCE_MS } from "@/components/TitleInput";
import { toast } from "@/components/ui/toast";
import { useRenameConversationMutation } from "./chat-api";
import { singleLineTitle } from "./relative-title";

const TITLE_MAX = 200;

interface ConversationTitleInputProps {
  userId: string;
  conversationId: string;
  /** The stored title; null before the first question. Mount one per conversation (key it by id). */
  title: string | null;
}

export function ConversationTitleInput({ userId, conversationId, title }: ConversationTitleInputProps) {
  const { t } = useTranslation();
  const { mutateAsync } = useRenameConversationMutation(userId, conversationId);

  // The server rejects line breaks, so an automatic title that has them is shown flattened, and that is also what a save is compared with.
  const stored = singleLineTitle(title, "").trim();
  const [value, setValue] = useState(stored);
  const valueRef = useRef(stored);
  const syncedRef = useRef(stored);
  const latestRef = useRef(stored);
  const focusedRef = useRef(false);
  const savingRef = useRef(0);
  const saveSeqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const show = useCallback((next: string): void => {
    valueRef.current = next;
    setValue(next);
  }, []);

  // The query also carries the messages and is refetched when an answer ends, so a title can arrive while the person is typing or a save is in flight.
  const takeLatestIfIdle = useCallback((): void => {
    if (focusedRef.current || savingRef.current > 0 || valueRef.current.trim() !== syncedRef.current) return;
    if (latestRef.current === syncedRef.current) return;
    // A pending debounce holds text this replaces; sending it would undo the title just taken.
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    syncedRef.current = latestRef.current;
    show(latestRef.current);
  }, [show]);

  useEffect(() => {
    latestRef.current = stored;
    takeLatestIfIdle();
  }, [stored, takeLatestIfIdle]);

  const save = useCallback(
    async (next: string): Promise<void> => {
      const trimmed = next.trim();
      if (trimmed.length === 0 || trimmed === syncedRef.current) return;
      const previous = syncedRef.current;
      syncedRef.current = trimmed;
      savingRef.current += 1;
      const seq = ++saveSeqRef.current;
      try {
        const saved = await mutateAsync(trimmed);
        // Only the last save started may record what is stored; an older response arriving late would put an older title back.
        if (seq === saveSeqRef.current) {
          syncedRef.current = saved.title;
          // The cache update reaches the `title` prop a moment later; until then the saved title is the newest one known.
          latestRef.current = saved.title;
          if (valueRef.current.trim() === trimmed) show(saved.title);
        }
      } catch (err) {
        if (seq === saveSeqRef.current) {
          syncedRef.current = previous;
          if (valueRef.current.trim() === trimmed) show(previous);
        }
        const message = err instanceof ApiFail ? t(`errors.${err.code}`, { defaultValue: t("errors.fallback") }) : t("errors.fallback");
        toast({ title: message, variant: "destructive" });
      } finally {
        savingRef.current -= 1;
        takeLatestIfIdle();
      }
    },
    [mutateAsync, show, t, takeLatestIfIdle],
  );

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  // Switching to another conversation or leaving the page unmounts the field without a blur, so the waiting edit is saved here.
  useEffect(() => {
    const timer = timerRef;
    return () => {
      if (timer.current === null) return;
      clearTimeout(timer.current);
      timer.current = null;
      void saveRef.current(valueRef.current);
    };
  }, []);

  function handleChange(next: string): void {
    show(next);
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void save(next);
    }, TITLE_DEBOUNCE_MS);
  }

  function handleBlur(): void {
    focusedRef.current = false;
    clearTimer();
    if (valueRef.current.trim().length === 0) {
      show(syncedRef.current);
      takeLatestIfIdle();
      return;
    }
    void save(valueRef.current);
    takeLatestIfIdle();
  }

  return (
    <input
      className="min-w-16 flex-1 bg-transparent text-xl font-semibold outline-none placeholder:text-muted-foreground"
      aria-label={t("chat.page.titleLabel")}
      placeholder={t("chat.sidebar.untitled")}
      maxLength={TITLE_MAX}
      dir="auto"
      value={value}
      onChange={(event) => handleChange(event.target.value)}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onBlur={handleBlur}
    />
  );
}
