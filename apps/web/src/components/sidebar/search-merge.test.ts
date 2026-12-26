import { describe, expect, it } from "vitest";
import type { NoteDto, NoteSearchHitDto, NoteSearchMatchDto } from "@knotebook/shared";
import { OWNER_PERMS } from "@/test/fixtures";
import { flattenRows, matchKey, mergeSearchRows } from "./search-merge";

function note(id: string, title: string): NoteDto {
  return {
    id, title, ownerId: "u1", role: "owner", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    slug: `slug-${id}`, slugIsCustom: false, prevSlug: null, ownerHandle: "owner-one", lastEdited: null, group: null, groupId: null,
    folderId: null, permissions: OWNER_PERMS,
  };
}
const section = (sectionId: string): NoteSearchMatchDto => ({ sectionId, heading: "", snippet: `in ${sectionId}` });
const attachmentMatch = (sectionId: string): NoteSearchMatchDto => ({
  sectionId, heading: "Cover", snippet: "scanned", attachment: { uploadId: `u-${sectionId}`, name: "report.pdf", kind: "page", number: 1 },
});
const referenceMatch = (itemId: string): NoteSearchMatchDto => ({ sectionId: "_refs", heading: "", snippet: "report.pdf", reference: { itemId, name: "report.pdf" } });
const hit = (n: NoteDto, matches: NoteSearchMatchDto[]): NoteSearchHitDto => ({ note: n, matchedOn: "body", matches });

const N1 = note("n1", "First");

describe("mergeSearchRows with attachment and reference matches", () => {
  it("attachment and reference matches are kept in server order", () => {
    const rows = mergeSearchRows([], [hit(N1, [section("b1"), attachmentMatch("p1"), referenceMatch("i1"), section("b2")])], [N1]);
    expect(rows[0]!.matches.map(m => m.sectionId)).toEqual(["b1", "p1", "_refs", "b2"]);
  });

  it("a title hit whose body hit has only attachment matches lists those matches", () => {
    const rows = mergeSearchRows([N1], [hit(N1, [attachmentMatch("p1")])], [N1]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.titleHit).toBe(true);
    expect(rows[0]!.matches.map(m => m.sectionId)).toEqual(["p1"]);
  });

  it("flattenRows gives one item per match", () => {
    const rows = mergeSearchRows([], [hit(N1, [referenceMatch("i1"), referenceMatch("i2"), attachmentMatch("p1"), attachmentMatch("p1")])], [N1]);
    expect(flattenRows(rows).map(i => i.kind)).toEqual(["match", "match", "match", "match"]);
  });
});

describe("matchKey", () => {
  it("differs for two attachments with the same sectionId and for two references", () => {
    const a = attachmentMatch("p1");
    const b: NoteSearchMatchDto = { ...a, attachment: { ...a.attachment!, uploadId: "other" } };
    expect(matchKey(a)).not.toBe(matchKey(b));
    expect(matchKey(referenceMatch("i1"))).not.toBe(matchKey(referenceMatch("i2")));
  });

  it("a plain section keeps its section id as the key, apart from an attachment part with the same id", () => {
    expect(matchKey(section("p1"))).toBe("s:p1");
    expect(matchKey(section("p1"))).not.toBe(matchKey(attachmentMatch("p1")));
  });

  it("two parts of the same referenced file get different keys", () => {
    const base = { heading: "", snippet: "x" };
    const a = matchKey({ ...base, sectionId: "p1", reference: { itemId: "i1", name: "f.pdf", kind: "page", number: 1 } });
    const b = matchKey({ ...base, sectionId: "p2", reference: { itemId: "i1", name: "f.pdf", kind: "page", number: 2 } });
    const name = matchKey({ ...base, sectionId: "_refs", reference: { itemId: "i1", name: "f.pdf" } });
    expect(new Set([a, b, name]).size).toBe(3);
  });

  it("a note section and a referenced file part with the same section id get different keys", () => {
    const part: NoteSearchMatchDto = { sectionId: "p1", heading: "", snippet: "x", reference: { itemId: "i1", name: "f.pdf", kind: "page", number: 1 } };
    expect(matchKey(section("p1"))).not.toBe(matchKey(part));
    expect(matchKey(attachmentMatch("p1"))).not.toBe(matchKey(part));
  });
});
