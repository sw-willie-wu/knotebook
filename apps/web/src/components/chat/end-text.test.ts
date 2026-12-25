import { describe, expect, it } from "vitest";
import type { ChatEndCode } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { endSentence } from "./end-text";

const en = i18n.getFixedT("en");
const zh = i18n.getFixedT("zh-TW");

describe("endSentence", () => {
  it.each<[ChatEndCode, string]>([
    ["step_limit", "This question took too many steps, so it stopped here. Try asking something more specific."],
    ["empty_answer", "The model didn't give an answer. Try asking again."],
    ["time_limit", "The answer took too long and was stopped."],
    ["idle_timeout", "The model service stopped responding, so the answer was stopped."],
    ["answer_limit", "The answer was too long; only the first part is shown."],
    ["upstream_length", "The model service cut the answer off."],
    ["upstream_error", "The call to the model service failed."],
    ["save_failed", "The answer couldn't be saved and won't be there after you reload."],
    ["internal", "Something went wrong. Please try again."],
    ["provider_unavailable", "The AI service isn't available right now. Ask the site admin."],
    ["too_many_requests", "You've reached the chat usage limit for now. Ask again in a little while."],
  ])("%s", (code, sentence) => {
    expect(endSentence(code, "Some answer", en)).toBe(sentence);
  });

  it("upstream_length with no answer text says the model stopped before writing one", () => {
    const empty = "The model service stopped before writing an answer, perhaps because its thinking used up all the room for output. Try a more specific question, or fewer references.";
    expect(endSentence("upstream_length", "", en)).toBe(empty);
    expect(endSentence("upstream_length", " \n\t", en)).toBe(empty);
    expect(endSentence("upstream_length", "", zh)).toBe("模型服務在寫出回答之前就停了，可能是思考用掉了全部的輸出空間。可以把問題問得更具體，或少放幾篇參考資料。");
  });

  it("only upstream_length changes with an empty answer", () => {
    expect(endSentence("step_limit", "", en)).toBe("This question took too many steps, so it stopped here. Try asking something more specific.");
  });

  it("a stop and a complete answer add no sentence", () => {
    expect(endSentence("aborted", "partial", en)).toBeNull();
    expect(endSentence("aborted", "", en)).toBeNull();
    expect(endSentence(undefined, "done", en)).toBeNull();
  });

  it("a code this client doesn't know adds no sentence", () => {
    expect(endSentence("brand_new" as ChatEndCode, "x", en)).toBeNull();
    expect(endSentence("toString" as ChatEndCode, "x", en)).toBeNull();
  });

  it("zh-TW sentences", () => {
    expect(endSentence("step_limit", "x", zh)).toBe("這題查了太多步，先停在這裡。可以把問題問得更具體。");
    expect(endSentence("provider_unavailable", "x", zh)).toBe("AI 服務目前無法使用，請洽站台管理員。");
    expect(endSentence("too_many_requests", "x", zh)).toBe("對話用量暫時到上限，請稍後再問。");
  });
});
