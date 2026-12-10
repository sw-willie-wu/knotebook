function filesOnly(data: DataTransfer): DataTransfer {
  // A snapshot: `handleFileInsertion` awaits between files, and the event's own items may no longer hand them out by then.
  const files = Array.from(data.files as unknown as ArrayLike<File>);
  return {
    types: ["Files"],
    files,
    items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
    getData: () => "",
  } as unknown as DataTransfer;
}

function withoutFiles(data: DataTransfer): DataTransfer {
  return {
    types: Array.from(data.types ?? []).filter((type) => type !== "Files"),
    files: [],
    items: Array.from(data.items ?? []).filter((item) => item.kind !== "file"),
    getData: (format: string) => data.getData(format),
  } as unknown as DataTransfer;
}

/**
 * Leaves only the files, or only the text formats, on a paste or drop event. Every handler after this one (table-cell
 * images, the gutter drop, BlockNote's paste and file drop) reads the transfer off the event, so they all see the
 * narrowed one and keep their usual behaviour for it. False when the property can't be redefined.
 */
export function narrowTransfer(event: ClipboardEvent | DragEvent, key: "clipboardData" | "dataTransfer", keep: "files" | "text"): boolean {
  const data = (event as unknown as Record<string, DataTransfer | null | undefined>)[key];
  if (!data) return false;
  try {
    Object.defineProperty(event, key, { value: keep === "files" ? filesOnly(data) : withoutFiles(data), configurable: true });
    return true;
  } catch {
    return false;
  }
}
