import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiFail } from "@/api/client";
import { downloadNoteExport, parseContentDispositionFilename } from "./note-export";

describe("parseContentDispositionFilename", () => {
  it("prefers UTF-8 filename* over ASCII fallback", () => {
    expect(parseContentDispositionFilename(`attachment; filename="____.md"; filename*=UTF-8''${encodeURIComponent("會議紀錄.md")}`)).toBe("會議紀錄.md");
  });

  it("falls back to quoted filename when filename* is absent", () => {
    expect(parseContentDispositionFilename('attachment; filename="report.zip"')).toBe("report.zip");
  });

  it("returns null for missing or empty header", () => {
    expect(parseContentDispositionFilename(null)).toBeNull();
    expect(parseContentDispositionFilename("")).toBeNull();
  });
});

describe("downloadNoteExport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("downloads blob using filename from Content-Disposition", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("# Hi\n", {
          status: 200,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": `attachment; filename="hi.md"; filename*=UTF-8''${encodeURIComponent("你好.md")}`,
          },
        }),
      ),
    );
    const createUrl = vi.fn().mockReturnValue("blob:test-export");
    const revokeUrl = vi.fn();
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createUrl;
    URL.revokeObjectURL = revokeUrl;
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    let downloadedName = "";
    const origAppend = document.body.append.bind(document.body);
    vi.spyOn(document.body, "append").mockImplementation((...nodes) => {
      for (const n of nodes) if (n instanceof HTMLAnchorElement) downloadedName = n.download;
      return origAppend(...nodes);
    });

    try {
      await downloadNoteExport("note-1", "Fallback", "markdown");
      expect(fetch).toHaveBeenCalledWith("/api/notes/note-1/export?format=markdown", { method: "GET", credentials: "same-origin" });
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(click).toHaveBeenCalledTimes(1);
      expect(downloadedName).toBe("你好.md");
    } finally {
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });

  it("throws ApiFail with server error code on non-2xx response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: "export_too_large", message: "Too large." } }), {
          status: 413,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(downloadNoteExport("note-1", "Big", "markdown-zip")).rejects.toEqual(new ApiFail(413, "export_too_large", "Too large."));
  });
});
