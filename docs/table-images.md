# Images in table cells

A table cell can hold images next to its text: a screenshot beside each step, an icon for each
option, a photo for each row. An image in a cell sits in the line of text like a large character,
so it can come before, after or between words, and a cell can hold several.

## Putting an image in a cell

**Paste or drop image files.** With the cursor in a cell, paste an image (a screenshot, or one copied with a
browser's **Copy image**), or drop one or more image files onto a cell's text. The files go in where the cursor is,
or where you let go, in their order, and the cursor ends up after the last one; pasting over text
selected in the cell replaces it. Each file then uploads in place (see [Uploading](#uploading)).
When one of the files isn't an image, or several cells are selected, the files are added as blocks
after the table, as before.

**Drag an image block into a cell.** Grab the image's ⋮⋮ and move it over a cell's text: the drop
guide turns into a text cursor, and letting go puts the image there and removes the image block.
A caption, color or alignment the block had doesn't come along, since an image in a cell has none;
one Ctrl+Z puts the block back as it was, caption included. When the image was the only block in a
[side-by-side column](./columns.md), the column keeps an empty paragraph. These move the ordinary
way instead: dragging with Ctrl held (⌥ on a Mac) to copy, dragging several blocks at once, an
image with blocks indented under it, an image that has no file yet, and an image whose preview is
turned off.

**Use `/` in a cell, or the phone toolbar.** Type `/` in a cell and pick **Image**, or, on a phone,
press **Insert image** in the editing toolbar with the cursor in a cell. A small panel opens at the
cursor with two tabs: **Upload** picks an image file from your device, and **Embed link** takes an
`http://` or `https://` address of an image. The image goes where the cursor was when the panel
opened, even if you have moved it since. Esc or a click outside the panel closes it without adding
anything. If the cell is gone by the time you pick a file or press **Embed** (someone deleted the
table, for example), nothing is added and a notice says so. The menu's items that add a block (a
heading, a list, code, a diagram, a table, a video, a file and so on) put it after the table
([#607](https://github.com/sw-willie-wu/knotebook/issues/607)).

**Paste a table that has images.** A table copied from a web page or another app keeps the images
in its cells. Their width is the `width` written in the copied page, rounded to whole pixels and
kept within 32 to 4000, or 160 pixels when it gives none or gives a percentage. Images 2 pixels wide
or high or smaller (spacers and tracking images) are left out, and so are images whose address is
neither an `http://` or `https://` address nor a path on this site, such as a `data:` or a `file:`
address. Tables copied from another note keep their images too. An image block copied on
its own and pasted into a cell becomes an image in the cell, 160 pixels wide, without its caption.

## Width and table columns

**A new image is 160 pixels wide.** An uploaded picture or an image block dragged in that is
narrower than that keeps its own width, but no less than 32 pixels.

**Resize an image** with the handle on its right edge, which appears when you point at the image or
select it in a note you can edit. The height follows the width. A width is from 32 to 4000 pixels;
it is written once when you let go, and a press without moving changes nothing. On a touch screen
the handle is 24 pixels wide, and dragging it doesn't scroll the page. One Ctrl+Z undoes a resize,
together with any column width it changed.

**Columns follow the images in them.**

- A column without a set width is at least as wide as the widest image in it. A table wider than
  the note's text scrolls sideways.
- A column gets a set width when you drag its border. In a column with a set width, an image wider than the cell
  is shown smaller, at the cell's width, and keeps its own width: widen the column again and the
  image grows back, up to that width.
- Dragging an image's handle past the width of such a column widens the column, in every row, so
  that the image fits together with the cell's padding and borders. The other columns keep their
  widths. For a cell that spans several columns, the last of them grows, provided every column it
  spans has a set width.
- Making an image smaller doesn't make its column narrower; drag the column's border for that.

## Selecting, moving and deleting

**Click an image to select it.** It gets a frame, and in a note you can edit the formatting toolbar
shows a single button, **Delete image**. Esc hides the toolbar and leaves the image selected, as with
other images; clicking elsewhere ends the selection. With the arrow keys, ← and → first select an
image next to the cursor, and the next press moves past it.

**Delete an image** by selecting it and pressing Backspace or Delete (or the toolbar's button; on a
phone, tap the image to get it), or with the cursor right after it, Backspace, or right before it,
Delete.

**Move an image** by selecting it and then dragging the picture itself: into another cell, or to
another place in the same cell. Hold Ctrl (⌥ on a Mac) to copy it instead. An image that isn't
selected can't be dragged; dragging over it selects text. Dropped outside a table cell, the image
becomes an image block with the same width, before or after the block you drop it on. One Ctrl+Z
undoes the move.

**Copy and paste.** A selected image copied with Ctrl+C is pasted as an image when you paste it into
a cell, and as an image block with the same width elsewhere. Text copied from a cell with images in
it and pasted outside a table cell gets a link in place of each image: to the image's address, named
after the image, or after the last part of its address when it has no name. Dragging such a
selection out of the cell does the same. A whole table, copied and pasted or dragged by its ⋮⋮,
keeps its images.

## Viewing an image full screen

In a note you can edit, point at an image or select it, and press the zoom button at its top-right
corner. On a read-only page and on a public link, click or tap the image. The full-screen view works
as for other images (see [Zooming in](./diagrams.md#zooming-in)).

## Uploading

While a file uploads, its place in the cell shows a frame with the file name and the progress. If
the upload fails, the frame shows the reason, and **Retry** where it can help; while the note is open
in front of you, nothing else pops up. Uploads carry on while you open other notes and are listed in
the pill next to the bell, and when one finishes while its note isn't open, the bell's **Upload
finished** notification opens the note at the table. A file the server doesn't take as an image
isn't put in the cell: the frame says "This file isn't an image, so it can't go in a table cell."
Size, room and type are checked before anything is sent, as for other uploads.

The frame of an upload in progress has no resize handle and can't be dragged, and it isn't shown on a
read-only page or a public link. Everyone else with the note open, and the same note in another tab,
sees "Image not uploaded" in it until the upload finishes; then the image appears.

## Images in cells over MCP, the API and the in-app AI

MCP, the REST API, files sent back with bulk transfer and the in-app [AI](./ai.md) read an image in a
cell as `<img alt="NAME" src="URL" width="W">` inside the table, and write it back the same way; the
exact form, and what a write refuses, are in [AI editing](./ai-editing.md#sizes). An image that is
still uploading isn't in what they read, so writing back the section that holds its table removes
it. An AI action whose blocks include a table with an image in a cell waits for you to apply it.

Copying a note gives the copy its own copies of the images uploaded to it, as for image blocks.

See [Known limitations](./known-limitations/editor.md#images-in-table-cells) for the rough edges.
