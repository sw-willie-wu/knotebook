import { describe, expect, it } from "vitest";
import type { NoteDto, NoteSearchHitDto, NoteSearchMatchDto } from "@knotebook/shared";
import { OWNER_PERMS } from "@/test/fixtures";
import { flattenRows, mergeSearchRows } from "./search-merge";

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
  it("attachment and reference matches are dropped", () => {
    const rows = mergeSearchRows([], [hit(N1, [section("b1"), attachmentMatch("p1"), referenceMatch("i1"), section("b2")])], [N1]);
    expect(rows[0]!.matches.map(m => m.sectionId)).toEqual(["b1", "b2"]);
  });

  it("a body hit left with no matches shows as a title row", () => {
    const rows = mergeSearchRows([], [hit(N1, [attachmentMatch("p1"), referenceMatch("i1")])], [N1]);
    expect(rows).toHaveLength(1);
    expect(flattenRows(rows)).toEqual([{ kind: "title", note: N1 }]);
  });

  it("two attachment matches with the same sectionId never reach the item list", () => {
    const rows = mergeSearchRows([], [hit(N1, [referenceMatch("i1"), referenceMatch("i2"), attachmentMatch("p1"), attachmentMatch("p1")])], [N1]);
    const keys = flattenRows(rows).map(i => (i.kind === "match" ? i.match.sectionId : i.kind));
    expect(keys).toEqual(["title"]);
  });

  it("a title hit keeps its note when the body hit only has attachment matches", () => {
    const rows = mergeSearchRows([N1], [hit(N1, [attachmentMatch("p1")])], [N1]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.matches).toEqual([]);
  });
});
