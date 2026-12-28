import { describe, expect, it } from "vitest";
import { filePreviewKind, isPlainClick, isSiteUploadUrl, isSpaceItemLinkFor, isUploadLinkFor, previewNameOf, uploadedFileId, withPdfPage } from "./file-preview-target";

const BASE = "https://notes.example/notes/n1";

describe("filePreviewKind", () => {
  it.each(["a.txt", "a.csv", "a.tsv", "a.md", "a.markdown", "a.log", "a.json", "UPPER.CSV", " spaced.md "])("%s is text", (name) => {
    expect(filePreviewKind(name)).toBe("text");
  });

  it.each(["spec.pdf", "SPEC.PDF"])("%s is a PDF", (name) => {
    expect(filePreviewKind(name)).toBe("pdf");
  });

  it.each(["report.docx", "sheet.xlsx", "slides.pptx", "notes.odt", "build.ps1", "config.yaml", "script.js", "pdf", "txt", "", "/api/uploads/u1"])(
    "%s has no preview",
    (name) => {
      expect(filePreviewKind(name)).toBeNull();
    },
  );
});

describe("isSiteUploadUrl", () => {
  it.each([
    "/api/uploads/u1",
    "https://notes.example/api/uploads/u1",
    "/api/public/notes/TOKEN/uploads/u1",
    "/api/public/notes/alice/my-note/uploads/u1",
    "/api/trash/n1/uploads/u1",
    "/api/space-items/i1/file",
    "/api/space-items/i1/file?note=n1",
    "https://notes.example/api/space-items/i1/file?note=n1",
  ])("%s is one of this site's upload URLs", (href) => {
    expect(isSiteUploadUrl(href, BASE)).toBe(true);
  });

  it.each([
    "https://other.example/api/uploads/u1",
    "//other.example/api/uploads/u1",
    "https://files.example/report.pdf",
    "/api/uploads/u1/finished",
    "/api/uploads/",
    "/api/public/notes/TOKEN",
    "/api/public/notes/a/b/c/uploads/u1",
    "/api/trash/n1/u1",
    "/api/trash/a/b/uploads/u1",
    "/api/trash/uploads/u1",
    "/uploads/u1",
    "https://other.example/api/space-items/i1/file",
    "/api/space-items/i1/referrers",
    "/api/space-items/i1",
    "/api/space-items/i1/file/x",
    "javascript:alert(1)",
    "",
  ])("%s is not", (href) => {
    expect(isSiteUploadUrl(href, BASE)).toBe(false);
  });
});

describe("isPlainClick", () => {
  const click = (init: MouseEventInit) => new MouseEvent("click", init);

  it("a primary click without modifiers is plain; keyboard Enter on a link dispatches the same click", () => {
    expect(isPlainClick(click({ button: 0 }))).toBe(true);
    expect(isPlainClick(click({ button: 0, detail: 0 }))).toBe(true);
  });

  it.each([
    ["Ctrl", { ctrlKey: true }],
    ["Cmd", { metaKey: true }],
    ["Shift", { shiftKey: true }],
    ["Alt", { altKey: true }],
    ["middle button", { button: 1 }],
  ] as const)("%s keeps the browser's default", (_label, init) => {
    expect(isPlainClick(click({ button: 0, ...init }))).toBe(false);
  });
});

describe("previewNameOf", () => {
  it("prefers the name attribute over the link text", () => {
    const a = document.createElement("a");
    a.setAttribute("data-file-preview-name", "plan.pdf");
    a.textContent = "plan.pdf 1.2 MB";
    expect(previewNameOf(a)).toBe("plan.pdf");
  });

  it("falls back to the link text", () => {
    const a = document.createElement("a");
    a.textContent = "plan.pdf";
    expect(previewNameOf(a)).toBe("plan.pdf");
  });
});

describe("isSpaceItemLinkFor", () => {
  const base = "https://kb.example/n/alice/x";
  it("matches the file route of that item with or without the note query, in any case", () => {
    expect(isSpaceItemLinkFor("/api/space-items/ABC/file?note=n1", "abc", base)).toBe(true);
    expect(isSpaceItemLinkFor("/api/space-items/abc/file", "abc", base)).toBe(true);
  });
  it("rejects another item, another route and another origin", () => {
    expect(isSpaceItemLinkFor("/api/space-items/abd/file", "abc", base)).toBe(false);
    expect(isSpaceItemLinkFor("/api/uploads/abc", "abc", base)).toBe(false);
    expect(isSpaceItemLinkFor("https://other.example/api/space-items/abc/file", "abc", base)).toBe(false);
  });
});

describe("isUploadLinkFor", () => {
  it.each(["/api/uploads/u1", "https://notes.example/api/uploads/u1", "/api/uploads/U1", "/API/Uploads/u1", "/api/uploads/u1?download=1"])("%s is the link of upload u1", (href) => {
    expect(isUploadLinkFor(href, "u1", BASE)).toBe(true);
  });

  it("matches an upload id given in another case", () => {
    expect(isUploadLinkFor("/api/uploads/abc-def", "ABC-DEF", BASE)).toBe(true);
  });

  it.each(["https://other.example/api/uploads/u1", "//other.example/api/uploads/u1", "/api/uploads/u1/x", "/api/uploads/u10", "/api/uploads/u2", "/api/public/notes/TOKEN/uploads/u1", "/uploads/u1", "", "http://[bad"])(
    "%s is not",
    (href) => {
      expect(isUploadLinkFor(href, "u1", BASE)).toBe(false);
    },
  );
});

describe("withPdfPage", () => {
  it("adds the page to an address without a fragment", () => {
    expect(withPdfPage("/api/uploads/u1", 3)).toBe("/api/uploads/u1#page=3");
  });

  it("replaces a fragment the address already has", () => {
    expect(withPdfPage("/api/uploads/u1?x=1#zoom=50", 12)).toBe("/api/uploads/u1?x=1#page=12");
  });
});

describe("uploadedFileId", () => {
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  it.each([
    `/api/uploads/${ID}`,
    `/api/uploads/${ID.toUpperCase()}`,
    `/api/uploads/${ID}?x=1#page=3`,
    `https://notes.example/api/uploads/${ID}`,
    `/api/space-items/${ID}/file`,
    `/api/space-items/${ID}/file?note=n1`,
  ])("%s", (href) => {
    expect(uploadedFileId(href, BASE)).toBe(ID);
  });

  it.each([
    "",
    "https://",
    `https://files.example/api/uploads/${ID}`,
    `/api/public/notes/TOKEN/uploads/${ID}`,
    `/api/trash/n1/uploads/${ID}`,
    `/api/space-items/${ID}`,
    `/api/uploads/${ID}/x`,
    "/api/uploads/not-an-id",
    `/api/uploads/${"-".repeat(36)}`,
  ])("%s is none of this site's own files", (href) => {
    expect(uploadedFileId(href, BASE)).toBeNull();
  });
});
