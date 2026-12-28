export interface FileTextSlot {
  /** Unique per block, unlike `id`: the same upload can sit in two blocks. */
  key: string;
  el: HTMLElement;
  /** The upload id. */
  id: string;
  name: string;
}

interface Registry {
  slots: Set<FileTextSlot>;
  snapshot: readonly FileTextSlot[];
  listeners: Set<() => void>;
  scheduled: boolean;
}

const registries = new WeakMap<object, Registry>();
const NONE: readonly FileTextSlot[] = [];
let nextKey = 0;

function registryOf(editor: object): Registry {
  let registry = registries.get(editor);
  if (!registry) {
    registry = { slots: new Set(), snapshot: NONE, listeners: new Set(), scheduled: false };
    registries.set(editor, registry);
  }
  return registry;
}

/** Coalesced: one edit destroys a block's node view and creates it again. */
function changed(registry: Registry): void {
  if (registry.scheduled) return;
  registry.scheduled = true;
  queueMicrotask(() => {
    registry.scheduled = false;
    registry.snapshot = [...registry.slots];
    for (const listener of registry.listeners) listener();
  });
}

/** Returns its removal. */
export function registerFileTextSlot(editor: object, slot: Omit<FileTextSlot, "key">): () => void {
  const registry = registryOf(editor);
  const entry = { ...slot, key: `s${nextKey++}` };
  registry.slots.add(entry);
  changed(registry);
  return () => {
    registry.slots.delete(entry);
    changed(registry);
  };
}

/** The same array until the slots change, as `useSyncExternalStore` needs. */
export function slotsOf(editor: object): readonly FileTextSlot[] {
  return registries.get(editor)?.snapshot ?? NONE;
}

export function subscribeFileTextSlots(editor: object, listener: () => void): () => void {
  const { listeners } = registryOf(editor);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
