import type { TFunction } from "i18next";
import type { ChatEndCode } from "@knotebook/shared";

const END_KEYS: Partial<Record<ChatEndCode, string>> = {
  step_limit: "chat.end.step_limit",
  empty_answer: "chat.end.empty_answer",
  time_limit: "chat.end.time_limit",
  idle_timeout: "chat.end.idle_timeout",
  answer_limit: "chat.end.answer_limit",
  upstream_length: "chat.end.upstream_length",
  upstream_error: "chat.end.upstream_error",
  save_failed: "chat.end.save_failed",
  internal: "errors.internal",
  provider_unavailable: "chat.errors.providerUnavailable",
  too_many_requests: "chat.errors.rateLimited",
};

/** null when only the status ("Stopped") is shown: a stop, a complete answer, or a code this client doesn't know. */
export function endSentence(code: ChatEndCode | undefined, answerText: string, t: TFunction): string | null {
  if (code === "upstream_length" && answerText.trim() === "") return t("chat.end.upstream_length_empty");
  const key = code !== undefined && Object.hasOwn(END_KEYS, code) ? END_KEYS[code] : undefined;
  return key === undefined ? null : t(key);
}
