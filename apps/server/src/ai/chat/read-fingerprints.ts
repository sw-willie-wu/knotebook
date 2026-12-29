/** One page of a section; `fingerprint` is the whole section's when the page was read. */
export interface SectionPage { offset: number; nextOffset: number | null; fingerprint: string }

/**
 * The sections the model has seen to their end in one question, which it may therefore replace whole. Made anew for every question; the
 * fingerprints are never sent to the model.
 */
export class ReadFingerprints {
  private readonly whole = new Map<string, Map<string, string>>();
  private readonly unfinished = new Map<string, { next: number; fingerprint: string }>();

  get(noteId: string, sectionId: string): string | undefined {
    return this.whole.get(noteId.toLowerCase())?.get(sectionId);
  }

  set(noteId: string, sectionId: string, fingerprint: string): void {
    const id = noteId.toLowerCase();
    const sections = this.whole.get(id) ?? new Map<string, string>();
    this.whole.set(id, sections.set(sectionId, fingerprint));
  }

  addPage(noteId: string, sectionId: string, page: SectionPage): void {
    const key = `${noteId.toLowerCase()} ${sectionId}`;
    if (page.offset > 0) {
      const seen = this.unfinished.get(key);
      if (seen === undefined || page.offset > seen.next || page.fingerprint !== seen.fingerprint) return;
    }
    if (page.nextOffset !== null) {
      this.unfinished.set(key, { next: page.nextOffset, fingerprint: page.fingerprint });
      return;
    }
    this.unfinished.delete(key);
    this.set(noteId, sectionId, page.fingerprint);
  }
}
