import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FolderPermissionsDto } from "@knotebook/shared";
import { folderPermissions, type FolderRoleFlags } from "../../src/folders/permissions.js";

const ME = "0b6f3a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER = "ffffffff-1c4d-4e5f-8a9b-0c1d2e3f4a5b";
const G = "aaaaaaaa-1c4d-4e5f-8a9b-0c1d2e3f4a5b";

const flags = (f: Partial<FolderRoleFlags>): FolderRoleFlags => ({
  canRead: false,
  canCreate: false,
  canEdit: false,
  canDelete: false,
  ...f,
});

/** The five columns of the role expansion table (view / create-edit-move / delete empty / delete with notes / create notes), derived from the DTO. */
function columns(p: FolderPermissionsDto | null): [boolean, boolean, boolean, boolean, boolean] {
  if (p === null) return [false, false, false, false, false];
  return [true, p.manage, p.manage, p.manage && p.deleteNotes, p.createNote];
}

describe("group folder permissions (role expansion table; sixRoleScene flags + create-only + all false)", () => {
  const rows: Array<[string, FolderRoleFlags | null, FolderPermissionsDto | null, [boolean, boolean, boolean, boolean, boolean]]> = [
    // The built-in admin has all seven flags true; folders only look at four.
    ["admin", flags({ canRead: true, canCreate: true, canEdit: true, canDelete: true }), { manage: true, deleteNotes: true, createNote: true }, [true, true, true, true, true]],
    ["member (read, create, edit)", flags({ canRead: true, canCreate: true, canEdit: true }), { manage: true, deleteNotes: false, createNote: true }, [true, true, true, false, true]],
    ["editDelete (no can_create)", flags({ canRead: true, canEdit: true, canDelete: true }), { manage: true, deleteNotes: true, createNote: false }, [true, true, true, true, false]],
    ["deleteOnly", flags({ canRead: true, canDelete: true }), { manage: false, deleteNotes: true, createNote: false }, [true, false, false, false, false]],
    ["editOnly", flags({ canRead: true, canEdit: true }), { manage: true, deleteNotes: false, createNote: false }, [true, true, true, false, false]],
    ["readOnly", flags({ canRead: true }), { manage: false, deleteNotes: false, createNote: false }, [true, false, false, false, false]],
    ["create-only (read + create)", flags({ canRead: true, canCreate: true }), { manage: false, deleteNotes: false, createNote: false }, [true, false, false, false, false]],
    ["all false", flags({}), null, [false, false, false, false, false]],
    ["non-member (flags null)", null, null, [false, false, false, false, false]],
    ["no can_read (everything else true)", flags({ canCreate: true, canEdit: true, canDelete: true }), null, [false, false, false, false, false]],
  ];
  it.each(rows)("%s", (_label, f, dto, cols) => {
    const p = folderPermissions({ kind: "group", groupId: G }, ME, f);
    expect(p).toEqual(dto);
    expect(columns(p)).toEqual(cols);
  });
});

describe("personal/shared: only the owner matters, not flags", () => {
  const allTrue = flags({ canRead: true, canCreate: true, canEdit: true, canDelete: true });
  it("personal owner -> all true (also when flags are null/all false)", () => {
    const full = { manage: true, deleteNotes: true, createNote: true };
    expect(folderPermissions({ kind: "personal", ownerId: ME }, ME, null)).toEqual(full);
    expect(folderPermissions({ kind: "personal", ownerId: ME }, ME, flags({}))).toEqual(full);
  });
  it("personal non-owner -> null (also when flags are all true)", () => {
    expect(folderPermissions({ kind: "personal", ownerId: OTHER }, ME, allTrue)).toBeNull();
  });
  it("shared owner -> can manage and delete, cannot create notes", () => {
    expect(folderPermissions({ kind: "shared", ownerId: ME }, ME, null)).toEqual({ manage: true, deleteNotes: true, createNote: false });
  });
  it("shared non-owner -> null", () => {
    expect(folderPermissions({ kind: "shared", ownerId: OTHER }, ME, allTrue)).toBeNull();
  });
});

describe("putting a note in a group folder agrees with folderPermissions().createNote", () => {
  // Every flag combination `group_roles_read_implied_chk` allows.
  const storable: FolderRoleFlags[] = [];
  for (let bits = 0; bits < 16; bits++) {
    const f = flags({ canRead: (bits & 1) !== 0, canCreate: (bits & 2) !== 0, canEdit: (bits & 4) !== 0, canDelete: (bits & 8) !== 0 });
    if (f.canRead || !(f.canCreate || f.canEdit || f.canDelete)) storable.push(f);
  }
  it.each(storable.map(f => [JSON.stringify(f), f] as const))("%s", (_label, f) => {
    // The call sites only reach the folder check after the create flag passed.
    const before = f.canCreate && f.canEdit;
    const after = f.canCreate && folderPermissions({ kind: "group", groupId: G }, ME, f)?.createNote === true;
    expect(after).toBe(before);
  });

  it("single-line `if (…)` rejections with a folder-role message call folderPermissions, and no `if (` reading `.canEdit` has one on its line or the next three", () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
    const files = readdirSync(srcRoot, { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts"));
    const hasMessage = (s: string) => s.includes("NOTE_FOLDER_ROLE_FORBIDDEN_MESSAGE") || s.includes("FOLDER_NEEDS_EDIT_MESSAGE");
    const guards: string[] = [];
    const directReads: string[] = [];
    for (const rel of files) {
      const lines = readFileSync(path.join(srcRoot, rel), "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!/\bif \(/.test(line) || line.includes("errCode")) return;
        if (hasMessage(line)) guards.push(`${rel}: ${line.trim()}`);
        if (/\.canEdit\b/.test(line) && lines.slice(i, i + 4).some(hasMessage)) directReads.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(directReads).toEqual([]);
    // REST create, MCP create, copy pre-check, copy in-transaction, move-to-group, bulk transfer create.
    expect(guards).toHaveLength(6);
    for (const g of guards) expect(g).toContain("folderPermissions(");
  });
});
