# Help and the feature tour

The **Help** window has four kinds of pages: a **Feature tour** that walks you through Knotebook on a
sample note, **What's new** (what the last three releases added), short guides to some **Features**, and the **Keyboard shortcuts**, sorted into groups
(General, Typing triggers, Markdown shortcuts, Comments and so on). Nothing in it starts or opens by itself.

## Opening Help

**Choose Help** in the user menu at the bottom of the sidebar. The window opens on the **Feature tour**
page. When the sidebar is folded away (windows narrower than 1280 px, or hidden with the button at the top right of the sidebar), open it with the sidebar button first.

**On a phone** (a screen narrower than 640 px) the user menu is your avatar (your picture or initial) at the top right of the list: tap it and choose
**Help**. Help opens on its list of pages, so tap **Feature tour**, then **Start tour**.

**Press Ctrl+/** (⌘/ on a Mac). The window opens on the **General** shortcuts. Press the shortcut again or Esc to close it.
It doesn't open while another dialog or menu is open, during a presentation, or on pages without the
sidebar (sign-in, public notes).

The left column lists **Feature tour**, **What's new**, then under **Features** the topics and under **Keyboard shortcuts** the groups. On a narrow
screen the list and the page take turns, and a back button returns to the list. A group that doesn't apply
to your site isn't listed: the AI group isn't shown when no AI action is set up.

## What's new

The page lists the last three releases, newest first. Each has a heading with its version (v0.21.0, for example) and the features it added that are worth pointing out, each with a short
description. Some entries are only for site admins (the site limits, for example); other people don't see them, and a release left with no entry you can see isn't listed. An entry can have a
link to the matching **Features** topic and a **Full guide** link to its page in `docs/`. Below the releases, **Changelog** and **GitHub releases** lead to the earlier versions.
The versions come from the list itself, not from the version of the app you are running. When there is nothing to point out, the page says "Nothing new to highlight."

## Features

Under **Features** the Help window has one short guide for each of these topics: [Knowledge info](knowledge.md), [References and space libraries](references.md) and [Comments and notifications](comments.md). Each is a few lines
saying what the feature is and where to open it, and ends with a **Full guide** link to the page in `docs/` that covers it in full (the link opens in a new tab). The topics are listed and chosen like the shortcut groups, and on a narrow screen the list and the page take turns the same way.

## The feature tour

**Start it** with **Start tour** on the **Feature tour** page. The Help window closes and the tour begins.
It never starts by itself.

**The sample note.** Every time you start the tour, Knotebook creates a new note in **My notes** called
"Welcome to Knotebook" (the Chinese interface names it 歡迎使用 Knotebook), opens it, and fills it in. It holds
a heading, bulleted and numbered lists, to-dos, a quote, a code block, a link to the note itself, two columns, a
Mermaid diagram and a table, plus, only when your site has an AI action, one sentence for the AI stop. The tour
works on that note only; it doesn't change your other notes.

The sample note's heading carries [knowledge info](knowledge.md) (when to read it, a one-line conclusion, and the status **Verified**
with the day you start the tour as its last verified date), so its status icon shows a green check. Because of that, as long as the sample
note is in **My notes** it is listed in the My notes [knowledge index](knowledge.md#the-index), and the **My notes** title
has an index button (shown when you point at the title, always on a touch screen); once the note is in the trash it leaves
the index again. The tour creates no tag: the Tags stop points at the menu where tags are added instead of tagging the
sample note.

**The stops.** A card says what the highlighted part is for; the rest of the screen is dimmed. The card
shows "n / N", **Back** and **Next**; the first stop has **Skip feature tour** instead of **Back**.

| Stop | What it shows |
| --- | --- |
| Sidebar sections | The sidebar's sections, where deleted notes go first |
| New note | The button that creates a note in My notes |
| Folders | The button that creates a folder, and **Move to…** in a note's `⋮` menu |
| Search | The search box, and Ctrl+K (⌘K on a Mac) |
| Share and more | **Share** and the `⋮` menu in the note header, and the width button (Standard, Wide, Full width) when the header has it; otherwise **Width** is in `⋮`, except on a phone. The card also names **Customize buttons…**, which [puts other actions in the header](header-buttons.md) |
| Version history, comments and references | The round buttons in the note's lower-right corner (bubbles hidden with the arrow button below them are shown again for this stop); the card names the three panels they open. The comments and references buttons are highlighted when the note has them |
| Knowledge info | The status icon after the sample note's heading; the card names `/info`, the three statuses (**Verified**, **Needs review**, **Outdated**) and the index buttons on folders, groups and the My notes title |
| Tags | The `⋮` menu in the note header, which has **Add tag** unless you [put it in the header](header-buttons.md); the card also names `/tag`, `#name` and a space on the note's first line (when that line is an ordinary paragraph), the tag row above the text, the dots and the filter in the sidebar, and `#` in the search box |
| Link to another note | The `[[` menu, shown live |
| Ask AI about a selection | A selected sentence and the AI button in the toolbar (only when your site has an AI action) |
| Insert blocks with / | The `/` menu, shown live |
| Forgot how something works? | The user menu, where Help is; the card says Help holds the feature tour, What's new, the Features guides and the shortcuts |

Three of the sidebar stops (sections, folders and search) are left out while the sidebar's search box has
text in it, because the sidebar then shows search results instead. The total in "n / N" leaves out the stops dropped this way.

**On narrower screens.** When the sidebar is folded away (640 to 1279 px wide, or hidden on a wider window), the sidebar stops point at the sidebar button
instead; the sidebar stays closed during the tour. On a phone the list and a note are separate screens, so the tour moves
between them:

- It starts on the list, even when you started it from a note. **Lists of notes** (the phone's name for **Sidebar sections**)
  points at the row of tab icons, **New note** and **Search** at the round buttons at the bottom of the screen, and
  **Folders** at the New folder button in the My notes header.
- Then it opens the sample note for **Share and more**, **Version history, comments and references** (the `⋮` menu, which has all three on a
  phone), **Knowledge info** (the status icon), **Tags** (the `⋮` menu again) and the `[[` and `/` stops.
- It goes back to the list for the last stop, which points at your avatar at the top right: Help is in its menu.
- The AI stop is left out: selecting text on a phone doesn't bring up the toolbar. "n / N" doesn't count it.

**Back** and **Next** move between the two screens as needed; the card disappears for a moment while the screen changes.

If the screen crosses one of these widths during the tour (turning a tablet, resizing the window), the current stop moves
to that layout's target.

**Live stops.** On the `[[` and `/` stops the real menu opens in the sample note's last, empty paragraph, and the AI stop
selects the sample sentence so the real toolbar appears. The tour doesn't change the note while it does this: it holds
back typing and most shortcuts, and nothing is written, so reloading or closing the tab in the middle leaves no half-finished
edit behind. On a touch screen the on-screen keyboard stays down on these stops, although the cursor is in the note; once the
tour has moved on, tapping the text brings the keyboard up as usual. On these stops use the → and Enter keys for the next stop and ← for the previous one. A few key combinations that
move the cursor still reach the editor; see [Known limitations](known-limitations/shortcuts-and-tour.md#feature-tour).

**Ending.** The last stop asks whether to keep the sample note.

- **Keep sample note** leaves it in **My notes**.
- **Delete** moves it to the trash, with an **Undo** in the message that appears.

Closing the tour with the ✕ button or Esc, at any stop, always keeps the sample note. So does **Skip feature tour** on the first
stop. If the sample note's page goes away during the tour (the browser's Back button, reloading the page, or the note
being deleted somewhere else), the tour ends and the sample note stays.

When the tour ends while you are still on the sample note, you go back to the page you started from (on a phone, the list; see the end of this paragraph). On a wide window the
sidebar also returns to the section it was showing, and the focus goes back to the user menu button. When the sidebar is
folded away, the focus goes to the sidebar button instead. On a phone, finishing the tour, closing it or skipping it takes you
back to the list with the focus on your avatar, and the list returns to the tab it was showing; if you leave the tour (the
browser's Back button, for example), you stay where you went and only the tab is put back.

**If it can't start.** When the sample note can't be created, a message says so. When the first stop isn't up within 15
seconds, a message says the tour couldn't start, and a sample note that was created but is still empty is moved to the trash.

## Updating What's new and the Features guides

For maintainers. What's new lives in one file, `apps/web/src/components/shortcuts/release-highlights.ts`: `RELEASE_HIGHLIGHTS`, a list of releases, newest first, each a `version` and a list of
`items`. An item has an `id` and, optionally, `adminOnly: true` for features only a site admin can use, a `topic` (a Features topic to link to) and a `guide` (a page under `docs/`, anchor allowed, for a **Full guide** link).

**In the release pull request**, add an entry for the release on top, with 2 to 4 of the most user-visible items from the CHANGELOG, and drop the oldest entry so three remain:

1. Add each item's English and Traditional Chinese `title` and `desc` to `apps/web/src/i18n/shortcuts.en.json` and
   `apps/web/src/i18n/shortcuts.zh-TW.json`, under `helpGuide.whatsNew.items.<id>` (a test checks that both files have the same keys), and delete the strings of the items you dropped.
2. Add the entry to `release-highlights.ts`. The newest `version` must be the version being released.

The page lists every visible entry by itself, so nothing else needs to change.

`release-highlights.guard.test.ts` fails when a `version` isn't `X.Y.Z`, when the versions don't descend, when the newest is lower than the `version` in
`apps/web/package.json` (the file wasn't updated when the release was prepared), when an item id is used twice, when an item is missing a string in
either language or links to a `topic` or `guide` that doesn't exist, and when a string is left over for an item that is no longer listed. See [Releasing](releasing.md).

**The Features guides** live in `apps/web/src/components/shortcuts/features.ts`: each topic has an `id`, the docs page its **Full guide** link opens and the names of its 3 to 5 lines. The strings are under
`helpGuide.features.topics.<id>` in the same two files. A change to a feature that has a guide updates its lines in the same pull request; a test checks that every line has both languages and that the docs page exists.
