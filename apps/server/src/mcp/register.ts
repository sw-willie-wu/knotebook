/**
 * Filtering `tools/list` is not a security boundary (a client can `tools/call` an unlisted
 * name); the real checks are the `require*Scope()` calls inside each write tool. The filter
 * only avoids advertising what can't be served.
 * Every tool must go through `runTool()` (it keeps raw exception messages out of the model's context); add new tool names to the `beforeTool` name sets
 * in the tests, or nothing guards the wrapping. Register as `.strict()` objects.
 * Call order matters: `registerTool` resets `listChanged` to `true`, so this runs before
 * `registerCapabilities` (guard: the `listChanged === false` case in `mcp-tools-list.test.ts`).
 *
 * Gate: tools that read the live doc register only with `collab && editing` (`canRead`).
 * Which side of the gate a tool belongs on is decided by "does it read a live doc", not by
 * which tool it resembles; tests catch a tool silently moving but not one placed wrongly.
 * `open_notes_as_files` is inside the gate: its token's export mounts the doc.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runTool, type RunToolCtx } from "./tool-result.js";
import { unreadNoticeFor, withUnreadField } from "./unread-notice.js";
import type { McpToolCtx } from "./context.js";
import { LIST_NOTES_DESCRIPTION, listNotes, listNotesInput, listNotesOutput } from "./tools/list-notes.js";
import {
  READ_NOTE_OUTLINE_DESCRIPTION,
  readNoteOutline,
  readNoteOutlineInput,
  readNoteOutlineOutput,
} from "./tools/read-note-outline.js";
import {
  READ_NOTE_SECTION_DESCRIPTION,
  readNoteSection,
  readNoteSectionInput,
  readNoteSectionOutput,
} from "./tools/read-note-section.js";
import { searchNotes, searchNotesDescription, searchNotesInputFor, searchNotesOutputFor } from "./tools/search-notes.js";
import {
  OPEN_NOTES_AS_FILES_DESCRIPTION_RO,
  OPEN_NOTES_AS_FILES_DESCRIPTION_RW,
  openNotesAsFiles,
  openNotesAsFilesInput,
  openNotesAsFilesOutputRo,
  openNotesAsFilesOutputRw,
} from "./tools/open-notes-as-files.js";
import { EDIT_NOTE_DESCRIPTION, editNote, editNoteInput, editNoteOutput } from "./tools/edit-note.js";
import { CREATE_NOTE_DESCRIPTION, createNote, createNoteInput, createNoteOutput } from "./tools/create-note.js";
import {
  COPY_NOTE_DESCRIPTION,
  COPY_NOTE_DESCRIPTION_NO_MOVE,
  copyNoteInput,
  copyNoteInputNoMove,
  copyNoteOutput,
  copyNoteTool,
} from "./tools/copy-note.js";
import {
  MOVE_NOTE_TO_GROUP_DESCRIPTION,
  moveNoteToGroupInput,
  moveNoteToGroupOutput,
  moveNoteToGroupTool,
} from "./tools/move-note-to-group.js";
import {
  CREATE_TRANSFER_TOKEN_DESCRIPTION_RO,
  CREATE_TRANSFER_TOKEN_DESCRIPTION_RW,
  createTransferToken,
  createTransferTokenInputRo,
  createTransferTokenInputRw,
  createTransferTokenOutput,
} from "./tools/create-transfer-token.js";
import {
  READ_NOTE_IMAGE_DESCRIPTION_SESSION,
  READ_NOTE_IMAGE_DESCRIPTION_TOKEN,
  readNoteImage,
  readNoteImageInput,
  readNoteImageOutput,
} from "./tools/read-note-image.js";
import {
  READ_NOTE_ATTACHMENT_DESCRIPTION,
  readNoteAttachment,
  readNoteAttachmentInput,
  readNoteAttachmentOutput,
} from "./tools/read-note-attachment.js";
import { LIST_TRASH_DESCRIPTION, listTrash, listTrashInput, listTrashOutput } from "./tools/list-trash.js";
import { DELETE_NOTE_DESCRIPTION, deleteNoteInput, deleteNoteOutput, deleteNoteTool } from "./tools/delete-note.js";
import { RESTORE_NOTE_DESCRIPTION, restoreNoteInput, restoreNoteOutput, restoreNoteTool } from "./tools/restore-note.js";
import { LIST_FOLDERS_DESCRIPTION, listFolders, listFoldersInput, listFoldersOutput } from "./tools/list-folders.js";
import { CREATE_FOLDER_DESCRIPTION, createFolderInput, createFolderTool, folderReplyOutput } from "./tools/create-folder.js";
import { RENAME_FOLDER_DESCRIPTION, renameFolderInput, renameFolderTool } from "./tools/rename-folder.js";
import { MOVE_FOLDER_DESCRIPTION, moveFolderInput, moveFolderTool } from "./tools/move-folder.js";
import {
  MOVE_NOTE_TO_FOLDER_DESCRIPTION,
  moveNoteToFolderInput,
  moveNoteToFolderOutput,
  moveNoteToFolderTool,
} from "./tools/move-note-to-folder.js";
import { DELETE_FOLDER_DESCRIPTION, deleteFolderInput, deleteFolderOutput, deleteFolderTool } from "./tools/delete-folder.js";
import { READ_COMMENTS_DESCRIPTION, readComments, readCommentsInput, readCommentsOutput } from "./tools/read-comments.js";
import { POST_COMMENT_DESCRIPTION, postCommentInput, postCommentOutput, postCommentTool } from "./tools/post-comment.js";
import { listNotificationsDescription, listNotificationsInput, listNotificationsOutput, listNotificationsTool } from "./tools/list-notifications.js";
import { listNoteReferencesDescription, listNoteReferencesInput, listNoteReferencesOutput, listNoteReferencesTool } from "./tools/list-note-references.js";
import { LIST_SPACE_ITEMS_DESCRIPTION, listSpaceItemsInput, listSpaceItemsOutput, listSpaceItemsTool } from "./tools/list-space-items.js";
import {
  addNoteReferenceDescription,
  addNoteReferenceInput,
  addNoteReferenceOutput,
  addNoteReferenceTool,
} from "./tools/add-note-reference.js";
import { addLinkReferenceDescription, addLinkReferenceInput, addLinkReferenceOutput, addLinkReferenceTool } from "./tools/add-link-reference.js";
import {
  removeNoteReferenceDescription,
  removeNoteReferenceInput,
  removeNoteReferenceOutput,
  removeNoteReferenceTool,
} from "./tools/remove-note-reference.js";
import { canDeleteNotes, canMoveNotes, canWriteNotes } from "./write-scope.js";

/** Token path only (the signed token binds to a parent credential). Shared with `routes/mcp.ts` so instructions never mention a tool that isn't listed. */
export function hasOpenNotesAsFiles(ctx: Pick<McpToolCtx, "authKind" | "collab" | "editing">): boolean {
  return ctx.authKind === "token" && Boolean(ctx.collab && ctx.editing);
}

/** Whether the collab-backed tools (outline, section, edit, comment reading) are registered; shared with `routes/mcp.ts` for the same reason. */
export function hasCollabReadTools(ctx: Pick<McpToolCtx, "collab" | "editing">): boolean {
  return Boolean(ctx.collab && ctx.editing);
}

export function registerMcpTools(server: McpServer, ctx: McpToolCtx): void {
  // This filter is not the security boundary. The registry is the tool list, so the write
  // check's `insufficient_scope` is dead over HTTP (don't pin it in integration tests; same for
  // move_note_to_group's move check), except `copy_note` with `group_id`.
  const canWrite = canWriteNotes(ctx);
  const canMove = canMoveNotes(ctx);
  const canDelete = canDeleteNotes(ctx);
  const canRead = hasCollabReadTools(ctx);
  // A session's notifications are the person's, shown by the web app's bell, so only an agent's credential gets the notice.
  const run: RunToolCtx = ctx.authKind === "token" ? { log: ctx.log, hooks: ctx.hooks, unreadNotice: () => unreadNoticeFor(ctx) } : ctx;
  // Every output schema declares the notice's field, so the SDK's and clients' checks accept a result that carries it.
  const register: McpServer["registerTool"] =
    ctx.authKind === "token"
      ? ((name, config, cb) => server.registerTool(name, { ...config, outputSchema: withUnreadField(config.outputSchema) }, cb)) as McpServer["registerTool"]
      : server.registerTool.bind(server);

  register(
    "list_notes",
    { description: LIST_NOTES_DESCRIPTION, inputSchema: z.object(listNotesInput).strict(), outputSchema: listNotesOutput },
    async args => runTool("list_notes", run, () => listNotes(args, ctx))
  );

  register(
    "search_notes",
    {
      description: searchNotesDescription(canRead, ctx.attachmentText !== null),
      inputSchema: z.object(searchNotesInputFor(ctx.attachmentText !== null)).strict(),
      outputSchema: searchNotesOutputFor(canRead, ctx.attachmentText !== null),
    },
    async args => runTool("search_notes", run, () => searchNotes(args, ctx))
  );

  // A block, not an early return: an early return would silently gate any later tool that doesn't need collab.
  if (canRead) {
    register(
      "read_note_outline",
      {
        description: READ_NOTE_OUTLINE_DESCRIPTION,
        inputSchema: z.object(readNoteOutlineInput).strict(),
        outputSchema: readNoteOutlineOutput,
      },
      async args => runTool("read_note_outline", run, () => readNoteOutline(args, ctx))
    );

    register(
      "read_note_section",
      {
        description: READ_NOTE_SECTION_DESCRIPTION,
        inputSchema: z.object(readNoteSectionInput).strict(),
        outputSchema: readNoteSectionOutput,
      },
      async args => runTool("read_note_section", run, () => readNoteSection(args, ctx))
    );

    if (canWrite) {
      register(
        "edit_note",
        { description: EDIT_NOTE_DESCRIPTION, inputSchema: z.object(editNoteInput).strict(), outputSchema: editNoteOutput },
        async args => runTool("edit_note", run, () => editNote(args, ctx))
      );
    }
  }

  // `create_note` is outside the gate: without `content` it never touches the live doc, and
  // REST `POST /api/notes` is unconditional too; with `content` but no collab it returns
  // `invalid_body`, like REST's 400 (`createNote` checks `ctx.writes.available`).
  // `.strict()` everywhere: a raw shape silently drops unknown keys, so an old `groupId` would
  // create a personal note and a misspelled `ifMatch` would skip the fingerprint check. A bare `.strict()` ZodObject keeps `inputSchema.properties` intact.
  if (canWrite) {
    register(
      "create_note",
      { description: CREATE_NOTE_DESCRIPTION, inputSchema: z.object(createNoteInput).strict(), outputSchema: createNoteOutput },
      async args => runTool("create_note", run, () => createNote(args, ctx))
    );
  }

  // Both annotations equal the SDK defaults; written out so clients needn't depend on them.
  if (canMove) {
    register(
      "move_note_to_group",
      {
        description: MOVE_NOTE_TO_GROUP_DESCRIPTION,
        inputSchema: z.object(moveNoteToGroupInput).strict(),
        outputSchema: moveNoteToGroupOutput,
        annotations: { destructiveHint: true, idempotentHint: false },
      },
      async args => runTool("move_note_to_group", run, () => moveNoteToGroupTool(args, ctx))
    );
  }

  // Outside the collab gate (REST copy is unconditional; `loadNoteDoc` reads `note_states` without collab). Under canWrite; with `group_id` the handler also checks notes:move at run time. `idempotentHint` omitted: every call creates a new note.
  if (canWrite) {
    register(
      "copy_note",
      {
        description: canMove ? COPY_NOTE_DESCRIPTION : COPY_NOTE_DESCRIPTION_NO_MOVE,
        inputSchema: z.object(canMove ? copyNoteInput : copyNoteInputNoMove).strict(),
        outputSchema: copyNoteOutput,
        annotations: { destructiveHint: false },
      },
      async args => runTool("copy_note", run, () => copyNoteTool(args, ctx))
    );
  }

  // Token path only: a session has no parent credential to bind.
  if (ctx.authKind === "token") {
    if (canWrite) {
      register(
        "create_transfer_token",
        { description: CREATE_TRANSFER_TOKEN_DESCRIPTION_RW, inputSchema: z.object(createTransferTokenInputRw).strict(), outputSchema: createTransferTokenOutput },
        async args => runTool("create_transfer_token", run, () => createTransferToken(args, ctx))
      );
    } else {
      register(
        "create_transfer_token",
        { description: CREATE_TRANSFER_TOKEN_DESCRIPTION_RO, inputSchema: z.object(createTransferTokenInputRo).strict(), outputSchema: createTransferTokenOutput },
        async args => runTool("create_transfer_token", run, () => createTransferToken(args, ctx))
      );
    }
  }

  if (hasOpenNotesAsFiles(ctx)) {
    register(
      "open_notes_as_files",
      {
        description: canWrite ? OPEN_NOTES_AS_FILES_DESCRIPTION_RW : OPEN_NOTES_AS_FILES_DESCRIPTION_RO,
        inputSchema: z.object(openNotesAsFilesInput).strict(),
        outputSchema: canWrite ? openNotesAsFilesOutputRw : openNotesAsFilesOutputRo,
      },
      async args => runTool("open_notes_as_files", run, () => openNotesAsFiles(args, ctx))
    );
  }

  register(
    "list_trash",
    { description: LIST_TRASH_DESCRIPTION, inputSchema: z.object(listTrashInput).strict(), outputSchema: listTrashOutput },
    async args => runTool("list_trash", run, () => listTrash(args, ctx))
  );

  // `idempotentHint` omitted: a second call returns not_found. MCP has no permanent delete or empty-trash.
  if (canDelete) {
    register(
      "delete_note",
      {
        description: DELETE_NOTE_DESCRIPTION,
        inputSchema: z.object(deleteNoteInput).strict(),
        outputSchema: deleteNoteOutput,
        annotations: { destructiveHint: true },
      },
      async args => runTool("delete_note", run, () => deleteNoteTool(args, ctx))
    );

    register(
      "restore_note",
      {
        description: RESTORE_NOTE_DESCRIPTION,
        inputSchema: z.object(restoreNoteInput).strict(),
        outputSchema: restoreNoteOutput,
        annotations: { destructiveHint: false },
      },
      async args => runTool("restore_note", run, () => restoreNoteTool(args, ctx))
    );
  }

  // The only read tool with annotations.
  register(
    "list_folders",
    {
      description: LIST_FOLDERS_DESCRIPTION,
      inputSchema: z.object(listFoldersInput).strict(),
      outputSchema: listFoldersOutput,
      annotations: { readOnlyHint: true },
    },
    async args => runTool("list_folders", run, () => listFolders(args, ctx))
  );

  if (canWrite) {
    register(
      "create_folder",
      {
        description: CREATE_FOLDER_DESCRIPTION,
        inputSchema: z.object(createFolderInput).strict(),
        outputSchema: folderReplyOutput,
        annotations: { destructiveHint: false },
      },
      async args => runTool("create_folder", run, () => createFolderTool(args, ctx))
    );
    register(
      "rename_folder",
      {
        description: RENAME_FOLDER_DESCRIPTION,
        inputSchema: z.object(renameFolderInput).strict(),
        outputSchema: folderReplyOutput,
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async args => runTool("rename_folder", run, () => renameFolderTool(args, ctx))
    );
    register(
      "move_folder",
      {
        description: MOVE_FOLDER_DESCRIPTION,
        inputSchema: z.object(moveFolderInput).strict(),
        outputSchema: folderReplyOutput,
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async args => runTool("move_folder", run, () => moveFolderTool(args, ctx))
    );
    // Under canWrite, not canMove: placement needs only notes:write.
    register(
      "move_note_to_folder",
      {
        description: MOVE_NOTE_TO_FOLDER_DESCRIPTION,
        inputSchema: z.object(moveNoteToFolderInput).strict(),
        outputSchema: moveNoteToFolderOutput,
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async args => runTool("move_note_to_folder", run, () => moveNoteToFolderTool(args, ctx))
    );
  }

  // `idempotentHint` omitted: a second call returns not_found. delete_folder trashes its subtree's notes, hence notes:delete.
  if (canDelete) {
    register(
      "delete_folder",
      {
        description: DELETE_FOLDER_DESCRIPTION,
        inputSchema: z.object(deleteFolderInput).strict(),
        outputSchema: deleteFolderOutput,
        annotations: { destructiveHint: true },
      },
      async args => runTool("delete_folder", run, () => deleteFolderTool(args, ctx))
    );
  }

  register(
    "read_note_image",
    {
      description: ctx.authKind === "token" ? READ_NOTE_IMAGE_DESCRIPTION_TOKEN : READ_NOTE_IMAGE_DESCRIPTION_SESSION,
      inputSchema: z.object(readNoteImageInput).strict(),
      outputSchema: readNoteImageOutput,
    },
    async args => runTool("read_note_image", run, () => readNoteImage(args, ctx))
  );

  // Outside the collab gate: it reads only the DB.
  if (ctx.attachmentText) {
    register(
      "read_note_attachment",
      {
        description: READ_NOTE_ATTACHMENT_DESCRIPTION,
        inputSchema: z.object(readNoteAttachmentInput).strict(),
        outputSchema: readNoteAttachmentOutput,
      },
      async args => runTool("read_note_attachment", run, () => readNoteAttachment(args, ctx))
    );
  }

  // Inside the gate: both read the live doc, for an anchor's current section.
  if (canRead) {
    register(
      "read_comments",
      { description: READ_COMMENTS_DESCRIPTION, inputSchema: z.object(readCommentsInput).strict(), outputSchema: readCommentsOutput },
      async args => runTool("read_comments", run, () => readComments(args, ctx))
    );
    if (canWrite) {
      register(
        "post_comment",
        {
          description: POST_COMMENT_DESCRIPTION,
          inputSchema: z.object(postCommentInput).strict(),
          outputSchema: postCommentOutput,
          annotations: { destructiveHint: false },
        },
        async args => runTool("post_comment", run, () => postCommentTool(args, ctx))
      );
    }
  }

  register(
    "list_notifications",
    { description: listNotificationsDescription(canRead), inputSchema: z.object(listNotificationsInput).strict(), outputSchema: listNotificationsOutput },
    async args => runTool("list_notifications", run, () => listNotificationsTool(args, ctx))
  );

  register(
    "list_note_references",
    {
      description: listNoteReferencesDescription(ctx.authKind === "token", canRead, ctx.attachmentText !== null),
      inputSchema: z.object(listNoteReferencesInput).strict(),
      outputSchema: listNoteReferencesOutput,
    },
    async args => runTool("list_note_references", run, () => listNoteReferencesTool(args, ctx))
  );

  register(
    "list_space_items",
    { description: LIST_SPACE_ITEMS_DESCRIPTION, inputSchema: z.object(listSpaceItemsInput).strict(), outputSchema: listSpaceItemsOutput },
    async args => runTool("list_space_items", run, () => listSpaceItemsTool(args, ctx))
  );

  // Outside the gate: they write only the DB. Removing a reference deletes no data, hence destructiveHint false for all three.
  // Both adds answer a repeat with the same reference and change nothing, hence idempotent; a second remove answers not_found.
  if (canWrite) {
    register(
      "add_note_reference",
      {
        description: addNoteReferenceDescription(ctx.authKind === "token", canRead),
        inputSchema: z.object(addNoteReferenceInput).strict(),
        outputSchema: addNoteReferenceOutput,
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async args => runTool("add_note_reference", run, () => addNoteReferenceTool(args, ctx))
    );
    register(
      "add_link_reference",
      {
        description: addLinkReferenceDescription(canRead),
        inputSchema: z.object(addLinkReferenceInput).strict(),
        outputSchema: addLinkReferenceOutput,
        annotations: { destructiveHint: false, idempotentHint: true },
      },
      async args => runTool("add_link_reference", run, () => addLinkReferenceTool(args, ctx))
    );
    register(
      "remove_note_reference",
      {
        description: removeNoteReferenceDescription(canRead),
        inputSchema: z.object(removeNoteReferenceInput).strict(),
        outputSchema: removeNoteReferenceOutput,
        annotations: { destructiveHint: false },
      },
      async args => runTool("remove_note_reference", run, () => removeNoteReferenceTool(args, ctx))
    );
  }
}
