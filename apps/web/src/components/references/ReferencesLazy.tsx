/**
 * Sole lazy entry for the references UI: reference only via `lazy(() => import(...))`; a static import moves the panel and its string pack
 * into the caller's chunk. The guard is `REFERENCESLAZY_RE` and `REFERENCES_I18N_MARKER` in `scripts/check-bundle-size.mjs`.
 */
export { ReferencesPanel } from "./ReferencesPanel";
export { ReferencesSheet } from "./ReferencesSheet";
export { ReferencesContent } from "./ReferencesContent";
export { ReferencesPanelShell } from "./ReferencesPanelShell";
export { ReferencesSheetShell } from "./ReferencesSheetShell";
export { NotePickerDialog, LibraryPickerDialog } from "./ReferencePickers";
export { AddLinkDialog } from "./AddLinkDialog";
