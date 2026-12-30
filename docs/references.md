# References and space libraries

A note can list what it draws on: other notes of the same space, files and web links. The list sits beside the note, not in its text, so a reference never changes what the note says. Files and links come from the space's **library**, which keeps them in one place for every note in that space.

A reference only points at its target. Removing one takes it off that note and deletes nothing: not the other note, not the file, not the link.

## Files in the text and files in the references

A file can sit in a note's text (an attachment) or in its references. They are kept differently:

| | In the note's text | In the references |
|---|---|---|
| Belongs to | That note | The space's library |
| Used by | That note only (a block pasted into another note still [points at this note's file](./known-limitations/uploads.md)) | Any note of the space |
| When the note moves | Moves with it | Stays in its space's library; you can have it copied along (see [After a note moves](#after-a-note-moves-or-is-copied)) |
| When the note is permanently deleted | Deleted with it | Stays in the library |
| When the note is copied | The copy gets its own copy of the file | The copy references the same file, unless you copy the note to another space and have the file copied too |
| Who can open it | Everyone who can open the note, including anyone with its [public link](./sharing.md) | The library's members, and people with access to a note of the same space that references it; never through a public link |

Put a file only one note needs in its text, and a file several notes use in the references. An empty **Files** group in the References panel of a note says the same, to people who can edit the note. In an [AI chat](./ai.md) conversation's references there is no note text, so it doesn't.

## The References panel

**Opening it.** A note you can read has a **References** button in its lower-right corner, in the same stack as **Comments** and **Version history**, and **Chat** while [AI chat](./ai.md) is on and can answer (the arrow button below them hides or shows the stack). On a phone, choose **References** in the note's `⋮` menu. The panel opens in the same place as the others and only one of them is open at a time; its width can be dragged like theirs. See [Comments](./comments.md#in-the-web-app) and [Version history](./versions.md).

**What it lists.** Three groups, in this order: **Notes**, **Files** and **External links**, each in the order its references were added. A file you may not read shows as **Item you can't access**, a link as **Link you can't access** and a note as **Note you can't access**, without a name (see [After a note moves](#after-a-note-moves-or-is-copied)).

**Adding.** Anyone who can edit the note sees the buttons:

- **Pick notes from this space** adds notes of the same space that you can read and that aren't in the trash. The list shows the first 50 notes; type in **Search** to narrow it. A note can't reference itself.
- **Upload** sends a file into the space's library and references it from this note in one step. The accepted file types and size limits are the same as for attachments, and the file counts toward the space's storage plan.
- **Add link** takes an address and an optional title. Only `http` and `https` addresses are accepted, without a user name or password, up to 2,000 characters; a title is up to 200 characters. The link is stored as written and the page is never fetched, so a link that stops working isn't noticed, and a link without a title shows its address.
- **Pick from the space library** (**Pick files from the space library**, **Pick links from the space library**) references files or links already in the library, up to 50 at a time. It is offered to the space's library members; someone who can edit a note but isn't a member can still upload a file or add a link from the note, which puts it in the library too.

Picking something the note already references adds nothing. A note holds at most 200 references, notes, files and links together; at the limit the panel asks you to remove one first.

**Searching.** On every site, search finds a note by the name of a file it references when that file is in the same space as the note (MCP's `search_notes` lists the file itself); the name is matched case-insensitively and as typed. On a site with attachment text extraction, search also finds a note by the text of a file it references in its own space. The titles and addresses of links aren't searched. In the sidebar a match on the file's name shows **Referenced file “name”** with your keywords marked and no excerpt, and clicking it opens the note with its References panel. A match in the file's text names the file and its page, slide, sheet or section, such as **In referenced file “minutes.pdf”, page 2**, followed by the excerpt; clicking it also unfolds **Files**, scrolls to the file's row and flashes it, and on a computer opens a PDF at that page (see [Search](./known-limitations/search.md)).

**Removing.** The remove button on a row is named **Remove reference (does not delete)**. It takes the reference off this note only.

**The change log.** **Change log** at the top of the panel lists who added, removed, uploaded or reverted which reference, newest first, 50 at a time. A change made by an account that has since been deleted stays in the log, shown as **Deleted account** (`byHandle` is `""` and `avatar` is `null` in the API). A person's changes can't be undone from here; to take one back, add or remove the reference again. Changes an agent makes over MCP are also listed in the note's **AI edit history**, where they can usually be reverted (see [AI editing](./ai-editing.md#reference-changes)).

## The space library

Every personal space and every group has a library of files and links. Notes in that space share it: a link added from one note is there for the next.

**Where to manage it.** For your own notes, **Settings → References**. For a group, the group's **References** page. Both have a **Files** tab and a **Links** tab.

- **Files:** **Upload files**, a search by file name, a filter by type (documents, images, audio and video, other) and a sort (newest first, largest first).
- **Links:** **Add a link**, a search over titles and addresses, **Edit title** for a link, and a sort (newest first, by title). The library keeps one link per address: adding an address it already has reuses the existing link and keeps its title. A space holds at most 10,000 links.

Each row can show **Referenced by**, the notes that cite it (notes you can't read are counted but not named), and has **Open** or **Open in new tab**.

**Who can use it.** The library's members are, in your personal space, you, and in a group, the members whose role can edit notes or can both manage the group and read it. A site admin who isn't a member of the group is not one.

**Deleting an item.** **Delete** removes the file or link from the library for good, without going through the trash, and with it every note's reference to it. A file's bytes stop counting toward the space. In your own library only you can delete; in a group, a member who can manage the group and read can delete any item, and a member who can edit and delete notes can delete the ones they added themselves. The confirmation lists the notes that reference the item.

**Storage.** Library files count toward the space's storage plan and show on the **Storage** pages as their own **Space files** row. Links have no size and count nothing.

## Whether a file's text can be searched

On a site with [attachment text extraction](./self-hosting.md#attachment-text-extraction-optional), a file whose text can be searched looks like any other. An icon after the name marks the rest, in the note's file blocks, in the References panel of a note or a conversation, and in the space library:

- **A spinner**: the text is waiting to be read or being read. Files are read one at a time, so on a busy site, or after the extractor is first turned on, this can take a while.
- **A warning icon**: the text couldn't be read, or only part of it. Hover over the icon, focus it or tap it for the reason, for example that the file is larger than the site reads, has a password or has too many pages. The file itself can still be opened and downloaded.

The file viewer shows the same sentence under the file's name. Everyone who can see the file sees its state. Images, audio, video and other types the site doesn't read have no icon. To have a file read again, press **Retry**: next to the file on the **References** page of your settings or of the group, or, for a file in a note's text, under its name in the file viewer (you need to be able to edit the note). On the References page, **Text not fully read** shows only the files that failed or were read in part. A file still over the size limit can't be retried. A scan that was cut short goes on where it stopped. Text already read stays searchable meanwhile.

## After a note moves or is copied

- **Moving a note** to another space keeps its references. Unless the files and links are copied along (see the next bullets), they still point into the old space's library, and the move dialog says so.
- **Copying the files and links along.** When you move a note into a group, or copy a note into a group or into **My notes**, and it references files or links that aren't in the target space's library and that you can read, the dialog shows a box, ticked to start with: **Copy 2 files (3 MB) and 1 link into this group**, or **… into your library** for **My notes**. With it ticked, each of those files and links gets an entry in the target library and the note's references point at the new entries; the originals, and every other note that references them, stay as they were. The box isn't offered for **Make a copy**, which stays in the same space. For several selected notes it counts the distinct files and links of all of them. With the box cleared, the note moves or is copied as before. When it is done, the notice says what was copied. If the dialog can't check the references, it says so with a **Retry** button, and going on moves or copies the note without its files and links. Over the API and MCP the copying is off unless the request asks for it (see the [API contract summary](./api.md) and [MCP](./mcp.md#move_note_to_group)).
- **Who sees the copies.** The members of the target space's library, and anyone who can read a note there that references them; for a copy into **My notes**, only you and whoever you later share the copy with. The dialog says so beside the box. The copies are independent of the originals: a new title or a deletion on one side doesn't reach the other.
- **What is copied.** A link whose address the target library already has isn't added again: the note points at the one that is there, which keeps its title. A file or link that is already in the target library is left alone. A file or link you can't read stays as it was, and the dialog counts them. A file whose stored bytes are missing on the server stays as it was too, though the dialog can still count it among the files to copy. The notes a note references are not copied, and the dialog counts those too. A file that several notes reference is copied once when those notes are moved or copied in one go; notes moved or copied separately each get their own copy.
- **Storage, limits and speed.** Each copied file counts in full toward the target space's storage plan, even where the server keeps it without using more disk (see [Self-hosting](./self-hosting.md#uploads)). If the files don't fit, the dialog says so and its button stays disabled until you clear the box. Each newly copied file uses one unit of the upload limit, as an attachment does when a note is copied; links and files reused from an earlier note of the same batch use none, so moving many notes with many files at once can stop partway, and the notes already done stay done. A library holds at most 10,000 links, and the dialog says when the new ones wouldn't fit. The text the server has read from a copied file is copied after the move; whatever isn't is read again by the normal extraction sweep, so a search by the file's text can lag behind.
- **Who may choose it.** You need to be a member of the target space's library, which every group role that can edit notes is. A request for the copies from a role that can create notes but not edit them is refused with `403 forbidden`, and the note isn't moved.
- **The change log.** A moved note logs one addition for each reference that now points at a copy, and a removal for one that was dropped because the note already referenced the target's entry. A copy logs nothing and starts with an empty log, as before. Reverting an agent's earlier change afterwards is described in [AI editing](./ai-editing.md#reference-changes).
- **Someone who isn't a member of that library** sees those files as **Item you can't access** and those links as **Link you can't access**, with no name, title or address, unless the note and the file are in the same space. A member of the old library can still open them.
- **Copying a note** copies its references to notes, files and links that still exist, pointing at the same ones unless you ask for the files and links to be copied too.
- **Restoring a version** puts back the note's content, not its references.
- **Deleting a group** and giving its notes to an admin moves the group's library into that person's library, whose storage plan must have room for its files.

## Agents

An AI agent connected over [MCP](./mcp.md) reads a note's references with `list_note_references` and pages through its space's library with `list_space_items`. With write access it adds a note or a library item with `add_note_reference`, adds a web link with `add_link_reference`, removes a reference with `remove_note_reference`, and uploads a file into the library with a `space_file_upload` token from `create_transfer_token`. A file is downloaded with a `space_file_download` token. The exported manifest of `open_notes_as_files` lists each note's references. The endpoints are in the [API contract summary](./api.md), and the limits in [Known limitations](./known-limitations/uploads.md).
