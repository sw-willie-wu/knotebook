import { vi } from "vitest";
import type { NoteReferencesDto } from "@knotebook/shared";

export const REF_NOTE = "11111111-1111-4111-8111-111111111111";
export const REF_GROUP = "22222222-2222-4222-8222-222222222222";

export const json = (body: unknown, status = 200) =>
  Promise.resolve(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

export function referencesDto(count: number, space: NoteReferencesDto["space"] = { kind: "user", id: "u-alice" }): NoteReferencesDto {
  return {
    references: Array.from({ length: count }, (_, i) => ({ id: `ref-${i}`, kind: "note" as const, accessible: false as const })),
    canEdit: true,
    isLibraryMember: true,
    space,
  };
}

/** Answers `GET /api/notes/<REF_NOTE>/references`; every other request is rejected so a stray fetch shows up as an error. */
export function stubReferencesFetch(dto: NoteReferencesDto | (() => NoteReferencesDto)) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/notes/${REF_NOTE}/references`) return json(typeof dto === "function" ? dto() : dto);
    return json({ error: { code: "not_found", message: "Not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
