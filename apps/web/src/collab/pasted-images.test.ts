import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_SVG_UPLOAD_BYTES } from "@knotebook/shared";
import { createImagesDroppedNotice, createPastedImages, prepareImagesInHtml, withoutLocalImages } from "./pasted-images";

const BASE = "http://localhost/notes/1";
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const decode = { decodeDataImages: true };

describe("prepareImagesInHtml", () => {
  it("HTML without images is returned as is", () => {
    const html = "<p>plain</p>";
    expect(prepareImagesInHtml(html, BASE, decode)).toEqual({ html, files: [], dropped: 0 });
  });

  it("http(s) and relative images are left alone", () => {
    const html = '<p>a</p><img src="https://img.example.test/a.png"><img src="/api/uploads/u1">';
    expect(prepareImagesInHtml(html, BASE, decode)).toEqual({ html, files: [], dropped: 0 });
  });

  it("file: and blob: images are removed and counted", () => {
    const result = prepareImagesInHtml('<p>a</p><img src="file:///C:/Temp/a.png"><img src=" blob:https://example.test/1"><p>b</p>', BASE, decode);
    expect(result.html).toBe("<p>a</p><p>b</p>");
    expect(result.dropped).toBe(2);
    expect(result.files).toEqual([]);
  });

  it("a data: image becomes a file named after its type, and its <img> is left with an empty src", async () => {
    const result = prepareImagesInHtml(`<p>a</p><img src="${PNG}" srcset="${PNG} 2x" alt="x"><img src="data:image/svg+xml,%3Csvg%2F%3E">`, BASE, decode);
    expect(result.html).toBe('<p>a</p><img src="" alt="x"><img src="">');
    expect(result.dropped).toBe(0);
    expect(result.files.map((f) => [f.name, f.type])).toEqual([
      ["pasted-image-1.png", "image/png"],
      ["pasted-image-2.svg", "image/svg+xml"],
    ]);
    expect(Array.from(new Uint8Array(await result.files[0]!.arrayBuffer()))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(await result.files[1]!.text()).toBe("<svg/>");
  });

  it("an <image> tag, which parses as <img>, is handled like one", () => {
    const result = prepareImagesInHtml(`<p>x</p><image src="${PNG}"><image src="file:///C:/Temp/a.png">`, BASE, decode);
    expect(result.html).toBe('<p>x</p><img src="">');
    expect(result.files).toHaveLength(1);
    expect(result.dropped).toBe(1);
  });

  it("a percent-encoded data: image keeps its bytes, including ones that aren't UTF-8", async () => {
    const result = prepareImagesInHtml('<img src="data:image/png,%89PNG%0D%0A%1A%0A">', BASE, decode);
    expect(result.files).toHaveLength(1);
    expect(Array.from(new Uint8Array(await result.files[0]!.arrayBuffer()))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  });

  it("a percent-encoded data: image with a broken escape is removed and counted", () => {
    const result = prepareImagesInHtml('<p>a</p><img src="data:image/png,%8">', BASE, decode);
    expect(result).toEqual({ html: "<p>a</p>", files: [], dropped: 1 });
  });

  it("data: images that can't become an upload are removed and counted: empty, malformed, inside a table cell", () => {
    const result = prepareImagesInHtml(
      `<img src="data:image/png;base64,"><img src="data:image/png;base64,***"><img src="data:image/png;base64"><table><tr><td><img src="${PNG}"></td></tr></table>`,
      BASE,
      decode,
    );
    expect(result.files).toEqual([]);
    expect(result.dropped).toBe(4);
    expect(result.html).not.toContain("<img");
  });

  it("a data: SVG over the fixed SVG limit stays, so its block can name the limit", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><!--${"a".repeat(MAX_SVG_UPLOAD_BYTES)}--></svg>`;
    const result = prepareImagesInHtml(`<img src="data:image/svg+xml;base64,${btoa(svg)}">`, BASE, decode);
    expect(result.files.map((file) => file.name)).toEqual(["pasted-image-1.svg"]);
    expect(result.dropped).toBe(0);
  });

  it("a data: tracking pixel is removed without counting", () => {
    const result = prepareImagesInHtml(`<p>a</p><img src="${PNG}" width="1" height="1">`, BASE, decode);
    expect(result).toEqual({ html: "<p>a</p>", files: [], dropped: 0 });
  });

  it("with data: images to place, an image that was already empty is removed so the uploads keep their order", () => {
    const result = prepareImagesInHtml(`<img src=""><img src="${PNG}">`, BASE, decode);
    expect(result.html).toBe('<img src="">');
    expect(result.files).toHaveLength(1);
  });

  it("without decodeDataImages, data: images are left for the caller to block", () => {
    const html = `<img src="${PNG}">`;
    expect(prepareImagesInHtml(html, BASE, { decodeDataImages: false })).toEqual({ html, files: [], dropped: 0 });
  });
});

describe("when the HTML can't be parsed", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const parseFails = () =>
    vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(() => {
      throw new Error("parse failed");
    });

  it("the paste leaves out every image, counted", () => {
    parseFails();
    const images = createPastedImages({ document: [] }, BASE);
    const html = images.prepare(`<p>a</p><img alt="x>y" src="${PNG}"><img src='file:///a.png'><IMAGE src="${PNG}">`);
    expect(html).toBe("<p>a</p>");
    expect(images.finish()).toBe(3);
  });

  it("withoutLocalImages leaves out every image and reports", () => {
    parseFails();
    const onDropped = vi.fn();
    expect(withoutLocalImages('<p>a</p><img src="blob:https://example.test/1">', BASE, onDropped)).toBe("<p>a</p>");
    expect(onDropped).toHaveBeenCalledTimes(1);
  });
});

describe("withoutLocalImages", () => {
  it("removes local images and reports once", () => {
    const onDropped = vi.fn();
    expect(withoutLocalImages('<p>a</p><img src="file:///a.png"><img src="file:///b.png">', BASE, onDropped)).toBe("<p>a</p>");
    expect(onDropped).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when nothing is removed", () => {
    const onDropped = vi.fn();
    expect(withoutLocalImages("<p>a</p>", BASE, onDropped)).toBe("<p>a</p>");
    expect(onDropped).not.toHaveBeenCalled();
  });
});

describe("createPastedImages", () => {
  interface Block {
    id: string;
    type: string;
    props: Record<string, unknown>;
    children?: Block[];
  }
  const image = (id: string, url = ""): Block => ({ id, type: "image", props: { url } });

  function fakeEditor(initial: Block[]) {
    const editor = {
      document: initial,
      uploadFile: vi.fn(() => Promise.resolve({ props: { name: "x" } })),
      removeBlocks: vi.fn(),
    };
    return editor;
  }

  it("uploads each decoded file into the new empty image blocks, in document order, nested ones included", () => {
    const editor = fakeEditor([image("old")]);
    const images = createPastedImages(editor, BASE);
    images.prepare(`<img src="${PNG}"><img src="${PNG}">`);
    editor.document = [image("old"), { id: "p", type: "paragraph", props: {}, children: [image("new1")] }, image("new2"), image("linked", "https://x.test/a.png")];

    expect(images.finish()).toBe(0);
    expect(editor.uploadFile.mock.calls.map((call) => [(call as unknown[])[0] instanceof File, (call as unknown[])[1]])).toEqual([
      [true, "new1"],
      [true, "new2"],
    ]);
  });

  it("when the new blocks don't match the files (a table cell dropped them), nothing is uploaded, those blocks are removed and every file counts as dropped", () => {
    const editor = fakeEditor([]);
    const images = createPastedImages(editor, BASE);
    images.prepare(`<img src="${PNG}"><img src="${PNG}">`);
    editor.document = [image("only")];

    expect(images.finish()).toBe(2);
    expect(editor.uploadFile).not.toHaveBeenCalled();
    expect(editor.removeBlocks).toHaveBeenCalledWith(["only"]);
  });

  it("counts local images dropped while preparing", () => {
    const editor = fakeEditor([]);
    const images = createPastedImages(editor, BASE);
    expect(images.prepare('<p>a</p><img src="file:///a.png">')).toBe("<p>a</p>");
    expect(images.finish()).toBe(1);
  });
});

describe("createImagesDroppedNotice", () => {
  const tick = () => Promise.resolve();

  it("shows once per transfer, after the task that counted the images", async () => {
    const show = vi.fn();
    const notice = createImagesDroppedNotice(show);
    notice.dropped();
    notice.dropped();
    expect(show).not.toHaveBeenCalled();
    await tick();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when the size guard rejected the same transfer, and that doesn't carry over to the next", async () => {
    const show = vi.fn();
    const notice = createImagesDroppedNotice(show);
    notice.dropped();
    notice.rejected();
    await tick();
    expect(show).not.toHaveBeenCalled();

    notice.rejected();
    await tick();
    notice.dropped();
    await tick();
    expect(show).toHaveBeenCalledTimes(1);
  });
});
