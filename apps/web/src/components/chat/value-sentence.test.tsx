import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { plainSentenceWithValue, sentenceNoteTitle, sentenceWithValue } from "./value-sentence";

const en = i18n.getFixedT("en");
const zh = i18n.getFixedT("zh-TW");

const RAW = "a{{title}}<b>b</b>\nc\u202Ed";
const CLEAN = "a{{title}}<b>b</b>cd";

function shown(value: string, t = en): HTMLElement {
  const { container } = render(<p>{sentenceWithValue(t, "chat.panel.added", "title", value)}</p>);
  return container.firstElementChild as HTMLElement;
}

describe("sentenceWithValue", () => {
  it("puts the value, with line breaks and bidi controls removed, as text in its own bdi", () => {
    const p = shown(RAW);
    expect(p.textContent).toBe(`Added ‹${CLEAN}› to this conversation's references.`);
    const bdi = p.querySelectorAll("bdi");
    expect(bdi).toHaveLength(1);
    expect(bdi[0]!.textContent).toBe(CLEAN);
    expect(p.querySelector("b")).toBeNull();
  });

  it("leaves the rest of the sentence as translated, in either language", () => {
    const p = shown("Plan", zh);
    const [before, after] = zh("chat.panel.added", { title: "\u0000" }).split("\u0000");
    expect(p.textContent).toBe(`${before}Plan${after}`);
    expect(p.querySelector("bdi")!.textContent).toBe("Plan");
  });

  it("an empty value still leaves an empty bdi in place", () => {
    const p = shown("\u202E");
    expect(p.querySelector("bdi")!.textContent).toBe("");
    expect(p.textContent).toBe("Added ‹› to this conversation's references.");
  });
});

describe("plainSentenceWithValue", () => {
  it("wraps the cleaned value in first strong isolate and pop directional isolate", () => {
    expect(plainSentenceWithValue(en, "chat.panel.added", "title", RAW)).toBe(`Added ‹\u2068${CLEAN}\u2069› to this conversation's references.`);
  });

  it("a value carrying its own isolates or line breaks can't end the isolate early", () => {
    expect(plainSentenceWithValue(en, "chat.panel.added", "title", "a\u2069b\u2068c\u2066d\r\ne")).toBe(
      `Added ‹\u2068abcde\u2069› to this conversation's references.`,
    );
  });
});

describe("sentenceNoteTitle", () => {
  it("cleans the title", () => {
    expect(sentenceNoteTitle("Pl\nan\u202E", en)).toBe("Plan");
  });

  it("a title with nothing left after cleaning reads as the untitled placeholder", () => {
    expect(sentenceNoteTitle(" \u202E\n ", en)).toBe("Untitled");
    expect(sentenceNoteTitle("", zh)).toBe(zh("note.titlePlaceholder"));
    expect(zh("note.titlePlaceholder")).not.toBe("Untitled");
  });
});
