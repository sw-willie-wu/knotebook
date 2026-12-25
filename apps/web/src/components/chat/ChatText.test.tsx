import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ChatText } from "./ChatText";

const ORIGIN = "https://kb.example";
const L = "1e2d3c4b-5a69-4788-9776-655443322110";
const RESOURCE_ELEMENTS = "img, video, audio, source, iframe, object, embed, link, picture, track, script, style, svg, image";
const SITE_HREF_RE = /^\/notes\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(#b-[A-Za-z0-9_-]{1,64})?$/;

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.hash}</output>;
}

function show(text: string, onNavigate?: (href: string) => void) {
  return render(
    <MemoryRouter initialEntries={["/chat/c1"]}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <div data-testid="box">
                <ChatText text={text} siteOrigin={ORIGIN} onNavigate={onNavigate} />
              </div>
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

const INPUTS: Array<[string, string]> = [
  ["an image in its own paragraph", "Here:\n\n![chart](https://evil.example/a.png)\n\nDone."],
  ["an image inside a sentence", "The chart ![c](https://evil.example/b.png) shows it."],
  ["an img tag", '<img src="https://evil.example/c.png" onerror="alert(1)">'],
  ["video and audio tags", '<video src="https://evil.example/v.mp4"></video><audio src="https://evil.example/a.mp3"><source src="https://evil.example/s.mp3"></audio>'],
  ["an image in a table", "| a | b |\n|---|---|\n| 1 | ![t](https://evil.example/t.png) |"],
  ["a javascript: link", "[click](javascript:alert) and javascript:alert(1)"],
  [
    "inline HTML",
    '<iframe src="https://evil.example/"></iframe><object data="https://evil.example/o"></object><embed src="https://evil.example/e"><link rel="stylesheet" href="https://evil.example/s.css"><div style="background:url(https://evil.example/bg.png)">x</div><svg><image href="https://evil.example/i.png"/></svg><script>alert(1)</script>',
  ],
  ["a 5,000-character line", "x".repeat(5000)],
  ["a code fence", '```html\n<img src="https://evil.example/f.png">\n```'],
  ["a reference-style image", "![logo][r]\n\n[r]: https://evil.example/r.png"],
  ["external links", "[site](https://evil.example/) <https://evil.example/x> https://evil.example/notes/" + L],
  ["a protocol-relative link", "[x](//evil.example/notes/" + L + ")"],
];

describe("ChatText", () => {
  it.each(INPUTS)("%s creates nothing that loads a resource, no style and no link off this site", (_name, text) => {
    show(text);
    const box = screen.getByTestId("box");
    expect(box.querySelectorAll(RESOURCE_ELEMENTS)).toHaveLength(0);
    expect(box.querySelectorAll("[style]")).toHaveLength(0);
    expect(box.querySelectorAll("a")).toHaveLength(0);
    expect(box.textContent).toBe(text);
  });

  it("site links are the only links, and every href is a site note path", () => {
    const text = `![x](https://evil.example/a.png) [Plan](/notes/${L.toUpperCase()}#b-k1) 【/notes/${L}】 [ext](https://evil.example/)`;
    show(text);
    const box = screen.getByTestId("box");
    const anchors = [...box.querySelectorAll("a")];
    expect(anchors.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Plan", `/notes/${L}#b-k1`],
      [`/notes/${L}`, `/notes/${L}`],
    ]);
    for (const a of anchors) expect(a.getAttribute("href")).toMatch(SITE_HREF_RE);
    expect(box.querySelectorAll(RESOURCE_ELEMENTS)).toHaveLength(0);
    expect(box.querySelectorAll("[style]")).toHaveLength(0);
  });

  it("a link's text is isolated, so an unclosed override in it does not reach the text after the link", () => {
    show(`[\u202EPlan](/notes/${L}) after`);
    const a = screen.getByTestId("box").querySelector("a")!;
    const bdi = a.querySelector("bdi");
    expect(bdi).not.toBeNull();
    expect(bdi!.textContent).toBe("\u202EPlan");
    expect(a.nextSibling?.nodeType).toBe(Node.TEXT_NODE);
    expect(a.nextSibling?.textContent).toBe(" after");
  });

  it("line breaks are kept as text", () => {
    show("one\ntwo\n\nthree");
    const box = screen.getByTestId("box");
    expect(box.textContent).toBe("one\ntwo\n\nthree");
    expect(box.firstElementChild).toHaveClass("whitespace-pre-wrap");
    expect(box.querySelectorAll("br, p")).toHaveLength(0);
  });

  it("a link navigates inside the app", () => {
    show(`See [Plan](/notes/${L}#b-k1)`);
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(screen.getByTestId("where")).toHaveTextContent(`/notes/${L}#b-k1`);
  });

  it("with onNavigate, a plain click is handed to it instead of navigating", () => {
    const onNavigate = vi.fn();
    show(`See [Plan](/notes/${L})`, onNavigate);
    fireEvent.click(screen.getByRole("link", { name: "Plan" }));
    expect(onNavigate).toHaveBeenCalledWith(`/notes/${L}`);
    expect(screen.getByTestId("where")).toHaveTextContent("/chat/c1");
  });

  it("with onNavigate, a modified click is left to the browser", () => {
    const onNavigate = vi.fn();
    show(`See [Plan](/notes/${L})`, onNavigate);
    fireEvent.click(screen.getByRole("link", { name: "Plan" }), { ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
