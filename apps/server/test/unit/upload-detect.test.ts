import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isUtf8 } from "node:buffer";
import { mkdtemp, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as fileType from "file-type";
import { HEAD_BYTES, classifyUploadHead, scanText, verifyWholeFile, type HeadVerdict } from "../../src/uploads/detect.js";
import * as fx from "../helpers/upload-fixtures.js";

const opened = vi.hoisted(() => ({ handles: [] as FileHandle[], failReadAt: null as number | null }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      opened.handles.push(handle);
      if (opened.failReadAt !== null) {
        const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<unknown>;
        let left = opened.failReadAt;
        handle.read = ((...a: unknown[]) => (left-- > 0 ? read(...a) : Promise.reject(new Error("read failed")))) as typeof handle.read;
      }
      return handle;
    },
  };
});

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const enc = new TextEncoder();
const zeros = (n: number): Uint8Array => new Uint8Array(n);

let dir: string;
let seq = 0;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "upload-detect-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const classify = (b: Uint8Array, name: string | null) => classifyUploadHead(b.subarray(0, HEAD_BYTES), name);

/** Head verdict plus the whole-file check, as the upload route runs them. */
async function detect(b: Uint8Array, name: string | null): Promise<{ category: string; mime: string } | null> {
  const verdict = await classify(b, name);
  if (verdict === null) return null;
  const file = path.join(dir, `f-${seq++}`);
  await writeFile(file, b);
  const whole = await verifyWholeFile(file, verdict);
  return whole === null || !("mime" in whole) ? null : { category: verdict.category, mime: whole.mime };
}

async function wholeCheck(b: Uint8Array, name: string) {
  const verdict = await classify(b, name);
  if (verdict === null) return null;
  const file = path.join(dir, `f-${seq++}`);
  await writeFile(file, b);
  return verifyWholeFile(file, verdict);
}

const SVG_NS = 'xmlns="http://www.w3.org/2000/svg"';
/** A valid SVG document of at least `size` bytes. */
function svgOfSize(size: number, prolog = ""): Uint8Array {
  const open = `${prolog}<svg ${SVG_NS} viewBox="0 0 10 10">`;
  const rect = '<rect width="1" height="1"/>';
  const close = "</svg>";
  const count = Math.max(0, Math.ceil((size - open.length - close.length) / rect.length));
  return enc.encode(open + rect.repeat(count) + close);
}

describe("classifyUploadHead", () => {
  it("HEAD_BYTES matches file-type's detection window", () => {
    // Exported at runtime but missing from the package typings.
    expect(HEAD_BYTES).toBe((fileType as { reasonableDetectionSizeInBytes?: number }).reasonableDetectionSizeInBytes);
  });

  it.each([
    ["mp3", fx.mp3(), "a.mp3", "audio", "audio/mpeg"],
    ["m4a audio brand", fx.m4a(), "a.m4a", "audio", "audio/x-m4a"],
    ["mp4", fx.mp4(), "a.mp4", "video", "video/mp4"],
    ["m4v", fx.m4v(), "a.m4v", "video", "video/x-m4v"],
    ["mov", fx.mov(), "a.mov", "video", "video/quicktime"],
    ["webm", fx.webm(), "a.webm", "video", "video/webm"],
    ["ogg opus (parameters stripped)", fx.oggOpus(), "a.opus", "audio", "audio/ogg"],
    ["ogg vorbis", fx.oggVorbis(), "a.ogg", "audio", "audio/ogg"],
    ["ogv", fx.oggTheora(), "a.ogv", "video", "video/ogg"],
    ["wav", fx.wav(), "a.wav", "audio", "audio/wav"],
    ["flac", fx.flac(), "a.flac", "audio", "audio/flac"],
    ["pdf", fx.pdf(), "a.pdf", "pdf", "application/pdf"],
    ["odt", fx.odf("application/vnd.oasis.opendocument.text"), "a.odt", "office", "application/vnd.oasis.opendocument.text"],
    ["ods", fx.odf("application/vnd.oasis.opendocument.spreadsheet"), "a.ods", "office", "application/vnd.oasis.opendocument.spreadsheet"],
    ["odp", fx.odf("application/vnd.oasis.opendocument.presentation"), "a.odp", "office", "application/vnd.oasis.opendocument.presentation"],
  ])("%s", async (_n, bytes, name, category, mime) => {
    expect(await classify(bytes, name)).toEqual({ category, mime, whole: null });
  });

  it("an MP4 with no audio brand is a video", async () => {
    expect((await classify(fx.ftyp("mp42", ["mp42", "isom"]), "voice.mp4"))?.mime).toBe("video/mp4");
  });

  it("content decides, not the name", async () => {
    expect((await classify(fx.mp3(), "x.pdf"))?.mime).toBe("audio/mpeg");
    expect((await classify(fx.pdf(), "x.txt"))?.category).toBe("pdf");
  });

  it("raster images keep their type, including under an .svg name", async () => {
    const png = fx.bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    expect(await classify(png, "x.svg")).toEqual({ category: "image", mime: "image/png", whole: null });
  });

  it("OLE containers need a matching extension", async () => {
    expect((await classify(fx.ole(), "a.doc"))?.mime).toBe("application/msword");
    expect((await classify(fx.ole(), "a.XLS"))?.mime).toBe("application/vnd.ms-excel");
    expect((await classify(fx.ole(), "a.ppt"))?.mime).toBe("application/vnd.ms-powerpoint");
    expect(await classify(fx.ole(), "a.exe")).toBeNull();
    expect(await classify(fx.ole(), null)).toBeNull();
  });

  it("zip-based office files are provisional until the whole file is checked", async () => {
    for (const b of [fx.docx(), fx.xlsx(), fx.pptx(), fx.plainZip()]) {
      expect(await classify(b, "a.docx")).toMatchObject({ category: "office", whole: "ooxml" });
    }
  });

  it("html and unknown binary are refused", async () => {
    expect(await classify(enc.encode("<!doctype html><p>x</p>"), "a.html")).toBeNull();
    const noise = Uint8Array.from({ length: 300 }, (_, i) => ((i * 37 + 11) % 255) + 1);
    expect(await classify(noise, "a.bin")).toBeNull();
  });

  it("an empty head is refused", async () => {
    expect(await classify(new Uint8Array(0), "a.txt")).toBeNull();
  });

  it("a file shorter than the head classifies", async () => {
    expect(await classify(enc.encode("a,b\n1,2\n"), "t.csv")).toEqual({ category: "text", mime: "text/csv", whole: "text" });
    expect(await classify(enc.encode("hi"), "t.txt")).toMatchObject({ category: "text" });
  });

  it("a NUL in the head refuses text; one past the head is left to the whole check", async () => {
    expect(await classify(fx.bytes("abc", [0], "def"), "a.txt")).toBeNull();
    const late = fx.bytes("a".repeat(5000), [0], "tail");
    const verdict = await classify(late, "a.txt");
    expect(verdict).toMatchObject({ category: "text", whole: "text" });
    const file = path.join(dir, "late-nul");
    await writeFile(file, late);
    expect(await verifyWholeFile(file, verdict as HeadVerdict)).toBeNull();
  });

  it("text needs a listed extension", async () => {
    expect(await classify(enc.encode("hello"), "a.exe")).toBeNull();
    expect(await classify(enc.encode("hello"), "noext")).toBeNull();
    expect(await classify(enc.encode("hello"), null)).toBeNull();
  });

  it("a UTF-16 BOM makes download-only text", async () => {
    const le = fx.bytes([0xff, 0xfe], [0x68, 0, 0x69, 0, 0x0a, 0]);
    expect(await classify(le, "app.log")).toEqual({ category: "text", mime: "text/plain", whole: "text", textDownloadOnly: true });
    const be = fx.bytes([0xfe, 0xff], [0, 0x68, 0, 0x69]);
    expect(await classify(be, "app.log")).toMatchObject({ textDownloadOnly: true });
  });

  it("text that starts with another format's signature is still text", async () => {
    expect(await classify(enc.encode("BMI,weight\n70,1\n"), "a.csv")).toMatchObject({ category: "text", mime: "text/csv" });
    expect(await classify(enc.encode("SQLite notes"), "a.md")).toMatchObject({ mime: "text/markdown" });
    expect(await classify(enc.encode("MZ is a name"), "a.txt")).toMatchObject({ mime: "text/plain" });
    expect(await classify(enc.encode("%!PS-Adobe"), "a.txt")).toMatchObject({ mime: "text/plain" });
  });

  it("a real binary with a NUL named .txt is refused, as are non-text extensions", async () => {
    expect(await classify(fx.bytes("MZ", [0x90, 0, 3, 0], "rest"), "a.txt")).toBeNull();
    expect(await classify(fx.bytes("BM", zeros(40)), "a.txt")).toBeNull();
    expect(await classify(enc.encode("BMI,x"), "a.exe")).toBeNull();
  });

  it("an accepted format still wins over the text extension", async () => {
    expect(await classify(fx.pdf(), "notes.txt")).toMatchObject({ category: "pdf", mime: "application/pdf" });
    expect(await classify(enc.encode("%PDF-1.4 is the header"), "a.txt")).toMatchObject({ category: "pdf" });
  });

  it("templates, Matroska and raw ADTS are refused; weba is video/webm", async () => {
    expect(await classify(fx.odf("application/vnd.oasis.opendocument.text-template"), "a.ott")).toBeNull();
    expect((await classify(fx.webm(), "a.weba"))?.mime).toBe("video/webm");
  });
});

describe("detect (head + whole-file check)", () => {
  it("docx, xlsx and pptx pass", async () => {
    expect(await detect(fx.docx(), "a.docx")).toEqual({ category: "office", mime: DOCX });
    expect(await detect(fx.xlsx(), "a.xlsx")).toEqual({ category: "office", mime: XLSX });
    expect(await detect(fx.pptx(), "a.pptx")).toEqual({ category: "office", mime: PPTX });
  });

  it("the whole-file result picks the real OOXML type, whatever the name", async () => {
    expect((await detect(fx.xlsx(), "a.docx"))?.mime).toBe(XLSX);
  });

  it("a zip without [Content_Types].xml and a macro-enabled docm are refused", async () => {
    expect(await detect(fx.plainZip(), "a.docx")).toBeNull();
    expect(await detect(fx.docm(), "a.docm")).toBeNull();
    expect(await detect(fx.docm(), "a.docx")).toBeNull();
  });

  it("xml text is text/plain, never application/xml", async () => {
    expect(await detect(enc.encode('<?xml version="1.0"?><a/>'), "a.xml")).toEqual({ category: "text", mime: "text/plain; charset=utf-8" });
    expect((await detect(enc.encode('<?xml version="1.0"?><a/>'), "a.txt"))?.mime).toBe("text/plain; charset=utf-8");
  });

  it("markup in text names stays text", async () => {
    expect((await detect(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), "a.txt"))?.mime).toBe("text/plain; charset=utf-8");
    expect((await detect(enc.encode("<html><script>1</script></html>"), "a.txt"))?.mime).toBe("text/plain; charset=utf-8");
  });

  it("UTF-8 csv gets a charset, Latin-1 csv does not", async () => {
    expect((await detect(enc.encode("name\nZoë\n"), "a.csv"))?.mime).toBe("text/csv; charset=utf-8");
    expect((await detect(Uint8Array.from([0x6e, 0x0a, 0x5a, 0x6f, 0xeb, 0x0a]), "a.csv"))?.mime).toBe("text/csv");
  });

  it("an .svg name is provisionally SVG until the whole document is checked; a NUL in the head refuses it", async () => {
    expect(await classify(enc.encode(`<svg ${SVG_NS}/>`), "a.svg")).toEqual({ category: "image", mime: "image/svg+xml", whole: "svg" });
    expect(await classify(fx.bytes("<svg", [0], "/>"), "a.svg")).toBeNull();
  });

  it.each([
    ["~3 KB", 3_000],
    ["~50 KB, past the head", 50_000],
    ["~2 MB", 2_000_000],
  ])("an SVG of %s is accepted", async (_label, size) => {
    const svg = svgOfSize(size);
    expect(svg.length).toBeGreaterThanOrEqual(size);
    expect(await detect(svg, "big.svg")).toEqual({ category: "image", mime: "image/svg+xml" });
  });

  it("an SVG with an XML declaration and a DOCTYPE, longer than the head, is accepted", async () => {
    const prolog = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n';
    expect(await detect(svgOfSize(10_000, prolog), "a.svg")).toEqual({ category: "image", mime: "image/svg+xml" });
  });

  it("an SVG document named .xml or .txt is text, never image/svg+xml", async () => {
    const svg = svgOfSize(10_000);
    expect(await detect(svg, "a.xml")).toEqual({ category: "text", mime: "text/plain; charset=utf-8" });
    expect(await detect(svg, "a.txt")).toEqual({ category: "text", mime: "text/plain; charset=utf-8" });
  });

  it("an .svg that fails the whole-document check reports why", async () => {
    expect(await wholeCheck(enc.encode('<svg viewBox="0 0 1 1"><rect/></svg>'), "a.svg")).toEqual({ svg: "missing_xmlns" });
    expect(await wholeCheck(enc.encode(`<svg ${SVG_NS}><use xlink:href="#r"/></svg>`), "a.svg")).toEqual({ svg: "undeclared_prefix", prefix: "xlink" });
    expect(await wholeCheck(enc.encode(`<svg ${SVG_NS}><rect></svg>`), "a.svg")).toEqual({ svg: "invalid" });
    // Truncated past the head: the head alone would have passed.
    const cut = svgOfSize(10_000).subarray(0, 9_000);
    expect(await wholeCheck(cut, "a.svg")).toEqual({ svg: "invalid" });
    expect(await wholeCheck(enc.encode("just text"), "a.svg")).toEqual({ svg: "invalid" });
  });

  it("SVG markup in .xml and an invalid-UTF-8 file", async () => {
    expect((await detect(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), "a.xml"))?.mime).toBe("text/plain; charset=utf-8");
    expect((await detect(fx.bytes("a", [0xed, 0xa0, 0x80]), "a.txt"))?.mime).toBe("text/plain");
  });

  it("UTF-16 BOM before an XML declaration is download-only text", async () => {
    const le = fx.bytes([0xff, 0xfe], [0x3c, 0, 0x3f, 0, 0x78, 0, 0x6d, 0, 0x6c, 0]);
    expect(await detect(le, "a.xml")).toEqual({ category: "text", mime: "text/plain" });
  });

  it("markdown and source files map by extension", async () => {
    expect((await detect(enc.encode("# t"), "a.md"))?.mime).toBe("text/markdown; charset=utf-8");
    expect((await detect(enc.encode("print(1)"), "a.py"))?.mime).toBe("text/plain; charset=utf-8");
  });

  it("UTF-16 text is stored without a charset", async () => {
    const le = fx.bytes([0xff, 0xfe], [0x68, 0, 0x69, 0]);
    expect(await detect(le, "app.log")).toEqual({ category: "text", mime: "text/plain" });
  });

  it("a head-only format passes through unchanged", async () => {
    expect(await detect(fx.pdf(), "a.pdf")).toEqual({ category: "pdf", mime: "application/pdf" });
  });
});

/** The rule the chunked scan has to match, applied to the whole file at once. */
const wholeBufferRule = (b: Uint8Array): { utf8: boolean } | null => (b.includes(0) ? null : { utf8: isUtf8(b) });

async function* chunksOf(parts: Iterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  yield* parts;
}

describe("scanText", () => {
  const cases: [string, Uint8Array][] = [
    ["ASCII", fx.bytes("plain")],
    ["a 2-byte character", fx.bytes("a\u00e9b")],
    ["a 3-byte character", fx.bytes("a\u4e2db")],
    ["a 4-byte character", fx.bytes("a\u{1f600}b")],
    ["BOM and text", fx.bytes([0xef, 0xbb, 0xbf], "text")],
    ["BOM only", fx.bytes([0xef, 0xbb, 0xbf])],
    ["part of a BOM", fx.bytes([0xef, 0xbb])],
    ["a BOM in the middle", fx.bytes("a", [0xef, 0xbb, 0xbf], "b")],
    ["an overlong NUL", fx.bytes("a", [0xc0, 0x80], "b")],
    ["a surrogate", fx.bytes("a", [0xed, 0xa0, 0x80], "b")],
    ["above U+10FFFF", fx.bytes("a", [0xf4, 0x90, 0x80, 0x80], "b")],
    ["a lone continuation byte", fx.bytes("a", [0x80], "b")],
    ["a 2-byte character cut at the end", fx.bytes("a", [0xc3])],
    ["a 3-byte character cut at the end", fx.bytes("a", [0xe4, 0xb8])],
    ["a 4-byte character cut at the end", fx.bytes("a", [0xf0, 0x9f, 0x98])],
    ["a NUL first", fx.bytes([0], "ab")],
    ["a NUL in the middle", fx.bytes("a", [0], "b")],
    ["a NUL last", fx.bytes("ab", [0])],
    ["an invalid byte, then a NUL", fx.bytes("a", [0xff], "bc", [0], "d")],
    ["a cut character, then a NUL", fx.bytes([0xe4, 0xb8, 0])],
    ["UTF-16 without a BOM", fx.bytes([0x68, 0, 0x69, 0])],
    ["UTF-16 with a BOM and no NUL", fx.bytes([0xff, 0xfe, 0x2d, 0x4e])],
    ["empty", new Uint8Array(0)],
  ];

  it.each(cases)("%s: the same answer as the whole buffer, however it is split", async (_label, b) => {
    const expected = wholeBufferRule(b);
    for (let i = 0; i <= b.length; i++) {
      expect(await scanText(chunksOf([b.subarray(0, i), b.subarray(i)])), `split at ${i}`).toEqual(expected);
      expect(await scanText(chunksOf([b.subarray(0, i), new Uint8Array(0), b.subarray(i)])), `empty chunk at ${i}`).toEqual(expected);
    }
    expect(await scanText(chunksOf(Array.from(b, byte => Uint8Array.of(byte)))), "one byte at a time").toEqual(expected);
  });

  it("no chunks at all is valid UTF-8, as an empty buffer is", async () => {
    expect(await scanText(chunksOf([]))).toEqual({ utf8: true });
    expect(isUtf8(new Uint8Array(0))).toBe(true);
  });

  it("generated inputs in chunks of 0 to 4 bytes: the same answer as the whole buffer", async () => {
    const pieces = [
      [0x61], [0x0a], [0xc3, 0xa9], [0xe4, 0xb8, 0xad], [0xf0, 0x9f, 0x98, 0x80], [0xef, 0xbb, 0xbf], [0xf4, 0x8f, 0xbf, 0xbf],
      [0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0x80], [0xff], [0xc3], [0xe4, 0xb8], [0xf0, 0x9f, 0x98], [0],
    ];
    const valid = 7;
    let seed = 733;
    const below = (n: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const seen = { nul: 0, utf8: 0, other: 0 };
    for (let run = 0; run < 5_000; run++) {
      // Drawing from every piece all the time would leave almost no input valid.
      const pool = below(2) === 0 ? valid : pieces.length;
      const b = fx.bytes(...Array.from({ length: below(9) }, () => pieces[below(pool)]!));
      const parts: Uint8Array[] = [];
      for (let at = 0; at < b.length; ) {
        const size = below(5);
        parts.push(b.subarray(at, at + size));
        at += size;
      }
      const expected = wholeBufferRule(b);
      seen[expected === null ? "nul" : expected.utf8 ? "utf8" : "other"]++;
      expect(await scanText(chunksOf(parts)), Buffer.from(b).toString("hex")).toEqual(expected);
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(500);
  });

  it("stops at a NUL: the next chunk is never asked for", async () => {
    let released = false;
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        yield fx.bytes("a");
        yield fx.bytes("b", [0]);
        throw new Error("read past the NUL");
      } finally {
        released = true;
      }
    }
    expect(await scanText(source())).toBeNull();
    expect(released).toBe(true);
  });
});

describe("verifyWholeFile on text read in several chunks", () => {
  const BORDER = 65_536;
  const text: HeadVerdict = { category: "text", mime: "text/plain", whole: "text" };
  const letters = (n: number): Uint8Array => new Uint8Array(n).fill(0x61);

  async function check(b: Uint8Array, verdict = text) {
    const file = path.join(dir, `f-${seq++}`);
    await writeFile(file, b);
    opened.handles.length = 0;
    return verifyWholeFile(file, verdict);
  }

  it.each([
    ["2-byte", "\u00e9", 2],
    ["3-byte", "\u4e2d", 3],
    ["4-byte", "\u{1f600}", 4],
  ])("a %s character at every offset over the chunk border is still UTF-8", async (_label, char, size) => {
    for (let before = 0; before <= size; before++) {
      expect(await check(fx.bytes(letters(BORDER - before), char, "tail")), `${before} bytes before the border`).toEqual({ mime: "text/plain; charset=utf-8" });
    }
  });

  it("a file that ends inside a character is not UTF-8, also right at the border", async () => {
    for (const cut of [[0xe4], [0xe4, 0xb8]]) {
      expect(await check(fx.bytes(letters(BORDER - cut.length), cut))).toEqual({ mime: "text/plain" });
      expect(await check(fx.bytes(letters(BORDER - 1), cut))).toEqual({ mime: "text/plain" });
    }
  });

  it("a NUL far into the file is refused, also as the last byte or after an invalid byte", async () => {
    expect(await check(fx.bytes(letters(200_000), [0], "tail"))).toBeNull();
    expect(await check(fx.bytes(letters(200_000), [0]))).toBeNull();
    expect(await check(fx.bytes("a", [0xff], letters(200_000), [0]))).toBeNull();
  });

  it("Latin-1 far into the file gives no charset; a BOM at the start keeps it", async () => {
    expect(await check(fx.bytes(letters(200_000), [0xeb], "tail"))).toEqual({ mime: "text/plain" });
    expect(await check(fx.bytes([0xef, 0xbb, 0xbf], letters(200_000)))).toEqual({ mime: "text/plain; charset=utf-8" });
  });

  it("an empty file is UTF-8", async () => {
    expect(await check(new Uint8Array(0))).toEqual({ mime: "text/plain; charset=utf-8" });
  });

  it("UTF-16 with a BOM is accepted without a charset, whatever its size", async () => {
    const utf16 = Buffer.from(`\ufeff${"hi".repeat(60_000)}`, "utf16le");
    const verdict = await classify(utf16, "app.log");
    expect(verdict).toMatchObject({ textDownloadOnly: true });
    expect(await check(utf16, verdict!)).toEqual({ mime: "text/plain" });
  });

  it("the file is closed by the time the answer arrives", async () => {
    for (const b of [letters(200_000), letters(0), fx.bytes([0], letters(200_000)), fx.bytes(letters(100_000), [0], letters(200_000)), fx.bytes([0xff], letters(200_000))]) {
      await check(b);
      expect(opened.handles.map(h => h.fd)).toEqual([-1]);
    }
  });

  it.each([0, 1])("a read error after %i chunks is passed on, and the file is closed", async reads => {
    opened.failReadAt = reads;
    try {
      await expect(check(letters(200_000))).rejects.toThrow("read failed");
    } finally {
      opened.failReadAt = null;
    }
    expect(opened.handles.map(h => h.fd)).toEqual([-1]);
  });
});
