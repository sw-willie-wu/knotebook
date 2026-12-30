#!/usr/bin/env node
// Fail closed: nothing to check must not count as a pass.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Headroom is a buffer; re-importing NotePage/BlockNote statically (+1 MB) still fails.
export const MAX_ENTRY_BYTES = 750 * 1024;
export const ENTRY_RE = /^index-[A-Za-z0-9_-]+\.js$/;
// Guards that the NotePage split itself isn't removed. If rollup changes chunk naming, update the pattern; don't delete the check.
export const NOTEPAGE_RE = /^NotePage-[A-Za-z0-9_-]+\.js$/;
// Presence of the mermaid chunk is the guard: a static import outside lib/mermaid.ts makes Rollup merge it back and the chunk disappears.
// Counting "mermaid" strings in entry/NotePage can't work: i18n keys and dynamic references match.
export const MERMAID_RE = /^mermaid\.core-[A-Za-z0-9_-]+\.js$/;
// Named shiki-* via chunkFileNames: its index.mjs would otherwise yield a second index-<hash>.js and break the single-entry check.
export const SHIKI_RE = /^shiki-[A-Za-z0-9_-]+\.js$/;
// A static import of AdminSections (or its re-exported sections) merges it into entry and the chunk disappears.
export const ADMINSECTIONS_RE = /^AdminSections-[A-Za-z0-9_-]+\.js$/;
// Presence only catches the whole group merging back or a rename. A static import of one component moves it into the
// caller's chunk (this chunk stays), which VERSIONS_MARKERS catches.
export const VERSIONS_RE = /^VersionsLazy-[A-Za-z0-9_-]+\.js$/;
// Presence misses a static import of reveal.js itself (reveal splits out, this chunk stays); REVEAL_MARKER covers that.
export const PRESENTATION_RE = /^PresentationOverlay-[A-Za-z0-9_-]+\.js$/;
// Presence only catches both mount points going static; a single static import moves the component into entry, which the size cap catches.
export const TRASHLAZY_RE = /^TrashLazy-[A-Za-z0-9_-]+\.js$/;
// Presence only catches all mount points going static or a rename; a single static import moves it into entry, caught by SELECT_I18N_MARKER.
export const SELECTLAZY_RE = /^SelectLazy-[A-Za-z0-9_-]+\.js$/;
// A select.*.json key in entry means the string pack (or a module importing it by value, e.g. lib/select-batch.ts) is statically imported.
export const SELECT_I18N_MARKER = 'deleteSelected_one';
// Keys that exist only in the string packs of the lazy sign-in/consent pages; in entry means a page or its strings pack is statically imported there.
export const AUTHORIZE_I18N_MARKER = 'errorTokenLimit';
export const AUTH_PAGES_I18N_MARKER = 'proveWith';
// A groups.storage.* key that lives only in groups-admin.en.json (lazy group settings strings); in entry means groups-admin-strings is statically imported.
export const GROUPS_ADMIN_I18N_MARKER = 'byMemberEmpty';
// Presence only catches the whole group merging back or a rename; FOLDER_I18N_MARKER catches a single static import.
export const FOLDERLAZY_RE = /^FolderLazy-[A-Za-z0-9_-]+\.js$/;
// A folders.*.json key in entry means the string pack is statically imported.
export const FOLDER_I18N_MARKER = 'restoreRebuilds';
// Presence only catches the whole group merging back or a rename; SHORTCUTS_I18N_MARKER catches a static import of the list or strings.
export const SHORTCUTSLAZY_RE = /^ShortcutsLazy-[A-Za-z0-9_-]+\.js$/;
// Chosen over ids like heading/wikilink, which already appear in entry as block names.
export const SHORTCUTS_I18N_MARKER = 'columnBackspace';
// helpGuide key used only by the ShortcutsLazy chain.
export const HELP_I18N_MARKER = 'whatsNew';
// mobile-toolbar.*.json key: the string pack must stay in the NotePage chain.
export const MOBILE_TOOLBAR_I18N_MARKER = 'hideKeyboard';
// comment-toolbar.*.json top-level key: the selection toolbars' string pack must stay in the NotePage chain.
export const COMMENT_TOOLBAR_I18N_MARKER = 'commentToolbar';
// upload-precheck.*.json top-level key: the pre-check copy is read only from the note chunk (`uploads/precheck.ts`).
export const UPLOAD_PRECHECK_I18N_MARKER = 'uploadPrecheck';
// An uploadBlock.* key that lives only in upload-block.en.json: the upload states drawn in note blocks and the file panel.
export const UPLOAD_BLOCK_I18N_MARKER = 'startsOver';
// An aiEdits.* key that lives only in ai-edits.en.json: the "AI edits on this note" dialog, which NotePage imports statically.
export const AI_EDITS_I18N_MARKER = 'revertRecord';
// Packs read by the note page's own modules: they must be reachable from the NotePage chunk, or its blocks render raw keys.
export const NOTEPAGE_STRING_MARKERS = [UPLOAD_PRECHECK_I18N_MARKER, UPLOAD_BLOCK_I18N_MARKER, AI_EDITS_I18N_MARKER];
// Presence only catches the whole group merging back or a rename; TOUR_I18N_MARKER catches a static import of a single tour module or the string pack.
export const TOURLAZY_RE = /^TourLazy-[A-Za-z0-9_-]+\.js$/;
// Chosen over keys like next/back, which already appear in entry.
export const TOUR_I18N_MARKER = 'keepOrDeleteSample';
// A tags.manage.* key that lives only in tags.en.json (lazy tag-management strings); in entry means tags-strings is statically imported.
export const TAGS_I18N_MARKER = 'mergeUnavailable';
// A knowledgeIndex.* key that lives only in knowledge-index.en.json (lazy index page strings); in entry means knowledge-index-strings is statically imported.
export const KNOWLEDGE_INDEX_I18N_MARKER = 'backfillNotice';
// Presence only catches the whole group merging back or a rename; COMMENTS_I18N_MARKER catches a static import of one panel module or the strings.
export const COMMENTSLAZY_RE = /^CommentsLazy-[A-Za-z0-9_-]+\.js$/;
// A comments.* key that lives only in comments.en.json: in entry or NotePage means comments-strings is statically imported there, and it must
// stay reachable from the CommentsLazy chunk or the panel would render raw keys.
export const COMMENTS_I18N_MARKER = 'answeredDeleted';
// Presence only catches the whole group merging back or a rename; REFERENCES_I18N_MARKER catches a static import of one panel module or the strings.
export const REFERENCESLAZY_RE = /^ReferencesLazy-[A-Za-z0-9_-]+\.js$/;
// A references.* key that lives only in references.en.json: in entry or NotePage means references-strings is statically imported there, and it
// must stay reachable from the ReferencesLazy chunk or the panel would render raw keys.
export const REFERENCES_I18N_MARKER = 'removeOnlyHint';
// Presence only catches a rename or the layer merging back; the marker, a key literal only SuggestionPlace.tsx has, catches a static import.
export const EDIT_SUGGESTIONS_RE = /^EditSuggestionsLayer-[A-Za-z0-9_-]+\.js$/;
export const EDIT_SUGGESTIONS_MARKER = 'editSuggestions.regenerating';
// Presence only catches the chat page and its sidebar panel both going static or a rename; CHAT_I18N_MARKER and CHAT_KEY_RE catch a single static import.
export const CHATLAZY_RE = /^ChatLazy-[A-Za-z0-9_-]+\.js$/;
// A chat.copy.* key that lives only in chat.en.json (lazy chat strings): in entry or NotePage means chat-strings is statically imported there,
// and it must stay reachable from the ChatLazy chunk or the chat UI would render raw keys. The key survives minification as an object property.
export const CHAT_I18N_MARKER = 'pasteRulesHint';
// Any t("chat.<group>.<key>") call: only chat components use keys under the top-level chat namespace, so this also catches a static
// import of a component that reaches neither ChatMessage nor chat-strings (the sidebar panel), which CHAT_I18N_MARKER misses.
export const CHAT_KEY_RE = /["'`]chat\.[A-Za-z]+\.[A-Za-z]/;
// A markdown-it core rule name, kept as a string by minification. Only the chat's answer parser imports markdown-it: in entry or
// NotePage means a static import of it there, and it must stay reachable from the ChatLazy chunk or answers would not load it.
export const MARKDOWN_IT_MARKER = 'strip_references';
// A spaceLibrary.* key that lives only in space-library.en.json: in entry or NotePage means space-library-strings is statically imported there.
export const SPACE_LIBRARY_I18N_MARKER = 'referrersLoading';
// Presence only catches the whole group merging back or a rename; NOTIFICATIONS_I18N_MARKER catches a static import of the list or its strings.
export const NOTIFICATIONSLAZY_RE = /^NotificationsLazy-[A-Za-z0-9_-]+\.js$/;
// A notifications.* key that lives only in notifications.en.json: in entry or NotePage means notifications-strings is statically imported there,
// and it must stay reachable from the NotificationsLazy chunk or the list would render raw keys.
export const NOTIFICATIONS_I18N_MARKER = 'cantOpen';
// The push runtime is the only entry-side import of push code; PUSH_I18N_MARKER catches the push strings or the settings/prompt UI being pulled into the entry.
export const PUSH_RUNTIME_RE = /^push-runtime-[A-Za-z0-9_-]+\.js$/;
export const PUSH_I18N_MARKER = 'needsReenable';
// Presence only catches the whole group merging back or a rename; UPLOAD_LIST_I18N_MARKER catches a static import of the list or its strings.
export const UPLOADSLAZY_RE = /^UploadsLazy-[A-Za-z0-9_-]+\.js$/;
// An uploadList.* key that lives only in upload-list.en.json: in entry or NotePage means upload-list-strings is statically imported there,
// and it must stay reachable from the UploadsLazy chunk or the list would render raw keys.
export const UPLOAD_LIST_I18N_MARKER = 'placeGone';
// A string literal only `uploads/upload-runner.ts` has, worded so no UI copy in the entry is likely to repeat it. The runner brings
// the collab connection and BlockNote's schema with it, so the indicator in the entry reaches it with `import()` only.
export const UPLOAD_RUNNER_MARKER = "Couldn't confirm who is signed in";
// Presence only catches the whole group merging back or a rename. The marker is the match rows' data-testid literal
// (unlike i18n copy it is stable; only search-groups/FoundDoc.tsx may use it).
export const SEARCHGROUPSLAZY_RE = /^SearchGroupsLazy-[A-Za-z0-9_-]+\.js$/;
export const BODY_SEARCH_MARKER = 'body-match';
// A searchResults.* key that lives only in search-results.en.json: in entry means search-results-strings is statically imported there, and it
// must stay reachable from the SearchGroupsLazy chunk or the results would render raw keys.
export const SEARCH_RESULTS_I18N_MARKER = 'taggedLibraryOnly';
// The marker is a string literal in the error class of avatars/encode.ts (class names get minified). It must appear only in
// encode-<hash>.js; in any other JS it means encode.ts was merged into that chunk.
export const AVATAR_IMAGE_MARKER = 'AvatarImageError';
export const AVATAR_ENCODE_RE = /^encode-[A-Za-z0-9_-]+\.js$/;
// Both markers are keys that exist only in the moved subtree; also require them in the management-strings chunk so the pack isn't lost.
export const MANAGEMENT_I18N_MARKERS = ['autoCreateConfirmKeep', 'actionBuiltinBadge'];
// Icons used only by lazy UI; a missing chunk means they were merged into entry or the naming changed.
export const ICONS_EXTRA_RE = /^icons-extra-[A-Za-z0-9_-]+.js$/;
export const MANAGEMENT_STRINGS_RE = /^management-strings-[A-Za-z0-9_-]+\.js$/;
// Dialogs mounted only when opened: each must be a lazy chunk whose marker is absent from entry. Presence only catches the whole group
// merging back or a rename; one static call site leaves the chunk in place, which the marker catches. MediaLightbox loads only via lightbox-chunk.ts,
// FilePreviewDialog (with its string pack) only via file-preview-chunk.ts.
export const GROUP_LAZY_DIALOGS = [
  { name: 'GroupNameDialog', re: /^GroupNameDialog-[A-Za-z0-9_-]+\.js$/, marker: 'groups.dialog.createDescription', source: 'components/groups/GroupNameDialog.tsx' },
  { name: 'DeleteGroupDialog', re: /^DeleteGroupDialog-[A-Za-z0-9_-]+\.js$/, marker: 'groups.delete.transferTrashNote', source: 'components/groups/DeleteGroupDialog.tsx' },
  { name: 'GroupTransferDialog', re: /^GroupTransferDialog-[A-Za-z0-9_-]+\.js$/, marker: 'share.move.openCopyAlt', source: 'components/share/GroupTransferDialog.tsx' },
  { name: 'MediaLightbox', re: /^MediaLightbox-[A-Za-z0-9_-]+\.js$/, marker: 'note.zoom.hint', source: 'components/media-zoom/MediaLightbox.tsx' },
  { name: 'FilePreviewDialog', re: /^FilePreviewDialog-[A-Za-z0-9_-]+\.js$/, marker: 'filePreview.truncated', source: 'components/file-preview/FilePreviewDialog.tsx' },
];
// reveal.css's `.reveal-viewport` rule in entry CSS means reveal.css was imported statically.
export const ENTRY_CSS_RE = /^index-[A-Za-z0-9_-]+\.css$/;
// Class name reveal.js writes; only PresentationOverlay-*.js may contain it.
export const REVEAL_MARKER = 'reveal-viewport';
// shiki is renamed shiki-* in vite.config.ts; when imported statically Rollup also emits bundle-full-*, so block both
// from the presentation chunk's static import closure.
export const SHIKI_BUNDLE_RE = /^bundle-full-[A-Za-z0-9_-]+\.js$/;
// Strings unique to each VersionsLazy module. A static import of one component makes Rollup move it into the caller's chunk while
// VersionsLazy stays, so check that no other JS contains them. Keys must be exact: the NotePage Suspense fallback legitimately uses
// versions.preview.loading, versions.bubble and versions.crash.
// u{2DE}- is a regex literal from the `diff` package (survives tree-shaking, unlike its error strings); it also catches SelectionAiPreview, whose
// import of version-diff pulls `diff` along. DiffEditor needs no marker: it doesn't pull in `diff`.
export const VERSIONS_MARKERS = [
  'versions.menu.baseNotDeletable',
  'versions.sheet.backToList',
  'versions.preview.nonTextChanged',
  'versions.preview.split',
  'versions.dialog.applyDiscard',
  'u{2DE}-',
];
// mermaid also imports KaTeX, so a katex-<hash>.js chunk exists with or without the math block: its presence says nothing. What the check reads is
// where the marker sits (only in katex-*.js) and who imports that chunk (nobody statically). The marker is a string literal in KaTeX's ParseError.
export const KATEX_RE = /^katex-[A-Za-z0-9_-]+\.js$/;
export const KATEX_MARKER = 'KaTeX parse error';
// Class names from katex.min.css; our own .katex rule in index.css (CJK fallback) legitimately sits in entry CSS and doesn't use them.
export const KATEX_CSS_MARKERS = ['.katex-display', 'KaTeX_Main'];
// A note.math.* key that lives only in math.en.json (the math block's lazy string pack); in entry means math-strings is statically imported.
export const MATH_I18N_MARKER = 'sourceFallback';
// The key as it looks inside the bundled JSON object (key, colon, string value). A bare key also appears in code that only calls t("note.math.sourceFallback"), e.g. the presentation, which says nothing about the pack. Relies on the minifier wrapping the value in double quotes; a value containing `"` may make it switch quotes and turn the check red.
export const MATH_I18N_PACK_SHAPE = `${MATH_I18N_MARKER}:"`;
// A note.frame.* key that lives only in frame.en.json (the HTML frame block's lazy string pack); in entry means frame-strings is statically imported.
export const FRAME_I18N_MARKER = 'frameTitleNoRun';
// Same shape rule as MATH_I18N_PACK_SHAPE: only the bundled JSON object holds the key followed by a colon and a quoted value.
export const FRAME_I18N_PACK_SHAPE = `${FRAME_I18N_MARKER}:"`;
// A versions.menu.* key that lives only in note-page.en.json (strings for UI reachable only through NotePage or the transfer dialog); in entry means note-page-strings is statically imported.
export const NOTE_PAGE_I18N_MARKER = 'baseNotDeletable';
export const NOTE_PAGE_I18N_PACK_SHAPE = `${NOTE_PAGE_I18N_MARKER}:"`;
// String packs that every consumer imports itself. The marker is a key only that pack's JSON has, matched in its bundled shape (key, colon,
// quoted value, as MATH_I18N_PACK_SHAPE) because a bare word like `meeting` can turn up in entry code for other reasons. In entry means the pack,
// a consumer, or the key itself moved back into en.json / zh-TW.json reached the entry; some other chunk must hold it, or the pack was dropped.
export const LAZY_STRING_PACKS = [
  { pack: 'trash-strings', json: 'trash', path: 'trash', marker: 'previewDecodeFailed' },
  { pack: 'share-strings', json: 'share', path: 'share.access', marker: 'confirmHintWithLink_one' },
  { pack: 'account-strings', json: 'account', path: 'changePassword', marker: 'ssoOnlyNote' },
  { pack: 'tags-strings', json: 'tags', path: 'tags.suggestions', marker: 'meeting' },
  { pack: 'note-content-strings', json: 'note-content', path: 'note.zoom', marker: 'openDiagram' },
  { pack: 'file-text-strings', json: 'file-text', path: 'fileText.failed', marker: 'tooLargeBefore' },
];
// Lazy chunks that must not reach KaTeX through static imports: KaTeX loads only when a formula is drawn.
export const KATEX_FREE_CLOSURE_RES = [NOTEPAGE_RE, /^PublicNotePage-[A-Za-z0-9_-]+\.js$/, PRESENTATION_RE];
const STATIC_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*)["']\.\/([^"']+\.js)["']/g;

// Follows file names only: a shared chunk's __vite__mapDeps lists unrelated file names.
export function staticImportClosure(assetsDir, start) {
  const seen = new Set();
  const queue = [start];
  while (queue.length > 0) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    let source;
    try {
      source = readFileSync(join(assetsDir, name), 'utf8');
    } catch {
      continue;
    }
    for (const match of source.matchAll(STATIC_IMPORT_RE)) queue.push(match[1]);
  }
  return seen;
}

export function checkBundleSize(assetsDir, { maxEntryBytes = MAX_ENTRY_BYTES } = {}) {
  let names;
  try {
    names = readdirSync(assetsDir);
  } catch {
    throw new Error(`讀不到 ${assetsDir}——先跑 pnpm build（本檢查只能在 build 產物上執行）`);
  }

  const entries = names.filter(name => ENTRY_RE.test(name));
  if (entries.length !== 1) {
    throw new Error(`預期恰一個 entry chunk（index-<hash>.js），實得 ${entries.length}：[${entries.join(', ')}]`);
  }
  const entryName = entries[0];
  const entryBytes = statSync(join(assetsDir, entryName)).size;
  if (entryBytes > maxEntryBytes) {
    throw new Error(
      `entry chunk ${entryName} 是 ${entryBytes} bytes，超過上限 ${maxEntryBytes}——` +
        `最可能的原因是 NotePage/BlockNote 被靜態 import 回首包（issue #19 的迴歸）`
    );
  }

  const notePageChunks = names.filter(name => NOTEPAGE_RE.test(name));
  if (notePageChunks.length === 0) {
    throw new Error(
      `找不到 NotePage 的 lazy chunk（NotePage-<hash>.js）——lazy split 被拿掉了，` +
        `或 rollup 改了 chunk 命名慣例（後者請更新本檢查的 pattern，不要刪檢查）`
    );
  }

  const mermaidChunks = names.filter(name => MERMAID_RE.test(name));
  if (mermaidChunks.length === 0) {
    throw new Error(
      `找不到 mermaid 的 lazy chunk（mermaid.core-<hash>.js）——最可能的原因是有人在 ` +
        `\`lib/mermaid.ts\` 以外的地方靜態 import 了 mermaid，使它被併進 NotePage/entry chunk ` +
        `（issue #94 的迴歸）；若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }

  const shikiChunks = names.filter(name => SHIKI_RE.test(name));
  if (shikiChunks.length === 0) {
    throw new Error(
      `找不到 shiki 的 lazy chunk（shiki-<hash>.js）——最可能的原因是有人在 ` +
        `\`lib/code-highlight.ts\` 以外的地方靜態 import 了 shiki，使它被併回 entry/NotePage ` +
        `（issue #96 的迴歸）；若是 chunk 命名變了（vite.config.ts 的 chunkFileNames），請同步更新 pattern，不要刪檢查`
    );
  }

  const adminSectionsChunks = names.filter(name => ADMINSECTIONS_RE.test(name));
  if (adminSectionsChunks.length === 0) {
    throw new Error(
      `找不到站台管理區塊的 lazy chunk（AdminSections-<hash>.js）——最可能的原因是有人在 App.tsx 的 ` +
        `\`lazy(() => import("./components/admin/AdminSections"))\` 以外靜態 import 了它或它重新匯出的區塊元件，使它們被併回 entry ` +
        `（issue #201／#247 的迴歸）；若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }

  const versionsChunks = names.filter(name => VERSIONS_RE.test(name));
  if (versionsChunks.length === 0) {
    throw new Error(
      `找不到版本歷史的 lazy chunk（VersionsLazy-<hash>.js）——最可能的原因是 ` +
        `整組版本歷史（含 diff 套件）被併回 NotePage／entry，或 rollup 改了 chunk 命名慣例（請更新本檢查的 pattern，不要刪檢查）；` +
        `單一元件被靜態 import 不會讓這個 chunk 消失，那一形由 VERSIONS_MARKERS 檢查負責`
    );
  }

  const presentationChunks = names.filter(name => PRESENTATION_RE.test(name));
  if (presentationChunks.length === 0) {
    throw new Error(
      `找不到簡報層的 lazy chunk（PresentationOverlay-<hash>.js）——最可能的原因是有人在 present/lazy.ts 以外 ` +
        `靜態 import 了 PresentationOverlay（issue #229 的迴歸）；若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }

  const trashChunks = names.filter(name => TRASHLAZY_RE.test(name));
  if (trashChunks.length === 0) {
    throw new Error(
      `找不到垃圾桶 tab 的 lazy chunk（TrashLazy-<hash>.js）——最可能的原因是 TrashPanel／TrashFooter 被 ` +
        `\`lazy(() => import("@/components/sidebar/TrashLazy"))\` 以外的地方靜態 import、整組併回 entry（#181）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }

  const selectChunks = names.filter(name => SELECTLAZY_RE.test(name));
  if (selectChunks.length === 0) {
    throw new Error(
      `找不到一般 tab 選取模式的 lazy chunk（SelectLazy-<hash>.js）——最可能的原因是選取 UI 被 ` +
        `\`lazy(() => import("@/components/sidebar/SelectLazy"))\` 以外的地方靜態 import、整組併回 entry（#181 PR-2c）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(SELECT_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含選取字串包的鍵名 ${SELECT_I18N_MARKER}——\`@/i18n/select-strings\`（或 import 它的選取模組）` +
        `被首包靜態 import；選取 UI 只能經 SelectLazy 載入（#181 PR-2c）`
    );
  }
  for (const [marker, pack] of [[AUTHORIZE_I18N_MARKER, 'authorize-strings'], [AUTH_PAGES_I18N_MARKER, 'auth-pages-strings']]) {
    if (readFileSync(join(assetsDir, entryName), 'utf8').includes(marker)) {
      throw new Error(`entry chunk ${entryName} 含字串包的鍵名 ${marker}——\`@/i18n/${pack}\`（或 import 它的 lazy 頁面）被首包靜態 import`);
    }
  }
  const entrySource = readFileSync(join(assetsDir, entryName), 'utf8');
  const managementHit = MANAGEMENT_I18N_MARKERS.find(marker => entrySource.includes(marker));
  if (managementHit) {
    throw new Error(
      `entry chunk ${entryName} 含站台管理／設定字串包的鍵名 ${managementHit}——\`@/i18n/management-strings\`（或 import 它的設定／管理模組）` +
        `被首包靜態 import；這些 UI 只能經 lazy chunk 載入（首包瘦身）`
    );
  }
  const managementChunks = names.filter(name => MANAGEMENT_STRINGS_RE.test(name));
  if (managementChunks.length === 0) {
    throw new Error(
      `找不到站台管理／設定字串包的 lazy chunk（management-strings-<hash>.js）——最可能的原因是字串包被併進別的 chunk，` +
        `或 \`@/i18n/management-strings\` 沒人 import；若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  const managementMissing = MANAGEMENT_I18N_MARKERS.filter(
    marker => !managementChunks.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(marker))
  );
  if (managementMissing.length > 0) {
    throw new Error(`字串包 chunk [${managementChunks.join(', ')}] 不含鍵名 [${managementMissing.join(', ')}]——management.*.json 的內容沒進包（或鍵改名了，請同步更新 MANAGEMENT_I18N_MARKERS）`);
  }

  const folderChunks = names.filter(name => FOLDERLAZY_RE.test(name));
  if (folderChunks.length === 0) {
    throw new Error(
      `找不到資料夾對話框的 lazy chunk（FolderLazy-<hash>.js）——最可能的原因是對話框被 ` +
        `\`lazy(() => import("@/components/sidebar/FolderLazy"))\` 以外的地方靜態 import、整組併回 entry（資料夾 PR-3b）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(FOLDER_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含資料夾字串包的鍵名 ${FOLDER_I18N_MARKER}——\`@/i18n/folder-strings\`（或 import 它的資料夾對話框模組）` +
        `被首包靜態 import；資料夾對話框只能經 FolderLazy 載入（資料夾 PR-3b）`
    );
  }

  const shortcutsChunks = names.filter(name => SHORTCUTSLAZY_RE.test(name));
  if (shortcutsChunks.length === 0) {
    throw new Error(
      `找不到快捷鍵介紹頁的 lazy chunk（ShortcutsLazy-<hash>.js）——最可能的原因是清單／字串包／鍵面被 ` +
        `\`lazy(() => import("@/components/shortcuts/ShortcutsLazy"))\` 以外的地方靜態 import、整組併回 entry（快捷鍵介紹）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(SHORTCUTS_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含快捷鍵字串包的鍵名 ${SHORTCUTS_I18N_MARKER}——\`@/i18n/shortcuts-strings\`（或 import 它的清單／內容模組）` +
        `被首包靜態 import；快捷鍵介紹頁的內容只能經 ShortcutsLazy 載入（快捷鍵介紹）`
    );
  }

  const tourChunks = names.filter(name => TOURLAZY_RE.test(name));
  if (tourChunks.length === 0) {
    throw new Error(
      `找不到功能導覽的 lazy chunk（TourLazy-<hash>.js）——最可能的原因是導覽模組被 ` +
        `TourProvider 的 \`import("./TourLazy")\` 以外的地方靜態 import、整組併回 entry（功能導覽）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(TOUR_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含導覽字串包的鍵名 ${TOUR_I18N_MARKER}——\`@/i18n/tour-strings\`（或 import 它的導覽模組）` +
        `被首包靜態 import；功能導覽只能經 TourLazy 載入（功能導覽）`
    );
  }

  if (entrySource.includes(TAGS_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含標籤管理字串包的鍵名 ${TAGS_I18N_MARKER}——\`@/i18n/tags-strings\`（或 import 它的標籤管理模組）被首包靜態 import；標籤管理字串只能經 lazy chunk 載入`
    );
  }

  if (entrySource.includes(GROUPS_ADMIN_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含群組設定字串包的鍵名 ${GROUPS_ADMIN_I18N_MARKER}——\`@/i18n/groups-admin-strings\`（或 import 它的群組設定模組）被首包靜態 import；群組設定字串只能經 lazy chunk 載入`
    );
  }

  if (entrySource.includes(KNOWLEDGE_INDEX_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含知識索引頁字串包的鍵名 ${KNOWLEDGE_INDEX_I18N_MARKER}——\`@/i18n/knowledge-index-strings\`（或 import 它的索引頁模組）被首包靜態 import；索引頁字串只能經 lazy chunk 載入`
    );
  }

  if (entrySource.includes(HELP_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含說明頁的字串鍵名 ${HELP_I18N_MARKER}——說明頁的內容與字串包只能經 ShortcutsLazy 載入`
    );
  }
  // Static import closure instead of the file alone: the tour string pack is shared with TourLazy, so rollup extracts a shared chunk
  // and ShortcutsLazy keeps only an import line.
  for (const chunk of shortcutsChunks) {
    for (const reached of staticImportClosure(assetsDir, chunk)) {
      const leaked = TOURLAZY_RE.test(reached) ? reached : readFileSync(join(assetsDir, reached), 'utf8').includes(TOUR_I18N_MARKER) ? TOUR_I18N_MARKER : undefined;
      if (leaked !== undefined) {
        throw new Error(
          `說明視窗的 chunk ${chunk} 靜態 import 到導覽的東西（${leaked}，經 ${reached}）——說明視窗只能經首包的 \`useTour()\` 開始導覽，` +
            `不得 import 導覽模組或導覽字串包（\`@/i18n/tour-strings\`）`
        );
      }
    }
  }

  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(MOBILE_TOOLBAR_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含手機編輯工具列字串包的鍵名 ${MOBILE_TOOLBAR_I18N_MARKER}——\`@/i18n/mobile-toolbar-strings\`（或 import 它的工具列模組）` +
        `被首包靜態 import；手機編輯工具列只能放在 NotePage chunk`
    );
  }
  if (entrySource.includes(UPLOAD_PRECHECK_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含上傳預檢文案字串包的鍵名 ${UPLOAD_PRECHECK_I18N_MARKER}——\`@/i18n/upload-precheck-strings\`（或 import 它的預檢模組）` +
        `被首包靜態 import；上傳預檢只能放在 NotePage chunk`
    );
  }
  if (entrySource.includes(UPLOAD_BLOCK_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含上傳區塊字串包的鍵名 ${UPLOAD_BLOCK_I18N_MARKER}——\`@/i18n/upload-block-strings\`（或 import 它的區塊／檔案面板模組）` +
        `被首包靜態 import；上傳區塊只能放在 NotePage chunk`
    );
  }
  if (entrySource.includes(AI_EDITS_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含 AI 修改紀錄字串包的鍵名 ${AI_EDITS_I18N_MARKER}——\`@/i18n/ai-edits-strings\`（或 import 它的 AiEditsDialog）` +
        `被首包靜態 import；AI 修改紀錄只能放在 NotePage chunk`
    );
  }
  if (entrySource.includes(COMMENT_TOOLBAR_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含選取工具列留言按鈕字串包的鍵名 ${COMMENT_TOOLBAR_I18N_MARKER}——\`@/i18n/comment-toolbar-strings\`（或 import 它的工具列模組）` +
        `被首包靜態 import；選取工具列只能放在 NotePage chunk`
    );
  }

  const commentsChunks = names.filter(name => COMMENTSLAZY_RE.test(name));
  if (commentsChunks.length === 0) {
    throw new Error(
      `找不到留言面板的 lazy chunk（CommentsLazy-<hash>.js）——最可能的原因是留言面板被 ` +
        `\`lazy(() => import("@/components/comments/CommentsLazy"))\` 以外的地方靜態 import、整組併回 NotePage／entry；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  for (const name of [entryName, ...notePageChunks]) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(COMMENTS_I18N_MARKER)) {
      throw new Error(
        `${name} 含留言字串包的鍵名 ${COMMENTS_I18N_MARKER}——\`@/i18n/comments-strings\`（或 import 它的留言模組）被靜態 import；` +
          `留言面板與字串包只能經 CommentsLazy 載入`
      );
    }
  }
  const commentsReach = commentsChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  if (!commentsReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(COMMENTS_I18N_MARKER))) {
    throw new Error(
      `留言面板的 chunk [${commentsChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${COMMENTS_I18N_MARKER}——留言字串包沒跟著面板載入` +
        `（或鍵改名了，請同步更新 COMMENTS_I18N_MARKER）`
    );
  }

  const referencesChunks = names.filter(name => REFERENCESLAZY_RE.test(name));
  if (referencesChunks.length === 0) {
    throw new Error(
      `找不到參考資料面板的 lazy chunk（ReferencesLazy-<hash>.js）——最可能的原因是參考資料面板被 ` +
        `\`lazy(() => import("@/components/references/ReferencesLazy"))\` 以外的地方靜態 import、整組併回 NotePage／entry；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  for (const name of [entryName, ...notePageChunks]) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(REFERENCES_I18N_MARKER)) {
      throw new Error(
        `${name} 含參考資料字串包的鍵名 ${REFERENCES_I18N_MARKER}——\`@/i18n/references-strings\`（或 import 它的參考資料模組）被靜態 import；` +
          `參考資料面板與字串包只能經 ReferencesLazy 載入`
      );
    }
  }
  const referencesReach = referencesChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  if (!referencesReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(REFERENCES_I18N_MARKER))) {
    throw new Error(
      `參考資料面板的 chunk [${referencesChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${REFERENCES_I18N_MARKER}——參考資料字串包沒跟著面板載入` +
        `（或鍵改名了，請同步更新 REFERENCES_I18N_MARKER）`
    );
  }

  const editSuggestionsChunks = names.filter(name => EDIT_SUGGESTIONS_RE.test(name));
  if (!editSuggestionsChunks.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(EDIT_SUGGESTIONS_MARKER))) {
    throw new Error(
      `找不到含 ${EDIT_SUGGESTIONS_MARKER} 的筆記建議層 lazy chunk（EditSuggestionsLayer-<hash>.js）——最可能的原因是它被 ` +
        `EditSuggestionsLazy 的 \`lazy()\` 以外的地方靜態 import、併回 NotePage；若是 rollup 改了 chunk 命名慣例或鍵改名了，請更新本檢查，不要刪檢查`
    );
  }
  // Rollup may split the note view out of NotePage, so everything a note loads statically is searched.
  for (const name of new Set([entryName, ...notePageChunks].flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]))) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(EDIT_SUGGESTIONS_MARKER)) {
      throw new Error(`${name} 含筆記建議層的 marker ${EDIT_SUGGESTIONS_MARKER}——建議層被靜態 import；沒有建議的筆記不得下載它，只能經 EditSuggestionsLazy 載入`);
    }
  }

  const chatChunks = names.filter(name => CHATLAZY_RE.test(name));
  if (chatChunks.length === 0) {
    throw new Error(
      `找不到 AI 對話的 lazy chunk（ChatLazy-<hash>.js）——最可能的原因是對話頁或側欄對話面板被 ` +
        `\`lazy(() => import("@/components/chat/ChatLazy"))\` 以外的地方靜態 import、整組併回 entry；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  for (const name of [entryName, ...notePageChunks]) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(CHAT_I18N_MARKER)) {
      throw new Error(
        `${name} 含 AI 對話字串包的鍵名 ${CHAT_I18N_MARKER}——\`@/i18n/chat-strings\`（或 import 它的對話模組）被靜態 import；` +
          `對話介面與字串包只能經 ChatLazy 載入`
      );
    }
  }
  for (const name of [entryName, ...notePageChunks]) {
    const hit = readFileSync(join(assetsDir, name), 'utf8').match(CHAT_KEY_RE);
    if (hit) {
      throw new Error(
        `${name} 含 AI 對話介面的字串鍵（${hit[0]}…）——對話元件被靜態 import；對話介面只能經 ChatLazy 載入`
      );
    }
  }
  const chatReach = chatChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  if (!chatReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(CHAT_I18N_MARKER))) {
    throw new Error(
      `AI 對話的 chunk [${chatChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${CHAT_I18N_MARKER}——對話字串包沒跟著對話介面載入` +
        `（或鍵改名了，請同步更新 CHAT_I18N_MARKER）`
    );
  }
  const eagerReach = new Set([entryName, ...notePageChunks].flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]));
  for (const name of eagerReach) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(MARKDOWN_IT_MARKER)) {
      throw new Error(
        `${name} 含 markdown-it 的規則名 ${MARKDOWN_IT_MARKER}——AI 對話回答的 Markdown 解析器（\`components/chat/answer-markdown.ts\`）被靜態 import；` +
          `markdown-it 只能經 ChatLazy 載入`
      );
    }
  }
  if (!chatReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(MARKDOWN_IT_MARKER))) {
    throw new Error(
      `AI 對話的 chunk [${chatChunks.join(', ')}] 與它靜態 import 的 chunk 都不含 markdown-it 的規則名 ${MARKDOWN_IT_MARKER}——回答的 Markdown 解析器沒跟著對話介面載入` +
        `（或 markdown-it 改了規則名，請同步更新 MARKDOWN_IT_MARKER）`
    );
  }
  const chatReferencesHit = chatReach.find(
    name => REFERENCESLAZY_RE.test(name) || readFileSync(join(assetsDir, name), 'utf8').includes(REFERENCES_I18N_MARKER)
  );
  if (chatReferencesHit) {
    throw new Error(
      `AI 對話的 chunk [${chatChunks.join(', ')}] 靜態 import 到參考資料面板的東西（${chatReferencesHit}）——對話頁只能經 ` +
        `\`lazy(() => import("@/components/references/ReferencesLazy"))\` 載入參考資料面板，不得靜態 import 它或它的字串包`
    );
  }

  for (const name of [entryName, ...notePageChunks]) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(SPACE_LIBRARY_I18N_MARKER)) {
      throw new Error(
        `${name} 含空間資料庫字串包的鍵名 ${SPACE_LIBRARY_I18N_MARKER}——\`@/i18n/space-library-strings\` 被 entry 或 NotePage 靜態 import；空間資料庫字串包只能由管理頁的 lazy chunk 載入`
      );
    }
  }

  const notificationsChunks = names.filter(name => NOTIFICATIONSLAZY_RE.test(name));
  if (notificationsChunks.length === 0) {
    throw new Error(
      `找不到通知清單的 lazy chunk（NotificationsLazy-<hash>.js）——最可能的原因是通知清單被 ` +
        `\`lazy(() => import("@/components/notifications/NotificationsLazy"))\` 以外的地方靜態 import、整組併回 entry；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  for (const name of [entryName, ...notePageChunks]) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(NOTIFICATIONS_I18N_MARKER)) {
      throw new Error(
        `${name} 含通知字串包的鍵名 ${NOTIFICATIONS_I18N_MARKER}——\`@/i18n/notifications-strings\`（或 import 它的通知清單模組）被靜態 import；` +
          `通知清單與字串包只能經 NotificationsLazy 載入`
      );
    }
  }
  const notificationsReach = notificationsChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  if (!notificationsReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(NOTIFICATIONS_I18N_MARKER))) {
    throw new Error(
      `通知清單的 chunk [${notificationsChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${NOTIFICATIONS_I18N_MARKER}——通知字串包沒跟著清單載入` +
        `（或鍵改名了，請同步更新 NOTIFICATIONS_I18N_MARKER）`
    );
  }

  if (!names.some(name => PUSH_RUNTIME_RE.test(name))) {
    throw new Error(
      `找不到瀏覽器通知同步的 lazy chunk（push-runtime-<hash>.js）——最可能的原因是 \`@/lib/push-runtime\` 被 \`import()\` 以外的地方靜態 import、整組併回 entry；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  if (entrySource.includes(PUSH_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含瀏覽器通知字串包的鍵名 ${PUSH_I18N_MARKER}——\`@/i18n/push-strings\`（或 import 它的詢問卡／設定區模組）被首包靜態 import；` +
        `瀏覽器通知的字串與介面只能經 lazy chunk 載入`
    );
  }

  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(UPLOAD_RUNNER_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含上傳執行模組的字串 ${JSON.stringify(UPLOAD_RUNNER_MARKER)}——\`@/uploads/upload-runner\` 被首包靜態 import；` +
        `上傳指示只能用 import() 取用它（它帶著協作連線與 BlockNote schema）`
    );
  }
  const uploadsChunks = names.filter(name => UPLOADSLAZY_RE.test(name));
  if (uploadsChunks.length === 0) {
    throw new Error(
      `找不到上傳清單的 lazy chunk（UploadsLazy-<hash>.js）——最可能的原因是上傳清單被 ` +
        `\`lazy(() => import("@/components/uploads/UploadsLazy"))\` 以外的地方靜態 import、整組併回 entry；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  for (const name of [entryName, ...notePageChunks]) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(UPLOAD_LIST_I18N_MARKER)) {
      throw new Error(
        `${name} 含上傳清單字串包的鍵名 ${UPLOAD_LIST_I18N_MARKER}——\`@/i18n/upload-list-strings\`（或 import 它的上傳清單模組）被靜態 import；` +
          `上傳清單與字串包只能經 UploadsLazy 載入`
      );
    }
  }
  const uploadsReach = uploadsChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  if (!uploadsReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(UPLOAD_LIST_I18N_MARKER))) {
    throw new Error(
      `上傳清單的 chunk [${uploadsChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${UPLOAD_LIST_I18N_MARKER}——上傳清單字串包沒跟著清單載入` +
        `（或鍵改名了，請同步更新 UPLOAD_LIST_I18N_MARKER）`
    );
  }

  const searchGroupsChunks = names.filter(name => SEARCHGROUPSLAZY_RE.test(name));
  if (searchGroupsChunks.length === 0) {
    throw new Error(
      `找不到側欄搜尋結果區的 lazy chunk（SearchGroupsLazy-<hash>.js）——最可能的原因是搜尋結果區被 ` +
        `\`lazy(() => import("@/components/sidebar/search-groups/SearchGroupsLazy"))\` 以外的地方靜態 import、整組併回 entry（#93 PR2）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }
  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(BODY_SEARCH_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含搜尋結果區的 marker ${BODY_SEARCH_MARKER}——搜尋結果（或 import 它的模組）` +
        `被首包靜態 import；搜尋結果區只能經 SearchGroupsLazy 載入（#93 PR2）`
    );
  }
  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(SEARCH_RESULTS_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含搜尋結果字串包的鍵名 ${SEARCH_RESULTS_I18N_MARKER}——\`@/i18n/search-results-strings\`（或 import 它的模組）被首包靜態 import；` +
        `搜尋結果字串包只能經 SearchGroupsLazy 載入`
    );
  }
  const searchGroupsReach = searchGroupsChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  if (!searchGroupsReach.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(SEARCH_RESULTS_I18N_MARKER))) {
    throw new Error(
      `搜尋結果區的 chunk [${searchGroupsChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${SEARCH_RESULTS_I18N_MARKER}——搜尋結果字串包沒跟著搜尋結果載入` +
        `（或鍵改名了，請同步更新 SEARCH_RESULTS_I18N_MARKER）`
    );
  }

  if (!names.some(name => ICONS_EXTRA_RE.test(name))) {
    throw new Error(`找不到 icons-extra-<hash>.js——只被 lazy UI 用的圖示被併回 entry，或 rollup 改了 chunk 命名慣例（請更新本檢查的 pattern，不要刪檢查）`);
  }
  const groupDialogChunks = {};
  for (const dialog of GROUP_LAZY_DIALOGS) {
    const chunks = names.filter(name => dialog.re.test(name));
    if (chunks.length === 0) {
      throw new Error(
        `找不到 ${dialog.name} 的 lazy chunk（${dialog.name}-<hash>.js）——最可能的原因是它被 lazy() 動態 import 以外的地方靜態 import、併回 entry；` +
          `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
      );
    }
    if (readFileSync(join(assetsDir, entryName), 'utf8').includes(dialog.marker)) {
      throw new Error(
        `entry chunk ${entryName} 含 ${dialog.name} 的 marker ${dialog.marker}——${dialog.name}（或 import 它的模組）被首包靜態 import；它只能經 lazy 載入`
      );
    }
    const missing = !chunks.some(name => readFileSync(join(assetsDir, name), 'utf8').includes(dialog.marker));
    if (missing) {
      throw new Error(`${dialog.name} chunk [${chunks.join(', ')}] 不含 marker ${dialog.marker}——對話框的內容沒進這個 chunk（或 marker 改名了，請同步更新 GROUP_LAZY_DIALOGS）`);
    }
    groupDialogChunks[dialog.name] = chunks;
  }

  if (readFileSync(join(assetsDir, entryName), 'utf8').includes(AVATAR_IMAGE_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含頭貼影像模組的 marker ${AVATAR_IMAGE_MARKER}——\`avatars/encode.ts\`（或 import 它的模組）` +
        `被首包靜態 import；解碼／編碼不得進首包`
    );
  }
  const avatarMarkerHits = names.filter(n => n.endsWith('.js') && readFileSync(join(assetsDir, n), 'utf8').includes(AVATAR_IMAGE_MARKER));
  const avatarStray = avatarMarkerHits.filter(n => !AVATAR_ENCODE_RE.test(n));
  if (avatarStray.length > 0) {
    throw new Error(
      `${avatarStray.join(', ')} 含頭貼影像模組的 marker ${AVATAR_IMAGE_MARKER}——\`avatars/encode.ts\` 被 \`import("@/avatars/encode")\` 以外的地方靜態 import，` +
        `併進了這個 chunk（解碼／編碼不再是按儲存才下載的獨立 chunk）`
    );
  }
  const avatarEncodeChunks = avatarMarkerHits.filter(n => AVATAR_ENCODE_RE.test(n));
  if (avatarEncodeChunks.length === 0) {
    throw new Error(
      `找不到含 ${AVATAR_IMAGE_MARKER} 的 encode-<hash>.js——頭貼的解碼／編碼模組沒有成為獨立 chunk（裁切框的動態 import 被拿掉，或被靜態 import 併走）；` +
        `若是 rollup 改了 chunk 命名慣例，請更新本檢查的 pattern，不要刪檢查`
    );
  }

  // The marker misses encode becoming a shared chunk (two or more static users): it keeps the name encode-<hash>.js but downloads on page open.
  for (const name of names.filter(n => n.endsWith('.js'))) {
    const source = readFileSync(join(assetsDir, name), 'utf8');
    const staticEncode = [...source.matchAll(STATIC_IMPORT_RE)].map(m => m[1]).filter(n => avatarEncodeChunks.includes(n));
    if (staticEncode.length > 0) {
      throw new Error(
        `${name} 靜態 import 了 ${[...new Set(staticEncode)].join(', ')}——頭貼的解碼／編碼 chunk 只能經 \`import("@/avatars/encode")\` 在按儲存時才載入`
      );
    }
  }

  for (const name of names.filter(n => n.endsWith('.js') && !PRESENTATION_RE.test(n))) {
    if (readFileSync(join(assetsDir, name), 'utf8').includes(REVEAL_MARKER)) {
      throw new Error(
        `${name} 含 ${REVEAL_MARKER}——reveal.js 被簡報 lazy 鏈以外的地方靜態 import（issue #229：reveal 只能經 ` +
          `present/lazy.ts → PresentationOverlay 載入）`
      );
    }
  }

  for (const chunk of presentationChunks) {
    const shikiHits = [...staticImportClosure(assetsDir, chunk)].filter(n => SHIKI_RE.test(n) || SHIKI_BUNDLE_RE.test(n));
    if (shikiHits.length > 0) {
      throw new Error(
        `簡報層 chunk ${chunk} 的靜態 import 閉包碰到 shiki：[${shikiHits.join(', ')}]——shiki 只能經 ` +
          `lib/code-highlight.ts 的 import("shiki") 動態載入（issue #229 Q1）`
      );
    }
  }

  for (const name of names.filter(n => n.endsWith('.js') && !VERSIONS_RE.test(n))) {
    const source = readFileSync(join(assetsDir, name), 'utf8');
    const hit = VERSIONS_MARKERS.find(marker => source.includes(marker));
    if (hit) {
      throw new Error(
        `${name} 含版本歷史模組的字串 ${hit}——VersionsLazy 的元件被 \`lazy(() => import("@/components/versions/VersionsLazy"))\` ` +
          `以外的地方靜態 import，Rollup 把它搬進了這個 chunk（版本歷史＋diff 套件不再是按需下載）`
      );
    }
  }

  for (const cssName of names.filter(name => ENTRY_CSS_RE.test(name))) {
    const css = readFileSync(join(assetsDir, cssName), 'utf8');
    if (css.includes('.reveal-viewport')) {
      throw new Error(`entry CSS ${cssName} 含 .reveal-viewport——reveal.css 被靜態 import 進首包（issue #229 的迴歸）`);
    }
    const katexCss = KATEX_CSS_MARKERS.find(marker => css.includes(marker));
    if (katexCss) {
      throw new Error(`entry CSS ${cssName} 含 ${katexCss}——katex.min.css 被 \`lib/katex.ts\` 的 import("katex/dist/katex.min.css") 以外的地方靜態 import 進首包（#338）`);
    }
  }

  const jsNames = names.filter(n => n.endsWith('.js'));
  const katexStray = jsNames.filter(n => !KATEX_RE.test(n) && readFileSync(join(assetsDir, n), 'utf8').includes(KATEX_MARKER));
  if (katexStray.length > 0) {
    throw new Error(
      `${katexStray.join(', ')} 含 KaTeX 的字串 ${KATEX_MARKER}——katex 被 \`lib/katex.ts\` 的 import("katex") 以外的地方靜態 import，` +
        `Rollup 把它搬進了這個 chunk，或某個依賴把 KaTeX 內聯進自己的 chunk（數學式引擎不再是按需下載，#338）`
    );
  }
  const katexChunks = jsNames.filter(n => KATEX_RE.test(n) && readFileSync(join(assetsDir, n), 'utf8').includes(KATEX_MARKER));
  if (katexChunks.length === 0) {
    throw new Error(
      `找不到含 ${KATEX_MARKER} 的 katex-<hash>.js——KaTeX 沒有成為獨立 chunk，或 rollup 改了 chunk 命名慣例／KaTeX 改了錯誤字串；` +
        `請更新 KATEX_RE 或 KATEX_MARKER，不要刪檢查`
    );
  }
  // The marker misses katex-*.js becoming a statically imported shared chunk (it keeps its name and its marker).
  for (const start of [entryName, ...names.filter(n => KATEX_FREE_CLOSURE_RES.some(re => re.test(n)))]) {
    const reached = [...staticImportClosure(assetsDir, start)].filter(n => KATEX_RE.test(n));
    if (reached.length > 0) {
      throw new Error(`${start} 的靜態 import 閉包碰到 KaTeX：[${reached.join(', ')}]——KaTeX 只能經 \`lib/katex.ts\` 的 import("katex") 在畫公式時才載入（#338）`);
    }
  }

  if (entrySource.includes(MATH_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含數學式字串包的鍵名 ${MATH_I18N_MARKER}——\`@/i18n/math-strings\`（或 import 它的數學式模組）被首包靜態 import；數學式字串只能經 lazy chunk 載入（#338）`
    );
  }
  if (!jsNames.some(n => n !== entryName && readFileSync(join(assetsDir, n), 'utf8').includes(MATH_I18N_PACK_SHAPE))) {
    throw new Error(`沒有任何 lazy chunk 含數學式字串包的鍵值 ${MATH_I18N_PACK_SHAPE}——math.*.json 的內容沒進包（或鍵改名了，請同步更新 MATH_I18N_MARKER）`);
  }

  if (entrySource.includes(FRAME_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含 HTML 區塊字串包的鍵名 ${FRAME_I18N_MARKER}——\`@/i18n/frame-strings\`（或 import 它的 HTML 區塊模組）被首包靜態 import；HTML 區塊字串只能經 lazy chunk 載入（#695）`
    );
  }
  if (!jsNames.some(n => n !== entryName && readFileSync(join(assetsDir, n), 'utf8').includes(FRAME_I18N_PACK_SHAPE))) {
    throw new Error(`沒有任何 lazy chunk 含 HTML 區塊字串包的鍵值 ${FRAME_I18N_PACK_SHAPE}——frame.*.json 的內容沒進包（或鍵改名了，請同步更新 FRAME_I18N_MARKER）`);
  }

  if (entrySource.includes(NOTE_PAGE_I18N_MARKER)) {
    throw new Error(
      `entry chunk ${entryName} 含筆記頁字串包的鍵名 ${NOTE_PAGE_I18N_MARKER}——\`@/i18n/note-page-strings\`（或 import 它的筆記頁模組）被首包靜態 import；這些字串只能經 lazy chunk 載入`
    );
  }
  if (!jsNames.some(n => n !== entryName && readFileSync(join(assetsDir, n), 'utf8').includes(NOTE_PAGE_I18N_PACK_SHAPE))) {
    throw new Error(`沒有任何 lazy chunk 含筆記頁字串包的鍵值 ${NOTE_PAGE_I18N_PACK_SHAPE}——note-page.*.json 的內容沒進包（或鍵改名了，請同步更新 NOTE_PAGE_I18N_MARKER）`);
  }

  for (const { pack, json, marker } of LAZY_STRING_PACKS) {
    const shape = `${marker}:"`;
    if (entrySource.includes(shape)) {
      throw new Error(
        `entry chunk ${entryName} 含字串包 ${pack} 的鍵值 ${shape}——\`@/i18n/${pack}\`（或 import 它的模組）被首包靜態 import，或這個鍵被搬回 en.json／zh-TW.json；這些字串只能經 lazy chunk 載入`
      );
    }
    if (!jsNames.some(n => n !== entryName && readFileSync(join(assetsDir, n), 'utf8').includes(shape))) {
      throw new Error(`沒有任何 lazy chunk 含字串包 ${pack} 的鍵值 ${shape}——${json}.*.json 的內容沒進包（或鍵改名了，請同步更新 LAZY_STRING_PACKS）`);
    }
  }

  return { entryName, entryBytes, notePageChunks, mermaidChunks, shikiChunks, adminSectionsChunks, versionsChunks, presentationChunks, trashChunks, selectChunks, folderChunks, shortcutsChunks, tourChunks, managementChunks, searchGroupsChunks, commentsChunks, referencesChunks, chatChunks, notificationsChunks, uploadsChunks, avatarEncodeChunks, groupDialogChunks, katexChunks };
}

// Separate from checkBundleSize: its fixtures stand in for NotePage with a bare chunk.
export function checkNotePageStringPacks(assetsDir, notePageChunks) {
  const reach = notePageChunks.flatMap(chunk => [...staticImportClosure(assetsDir, chunk)]);
  const sources = reach.map(name => readFileSync(join(assetsDir, name), 'utf8'));
  for (const marker of NOTEPAGE_STRING_MARKERS) {
    if (!sources.some(source => source.includes(marker))) {
      throw new Error(
        `NotePage 的 chunk [${notePageChunks.join(', ')}] 與它靜態 import 的 chunk 都不含鍵名 ${marker}——筆記頁用到的字串包沒跟著載入` +
          `（或鍵改名了，請同步更新 NOTEPAGE_STRING_MARKERS）`
      );
    }
  }
}

// Looks at the dist root, not assets/: the worker is served at a fixed URL so its scope is the whole site.
// Never add a fetch handler: it would let a stale worker serve old pages after a deploy.
export function checkServiceWorker(distDir) {
  let source;
  try {
    source = readFileSync(join(distDir, 'sw.js'), 'utf8');
  } catch {
    throw new Error(`dist 根目錄沒有 sw.js（${distDir}）——service worker 沒建出來，或建到別處去了`);
  }
  if (/(^|[;}])\s*(import\s*[{*"']|import\s+\w|export\b)/m.test(source)) {
    throw new Error('sw.js 含頂層 import／export：它必須是 classic script（iife），不能是 ES module');
  }
  const compact = source.replace(/\s+/g, '');
  if (/addEventListener\((["'`])fetch\1/.test(compact) || /\bonfetch\b/.test(compact)) {
    throw new Error('sw.js 含 fetch handler：service worker 不能攔截 fetch（舊頁面會在部署後被釘住）');
  }
  if (source.includes('process.env')) {
    throw new Error('sw.js 含 process.env：worker 裡沒有 process，建置時要 define 掉');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const assetsDir = join(process.cwd(), 'apps', 'web', 'dist', 'assets');
  try {
    const result = checkBundleSize(assetsDir);
    checkNotePageStringPacks(assetsDir, result.notePageChunks);
    checkServiceWorker(join(process.cwd(), 'apps', 'web', 'dist'));
    console.log(
      `bundle OK：entry ${result.entryName} = ${result.entryBytes} bytes（上限 ${MAX_ENTRY_BYTES}）；` +
        `lazy chunk：${result.notePageChunks.join(', ')}、${result.mermaidChunks.join(', ')}、${result.shikiChunks.join(', ')}、` +
        `${result.adminSectionsChunks.join(', ')}、${result.versionsChunks.join(', ')}、${result.presentationChunks.join(', ')}、${result.trashChunks.join(', ')}、` +
        `${result.selectChunks.join(', ')}（entry 不含 ${SELECT_I18N_MARKER}）、` +
        `${result.folderChunks.join(', ')}（entry 不含 ${FOLDER_I18N_MARKER}）、` +
        `${result.shortcutsChunks.join(', ')}（entry 不含 ${SHORTCUTS_I18N_MARKER}）、` +
        `${result.tourChunks.join(', ')}（entry 不含 ${TOUR_I18N_MARKER}）、` +
        `${result.managementChunks.join(', ')}（entry 不含 ${MANAGEMENT_I18N_MARKERS.join('、')}）、` +
        `${result.searchGroupsChunks.join(', ')}（entry 不含 ${BODY_SEARCH_MARKER}、${SEARCH_RESULTS_I18N_MARKER}）、` +
        `${result.commentsChunks.join(', ')}（entry 與 NotePage 不含 ${COMMENTS_I18N_MARKER}）、` +
        `${result.referencesChunks.join(', ')}（entry 與 NotePage 不含 ${REFERENCES_I18N_MARKER}）、` +
        `${result.chatChunks.join(', ')}（entry 與 NotePage 不含 ${CHAT_I18N_MARKER}、chat.* 字串鍵與 ${MARKDOWN_IT_MARKER}；不靜態 import 參考資料面板）、` +
        `${result.notificationsChunks.join(', ')}（entry 與 NotePage 不含 ${NOTIFICATIONS_I18N_MARKER}）、` +
        `${result.uploadsChunks.join(', ')}（entry 與 NotePage 不含 ${UPLOAD_LIST_I18N_MARKER}；entry 不含 ${JSON.stringify(UPLOAD_RUNNER_MARKER)}）、` +
        `NotePage 帶著 ${NOTEPAGE_STRING_MARKERS.join('、')}（entry 不含）、` +
        GROUP_LAZY_DIALOGS.map(d => `${result.groupDialogChunks[d.name].join(', ')}（entry 不含 ${d.marker}）、`).join('') +
        `${result.avatarEncodeChunks.join(', ')}（${AVATAR_IMAGE_MARKER} 只在這個 chunk，entry 與其他 chunk 都不含）、` +
        `${result.katexChunks.join(', ')}（${KATEX_MARKER} 只在這個 chunk，沒有 chunk 靜態 import 它；entry 不含 ${MATH_I18N_MARKER}）；` +
        `entry 不含 ${FRAME_I18N_MARKER}；` +
        `entry 不含 ${LAZY_STRING_PACKS.map(p => `${p.marker}（${p.pack}）`).join('、')}`
    );
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}
