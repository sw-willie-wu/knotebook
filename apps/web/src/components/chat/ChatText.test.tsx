import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { HOSTILE_INPUTS } from "./chat-hostile-inputs";
import { ChatText } from "./ChatText";

const ORIGIN = "https://kb.example";
const L = "1e2d3c4b-5a69-4788-9776-655443322110";
const RESOURCE_ELEMENTS = "img, video, audio, source, iframe, object, embed, link, picture, track, script, style, svg, image";
const SITE_HREF_RE = /^\/notes\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(#b-[A-Za-z0-9_-]{1,64})?$/;

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.hash}</output>;
}

function show(text: string, onNavigate?: (href: string) => void, noteTitles?: ReadonlyMap<string, string>) {
  return render(
    <MemoryRouter initialEntries={["/chat/c1"]}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <div data-testid="box">
                <ChatText text={text} siteOrigin={ORIGIN} onNavigate={onNavigate} noteTitles={noteTitles} />
              </div>
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ChatText", () => {
  it.each(HOSTILE_INPUTS)("%s creates nothing that loads a resource, no style and no link off this site", (_name, text) => {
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

  it("a path shown as a link shows its note's title when there is one, with the same href", () => {
    const path = `/notes/${L}#b-cc77`;
    show(`Tuesdays【Deliveries】(${path}) and Fridays【${path}】, see /notes/${L.toUpperCase()}#b-cc77`, undefined, new Map([[L, "Orchard agreement"]]));
    const box = screen.getByTestId("box");
    expect(box.textContent).toBe("Tuesdays【Deliveries】(Orchard agreement) and Fridays【Orchard agreement】, see Orchard agreement");
    const anchors = screen.getAllByRole("link", { name: "Orchard agreement" });
    expect(anchors).toHaveLength(3);
    for (const a of anchors) expect(a).toHaveAttribute("href", `/notes/${L}#b-cc77`);
  });

  it("a path whose note has no title given still shows the path", () => {
    const other = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    show(`See 【/notes/${other}#b-k1】`, undefined, new Map([[L, "Orchard agreement"]]));
    expect(screen.getByRole("link", { name: `/notes/${other}#b-k1` })).toHaveAttribute("href", `/notes/${other}#b-k1`);
  });

  it("a Markdown link keeps the model's label even when its note has a title", () => {
    show(`See [Deliveries](/notes/${L}#b-cc77)`, undefined, new Map([[L, "Orchard agreement"]]));
    expect(screen.getByRole("link", { name: "Deliveries" })).toHaveAttribute("href", `/notes/${L}#b-cc77`);
    expect(screen.queryByText("Orchard agreement")).not.toBeInTheDocument();
  });

  it("a title changes only the text shown, not the href or where a click goes", () => {
    const onNavigate = vi.fn();
    const text = `See /notes/${L}#b-k1`;
    const { rerender } = show(text, onNavigate);
    const before = screen.getByTestId("box").querySelector("a")!.getAttribute("href");
    const titled = (title: string) => (
      <MemoryRouter initialEntries={["/chat/c1"]}>
        <div data-testid="box">
          <ChatText text={text} siteOrigin={ORIGIN} onNavigate={onNavigate} noteTitles={new Map([[L, title]])} />
        </div>
      </MemoryRouter>
    );
    rerender(titled("/notes/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"));
    const a = screen.getByTestId("box").querySelector("a")!;
    expect(a.getAttribute("href")).toBe(before);
    expect(before).toBe(`/notes/${L}#b-k1`);
    fireEvent.click(a);
    expect(onNavigate).toHaveBeenCalledWith(`/notes/${L}#b-k1`);
    rerender(titled("Renamed"));
    expect(screen.getByRole("link", { name: "Renamed" })).toHaveAttribute("href", `/notes/${L}#b-k1`);
  });

  it.each([
    ["HTML", '<img src="https://evil.example/t.png" onerror="alert(1)"><a href="https://evil.example/">x</a>'],
    ["5,000 characters", "T".repeat(5000)],
    ["bidi controls", "\u202Eevil\u2066"],
    ["line breaks", "first line\nsecond line\r\nthird"],
    ["a site path", `/notes/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`],
  ])("a title with %s is shown as text in the link, isolated, and nothing else is made of it", (_name, title) => {
    show(`Before /notes/${L} after`, undefined, new Map([[L, title]]));
    const box = screen.getByTestId("box");
    const anchors = [...box.querySelectorAll("a")];
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.getAttribute("href")).toBe(`/notes/${L}`);
    const bdi = anchors[0]!.firstElementChild!;
    expect(bdi.tagName).toBe("BDI");
    expect(bdi.childNodes).toHaveLength(1);
    expect(bdi.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(bdi.textContent).toBe(title);
    expect(bdi).toHaveClass("whitespace-normal");
    expect(anchors[0]!.nextSibling?.textContent).toBe(" after");
    expect(box.querySelectorAll(RESOURCE_ELEMENTS)).toHaveLength(0);
    expect(box.querySelectorAll("[style]")).toHaveLength(0);
    expect(box.textContent).toBe(`Before ${title} after`);
    for (const attr of Array.from(anchors[0]!.attributes)) expect(attr.value).not.toContain(title);
  });

  it("with onNavigate, a modified click is left to the browser", () => {
    const onNavigate = vi.fn();
    show(`See [Plan](/notes/${L})`, onNavigate);
    fireEvent.click(screen.getByRole("link", { name: "Plan" }), { ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
