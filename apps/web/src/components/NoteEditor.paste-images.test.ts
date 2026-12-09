import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import type { EditorRef } from "@/components/wikilink/menu";
import { installFetchBackedXhr } from "@/test/fake-xhr";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ toast: toastMock }));

// The upload queue writes the URL through the note's connection; here that is the editor's own Y.Doc, already writable.
const connection = vi.hoisted(() => ({ doc: null as unknown }));
vi.mock("@/collab/note-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/collab/note-connection")>()),
  acquireNoteConnection: () => ({
    doc: connection.doc,
    provider: {},
    getState: () => ({ phase: "connected", role: "editor" }),
    isSynced: () => true,
    subscribe: () => () => {},
    whenWritable: () => Promise.resolve("ok"),
    hasEditor: () => true,
    release: () => {},
  }),
}));

const { buildNoteEditorOptions } = await import("./NoteEditor");
const { bindUploadNote } = await import("@/collab/upload-block-status");
const { resetUploadRunnerForTest } = await import("@/uploads/upload-runner");
const { resetUploadQueueForTest } = await import("@/uploads/upload-queue-store");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test editor; repo convention BlockNoteEditor<any,any,any>
type AnyEditor = BlockNoteEditor<any, any, any>;
interface BlockLike {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children?: BlockLike[];
}

const PNG_BASE64 = "iVBORw0KGgo=";
const COPY_IMAGE_HTML = '<meta charset="utf-8"><img src="https://img.example.test/a.png" alt="A photo">';
const WORD_HTML =
  '<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style><!-- p.MsoNormal {margin:0cm;} --></style></head><body><!--StartFragment-->' +
  '<p class=MsoNormal>Paragraph one from Word.<o:p></o:p></p>' +
  '<p class=MsoNormal><img width=133 height=67 src="file:///C:/Temp/msohtmlclip1/01/clip_image002.png"></p>' +
  "<p class=MsoNormal>Paragraph two.<o:p></o:p></p><!--EndFragment--></body></html>";

describe("pasting and dropping images with text (#632, #635)", () => {
  let doc: Y.Doc;
  let editor: AnyEditor;
  let container: HTMLElement;
  let uploads: string[];
  let overSizeLimit: boolean;

  beforeEach(() => {
    installFetchBackedXhr();
    toastMock.mockClear();
    overSizeLimit = false;
    doc = new Y.Doc();
    connection.doc = doc;
    const editorRef: EditorRef = { current: null };
    editor = BlockNoteEditor.create(
      buildNoteEditorOptions({
        doc,
        provider: { awareness: null } as never,
        user: { id: "user-1", name: "Ann" },
        language: "en",
        translate: (key: string) => `t:${key}`,
        editorRef,
        noteId: "note-1",
        siteLinks: { current: null },
        sizeGuard: () => overSizeLimit,
      }),
    );
    editorRef.current = editor;
    bindUploadNote(editor, "note-1");
    container = document.createElement("div");
    document.body.appendChild(container);
    editor.mount(container);
    // A non-empty block under the cursor makes a file insert a new block after it instead of replacing the only one.
    editor.insertInlineContent(["hello"]);
    uploads = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.endsWith("/uploads")) {
          uploads.push(url);
          const n = uploads.length;
          return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({ id: `u${n}`, url: `/api/uploads/u${n}`, mime: "image/png", kind: "image" }) } as unknown as Response);
        }
        return Promise.reject(new TypeError(`unexpected fetch ${url}`));
      }),
    );
  });

  afterEach(() => {
    resetUploadRunnerForTest();
    resetUploadQueueForTest();
    editor.unmount();
    container.remove();
    doc.destroy();
    vi.unstubAllGlobals();
  });

  function transferOf(data: Record<string, string>, files: File[] = []) {
    const types = [...Object.keys(data), ...(files.length > 0 ? ["Files"] : [])];
    return {
      types,
      files,
      items: [...Object.keys(data).map((type) => ({ kind: "string", type, getAsFile: () => null })), ...files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f }))],
      getData: (type: string) => data[type] ?? "",
    };
  }

  // Configurable, like the prototype getter on a real ClipboardEvent / DragEvent.
  function paste(data: Record<string, string>, files: File[] = []): Event {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transferOf(data, files), configurable: true });
    editor._tiptapEditor.view.dom.dispatchEvent(event);
    return event;
  }

  function drop(data: Record<string, string>, files: File[] = []): Event {
    const view = editor._tiptapEditor.view as unknown as { posAtCoords: unknown; dom: HTMLElement };
    // jsdom has no layout: give the drop position directly (inside the first block).
    view.posAtCoords = () => ({ pos: 3, inside: -1 });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transferOf(data, files), configurable: true });
    Object.defineProperty(event, "clientX", { value: 1 });
    Object.defineProperty(event, "clientY", { value: 1 });
    view.dom.dispatchEvent(event);
    return event;
  }

  const png = (name = "a.png") => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

  function allBlocks(): BlockLike[] {
    const out: BlockLike[] = [];
    const walk = (blocks: BlockLike[]) => {
      for (const block of blocks) {
        out.push(block);
        if (block.children) walk(block.children);
      }
    };
    walk(editor.document as unknown as BlockLike[]);
    return out;
  }
  const images = () => allBlocks().filter((b) => b.type === "image");
  const textOf = (block: BlockLike) =>
    Array.isArray(block.content) ? (block.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("") : "";
  // Pasted text joins the "hello" paragraph the cursor is in, so callers look for it inside the whole text.
  const allText = () => allBlocks().map(textOf).join("\n");
  // The images toast waits for the end of the task (`createImagesDroppedNotice`).
  const toasts = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    return toastMock.mock.calls.map((call) => (call[0] as { title: string }).title);
  };

  describe("image files with a text format (#632)", () => {
    it("a browser's Copy image (image-only text/html + the file) inserts an image block and uploads the file", async () => {
      paste({ "text/html": COPY_IMAGE_HTML }, [png()]);

      expect(images()).toHaveLength(1);
      await vi.waitFor(() => expect(images()[0]!.props.url).toBe("/api/uploads/u1"));
      expect(images()[0]!.props.name).toBe("a.png");
      expect(uploads).toHaveLength(1);
      expect(await toasts()).toEqual([]);
    });

    it("a file manager's copy (the file + its name as text/plain) uploads the file, the name isn't pasted", async () => {
      paste({ "text/plain": "a.png" }, [png()]);

      await vi.waitFor(() => expect(images()[0]?.props.url).toBe("/api/uploads/u1"));
      expect(allText()).toBe("hello\n");
      expect(await toasts()).toEqual([]);
    });

    it("several image files with text/plain: one image block and one upload each", async () => {
      paste({ "text/plain": "a.png b.png" }, [png("a.png"), png("b.png")]);

      await vi.waitFor(() => expect(images().map((b) => b.props.url).sort()).toEqual(["/api/uploads/u1", "/api/uploads/u2"]));
      expect(images().map((b) => b.props.name).sort()).toEqual(["a.png", "b.png"]);
    });

    it("text/html with text beyond its images: the HTML is pasted, the file ignored", async () => {
      paste({ "text/plain": "Caption\n\nA photo", "text/html": '<p>Caption</p><img src="https://img.example.test/a.png" alt="A photo">' }, [png("render.png")]);

      expect(allText()).toContain("Caption");
      expect(images().map((b) => b.props.url)).toEqual(["https://img.example.test/a.png"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(uploads).toEqual([]);
      expect(await toasts()).toEqual([]);
    });

    it("Word (text + a picture of the selection as a file): the text is pasted, the local image dropped with one toast, nothing uploaded", async () => {
      paste({ "text/plain": "Paragraph one from Word.\r\n\r\nParagraph two.\r\n", "text/html": WORD_HTML }, [png("image.png")]);

      expect(allText()).toContain("Paragraph one from Word.");
      expect(allText()).toContain("Paragraph two.");
      expect(images()).toEqual([]);
      expect(JSON.stringify(editor.document)).not.toContain("file:");
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(uploads).toEqual([]);
    });

    it("dropping an image off a web page (text/uri-list, text/html + the file) uploads the file instead of linking the address", async () => {
      drop({ "text/uri-list": "https://img.example.test/a.png", "text/html": COPY_IMAGE_HTML }, [png()]);

      expect(images()).toHaveLength(1);
      await vi.waitFor(() => expect(images()[0]!.props.url).toBe("/api/uploads/u1"));
      expect(await toasts()).toEqual([]);
    });

    it("in a code block it does what pasting the file alone does: an image block after the code, the file name isn't typed into the code", async () => {
      const inCodeBlock = () => {
        editor.replaceBlocks(editor.document, [{ type: "codeBlock", content: "x = 1" } as never]);
        editor.setTextCursorPosition(editor.document[0]!, "end");
      };
      inCodeBlock();
      paste({}, [png("alone.png")]);
      const alone = editor.document.map((b) => [b.type, textOf(b as unknown as BlockLike)]);
      // Lets the first insertion finish before its block is replaced.
      await vi.waitFor(() => expect(uploads).toHaveLength(1));

      inCodeBlock();
      paste({ "text/plain": "with-name.png" }, [png("with-name.png")]);
      await vi.waitFor(() => expect(uploads).toHaveLength(2));
      const withName = editor.document.map((b) => [b.type, textOf(b as unknown as BlockLike)]);

      expect(alone).toEqual([
        ["codeBlock", "x = 1"],
        ["image", ""],
      ]);
      expect(withName).toEqual(alone);
    });
  });

  describe("text with images, no files (#635)", () => {
    it("prose with snake_case and backticks keeps its images (the HTML is pasted, not the plain text)", async () => {
      paste({
        "text/plain": "Set user_id and the `file_name` field.\r\n\r\na.png\r\nThen check the_result_value.",
        "text/html": '<p>Set user_id and the <code>file_name</code> field.</p><img src="https://img.example.test/a.png" alt="a.png"><p>Then check the_result_value.</p>',
      });

      expect(images().map((b) => b.props.url)).toEqual(["https://img.example.test/a.png"]);
      expect(allText()).not.toContain("a.png");
      expect(await toasts()).toEqual([]);
    });

    it("plain text with markdown structure the HTML doesn't carry still pastes as markdown", () => {
      paste({ "text/plain": "# Title\r\n\r\n- first\r\n- second", "text/html": '<p># Title</p><p>- first<br>- second</p><img src="https://img.example.test/a.png">' });

      expect(allBlocks().filter((b) => b.type === "bulletListItem").map(textOf)).toEqual(["first", "second"]);
    });

    it("a tracking pixel doesn't count as an image to keep", () => {
      paste({
        "text/plain": "Set user_id and the file_name field.",
        "text/html": '<p>Set user_id and the file_name field.</p><img src="https://t.example.test/p.gif" width="1" height="1">',
      });

      expect(images()).toEqual([]);
    });

    it.each([
      ["file:", "file:///C:/Temp/a.png"],
      ["blob:", "blob:https://chat.example.test/0b6c1f3e-4d5a-4c8e-9f00-123456789abc"],
    ])("%s images are removed before parsing, with one toast; the text is kept", async (_scheme, src) => {
      paste({ "text/plain": "Before.\n\nAfter.", "text/html": `<p>Before.</p><img src="${src}"><img src="${src}#2"><p>After.</p>` });

      expect(allText()).toContain("Before.");
      expect(allText()).toContain("After.");
      expect(images()).toEqual([]);
      expect(JSON.stringify(editor.document)).not.toContain(src.slice(0, 5));
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
    });

    it("a data: image is uploaded into the image block the paste creates, between the text around it", async () => {
      paste({ "text/plain": "Before data image.\r\n\r\nAfter data image.", "text/html": `<p>Before data image.</p><img src="data:image/png;base64,${PNG_BASE64}"><p>After data image.</p>` });

      expect(images()).toHaveLength(1);
      const id = images()[0]!.id;
      await vi.waitFor(() => expect(editor.getBlock(id)!.props).toMatchObject({ url: "/api/uploads/u1" }));
      expect(uploads).toEqual(["/api/notes/note-1/uploads"]);
      const order = allBlocks().map((b) => (b.type === "image" ? "[image]" : textOf(b)));
      expect(order.indexOf("[image]")).toBeGreaterThan(order.findIndex((t) => t.includes("Before data image.")));
      expect(order.indexOf("[image]")).toBeLessThan(order.indexOf("After data image."));
      expect(JSON.stringify(editor.document)).not.toContain("data:");
      expect(await toasts()).toEqual([]);
    });

    it("two data: images go to their own blocks in order; an empty image already in the note is left alone", async () => {
      editor.insertBlocks([{ type: "image" } as never], editor.document[0]!, "before");
      const existing = editor.document[0]!.id;
      paste({ "text/html": `<p>One</p><img src="data:image/png;base64,${PNG_BASE64}"><p>Two</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">` });

      const pasted = images().filter((b) => b.id !== existing);
      expect(pasted).toHaveLength(2);
      await vi.waitFor(() => expect(pasted.map((b) => editor.getBlock(b.id)!.props.url)).toEqual(["/api/uploads/u1", "/api/uploads/u2"]));
      expect(editor.getBlock(existing)!.props.url).toBe("");
    });

    it("an <image> tag, which parses as <img>: a data: one is uploaded, a file: one left out with the toast", async () => {
      paste({ "text/plain": "x", "text/html": `<p>x</p><image src="data:image/png;base64,${PNG_BASE64}"><image src="file:///C:/Temp/a.png">` });

      expect(images()).toHaveLength(1);
      const id = images()[0]!.id;
      await vi.waitFor(() => expect(editor.getBlock(id)!.props).toMatchObject({ url: "/api/uploads/u1" }));
      const saved = JSON.stringify(editor.document);
      expect(saved).not.toContain("data:");
      expect(saved).not.toContain("file:");
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
    });

    it("a data: image the upload rules refuse (empty) is dropped with the toast; the rest of the paste goes in", async () => {
      paste({ "text/plain": "Kept.", "text/html": '<p>Kept.</p><img src="data:image/png;base64,">' });

      expect(allText()).toContain("Kept.");
      expect(images()).toEqual([]);
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
    });

    it("a data: URL in text/plain is still blocked", async () => {
      const before = JSON.stringify(editor.document);
      paste({ "text/plain": `data:image/png;base64,${PNG_BASE64}` });

      expect(JSON.stringify(editor.document)).toBe(before);
      expect(await toasts()).toEqual(["t:note.transferDataUrl"]);
    });

    it("a data: image in dropped HTML is still blocked", async () => {
      const before = JSON.stringify(editor.document);
      drop({ "text/html": `<p>x</p><img src="data:image/png;base64,${PNG_BASE64}">` });

      expect(JSON.stringify(editor.document)).toBe(before);
      expect(await toasts()).toEqual(["t:note.transferDataUrl"]);
    });

    it("Word prose with snake_case and only file: images: the HTML path is taken, so the images are left out with the toast", async () => {
      paste({
        "text/plain": "Set user_id and the file_name field.\r\n",
        "text/html": '<p class=MsoNormal>Set user_id and the file_name field.</p><p class=MsoNormal><img width=133 height=67 src="file:///C:/Temp/msohtmlclip1/01/clip_image002.png"></p>',
      });

      expect(allText()).toContain("Set user_id and the file_name field.");
      expect(images()).toEqual([]);
      expect(JSON.stringify(editor.document)).not.toContain("file:");
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
    });

    it("a paste the note size limit rejects doesn't also say images were left out", async () => {
      overSizeLimit = true;
      const before = JSON.stringify(editor.document);
      paste({ "text/plain": "Before.\n\nAfter.", "text/html": '<p>Before.</p><img src="file:///C:/Temp/a.png"><img src="data:image/png;base64,">' });

      expect(JSON.stringify(editor.document)).toBe(before);
      expect(await toasts()).toEqual([]);
      expect(uploads).toEqual([]);
    });

    it("a file: image in dropped HTML is removed too, with the toast", async () => {
      drop({ "text/plain": "Dropped text", "text/html": '<p>Dropped text</p><img src="file:///C:/Temp/a.png">' });

      expect(allText()).toContain("Dropped text");
      expect(images()).toEqual([]);
      expect(JSON.stringify(editor.document)).not.toContain("file:");
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
    });
  });

  describe("into a table cell", () => {
    function caretInFirstCell() {
      editor.replaceBlocks(editor.document, [{ type: "table", content: { type: "tableContent", rows: [{ cells: ["cell", ""] }] } } as never]);
      let target = -1;
      editor.transact((tr) => {
        tr.doc.descendants((node, pos) => {
          if (target === -1 && node.type.name === "tableParagraph") target = pos + 1 + node.content.size;
        });
      });
      editor._tiptapEditor.commands.setTextSelection(target);
    }

    it.each([
      ["data:", `data:image/png;base64,${PNG_BASE64}`],
      ["file:", "file:///C:/Temp/a.png"],
    ])("mixed text with a %s image: the text goes in, no image and no local data is saved, one toast", async (_scheme, src) => {
      caretInFirstCell();
      expect(() => paste({ "text/plain": "Intro.\n\nAfter.", "text/html": `<p>Intro.</p><img src="${src}"><p>After.</p>` })).not.toThrow();

      const saved = JSON.stringify(editor.document);
      expect(saved).toContain("Intro.");
      expect(saved).not.toContain(src.slice(0, 5));
      expect(images()).toEqual([]);
      expect(await toasts()).toEqual(["t:note.transferImagesDropped"]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(uploads).toEqual([]);
    });
  });
});
