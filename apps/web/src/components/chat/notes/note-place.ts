import type { GroupDto } from "@knotebook/shared";
import { folderPath, type FolderIndex, type FolderSpaceKey } from "@/components/sidebar/folder-index";

/** Names are kept with the ids, so a place that was deleted meanwhile still says what was picked. */
export interface NotePlace {
  group: { id: string; name: string } | null;
  folder: { id: string; path: readonly string[] } | null;
}

export const MY_NOTES: NotePlace = { group: null, folder: null };

export interface PlaceOption {
  value: string;
  depth: number;
  place: NotePlace;
}

export function placeValue(place: NotePlace): string {
  if (place.folder !== null) return `folder:${place.folder.id}`;
  return place.group !== null ? `group:${place.group.id}` : "mine";
}

export function placeFolder(index: FolderIndex, folderId: string): NotePlace["folder"] {
  const path = folderPath(index, folderId);
  return path === null ? null : { id: folderId, path };
}

function folderOptions(index: FolderIndex, space: FolderSpaceKey, group: NotePlace["group"]): PlaceOption[] {
  const out: PlaceOption[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of index.children(space, parentId)) {
      if (folder.permissions.createNote) {
        const place = { group, folder: placeFolder(index, folder.id) };
        out.push({ value: placeValue(place), depth, place });
      }
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 1);
  return out;
}

/** One list of options per space: My notes, then each group where the person can create notes. */
export function placeOptions(groups: readonly GroupDto[], index: FolderIndex): PlaceOption[][] {
  return [
    [{ value: placeValue(MY_NOTES), depth: 0, place: MY_NOTES }, ...folderOptions(index, "personal", null)],
    ...groups
      .filter((g) => g.myRole?.permissions.create === true)
      .map((g): PlaceOption[] => {
        const group = { id: g.id, name: g.name };
        const top: NotePlace = { group, folder: null };
        return [{ value: placeValue(top), depth: 0, place: top }, ...folderOptions(index, `group:${g.id}`, group)];
      }),
  ];
}

export function placeText(place: NotePlace, t: (key: string, options?: Record<string, unknown>) => string): string {
  const space = place.group === null ? t("chat.note.mine") : t("chat.note.groupPlace", { name: place.group.name });
  return [space, ...(place.folder?.path ?? [])].join(" / ");
}
