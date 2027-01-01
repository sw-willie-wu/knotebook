# MCP

Knotebook speaks [MCP](https://modelcontextprotocol.io) at `POST /api/mcp`, so an AI client — Claude Code, Claude Desktop, or anything else that speaks the protocol — can read and write your notes **as you**, through up to twenty-nine tools (twenty-eight unless the site has [attachment text extraction](./self-hosting.md#attachment-text-extraction-optional) turned on). This page is the reference for that surface: how to connect, what each tool takes and answers, what the limits are, and where the edges are.

The credential is an ordinary Knotebook credential. How one is issued, listed and revoked — a Personal API token, or one an app obtains for itself over OAuth — is in [API tokens](./api-tokens.md). What a write actually does to a note — what a section is, what fingerprints mean, the five operations, how a change is undone — is in [AI editing](./ai-editing.md). This page does not repeat either; it covers what is different about reaching them over MCP.

## The endpoint

| | |
|---|---|
| URL | `<your-host>/api/mcp` |
| Transport | Streamable HTTP, stateless, JSON responses — no SSE stream, no session id |
| Methods | `POST` only. `GET` and `DELETE` are authenticated and Origin-checked first, then answered with `405` and `Allow: POST`. |
| Capabilities | `tools` only — no resources, no prompts, no sampling. `tools.listChanged` is `false`. |
| Scope | `notes:read` gets you in; `edit_note`, `create_note`, `move_note_to_group`, `copy_note`, `create_folder`, `rename_folder`, `move_folder` and `move_note_to_folder` additionally need `notes:write`, as does `post_comment`, and so does `create_transfer_token` when you ask it for an upload token. A token from `open_notes_as_files` can send files back only if the credential had `notes:write` when it asked for the token and still has it. `move_note_to_group`, and `copy_note` with `group_id`, also need `notes:move`, which only comes together with `notes:write`. `delete_note`, `restore_note` and `delete_folder` need `notes:delete`, which also only comes together with `notes:write`. |

Authentication happens before the MCP transport sees the request, so a request with no credential gets `401` with a `WWW-Authenticate` challenge advertising `scope="notes:read notes:write notes:move notes:delete"` — that challenge is what an OAuth client follows to find the authorization server. A few things are refused by the HTTP layer earlier still, before any credential is looked at: a `Content-Type` that is not `application/json`, a body over the size limit, and a body that is not valid JSON. Those answer without a challenge — see [Errors](#errors).

Two things trip up hand-written clients:

- **`Accept` must contain both `application/json` and `text/event-stream`.** The MCP transport rejects anything else with `406`, and a bare `*/*` does **not** count. Real MCP clients send both; a `curl` by hand usually does not.
- **If the request carries an `Origin` header, it must match the host in `PUBLIC_URL`** — and so must the request's own `Host`. Anything else is `403 forbidden`, which is the DNS-rebinding guard the MCP specification requires. A request with no `Origin` at all — which is what command-line and desktop MCP clients normally send — is not subject to it. If a correctly-configured client suddenly gets `403`, check `PUBLIC_URL` first; see [Deployment prerequisites](./self-hosting.md#deployment-prerequisites).

The server announces itself as `knotebook`, and most clients use that name to namespace the tools (`knotebook:list_notes`, and so on). Each connection is also handed a short set of instructions describing how reading is paged, which tool lists the notes in the trash, that `list_folders` shows the folders notes sit in, that `list_note_references` lists what a note cites, and which tools read and post comments, and how an assistant learns of new mentions — over a token or app credential, to call `list_notifications` when a result has `unreadNotifications` (see [Unread notice](#unread-notice)); over the web app's sign-in session, that it has to call `list_notifications` again — and, for a credential that can write, that a successful write that changes a note's content or references is recorded and can usually be undone; a read-only credential gets a different set, which names no tool that changes anything. On a deployment without the collaboration component, the instructions say instead that reading a note section by section and editing a note aren't available, name no tool that is missing there, and, for a credential that can write, say that `create_note` makes a note without content. Where [`open_notes_as_files`](#open_notes_as_files) is offered — to a token or app credential, on a deployment with the collaboration component — the instructions also say when to use it.

## How to connect

**The quickest way in is the app itself:** **Settings → Authorization → Connect Claude with MCP** shows this deployment's endpoint and ready-to-paste snippets for two ways of connecting: authorizing over OAuth, which needs no token and is shown only on `https://` deployments, and using a Personal API token. Both are described below. Every `claude mcp add` command on this page carries `-s user`, so the server is available in any directory; without it, the server would only exist in the directory you ran the command in (local scope).

### Authorizing over OAuth (https:// deployments)

MCP requires the server and its authorization endpoints to be `https://` (see [Self-hosting](./self-hosting.md#deployment-prerequisites)). On an `https://` deployment, a client that supports OAuth can obtain a credential of its own, so there is no token to create.

- **Claude Code:**

  ```sh
  claude mcp add -s user -t http knotebook https://<your-host>/api/mcp
  ```

  `-t http` is required: without a transport, `claude mcp add` always treats the argument as a stdio command, and the URL would be taken for a program to run. Then, in Claude Code, type `/mcp`, pick **knotebook**, choose **Authenticate**, and authorize in the browser that opens.

- **Claude Desktop (Windows):** add this under `mcpServers` in `claude_desktop_config.json`:

  ```json
  "knotebook": {
    "command": "cmd",
    "args": ["/c", "npx", "-y", "mcp-remote", "https://<your-host>/api/mcp"]
  }
  ```

  Quit Claude Desktop completely and start it again; `mcp-remote` opens the browser for you to authorize. The consent page shows the app as **"MCP CLI Proxy"**. This needs Node.js, and `mcp-remote` caches its registration and tokens under `~/.mcp-auth/mcp-remote-v1/` on the machine running the client.

On the consent page, tick *Create and edit notes* if the assistant should write: the first time you authorize a client, the boxes start unticked, and pressing **Allow** straight away gives it read-only access. Tick *Move to groups (can't be undone)* as well, if the page offers it, for `move_note_to_group` and for copying into a group, and *Move to trash (can be restored)*, if the page offers it, for `delete_note`, `restore_note` and `delete_folder`; both can only be ticked together with *Create and edit notes*. A client that only connects through OAuth and got less than you want can be authorized again, ticking the boxes this time — the consent page then starts from the access it already has (see [Authorizing an app instead](./api-tokens.md#authorizing-an-app-instead-oauth)); or connect it with a token instead, as below (see [With a personal API token](#with-a-personal-api-token)).

After you press Allow, the client has its credential — once it reconnects it will list Knotebook's tools; how many it sees depends on the credential's scope and on the deployment, see [The tools](#the-tools). A `401` at this point would mean the credential never arrived. The access token lasts 24 hours, and the client renews it by itself with its refresh token; an app that has not been used for 30 days is removed (see [Revoking](./api-tokens.md#revoking)).

**Plain `http://` deployments.** OAuth does not work there: Claude Code and current versions of `mcp-remote` both refuse to send the token exchange to a server that is not `https://` (loopback excepted), and `--allow-http` only lets the connection through, not the token exchange. Use a personal API token instead (#159).

### With a personal API token

A personal token suits scripts and clients that don't support OAuth, and it is the only way to connect to a plain `http://` deployment.

`/api/mcp` takes an ordinary Knotebook credential as a Bearer token, so a client that lets you set an `Authorization` header yourself can point at it with a Personal API token — [Creating one](./api-tokens.md#creating-one) covers issuing it. Tick *Create and edit notes* when you create it if the assistant should write, and *Move to groups (can't be undone)* as well if it should be able to move notes into your groups or copy them there, and *Move to trash (can be restored)* if it should be able to move notes to the trash and bring them back, or delete folders. With Claude Code, for example:

```sh
claude mcp add -s user knotebook https://<your-host>/api/mcp -t http -H "Authorization: Bearer knb_…"
```

A static header involves no OAuth token exchange, so this also works on a plain `http://` deployment. The `claude mcp add` command only writes the client's configuration, with the token in it as you typed it; a Claude Code session that is already running doesn't pick it up, so start a new one. To change what the assistant can do later, turn **Edit**, **Move to groups (can't be undone)** or **Move to trash (can be restored)** on or off for the token with the pencil button on its row in **Settings → Authorization → API tokens**; the header stays the same, and the client picks up the new tool list once it is restarted (see [Changing a token's access](./api-tokens.md#changing-a-tokens-access)).

**Claude Desktop with a personal access token.** Claude Desktop reaches `/api/mcp` through `mcp-remote`, which can send the same header. Put the header's value in `env` rather than in `args`: mcp-remote's README notes that Cursor, Codex CLI and Claude Desktop on Windows don't escape spaces inside `args` when they invoke `npx`, so `Authorization: Bearer knb_…` written as one argument would be split apart. Add this under `mcpServers` in `claude_desktop_config.json`:

```json
"knotebook": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "https://<your-host>/api/mcp", "--header", "Authorization:${AUTH_HEADER}"],
  "env": { "AUTH_HEADER": "Bearer knb_…" }
}
```

On a plain `http://` deployment, add `"--allow-http"` at the end of `args`. On Windows, Claude Desktop usually needs the command wrapped in `cmd /c`: set `command` to `"cmd"` and put `"/c", "npx"` at the start of `args`, keeping `env` as it is:

```json
"knotebook": {
  "command": "cmd",
  "args": ["/c", "npx", "-y", "mcp-remote", "https://<your-host>/api/mcp", "--header", "Authorization:${AUTH_HEADER}"],
  "env": { "AUTH_HEADER": "Bearer knb_…" }
}
```

## The tools

| Tool | Scope | What it does |
|---|---|---|
| `list_notes` | `notes:read` | Page through the notes you can see, most recently updated first |
| `search_notes` | `notes:read` | Find notes by title or text, and files by name or, where the site reads it, text |
| `read_note_outline` | `notes:read` | A note's sections — id, heading, depth, length |
| `read_note_section` | `notes:read` | One section's markdown, 4000 characters per call |
| `edit_note` | `notes:write` | Apply one of the five write operations to a note, or rename it |
| `create_note` | `notes:write` | Create a note, optionally with its markdown |
| `move_note_to_group` | `notes:move` (with `notes:write`) | Move one of your personal notes into one of your groups |
| `copy_note` | `notes:write`; with `group_id`, `notes:move` as well | Copy a note you can read into a new note, yours or a group's |
| `create_transfer_token` | `notes:read` (`download`, `space_file_download`), `notes:write` (`upload`, `space_file_upload`) | A short-lived token that lets a shell command upload a file to a note, upload one into the library of the note's space as a reference, download the note's attachments, or download one file the note references that you can open |
| `open_notes_as_files` | `notes:read`; sending files back needs `notes:write` | A short-lived token that lets shell commands download one or many notes as markdown files, and send changed files back |
| `list_trash` | `notes:read` | List the notes in your trash |
| `delete_note` | `notes:delete` (with `notes:write`) | Move a note to the trash |
| `restore_note` | `notes:delete` (with `notes:write`) | Bring a note back from the trash |
| `list_folders` | `notes:read` | Page through the folders you can see, each with its path |
| `create_folder` | `notes:write` | Create a folder |
| `rename_folder` | `notes:write` | Rename a folder |
| `move_folder` | `notes:write` | Move a folder, with everything in it, within its space |
| `move_note_to_folder` | `notes:write` | File a note in a folder of its own space, or at that space's top level |
| `delete_folder` | `notes:delete` (with `notes:write`) | Delete a folder and the folders in it; the notes in your own or a group's folders move to the trash |
| `read_note_image` | `notes:read` | Look at an image uploaded to a note |
| `read_note_attachment` | `notes:read` | Read the text extracted from a file attached to a note, or from a library file, one page, slide, sheet or section at a time (only on a site with attachment text extraction turned on) |
| `read_comments` | `notes:read` | Read a note's comments, oldest first, or one comment |
| `post_comment` | `notes:write` | Add a comment to a note, with mentions, as an answer or about a section |
| `list_notifications` | `notes:read` | List the mentions and answers addressed to you, or to this credential's agent name |
| `list_note_references` | `notes:read` | List the notes, space library files and web links a note references |
| `list_space_items` | `notes:read` | Page through the files or the links in the library of a note's space |
| `add_note_reference` | `notes:write` | Reference another note of the same space, or a file or link from its library, from a note |
| `add_link_reference` | `notes:write` | Add a web link to a note's references; the link is kept in the library of the note's space |
| `remove_note_reference` | `notes:write` | Take one reference off a note, without deleting what it points to |

The permission summary under **Settings → Authorization → Connect Claude with MCP** is copied from this table; keep the two in sync.

Six things decide how many of these a client actually sees, and all six are settled when the request is served rather than when the tool is called:

- **A read-only credential never sees `edit_note`, `create_note`, `move_note_to_group`, `copy_note`, `delete_note`, `restore_note`, `create_folder`, `rename_folder`, `move_folder`, `move_note_to_folder`, `delete_folder`, `post_comment`, `add_note_reference`, `add_link_reference` or `remove_note_reference`.** They are not registered for that request at all, so — on a deployment with the collaboration component — `tools/list` returns thirteen tools (only nine on one without it; see below), and calling `create_note` anyway gets the SDK's own "Tool create_note not found" (an `isError` result, HTTP `200`) rather than a permission error. There is no scope error to handle here, because there is no tool to call. A read-only credential does see `create_transfer_token`, but it can only ask for `download` and `space_file_download` tokens, not `upload` or `space_file_upload`; and it sees `open_notes_as_files`, but the tokens it gets can't send files back. To get the writing tools and upload tokens, turn on **Edit** (*Create and edit notes*, `notes:write`) for the credential on its row in **Settings → Authorization → API tokens** (the pencil), then reconnect — the client only picks up the new tools on a fresh connection.
- **A credential without `notes:move` never sees `move_note_to_group`.** A `notes:write` token or app credential with neither `notes:move` nor `notes:delete` gets twenty-four tools on a deployment with the collaboration component (eighteen without), and one more in either case once it has `notes:move` as well. It still sees `copy_note`, whose description then says that copying into a group needs `notes:move`, and a call with `group_id` answers `insufficient_scope` without copying anything — unless it also carries a `folder_id` that is refused first (see [`copy_note`](#copy_note)). To get `move_note_to_group`, turn on **Move to groups (can't be undone)** for the credential the same way, then reconnect; `copy_note` with `group_id` works from the credential's next request without reconnecting, though its description keeps saying that it needs `notes:move` until the client reconnects. A connection made with the web app's own sign-in session isn't limited by scope; it gets twenty-six tools (twenty-one), because it has no `create_transfer_token` and no `open_notes_as_files` (see the last point).
- **A credential without `notes:delete` never sees `delete_note`, `restore_note` or `delete_folder`.** A `notes:write` token or app credential that has `notes:delete` but not `notes:move` gets twenty-seven tools on a deployment with the collaboration component (twenty-one without), and all twenty-eight (twenty-two) with `notes:move` as well — the two scopes are independent of each other, and both need `notes:write`. `list_trash`, `list_folders`, `list_notifications`, `list_note_references` and `list_space_items` don't depend on any of this: every credential sees them, a read-only one included. To get `delete_note`, `restore_note` and `delete_folder`, turn on **Move to trash (can be restored)** for the credential the same way, then reconnect.
- **`read_note_outline`, `read_note_section`, `edit_note`, `open_notes_as_files`, `read_comments` and `post_comment` need the collaboration component.** A deployment running without it never registers those six, and doesn't have the `/api/transfer/*` endpoints that `open_notes_as_files`'s commands call; a `notes:write` credential still sees `create_note`, but a call to it carrying `content` answers `invalid_body` and tells you to create the note without it — unless the call also carries a `folder_id` or a `group_id` that is refused first (`not_found`, `invalid_body`, `group_not_found` or `forbidden`). A read-only credential on such a deployment sees only `list_notes`, `search_notes`, `create_transfer_token`, `list_trash`, `list_folders`, `read_note_image`, `list_notifications`, `list_note_references` and `list_space_items`, plus `read_note_attachment` on a site with attachment text extraction (see the next point) — `create_note` needs `notes:write` regardless of the deployment. `move_note_to_group`, `copy_note`, `list_trash`, `delete_note`, `restore_note`, `read_note_image`, `read_note_attachment` and the six folder tools — `list_folders`, `create_folder`, `rename_folder`, `move_folder`, `move_note_to_folder` and `delete_folder` — `list_notifications`, `list_note_references`, `list_space_items`, `add_note_reference`, `add_link_reference` and `remove_note_reference` don't need the collaboration component, although a reference change can be reverted only on a deployment that has it (see [AI editing](./ai-editing.md#reference-changes)).
- **`read_note_attachment` exists only on a site with attachment text extraction turned on.** On such a site every credential sees it, a read-only one included, so each count above is one higher: twenty-nine tools at most, and fourteen for a read-only credential on a deployment with the collaboration component (ten without). On any other site it is not registered, and `search_notes` finds files by name only (see [`search_notes`](#search_notes)).
- **`create_transfer_token` and `open_notes_as_files` are only offered to a token or app credential.** A request made with the web app's own sign-in session sees neither: the tokens they issue belong to the credential that asked for them, and the browser can already upload and fetch images itself.

A result Knotebook itself produces — success or one of its own errors — comes back twice, identically: as `structuredContent` and, as a JSON string, in `content[0].text`. Read whichever your client prefers. (An error the MCP SDK produces itself, rather than a tool, is the exception — see [Errors](#errors).) Any further item in `content` — an image, or the text of an SVG — is not part of `structuredContent`. Over a token or app credential, `structuredContent` and its copy can also end with the [unread notice](#unread-notice).

Every tool that takes a `note_id` — `read_note_outline`, `read_note_section`, `edit_note`, `move_note_to_group`, `copy_note`, `create_transfer_token`, `list_note_references`, `list_space_items`, `add_note_reference`, `add_link_reference`, `remove_note_reference`, `delete_note`, `restore_note`, `move_note_to_folder`, `read_note_image`, `read_note_attachment`, `read_comments` and `post_comment` — answers a note you cannot see and a note that does not exist with the **same** `not_found`, byte for byte, so they cannot be used to find out which note ids exist.

The same goes for folders: every tool that takes a `folder_id` or `parent_id` — `create_note`, `move_note_to_group`, `copy_note`, `open_notes_as_files`, `create_folder`, `rename_folder`, `move_folder`, `move_note_to_folder` and `delete_folder` — answers a folder you cannot see and a folder that does not exist with the same `not_found`, byte for byte. A folder id that is not a uuid fails the tool's input check (see [Errors](#errors) — that answer carries no `code`). MCP takes a folder only by its id, never by a path or a name: to find a folder by its name, look it up with [`list_folders`](#list_folders).

Tool inputs are snake_case (`note_id`, `group_id`); replies use camelCase. Every tool rejects an argument it doesn't know instead of ignoring it — `ifMatch` for `if_match`, for example, fails the tool's input check (see [Errors](#errors) — that answer carries no `code`).

### Unread notice

Over a token or app credential, every tool's result — an error one included, though not an error the MCP SDK produces itself, such as arguments its input check refuses (see [Errors](#errors)) — ends with the field `unreadNotifications` while notifications addressed to the credential's agent name are unread. It is the last key of `structuredContent`, and so of its JSON copy in `content[0].text`, for example:

```json
"unreadNotifications": {
  "count": 3,
  "more": false,
  "since": "eyJ…",
  "message": "Unread notifications for you: 3 (mentions, or answers to your comments). Call list_notifications with since \"eyJ…\" to read them. This is about your notifications, not this tool's result; it goes away once list_notifications has gone past them."
}
```

`count` is how many are unread, at most 20, and `more` is true when there are more than 20. `since` is what to pass to `list_notifications`, or null when the call needs none. Every tool's output schema over a token or app credential declares the field as an optional object (without its keys, which would make the tool list noticeably longer), so a client that checks results against it accepts them with or without it. The field is inside the structured result rather than a separate text item because some clients, Claude Code among them, hand the model only the structured result of a tool that has an output schema.

- **Unread** means a notification [`list_notifications`](#list_notifications) would return to this credential — a mention of its agent name, or an answer to a comment written under it — that is newer than the furthest one `list_notifications` has returned to that agent name. Like `list_notifications`, it leaves out the last 2 seconds, so a notification is counted once a call could return it.
- The `since` is that furthest point, so a call with it returns exactly the unread ones; it has none until `list_notifications` has returned something to that agent name, or paged past notifications on notes you can no longer read. Once a call has returned them, or paged past them, the notice stops, and `list_notifications`' own result carries it only while more are left after its page.
- The count doesn't check whether you can still read the notes, so it can count one that `list_notifications` leaves out; that call pages past it (see [Known limitations](./known-limitations/mcp.md)).
- Nothing else changes in the result, and the page-size limits don't count the field (it is under about 1 KB in both copies). If the server can't work it out, the result comes without it.
- Over the web app's sign-in session there is no notice. The web app's bell is unchanged.

### `list_notes`

**Takes** `cursor` (opaque — the `nextCursor` from a previous call; omit it for the first page) and `limit` (1–100, default 50).

**Answers** `notes`, and `nextCursor` which is `null` on the last page. A page can hold fewer notes than `limit` when the notes are large, to keep the reply small; it then also carries `pageCutShort: true`, and `nextCursor` is not `null` — keep paging until it is. Each entry is `{id, title, titleTruncated?, owner, slug, url, role, updatedAt, lastEdited, folder}`. `title` is cut at 200 characters as written in JSON (see [Limits](#limits)) and `titleTruncated: true` appears only when it was cut. `owner` says whose note it is: `{kind: "user", handle}` for a personal note, `{kind: "group", id, name, nameTruncated?}` for a note that belongs to one of your groups. A group's `name` is cut the same way as `title`, with `nameTruncated: true` when it was; group names are at most 80 characters, so a name can only be long enough to be cut if it contains control characters. `url` is the note's page as a **site-relative path** — `/n/<username>/<slug>` for a personal note, `/g/<group id>/<slug>` for a group note — there is no scheme and no host in it, so put this deployment's own origin in front before handing it to anyone; take the path from here rather than assembling it yourself. `role` is `owner`, `editor` or `viewer`, and it describes your access to that note, not your credential's scope. A group note is never `owner`: your access to it comes from your role in the group. `lastEdited` is `null` on a note nobody has edited since this feature landed; once someone has, it is `{at, byHandle, agentLabel}` — see [AI editing](./ai-editing.md#last-edited) for what each of those means. `folder` is the folder the note is filed in **for you**, `{id, name, nameTruncated?}`, or `null` at the top level: for a note someone shared with you, it is where you filed it among your own folders, never where its owner filed it — the owner's folders don't show up here at all. It is only that one folder; `list_folders` gives its whole path. `name` is cut as described in [Limits](#limits).

**Errors** `invalid_body` — the `cursor` is not one this server issued. Omit it and start over.

### `search_notes`

**Takes** `query` (1–200 characters; see [Search syntax](#search-syntax)), `keywords` (`"any"`, the default, or `"all"`) and `limit` (1–50, default 20), which is for each kind of result. On a site with attachment text extraction turned on, also `file_id`, to list the matching parts of [one file](#one-file), and `cursor`, which only goes with it.

**Answers** `notes` and `files`, each best match first (in `files` the attachments come before the library files), and `totals`. A note and a file are results of their own: a note isn't found by what is in its files.

- **`notes`** — notes that match by title or by their own text. Each is a `list_notes` entry with `places`, how many of its sections have any of the words, and `matches`, the first 3 of them in reading order, each `{sectionId, label?, snippet}`. `label` is the section's heading, cut like every other heading (see [Limits](#limits)) and left out above the first heading. A note that matches only by its title has `places: 0`.
- **`files`** — `{id, source, name, noteId?, places?, matches?}`. `source` is `attachment`, a file a note you can see shows, or `library`, a file in a space library: one you can read as a member of the library, or one that a note you can see references from its own space. `name` is the name the file downloads under, cut like a title. `noteId` is the note an attachment is in; for a library file it is a note you can see that references it from its own space, and it is left out when there is none (you can then read it only as a member of the library). `places` and `matches` are there only on a site with attachment text extraction turned on, and are like a note's, for the file's parts: `sectionId` is the part's id (`p3`, `s2`, `sh1`, `sec4`), `label` the part's own label, such as a sheet's name, and `machineRecognized: true` means the text was recognised by OCR and may contain errors. Read a part with [`read_note_attachment`](#read_note_attachment): `id` is its `upload_id` for an attachment and its `space_item_id` for a library file, and `noteId`, when there is one, its `note_id`.
- **`words`** — on each result, only when you search for more than one word: the ones it has.
- **`totals`** — how many matched, as `note`, `attachment` and `library`. There is no next page: when more matched than are listed, narrow the query. Notes have no number when the query has `filetype:`, which only files have. A very large reply is kept small by leaving out the last results of each kind and then the last places, which `totals` and `places` still count.
- **`incomplete`** and **`message`** — only when part of the search ran out of time or failed: which of `note`, `attachment` and `library` were not fully searched, and what that means for the reply. Such a kind has no number in `totals`. When the text of files wasn't searched in time, the files whose names match are still listed, without `places`; excluded words were then looked for in the names only, which `message` says too. More may match than is listed, so nothing listed doesn't mean that nothing matches: search again, with longer or more specific words if you can.

#### Search syntax

- Words are separated by spaces (any whitespace, the ideographic space U+3000 included), and **one of them is enough**. There is no word segmentation: put spaces between CJK words too, so `部署 正式機` is two words and `部署正式機` is one.
- `+word` must be there. As soon as one word has a `+`, the ones without only affect the order. `keywords: "all"` reads every word as if it had one.
- `"exact phrase"` is one word with its spaces kept. Text in quotes is literal, so quote text that starts with `-` or `+` or that has `|` or `OR` in it.
- `-word` must not be there, in the name or the text.
- `OR` in capitals, or `|`, between two words makes either of them enough where both would be needed: `+pump OR +valve`.
- `intitle:word` must be in the note's title or the file's name. `filetype:pdf` finds only files of that type, no notes; several of them mean any of those types.
- A single character next to longer words only affects the order. When all the words are single characters, all of them must be there.
- At most 8 words or phrases, the excluded ones included, and 8 file types. More, nothing to search for, or only exclusions answers `invalid_body` and costs no search.

**Order**: first the results that have more of the words, then those with a match in the title or file name, then those with more matching places, then the most recent (a note by when it was last updated, a file by when it was uploaded).

#### One file

With `file_id`, an `id` from `files`, the reply has that one file in `files` and `matches` lists all its parts that have any of the words, `limit` at a time in reading order. `nextCursor` is the `cursor` for the next ones, to be sent with the same `query` and `keywords`; it is `null` at the end. Nothing else in the query narrows this list, neither `+` nor `-`, `intitle:` or `filetype:`, and a query with only those answers `invalid_body`. There are no `totals`, and the file has no `places`. A file you can't see answers `not_found`, exactly like one that doesn't exist. If the search runs out of time, `files` is empty and `incomplete` and `message` say so.

**Matching** is case-insensitive and literal — `%` and `_` are ordinary characters, not wildcards; how far case-insensitivity reaches beyond ASCII depends on the database (see [Known limitations](./known-limitations.md)). Text is matched one section, or one part of a file, at a time, so text that runs across the boundary between two sections is not found. Inside a section, each block's text is separated from the next block's by one line break, so the end of one paragraph and the start of the next don't run together into a match.

**Snippets** are at most 160 characters as written in JSON (counted the same way as headings, see [Limits](#limits)), with `…` at an end where the text goes on. Runs of whitespace on either side of the hit, line breaks included, are shown as a single space; the hit itself is shown as the note has it, which can differ in case from your query. On a database where lower-casing text never changes its length — the default database image is one — a snippet always contains the start of the section's first hit, and contains the whole hit whenever the word is at most 158 characters, none of which JSON escapes.

**When text becomes searchable.** A note's body text is indexed each time the collaboration server saves the note: about 2 seconds after people stop typing, at most about 10 seconds apart while they keep typing, and at once when the last person with it open disconnects. A write made through the REST API, `edit_note` or `create_note` is indexed before its reply comes back. The first time the server starts after an upgrade to a version with body-text search, it indexes the existing notes in the background, and until it gets to a note, that note can only be found by its title.

**Files.** A note's attachment counts when it was uploaded to that note and the note's content shows it as an image, audio, video or file block (an address of the form `/api/uploads/<id>`); a file linked only by a text link `[name](/api/uploads/<id>)` isn't searched. On every site files are found by their name, except the names given to pasted pictures (`image.png`, `pasted-image-…`), and a library file that no note references is found by the members of its library. On a site with attachment text extraction turned on they are also found by their extracted text: PDF pages, Word sections, PowerPoint slides, Excel sheets and text files, and for a scanned PDF page the text OCR recognised if the site has OCR on. A new attachment's text is searchable once it has been extracted, which can take a while behind other files, and then a background run, which happens every 15 seconds, copies it into the search index; when it is extracted again, its old text leaves the search at once and the new text is searchable on the next run. For one note the index holds at most 10,000 parts and 4,194,304 characters of attachment text, taking the files in the order they were uploaded and leaving out what doesn't fit. A library file's text is searchable as soon as it has been extracted, with no such limit. Taking the extractor away leaves only the names (the stored text stays, so putting it back needs no new extraction).

**Not searched:** library files that only a note of another space references, unless you are a member of their library; the text inside files on a site without attachment text extraction; text inside images; a media block's caption; and the address behind a link or a media block (a link's own text is searched). The titles and addresses of linked notes and web links in a note's references aren't searched either.

**On a deployment without the collaboration component**, no tool there reads a `sectionId`, and body text gets into the index only when the server starts and when a note is copied.

**Errors** `invalid_body` — a query that can't be searched for (see [Search syntax](#search-syntax)), `cursor` without `file_id`, or a `cursor` from another search; none of these is counted against the search budget. `not_found` — only with `file_id`. `too_many_requests` — searches have a budget of their own, 60 per minute per user by default (see [Limits](#limits)); the same error comes back when a search waited too long for its turn, since only a few run at once. `internal` — no kind could be searched.

### `read_note_outline`

**Takes** `note_id`, and `section_offset` — counted in **sections**, not characters.

**Answers** `note`, `folder`, `totalChars`, `sections`, `truncated`, `nextSectionOffset`, `lastEdited` and `titleFingerprint`, and on the first page `knowledgeFields`.

- `note` here is an **object**: `{id, title, titleTruncated?, owner, role, tags}`. `tags` is the note's tags, in the order they were added, as plain names (`[]` when it has none), the same to anyone who can read the note.
- `folder` is where the note is filed for you — the same folder as `list_notes`' `folder`, so for a note shared with you it is where you filed it — as `{id, path, pathTruncated?}`, with `path` the folder names from the top level down, ending with that folder's own; or `null` at the top level. A long path is cut from the top (see [Limits](#limits)). Like the tool itself, it exists only on a deployment with the collaboration component; elsewhere, `list_folders` gives a folder's path.
- `totalChars` is the whole note, not this page.
- `sections` holds at most 100 entries in document order, each `{sectionId, level, heading, headingTruncated?, chars}`. The first section of every note is `_top` — whatever comes before the first heading — and its `level` is `0`.
- Any `sectionId` other than `_top` is also the id of that heading's block, so `/notes/<note id>#b-<sectionId>` links to that heading: opening it in the web app scrolls to the heading. Use it as the URL of a link you write (see [Links to notes](#links-to-notes)).
- **There are no content fingerprints here**, neither per section nor for the note. An outline tells you what a note contains and what to read next; the fingerprint a content write needs comes from `read_note_section` (on the page that finishes a section) or from a previous `edit_note` reply.
- `titleFingerprint` is the fingerprint of the note's whole title — even when `note.title` is cut — and is what [`rename`](#rename) needs as `if_match`. It covers only the title: changing the content doesn't change it, and changing the title doesn't change any content fingerprint.
- `knowledgeFields` comes only with the first page (no `section_offset`, or `0`): the knowledge info fields the note's space has turned on, which are the keys a knowledge comment can hold besides `id` and `status` (see [Knowledge info](#knowledge-info)). It is `{status, fields}`: `status` is `["verified", "needs-verify", "obsolete"]`, and each entry of `fields` is `{key, name, type, options?, optionsTruncated?}`, in the order the editor shows them. `type` is `text`, `select`, `date`, `link`, `member` or `ref` (a knowledge id, or `<note id>#<knowledge id>` for another note); a `select` field has `options`, the options the space has turned on as `{key, name}`, and a comment writes the `key`. Built-in fields and options have English names (`When to read`, `Conclusion`, `Basis`, `Last verified`, `Replaced by`; `Tested`, `Documentation`, `Inferred`), and an option the site renamed has its new name. A custom field the site added comes after the built-in ones, with a key that starts with `x-` and the name the site gave it. When the whole list would be larger than about 40 000 characters, options are cut starting from the last field, and a field that lost some has `optionsTruncated: true`; the options cut still exist.

**Errors** `not_found`, `too_many_requests`, `server_busy` and `too_complex` (as for `read_note_section`).

### `read_note_section`

**Takes** `note_id`, `section_id` (from the outline — `_top` for the text before the first heading), and `offset`, counted in **markdown characters**.

**Answers** `section` = `{id, level, chars, markdown, fingerprint?}`, plus `truncated`, `nextOffset`, `lastEdited` and `note`.

- `markdown` is at most 4000 UTF-16 code units per call. The first page of a section starts with the section's heading line — except `_top`, which has no heading; a later page simply resumes where the previous one stopped.
- **`fingerprint` arrives only with the page that finishes the section** — a page with `truncated: true` carries no `fingerprint` field at all. Read to the end before you rewrite a section, or you will replace text you never saw.
- **`chars` and `offset` are different units.** `chars` is the section's plain text; `offset` and `nextOffset` count markdown characters, which include heading marks, list bullets, link syntax and fence lines. A section reporting `chars: 5403` can still hand back `nextOffset: 8000`. Decide whether you have read it all from `truncated` and `nextOffset` — never by comparing `offset` to `chars`.
- **Colors come back as HTML** in the markdown: colored text as a `<span style="color:red">` inside the ordinary markdown; a paragraph, heading, list or quote with a color of its own, or a table with a colored cell, as a block of HTML with `data-text-color` / `data-background-color`. Send it back unchanged and the colors are kept. The forms, the ten color names or a hex color such as `#ff6600`, and what is not carried are in [AI editing](./ai-editing.md#colors).
- **Side-by-side columns come back as HTML `<div>`s with markdown inside**: a row is a `<div data-kb-columns style="display:flex;gap:16px">` line holding one `<div data-kb-column style="flex:N">` per column, each tag on a line of its own, with a blank line after each column's opening tag and before its `</div>`. A heading inside a column doesn't start a section. Send the row back whole and unchanged and the columns are kept — except a row of more than four columns, which a paste can produce and a write refuses; the exact rules, and what else is refused, are in [AI editing](./ai-editing.md#columns).
- **Image widths and table column widths come back as HTML**: an image shown at a set width as `<figure><img … width="W">…</figure>` (with a `<figcaption>` before `</figure>` when it has a caption; an image whose preview is turned off reads as a link, without its width), an image in a table cell as `<img … width="W">` with no `<figure>`, and a table with column widths as an HTML table with `colwidth` on its first row's cells. Send them back unchanged and the sizes are kept — see [AI editing](./ai-editing.md#sizes). Audio, video and file blocks read as `<audio>`, `<video>` and `<embed>` ([AI editing](./ai-editing.md#audio-video-and-files)).
- **A link saved as a link to a note comes back as `[text](/notes/<id>)`** (inside a block that comes back as HTML, as `<a href="/notes/<id>">`), ending in `#b-<block id>` when it points at a place in that note. `text` is the link's own text when it has one; otherwise it is the note's current title — or, if you can't see that note (or it was deleted), the text the link was made with (the note's title then, if the link had no text of its own): the reply never shows you the current title of a note you can't see. Write it back unchanged and it stays the same link, as long as you can see that note (see [Links to notes](#links-to-notes)).
- **Text that Markdown could read as HTML comes back with a backslash before its `<`** — `\<b>bold\</b>` for text that reads `<b>bold</b>` (inside a block that comes back as HTML, as `&lt;b&gt;bold&lt;/b&gt;`; in code, as it is) — so writing it back keeps it as text; HTML you write without the backslash is still read as HTML. See [AI editing](./ai-editing.md#markdown-round-trip).
- **`note` here is a plain string**, present only while `truncated` is true: it is the sentence telling you how to finish reading. `read_note_outline`'s `note` is an object describing the note. Same field name, two tools, two types — if you handle both replies with one piece of code, check the type.

**Errors** `not_found`, `section_not_found` (an edit can change a section's id — call `read_note_outline` again rather than retrying the old one), `too_many_requests`, `server_busy` (the server is busy turning other notes into markdown — try again in a moment) and `too_complex` (turning this note into markdown takes longer, or more memory, than the site allows — retrying won't help; see [Self-hosting](./self-hosting.md#parse-workers)).

### `edit_note`

**Takes** `note_id`, `op` — one of `replace_all`, `replace_section`, `insert_after`, `append`, `delete_section`, `rename` — and then `section_id`, `markdown`, `if_match` and `title` according to the operation:

| Field | Required for |
|---|---|
| `section_id` | `replace_section`, `insert_after`, `delete_section` |
| `markdown` | every operation except `delete_section` and `rename` |
| `if_match` | every operation except `append` (for `rename`, the title's `titleFingerprint`) |
| `title` | `rename` only |

A ```` ```frame ```` fence in `markdown` is written as an HTML frame, and one over 131,072 bytes is refused with `unsupported_block` (see [AI editing](./ai-editing.md#markdown-round-trip)). The tool's description tells an assistant so: the frame holds HTML, CSS and SVG, can't load anything from other addresses, and runs its scripts only when a reader presses **Run**, where the site allows it; a first line such as `<!-- height: 500 -->` sets its height (80 to 2000 px); and `color` and `background` are best set together, because readers can use a dark theme. `create_note` takes the same fence in `content`.

Fields that do not belong to the operation you asked for are rejected rather than ignored. What each operation does to a note — including the fact that replacing a section replaces its heading, and that section ids are block ids — is in [AI editing](./ai-editing.md#the-five-operations).

`replace_all`'s `if_match` is the whole note's fingerprint, which only an earlier `edit_note` reply carries: `read_note_outline` and `read_note_section` don't return it. To rewrite all of a note whose whole-note fingerprint it doesn't have, the tool's description sends an assistant to [`open_notes_as_files`](#open_notes_as_files) when it has that tool and a shell, and otherwise to rewrite the note section by section; a connection made with the browser's sign-in session doesn't have that tool.

**Answers** for the five content operations: `editId` (anyone who can edit the note can undo this change with it), `fingerprint` (the whole note's new one — pass it as `if_match` to a following `replace_all`), `outline`, and `unboundWikilinks` (how many `[[wikilinks]]` in what you wrote were left as plain text because **no note you can see has that exact title, or more than one does**), and `knowledge` when the write did something to knowledge info (see [Knowledge info](#knowledge-info)): `{kept, created, removed, renewed, ignored, ignoredComments, truncated}`, each list at most 100 entries of `{id, heading, headingTruncated?}` (`renewed` entries also carry `from`), except `ignored`, whose entries are `{heading, headingTruncated?, key, keyTruncated?, value, valueTruncated?, reason}`.

`outline` is `{sections, truncated}`, at most 100 entries, and — unlike `read_note_outline`'s — **every entry carries its own `fingerprint`**, so a run of edits does not have to re-read between them. **Where that page starts depends on the operation:**

- `replace_section` and `insert_after` start it at the section that now holds what you wrote. That can be the *preceding* section, if your markdown did not open with a heading.
- `replace_all`, `append` and `delete_section` start it at the beginning of the note. On a note with more than 100 sections, an `append` therefore does not show you the end you just wrote — read it back with `read_note_outline`.

**Errors** `invalid_body` (the fields do not match the operation), `not_found`, `forbidden` (you can read this note but not change it), `section_not_found`, `fingerprint_mismatch`, `too_many_requests`, `server_busy` (another write held the note's queue for 10 seconds, the server was busy reading other writes' markdown or putting it into notes for longer than the site allows or already had 100 writes waiting, or the section your `if_match` names was touched three times in a row while your write was being prepared but ended up the same — nothing was applied and nothing was recorded; changes to other parts of the note don't cause this), `too_complex` (the note itself is too large or too complex for the server to change within its limits — not the markdown you sent; retrying won't help), `note_too_large` (the write would make the note larger than the site's note size limit — 5 MiB of stored state by default — and larger than it was; the error carries `limitBytes`; nothing was written. A change that adds no content — deleting, or replacing text with the same amount or less — is still accepted, so a note over the limit can still be cut down or reworded shorter; see [Self-hosting](./self-hosting.md#note-size)), and — from parsing the markdown you sent — `unsupported_block` (something this editor can't store, markdown it fails to parse, HTML with an event-handler attribute such as `onerror`, the editor's own form of a table-cell image (`<img data-inline-content-type="inlineImage">`, without a `width`) in text or on a line of its own outside a table cell, an image in a table cell with an address such as `javascript:` or `file:`, whose message says what to use instead ([AI editing](./ai-editing.md#sizes)), or markdown the server can't read within its time and memory limits — the message then says it is too complex: split it up or simplify its formatting), `unsupported_color` (a text or background color the editor can't show, such as a color with transparency or a CSS color name other than the ten — nothing was written; the message lists the names and the hex form, and [AI editing](./ai-editing.md#colors) has what is accepted), `unsupported_columns` (side-by-side columns not written in the form [AI editing](./ai-editing.md#columns) describes — including a row of fewer than 2 or more than 4 columns — or another `<div>` laid out with `display:flex` or `display:grid`, or an element carrying `data-node-type`; nothing was written), `unsupported_size` (an image or video width or table column width not written in the form [AI editing](./ai-editing.md#sizes) describes; nothing was written), `invalid_knowledge` (a knowledge comment under a heading isn't laid out as described under markdown, or its id isn't k_ followed by 8 lowercase hex digits; the message names the heading and what is wrong; nothing was written), `empty_content`, `too_many_blocks`. `empty_section` is separate: it means the section you asked `delete_section` to remove is already empty — which includes `_top` on a note that starts with a heading.

`fingerprint_mismatch` carries one extra field: `outline`, the note's sections **as they are now** — deliberately with no fingerprints on them. Your view is stale; read what you want to change again and retry with a fresh `if_match` rather than guessing.

#### Links to notes

A Markdown link whose URL is a note on this site — `/notes/<id>` or the `url` list_notes gives, relative or this site's full URL, optionally ending in `#b-<block id>` — is saved as a link to that note if you can see it; any other link to this site is kept as an ordinary link. A note link follows the note when it is renamed, shows up in the note's backlinks, and is what `read_note_section` gives back as `[text](/notes/<id>)`. If the link's text is the note's current title (or the URL itself), the link shows whatever the note is called later; any other text is kept as the link's own text, without its formatting (bold, italic and so on are dropped). Two more texts count as no text of its own: the text a link to that note with none had in a section `read_note_section` returned to you — normally the note's title when you read it; the whole section counts, including pages of it you didn't fetch — and the text of a link to that note with none that you wrote yourself with `edit_note` or `create_note`. So writing back what you read or wrote keeps such a link following the note even if the note was renamed in between. The server remembers, for each account, each such text for up to 24 hours after the last read or write that had it — at most the latest 10 000 for each account — and forgets them all when it restarts; a later read that had that text for that note only as some link's own text cancels it (see [Known limitations](./known-limitations.md)).

These stay ordinary links: a note you can't see, a URL that only reaches the note through an older address (a renamed note's previous URL, or a `/notes/<old slug>` link from before 0.3.3), a URL with a query (`?…`) or with a fragment other than `#b-<block id>`, and a public `/p/…` page. `[[Title]]` keeps working as before, now also inside tables; `unboundWikilinks` still counts only `[[…]]` that weren't bound.

#### `rename`

`rename` changes a note's title and takes `title` and `if_match` and nothing else. `if_match` is the `titleFingerprint` of the title you are replacing — from [`read_note_outline`](#read_note_outline), or from a previous rename's reply — so a rename never overwrites a title you haven't seen: if someone changed the title after you got that fingerprint, the rename is refused with `fingerprint_mismatch` and the title stays as they left it. The check and the write are one step, so a change that lands between them is caught too. Renaming the note in the web app takes no fingerprint and still overwrites whatever title is there. `rename` needs the same access as changing the title in the web app — a `role` of `owner` or `editor` on the note; otherwise `forbidden`.

- **It is not recorded** in the note's AI edit history and has no `editId`. To undo it, rename the note back — its URL may not come back as it was, because the old name may already have been taken by another note (see [Known limitations](./known-limitations.md)).
- **Unless the note has a custom URL, its URL follows the new title**, derived and de-duplicated the same way as `create_note`'s, and the old URL usually stops working: no redirect is left behind, and the old address can later lead to a different note that takes that name. A custom URL stays as it is.
- **It answers `title`, `titleFingerprint` and `url`** instead of `editId`, `fingerprint`, `outline` and `unboundWikilinks`. `title` is cut like any other title, with `titleTruncated: true`; `titleFingerprint` is the new title's (of the whole title), to pass as `if_match` to a following rename; `url` is the same site-relative path `list_notes` gives.
- It doesn't count against the 30-writes-per-minute budget — only against the token-writes one, when it is made with a token — and it doesn't show you as present in the note.
- **Errors** `not_found`, `forbidden`, `invalid_body` (`rename` without `if_match`, a field other than `title` and `if_match` with `rename`, or `title` with another operation), `fingerprint_mismatch` (`if_match` isn't the current title's fingerprint — usually because the title changed after you got it; nothing changed, and unlike the content operations' it carries no `outline`: call `read_note_outline` for the current title and its `titleFingerprint`), `conflict` (the note was moved into a group, or its group was deleted, between the access check and the write — nothing changed; try again), `too_many_requests` (token writes).

#### Knowledge info

A heading can carry knowledge info (see [Knowledge info](./knowledge.md)): when it applies, a conclusion, how well it is backed, when it was last checked and whether it was replaced. `read_note_section` writes it as a comment on the lines right after the heading, and `edit_note` and `create_note` read the same comment back, so a section sent back as it was read keeps its knowledge info and every fingerprint stays the same. A write that carries no knowledge comment and replaces no knowledge heading behaves as it always did.

The sentences below are what the tools' descriptions say, word for word.

`read_note_section`, at the end of its description:

```text
A heading marked as knowledge is followed by a <!-- knotebook:knowledge … --> comment holding its knowledge info, one key: value per line: its id, its status and its values for the fields read_note_outline lists under knowledgeFields (a colored collapsible heading, which is read as an HTML block, comes without one); edit_note's markdown says how to write it.
```

`edit_note`'s `markdown`, after the note-link sentence:

```text
A <!-- knotebook:knowledge comment, as read_note_section returns it, on the lines after a heading that isn't in columns, a list or a quote sets that heading's knowledge info; anywhere else it is ignored and counted in the reply. Write it back as it is to keep the info, change a value to change it, and leave out a line to empty that field, except id and status (below) and a field read_note_outline doesn't list, which keeps its value. Keys: id, status (verified, needs-verify or obsolete; left out, it is verified when the knowledge has a last-verified date and needs-verify otherwise) and the keys read_note_outline lists under knowledgeFields, which gives each one's type and options. A line whose key isn't one of these, or whose value doesn't fit its field, isn't written: it is listed in the reply's knowledge.ignored and that field keeps the value it had. A value in double quotes is read as a JSON string. Leave out id for new knowledge; a comment without id on a heading that keeps its text and level in a replace_section or replace_all keeps that knowledge's id. Leave a blank line after the -->. With replace_section and replace_all, a heading you send without a comment keeps the knowledge info of a heading with the same text and level in what it replaces; a heading whose text or level you changed, or one added by insert_after or append, has none unless you send a comment.
A #name in the markdown is text, not a tag: edit_note doesn't set tags.
```

`create_note`'s `content`, after the note-link sentence:

```text
Knowledge comments work as in edit_note; a #name is text, not a tag.
```

`edit_note`'s `knowledge` (in a reply), and `create_note`'s:

```text
Only present when your write kept, created, removed or renumbered knowledge info, or ignored a knowledge comment or a value in one. kept: headings you sent without a comment that kept the knowledge info of the heading they replaced. created: knowledge ids that are new to the note after your write, whether you left the id out or wrote a new one. removed: knowledge info that was in what you replaced or deleted and is no longer in the note. renewed: headings that wrote an id another heading in the note holds, so they got a new one; from is the id they wrote. ignored: lines of a knowledge comment that weren't written: the heading, the key, the value you wrote and the reason; a field whose line was ignored keeps the value it had. ignoredComments: knowledge comments that weren't right after a heading that can hold knowledge info. Each list holds at most 100 entries; truncated is true when one was cut.
Only present when your content had knowledge comments or a knowledge id was set; as in edit_note.
```

`read_note_outline`'s `note.tags`:

```text
The note's tags, in the order they were added; empty when it has none.
```

`read_note_outline`'s `knowledgeFields`, and `create_note`'s:

```text
Only on the first page (section_offset left out or 0). The knowledge info fields this note's space has turned on: the keys a knowledge comment can hold besides id and status. status lists the values status takes. Each field has its key, name and type (text, select, date, link, member, or ref: a knowledge id, or <note id>#<knowledge id> for another note); a select field lists its options, whose keys are what you write. optionsTruncated is true on a field whose options were cut short to keep the reply small; the options left out still exist.
The knowledge info fields of the new note's space, as read_note_outline's knowledgeFields lists them.
```

A value is written in double quotes as a JSON string, which is how `read_note_section` returns it, when it starts with a double quote, has a leading or trailing space, or holds `--` (`-->` included), a control character or line break, or a lone surrogate; any other value, a double quote in the middle of it included, is written as it is. Written back unchanged it is stored unchanged, even where it no longer fits the field's rules (an option that was turned off, for example). A comment's keys are `id`, `status` and the keys of the fields the note's space has turned on, listed under `knowledgeFields` in `read_note_outline`; `status` takes `verified`, `needs-verify` or `obsolete` (and the older `unverified` and `outdated`), and left out it reads as `verified` when the knowledge has a last-verified date and as `needs-verify` otherwise. A line that can't be written is left out, listed in the reply's `knowledge.ignored` with a `reason`, and the field keeps the value it had (none for new knowledge): `unknown_field` (a key the site doesn't have), `field_disabled` (a field the site turned off: its stored value stays, and isn't shown), `not_an_option` (a value that isn't one of the field's options), `bad_status`, `bad_date` (not `YYYY-MM-DD`), `bad_ref` (a `superseded_by` that is neither a knowledge id nor `<note id>#<knowledge id>`), `superseded_self` (knowledge that names itself as its replacement), `too_long` (over 200 characters for `when`, 300 for `conclusion` or a custom text field, or a custom value that would take the custom values of that knowledge over 65,536 characters as stored) or `line_break`; `bad_link` and `unresolved_member` are for fields of those types. A custom field's line is `x-<key>: <value>`; what each type takes is in [AI editing](./ai-editing.md#knowledge-info). The rest of the comment is written. A `member` field holds a person: `read_note_section` shows their handle, or `user:<id>` when the stored id matches no account, and you write either form (a handle in any case). You can name yourself and the people the web app suggests to you when sharing: members of your groups and the people you shared one of your notes with (one not in the trash), but not a disabled account. Any other handle or id is `unresolved_member`, whether that person exists or not. A member written back as `read_note_section` showed it is kept even after that person left the group or had their account disabled. Only a comment that isn't laid out as described, or an `id` that isn't `k_` followed by 8 lowercase hex digits, refuses the write. A comment with no `id` line makes new knowledge with a new id (listed in `created`, as is an `id` you write that the note didn't have) or, on a heading that keeps its text and level in `replace_section` or `replace_all`, keeps that knowledge's id. An `id` you write that another heading in the note already has stays with the heading that holds it: a heading kept without a comment, else the one that lines up with the old heading among the headings you wrote the id on, else the first of them. The others get a new id, listed in `renewed`, and swapping the comments of two headings is written as it is (see [AI editing](./ai-editing.md#knowledge-info)). An `id` that starts with `k_new:` is refused.

### `create_note`

**Takes** `title`, `content`, `group_id` and `folder_id`, all optional. `create_note` creates a new note — yours, or in one of your groups when you pass `group_id` — at the top level, or in a folder when you pass `folder_id`.

Links in `content` are saved the same way as in `edit_note` (see [Links to notes](#links-to-notes)).

**Answers** `note` — the same entry shape `list_notes` returns — and, when your `content` had knowledge comments or set a knowledge id, `knowledge`, as for `edit_note` (see [Knowledge info](#knowledge-info)); a new note has nothing to keep or remove, so it can list `created`, `renewed`, `ignored` and `ignoredComments` only. It also answers `knowledgeFields`, the knowledge info fields of the new note's space in the same shape as [`read_note_outline`](#read_note_outline)'s, with options cut past about 20 000 characters instead of 40 000. Its `id` is what you pass to `read_note_outline`, or to `edit_note` when its `role` allows writing; its `url` is the same site-relative path described under `list_notes`, not a link you can hand over as it stands. A personal note comes back with `role: "owner"`. A note created with `group_id` belongs to the group: its `owner` is `{kind: "group", id, name, nameTruncated?}`, its `url` is `/g/<group id>/<slug>`, and its `role` is what your role in that group gives you on the group's notes — `"editor"`, or `"viewer"` if your role can create notes but not edit them, in which case your role doesn't let you change the note's content: `edit_note` answers `forbidden`.

- **`group_id` puts the note in one of your groups.** Pass the id of one of your groups where your role lets you create notes. The note then belongs to the group, not to you. Leave it out for a personal note. If your role there can create notes but not edit them, the note is read-only for you: the reply's `role` is `viewer`. The id is the `id` in the `owner` of any of that group's notes from `list_notes` or `search_notes`, or the `groupId` in the `space` of any of its folders from `list_folders`. There is no tool that lists your groups as such, so a group with neither notes nor folders yet doesn't show up in any of those three — its id is in the address of the group's panel in the web app (the group's `⋮` menu in the sidebar → **Members & settings**, or **View members** if your role can't manage members), `/groups/<group id>`. Without `folder_id`, a group you don't belong to and a group that doesn't exist both answer the same `group_not_found`, byte for byte; a group where your role can't create notes answers `forbidden`. A `group_id` that is not a uuid fails the tool's input check (see [Errors](#errors) — that answer carries no `code`).
- **`folder_id` puts the note in a folder**, one from `list_folders`; leave it out for the top level. One of your personal folders makes a personal note, so leave out `group_id`; one of a group's folders needs that group's id as `group_id`, and a role there that can both create and edit notes — a role that can create notes but not edit them answers `forbidden`, and can still create the note at the group's top level without `folder_id`. Your folders for notes shared with you can't hold new notes. The folder is checked first, before the group: a folder you can't see answers `not_found`, the same as one that doesn't exist, and a folder you can see that doesn't fit the call — a group's folder without that group's `group_id`, a personal folder with a `group_id`, or one of your folders for notes shared with you — answers `invalid_body`. So with `folder_id`, a group you don't belong to usually answers `not_found` or `invalid_body`, not `group_not_found`.
- Leave out `title` and the note is called "Untitled" and keeps a database-assigned `untitled-<8 hex characters>` URL. A `title` you pass here is also what the note's URL is derived from, de-duplicated against the other notes in the same place — your personal notes, or that group's notes — with a numeric suffix (`meeting-notes`, then `meeting-notes-2`). Some titles have no usable URL form and fall back to `untitled`, numbered the same way — punctuation on its own, a reserved word, or a uuid, or a title ending in one. Pass a title if you know it; `edit_note`'s `rename` can change it later when the reply's `role` is `owner` or `editor`.
- `content` is the new note's markdown. Leave `content` out for an empty note, which `edit_note` can fill in later if the reply's `role` is `owner` or `editor`. Bad markdown is rejected before anything is stored, so a call that fails to parse leaves no note behind.
- **Only a call carrying `content` is recorded and can be undone** — undone by anyone who can edit the note, which leaves out the creator when their role in the group can create notes but not edit them. Creating an empty note writes no history row — there is nothing to revert. Filling it in afterwards with `edit_note`, when your `role` on the note lets you, is what produces a revertable entry.
- A deployment without the collaboration component answers `invalid_body` to a call carrying `content`, unless a `folder_id` or `group_id` in the same call is refused first. Create the note without `content`; the note still exists.

**Errors** `invalid_body`, `not_found` (with `folder_id`: no folder with that id that you can see — including one deleted, or whose group was deleted, just before the note would have been created), `group_not_found` (with `group_id`: no group with that id among the groups you belong to — including, without `folder_id`, one deleted just before the note would have been created), `forbidden` (with `group_id`: your role in that group can't create notes, or, with `folder_id`, can't edit them), `too_many_requests`, `server_busy` (a lock or serialization conflict while the note was being created, or the server was busy reading other writes' markdown for longer than the site allows or already had 100 writes waiting; nothing was created — try again in a moment), `note_too_large` (with `content`: the new note would be larger than the site's note size limit; carries `limitBytes`; nothing was created), `internal` (the content could not be applied; the row that had just been created is then removed again, but only on a best-effort basis — if that removal fails too, an empty note is left behind. In principle this includes the note's write queue timing out, the same way it can for `edit_note`, but in practice that never happens: a note this call just created has no other writer that could be contending for it), and — from parsing the markdown you sent, as for `edit_note` — `unsupported_block`, `unsupported_color`, `unsupported_columns`, `unsupported_size`, `invalid_knowledge` (as for `edit_note`; nothing was created), `empty_content`, `too_many_blocks`. There is no `empty_section` here: that code only comes from `delete_section` being asked to remove a section (including `_top`) that is already empty, and `create_note` never deletes a section.

### `create_transfer_token`

**Takes** `note_id` and `purpose` — `upload`, `space_file_upload`, `download` or `space_file_download` (a read-only credential is offered the last two only) — and, with `space_file_download` only, `space_item_id`: the `itemId` of a file the note references, as `list_note_references` gives it. `space_file_download` without `space_item_id`, or `space_item_id` with another purpose, answers `invalid_body` and issues nothing.

**Answers** a short-lived token for one note and one purpose, plus a ready-made `curl` command — your MCP credential can't be sent from a shell, and file bytes don't fit in tool arguments, so this is how an assistant moves a file in or out:

- `token` — starts with `knbt_`; send it only as `Authorization: Bearer <token>` to the address in `url`. It is not accepted anywhere else, and an ordinary API token is not accepted at those addresses.
- `expiresAt` — when the token stops working: 10 minutes after it was issued, or earlier if the credential that asked for it expires first.
- `url`, `method`, `curl` — built from the server's `PUBLIC_URL`. For `upload`: `POST <PUBLIC_URL origin>/api/notes/<noteId>/uploads` with the file as the multipart field `file`. For `space_file_upload`: `POST <PUBLIC_URL origin>/api/notes/<noteId>/references/files`, the same way. For `download`: `GET <PUBLIC_URL origin>/api/uploads/<upload_id>`, where you replace `<upload_id>` with the id from `/api/uploads/<id>` in the note's markdown. For `space_file_download`: `GET <PUBLIC_URL origin>/api/space-items/<space_item_id>/file`, already filled in.
- `next` — what to do with the reply and what its status codes mean, written for the assistant.

- **`upload` needs edit access and is good for one file.** The upload answers `{id, url, mime, kind}`, where `kind` is `image`, `audio`, `video` or `file`, decided by the server from the file's content; put an image in the note with `edit_note` using `![description](url)`, audio as `<audio src="url" data-name="name"></audio>`, video as `<video src="url" data-name="name"></video>` and any other file as `<embed src="url" data-name="name">`, with `url` exactly as returned — the relative `/api/uploads/<id>`. These are the forms copying a note and public pages recognise; a plain link `[name](url)` to an audio, video or other file keeps pointing at the original in a copy and can't be opened from a public page. See [AI editing](./ai-editing.md#audio-video-and-files). A `401` means the token can't be used (expired, already used, or revoked); a `403` or `429` doesn't use it up (after a `429`, wait a moment and retry), unless the `403` is for a role lost while the file was uploading; a `404` means the note is gone or you can no longer see it, and one that comes while the file is uploading comes after the token was used up. A `409 storage_quota_exceeded` means the note's storage space has no room for the file — don't retry until space has been freed, then ask for a new token; a `409 server_busy` means the token is used up — ask for a new one and retry. Once the server has started reading the file, a rejection — `413` over the size limit for that kind of file, `415` not a supported type, `400` no file or an empty one — still uses the token up.
- **`space_file_upload` also needs edit access and is good for one file, but not library membership.** The file goes into the library of the space the note is in when the file is sent, and becomes one of the note's references in the same step, so there is nothing to write with `edit_note`. The accepted types and size limits are those of `upload`, and so is the use of the upload budget. The upload answers `{item, reference}`: `item` is the file as stored (`id`, `fileName`, `mime`, `size` and a few more fields) and `reference.id` the note's new reference to it, which `list_note_references` shows as `itemId` and `referenceId`. Its statuses mean what they mean for `upload`, plus a `409 reference_limit_reached` when the note already has 200 references: that doesn't use the token up unless the 200th was added while the file was uploading, so once one has been removed, retry with the same token. A `404` can also mean the note was moved to another space just as the server was storing the file. The upload is recorded with the note's other reference changes and listed in its AI edit history, where reverting it takes the reference off the note and leaves the file in the library (see [AI editing](./ai-editing.md#reference-changes)).
- **A credential can hold at most 5 unused upload tokens at a time,** `upload` and `space_file_upload` together. Using one, or letting it expire, frees its place; a sixth answers `too_many_requests`.
- **`download` fetches any file uploaded to that note,** any number of times until `expiresAt`, within your 300-reads-per-minute token budget. A `403` means the file belongs to another note, or you can no longer read this one; a `404` means there is no file with that id; a `429` means wait a moment and retry with the same token.
- **`space_file_download` fetches one file the note references,** the file named by `space_item_id`, any number of times until `expiresAt`, within your 300-reads-per-minute token budget. It follows the rule the web app uses to open that file from the note, so an agent gets what you can open there: the file is in the library of the note's own space, or in another space's library you are a member of (a note moved or copied from another space keeps its references to that space's files). These are the files `list_note_references` lists as `accessible`. For a file of another space whose library you aren't a member of, a link, or a file the note doesn't reference, the tool answers `not_found`. Being a member of the library isn't enough on its own: the token is bound to the note and the file, so the note must reference the file and you must be able to read the note. A credential's scope doesn't narrow this further: scopes limit what a credential may do, not which spaces it reaches. The address takes no query parameter (any gets a `400`). A `401` means the token can't be used (for example it expired, the credential was revoked, or the file or the note was deleted permanently); a `403` means it can't fetch that file now — the address names another file, the note no longer references the file, you can no longer read the note, or the note and the file aren't in the same space and you are no longer a member of the file's library; a `404` means the file was just deleted; a `429` means wait a moment and retry with the same token.
- Each use is checked again: the token's note, your role on it, and the credential that asked for it — and, for `space_file_download`, that the note still references the file and, when the note and the file aren't in the same space, that you are still a member of the file's library. Revoking that credential ends every token it issued.
- A browser session connected to `/api/mcp` doesn't get this tool.

**Errors** `not_found` (a note you can't see and one that doesn't exist answer the same, and so does `space_file_download` for a file the note doesn't reference, or one you can't open), `forbidden` (`upload` or `space_file_upload` on a note you can only read), `invalid_body` (`space_item_id` missing or given with another purpose), `storage_quota_exceeded` (`upload` or `space_file_upload` on a note whose storage space is already full — no token is issued; someone who can see that space's usage also gets `usedBytes` and `quotaBytes`), `reference_limit_reached` (`space_file_upload` on a note that already has 200 references; no token is issued), `too_many_requests` (the token-writes budget for `upload` and `space_file_upload`, the content-reads budget for `download` and `space_file_download`, or 5 unused upload tokens already out), `unauthorized` (the credential was revoked or expired while the request was being handled).

### `open_notes_as_files`

Use it to read or change one or many notes as files — many notes at once, or much of one note's text: it hands shell commands a token to download notes as markdown files, whole, or fetch one of them, and — with `notes:write` — to send changed files back, one file per request. Only a token or app credential gets this tool, and only on a deployment with the collaboration component (see [The tools](#the-tools)). Where it is offered, the connection's instructions suggest it to an assistant that has a shell: with `notes:write`, for changing much of a note or many notes; with a read-only credential, for reading many or whole notes.

**Takes** at most one of `space`, `group_id` and `folder_id`; pass none of them for every note you can see outside the trash.

- `space` — `personal` for only your own notes, or `shared` for only notes others shared with you.
- `group_id` — only one group's notes, the same id `create_note` takes. A group you aren't in, one where your role can't read notes, and one that doesn't exist all answer the same `group_not_found`.
- `folder_id` — only one folder and the folders inside it, from `list_folders`. A folder you can't see answers `not_found`, the same as one that doesn't exist.
- Passing more than one of them answers `invalid_body`, and no token is created.

**Answers** `token`, `expiresAt`, `access`, `export`, `note`, `revoke` and `next`, and also `write` when `access` is `write`. `export`, `note`, `write` and `revoke` are each `{url, curl}`, built from the server's `PUBLIC_URL` with the token already in the `curl` command.

- `token` — starts with `knbt_`; send it only as `Authorization: Bearer <token>` to the four addresses in the reply. It is not accepted anywhere else, and an ordinary API token is not accepted at those addresses.
- `expiresAt` — when the token stops working: 30 minutes after it was issued, or earlier if the credential that asked for it expires first. Until then it can be used any number of times.
- `access` — `write` when the credential had `notes:write` when it asked, otherwise `read`. A `read` token can't send files back.
- `next` — what to do with the reply and what its status codes mean, written for the assistant.

- **A credential can hold at most 3 bulk transfer tokens that haven't expired.** A fourth request answers `too_many_requests`: wait for one to expire, or run the `revoke.curl` of one you no longer need. Upload and download tokens from `create_transfer_token` don't count.
- **Each use is checked again**: your account, the credential's scope at that moment, and which notes you can see and where they are at that moment, not when the token was issued. Revoking the credential ends every token it issued — but a download that is already running is checked before each batch of 50 notes while packing and once more just before the first byte is sent, so revoking doesn't stop the batch being packed, and a download already being sent arrives whole (see below).
- **If the token's group or folder can no longer be seen** — you left the group, or the folder was deleted or is no longer visible to you — downloading and creating notes answer `403`, and so do fetching and sending back a note you can still see. A note you can no longer see yourself — for example a group's note after you left the group — answers `404` instead, as any note you can't see does.
- It draws on none of the per-tool budgets in [Limits](#limits); a token request to `/api/mcp` still counts against the 300-reads-per-minute token budget, as every request does. The commands draw on their own budgets (see [Limits](#limits)).

**Errors** `invalid_body` (more than one of `space`, `group_id` and `folder_id`), `group_not_found`, `not_found` (`folder_id`), `too_many_requests` (the credential already has 3 bulk transfer tokens that haven't expired — this is not a rate limit), `unauthorized` (the credential was revoked or expired while the request was being handled).

#### The commands

```sh
# export: every note in the token's range, as a .tar.gz unpacked into ./knotebook
curl -sS --fail-with-body -H "Authorization: Bearer <token>" -o knotebook.tar.gz "<origin>/api/transfer/export" && mkdir -p knotebook && tar -xzf knotebook.tar.gz -C knotebook
# note: the latest copy of one note
curl -sS --fail-with-body -H "Authorization: Bearer <token>" "<origin>/api/transfer/notes/<note_id>" > "<output-file>"
# write: send one file back (only when access is write)
curl -sS --fail-with-body -X PUT -H "Authorization: Bearer <token>" -H "Content-Type: text/markdown; charset=utf-8" --data-binary @- "<origin>/api/transfer/notes" < "<file>"
# revoke: end this token now
curl -sS --fail-with-body -X DELETE -H "Authorization: Bearer <token>" "<origin>/api/transfer/token"
```

`<origin>` is the origin of `PUBLIC_URL`; `<note_id>`, `<output-file>` and `<file>` are for you to fill in.

- **They are POSIX shell commands** (`&&`, `mkdir -p`, `<`, `>`). On Windows, run them in Git Bash or WSL. Don't unpack the download with Windows' own `C:\Windows\System32\tar.exe`: it skips files whose names have characters the system's code page can't represent — on a system using code page 950 (Traditional Chinese), for example emoji, simplified Chinese characters, Korean and Japanese kana — and exits with an error. The `tar` in Git Bash and in WSL unpacks them. `.knotebook/manifest.json` lists every file, so you can check that none is missing.
- **The shell opens the files, not `curl`**: `note` writes with `> "<output-file>"` and `write` reads with `< "<file>"`. The `curl` that came with Git Bash when this was tested (8.14.1) can't handle such file names itself: with `-o "<file>"` it writes to a file with `_` in their place, and `--data-binary "@<file>"` can't read the file. Keep the commands as they are.
- **Every command has `--fail-with-body`**: when the server answers with an error, `curl` exits with an error, so `&&` stops, and the server's JSON reply is usually in the output file (`export`, `note`) or printed (`write`, `revoke`) — on Windows, a `write` refused with `413` sometimes has its connection reset before the reply arrives, and `curl` exits with `56` instead. The shell empties `<output-file>` before `curl` runs, so a failed `note` leaves the error in that file: don't point it at a copy you still need.
- **If a download stops partway** — for example because the token was revoked or your account was disabled while it ran, which the server notices before each batch of 50 notes and just before the first byte is sent — the server closes the connection without finishing the response, so `curl` exits with an error and `tar` doesn't run. Run `export` again, but first move or rename the `knotebook` folder: the download writes over the files in it, including ones you changed and haven't sent back, and a file under a note's old name stays next to the new one. A token that expires while a download runs doesn't stop it, except that a download still waiting or being packed two days after the token expired can be cut off.

#### The download

`export` answers with a `.tar.gz` file (`application/gzip`, named `knotebook-<yyyyMMdd-HHmmss>.tar.gz` with the time in UTC), packed on the server and then sent. The folders in it follow the sidebar:

```
My notes/<folder path>/<title>.md
Groups/<group name>/<folder path>/<title>.md
Shared with me/<your folder path>/<title>.md
.knotebook/manifest.json
```

- A note shared with you is under `Shared with me/`, in the folder you filed it in yourself, or directly in `Shared with me/`. The three top-level names are always in English. Notes in the trash are not in it; notes you can only read are, with `role: viewer`. A token with a smaller range gives each note the same path as a token for everything.
- File and folder names are cleaned up: characters such as `< > : " / \ | ? *`, control characters, and `$`, `` ` `` and `!` (which a shell would still act on inside the double quotes of `"<file>"`) become `_`; a name that starts with `.` gets `_` in place of that dot (`.knotebook` becomes `_knotebook`), and dots and spaces at the end of a name are removed, so a folder named `.` or `..` becomes `_`; each name is cut to 64 characters; a note with no usable title — including one titled `.`, `..` or `...` — is `Untitled.md`; and names that would clash in one folder — including names that differ only in letter case — get ` (2)`, ` (3)` and so on. Nothing limits the length of a whole path, so a path can be longer than Windows' default limit of 260 characters. The name is only for you: a file goes back to the note named by the `id` in it.
- Each file is the note's markdown, in the form `read_note_section` gives, after a front matter block:

  ```
  ---
  knotebook: 1
  id: 3f2c0e1a-6b7d-4e1f-9a2b-5c8d7e6f4a3b
  title: "Meeting notes"
  tags: ["AWS", "roadeye"]
  role: editor
  base: 7d41c0b2e9a85f13
  url: /n/alice/meeting-notes
  ---
  ```

  `knotebook` is the file format's version. `id` is the note's id: it decides which note the file goes back to. `title` is the note's title as a JSON string: change it to rename the note. `tags` is the note's tags, in the order they were added, as a JSON array of strings (`[]` when it has none): change it to set the note's tags (see [Sending a file back](#sending-a-file-back)). `role` is your role on the note when it was read: `owner`, `editor` or `viewer`. `base` names this downloaded copy, which the server compares a file sent back with. `url` is the note's site-relative path, the same as `list_notes`' `url`. When a file is sent back, the server reads only `id`, `base`, `title`, `folder_id` and `tags` from its front matter and ignores every other line there — but what makes the block between the `---` lines front matter at all is a `knotebook:`, `id:` or `base:` line in it: without one, the block is part of the note's text (so a new note's `title`, `folder_id` and `tags` count only next to a `knotebook:` line, as in downloaded files).
- `.knotebook/manifest.json` comes last. Its `folders` lists every folder in the download with its `path`, `id` and `space` (the three top-level folders and each group's folder have `id: null`), and its `notes` lists every file with its `path`, `id`, `role` and `knowledgeFields`, plus `mergeable: false` on a note that can't be written back as a file (see below) and `tooLargeToSend: true` on a note whose file is larger than a file sent back can be (262 144 bytes) — change such a note with `edit_note`. Each entry of `notes` also has `references`: the note's references (see [`list_note_references`](#list_note_references)), each in the shape that tool gives it, with one you can't access reduced to `referenceId`, `kind` and `accessible: false`; `[]` when it has none. All the notes' `references` together are kept to 32 MiB: once a note's would go past that, it and every later note in the download has `references: []` and `referencesTruncated: true` — ask `list_note_references` for those. A note's `knowledgeFields` is its space's key in `knowledgeFieldSets`: the group's id for a group note, `"personal"` for a personal note, yours or shared with you. `knowledgeFieldSets` holds, for each of those keys, the knowledge info fields that space has turned on, in the shape of `read_note_outline`'s [`knowledgeFields`](#read_note_outline) (cut past about 40 000 characters the same way); the knowledge comments in the files are written with them, so a turned-off field isn't in any file. It also has `knotebook`, `exportedAt`, `site` and `range`, and `skipped`: the notes left out because they were moved to the trash, out of the range or out of your sight while the download ran (`reason: "gone"`), because reading them failed (`"failed"` — including a note that takes longer, or more memory, to turn into markdown than the site allows), or because the server was too busy to get to them in time (`"busy"` — fetch those one by one with `note` a little later).
- A note's `tags` line is the same for everyone who can see the note: a note shared with you shows its owner's tags, and a group's note the group's.
- Attachments are not in it: the markdown refers to each by its `/api/uploads/<id>` (an image as `![…](…)`, audio, video and files as `<audio>`, `<video>` and `<embed>`); fetch them with `create_transfer_token` and `purpose: "download"`.
- **The download is not a snapshot.** Each note is read when its turn comes, live — including what people are typing — so notes in one download can be from different moments.
- **A range with more notes than the limit (3 000 by default)** answers `413 too_many_notes` before anything is sent: ask for a token with `space`, `group_id` or `folder_id`.
- **Downloads wait their turn on the server**: only a few are packed at the same time (1 by default); the others wait, people taking turns, and `curl` just waits longer. A person can have one download queued or running at a time. When the queue is full, or a download has waited too long (45 seconds by default), or you already have one, it answers `429` with `Retry-After: 30`, and that doesn't count against your downloads. The server packs the whole archive first and then sends it, so nothing arrives while you wait. A client that stops reading a finished download is cut off after a minute without progress. The token and your account are checked again just before the first byte is sent. A site admin sets these numbers (see [Self-hosting](./self-hosting.md#site-limits)). Each person can start 10 downloads an hour; once they are used up, a download answers `429` whose message gives the wait in minutes (the commands don't print `Retry-After`), and fetching single notes with `note` doesn't count against them.

#### Fetching one note

`note` answers with the same file for one note, read live at that moment, as `text/markdown; charset=utf-8`, with a `base` of its own. A note you can't see, one that doesn't exist and one in the trash answer the same `404`; a note you can see that is outside the token's range answers `403`. A fetch that gets past those checks counts as one content read (120 per minute per user by default). To work on one note you don't need `export` first: a fetched file can be sent back the same way as a downloaded one. To rewrite a whole note, fetch it right before you edit it: once the note's text or title changes — your own `edit_note` calls included — a copy fetched earlier can't send back changes to them (see `note_changed` below).

#### Sending a file back

`write` sends one file — the whole file, front matter included, at most 262 144 bytes — to the note its `id` names. It needs a token whose `access` is `write`, and a role on the note that can edit it. A larger file answers `413 content_too_large`: change that note with `edit_note`. A fetched file isn't marked when it is too large to send back, as the manifest marks a downloaded one with `tooLargeToSend`. The file must be UTF-8 (a byte order mark is accepted), or it answers `400 invalid_body`; by default Windows PowerShell's `Out-File` and `>` write UTF-16, and its `Set-Content` the system's ANSI code page.

- **Only what the file changed is written.** The server compares the file with the copy its `base` names and changes the note only in the blocks where the file differs from that copy. The rules, and the cases where a block is replaced although the file didn't change it, are in [AI editing](./ai-editing.md#sending-a-file-back).
- **A note that has changed since the download refuses a changed file.** When the file changes the note's text or `title`, and the note's text or title is no longer what the copy was downloaded with — someone edited it in the browser, with `edit_note`, or by sending back another copy — the whole file answers `409 base_unavailable` with `reason: "note_changed"` and nothing is written, not even the title. Fetch that note again with `note`, redo your changes in the new copy and send that. Only the note's own content counts: renaming a note it links to, or that note going out of your sight, doesn't, even though the link reads differently in a new download — except in a note marked `mergeable: false`, which is compared as it downloads, so there it does count; moving the note to another folder, sharing it or changing who can see it doesn't count either. A file that is the same as the copy downloaded answers `unchanged` however the note has changed.
- **A link to another note with no text of its own keeps following that note's title when the file leaves its text as downloaded**, even when that note was renamed after the download, as long as you can still see it; other link text follows the note only if it is the note's current title or the URL, and is otherwise kept as the link's own text (details in [AI editing](./ai-editing.md#sending-a-file-back)). What `read_note_section` showed you, or what you wrote with `edit_note`, doesn't count here.
- **Leaving a file out, or deleting it, deletes nothing**, and moving or renaming a file doesn't move, rename or delete its note. To rename the note, change `title` in the file's front matter.
- **A file with no `id`** — or with no front matter at all — creates a new note: in the folder given as `folder_id` in its front matter, or else at the top of the token's folder or group, or of your own notes. The folder must be in the token's range, and a group's folder needs a role there that can both create and edit notes. A token for only notes shared with you (`space: "shared"`) can't create notes. A file with no `title` line creates a note called "Untitled". The `title` and `folder_id` of a new note count only in front matter that starts the file and has a `knotebook:` line, as downloaded files do: front matter with none of a `knotebook:`, an `id:` and a `base:` line isn't front matter, so the whole file, those lines included, becomes the note's text, and the note is called "Untitled" at the top of the token's folder or group, or of your own notes. A file that starts with `---` and has a `knotebook:`, `id:` or `base:` line within its first 200 lines, but no closing `---` line among them, is refused with `400 invalid_body`, and so is front matter with a `base` but no `id` — a downloaded file whose `id` line was removed or mistyped doesn't create a note. Spaces before the `:` don't matter (`id :` is read as `id:`). To change the new note again, fetch it with `note` and the reply's `id`.
- **Sending the same file again** returns `unchanged` once everything in it has been applied, and changes nothing. For a new note, an identical file sent again within 30 minutes returns the note it created, as long as you can still see it, instead of creating another.
- **Once a file's content has been written, that copy can't carry more content changes**: sending it again with other changes to the text, or with other tags, answers `409 base_unavailable`. Fetch the note again with `note` and change the new copy.
- **Every `409 base_unavailable` carries a `reason`** next to its `code`: `note_changed` (the note has changed since the download, see above), `already_sent` (the copy's content was already sent back with other changes — this comes first when the copy itself changed the note), `other_note` (its `base` belongs to another note or another person), `expired` (the server no longer has that copy — each person keeps the 10 most recent copies of a note, and a copy unused for 30 days is removed — or `APP_SECRET` has changed since the download) or `reverted` (what this copy wrote was reverted in the AI edit history: the copy is then no longer accepted at all, not even to change only the `title`; to change the note, fetch it again). In every case the note is unchanged; fetch it again with `note` and redo the change in the new copy.
- **A `<!-- knotebook:knowledge … -->` comment right after a heading is that heading's knowledge info.** A download writes it, in the format [Knowledge info](#knowledge-info) describes, and a file keeps the info by leaving the comment as it is, with the blank line after `-->`. The exceptions are a colored collapsible heading, which is read without a comment, and a heading with no text, which doesn't read back as a heading: a file that changes the part they are in leaves them without knowledge info (see [Known limitations](./known-limitations/knowledge.md)). Change the lines in it to change the info, or take the comment out to remove the info: a file never keeps the info of a heading it rewrites without its comment, and the reply's `knowledge.removed` lists what went. A comment with no `id` line keeps the id of the knowledge when its heading is unchanged. A comment that isn't laid out right, or whose `id` isn't valid, is refused with `400 invalid_knowledge`, naming the heading, and nothing is written; a line whose key the site doesn't have or whose value doesn't fit its field is left out, as for `edit_note`, and listed in the reply's `knowledge.ignored`. A place in the file whose only change is such a line is still written and counted in `applied`, not `same`, so that the reply can list what was left out, although no stored value changes there. A comment copied to a second heading, or one that carries an id another heading in the note holds, gives that heading a new id; the heading that holds it is one outside the part the write replaces; else one whose comment has no `id` line; else the one that lines up with the old heading that had it; else the first one that carries it (see [AI editing](./ai-editing.md#knowledge-info)), and the reply lists the new ids under `knowledge.renewed`.
- **Other HTML comments are dropped**, and text after one, on its line and on the lines right below it, becomes plain text that can run on into the text after a later comment; leave a blank line after each comment, with nothing after it on its line, to keep the lines below it as markdown. `edit_note` parses markdown the same way.
- **Tags are set by the `tags` line, and only there.** A file whose `tags` line lists other tags than the copy it was downloaded as sets the note's tags to that list. A name that the note's space doesn't have yet is created there: your own tags for a note of yours, the group's tags for a group's note. Order and letter case don't count as a change, so `["B", "a"]` is the same as `["a", "b"]`. A file with no `tags` line leaves the tags alone, and `tags: []` removes them all. A `#name` in the note's text stays text, and doesn't become a tag. A `tags` value that isn't a JSON array of strings is refused with `400 invalid_body`; a name that isn't a valid tag name (1 to 40 characters, no control characters) with `400 invalid_tag_name`; more than 50 different names, or new names that would take the space past 1000 tags, with `409 tag_limit_reached`. Nothing is written in these cases, the text of the same file included.
- **Changing the tags needs edit rights in the note's own space**: you own the note, or you are in the group with a role that can edit its notes. Someone who can edit a note only through a share can send back changes to its text and title with the `tags` line as it was downloaded, but a file that changes the `tags` line answers `403 forbidden` and nothing is written. A new-note file with a `tags` line that isn't empty, sent for a group, needs a role there that can edit, and answers `403` without creating the note otherwise.
- **A note whose tags were changed after the download refuses a file that changes them.** When someone changed the note's tags in the web app, or by sending back another copy, a file that sets other tags answers `409 base_unavailable` with `reason: "note_changed"` and nothing is written; a file that leaves the `tags` line as downloaded keeps the tags as they are now. The server checks this when it reads the file and again just before it writes the tags, but it can't see a change made at the very same moment: of two tag changes to one note at once, the one written last stays.
- **The text and the title are written first, the tags last.** If the tags can't be written after that, the text and title stay written, nothing is rolled back, and the reply carries `tagsFailed`: fetch the note again with `note` and set the tags in the new copy. A file that changes only the tags, and can't write them, answers an error instead: `404`, `409 conflict`, `409 tag_limit_reached` or `409 base_unavailable` as the case is, or `500`.
- **Changing only the tags counts against the same budget as a file that changes only the title**, and a tags change adds no row to the AI edit history. Reverting the rows a file wrote doesn't change the tags.
- **A note that can't be written back as a file** is marked `mergeable: false` in the manifest; a file that changes its content answers `409 not_mergeable` — change it with `edit_note`. Sending its file back unchanged, or with only a new `title`, still works.
- **Each changed place is one row** in the note's AI edit history, with `op: "file_sync"`, and can be reverted from there under the same rules as other recorded writes (see [AI editing](./ai-editing.md#revert)). Renaming is not recorded.
- **The reply** to a file sent back to a note is `200` with `id`, `created: false`, `result`, `applied`, `same`, `editIds`, `renamed`, `tagsChanged`, `unboundWikilinks` and `base: null`, plus `renameFailed` when the title couldn't be changed: `title_changed` when someone changed it in the moment between the check and the rename, after the file's text was written; `gone` when the note was moved to the trash or deleted in that moment, after the file's text was written; or `ownership_changed` when, in that moment, the note moved to another person or group, whether or not the file's text was written (when it wasn't, `result` is `unchanged`). `tagsChanged` is `true` when the note's tags were set. `tagsFailed` comes when the text or title was written but the tags were not: `changed_meanwhile` when someone changed the note's tags in the moment between the check and the write, `conflict` when the note moved to another owner or group in that moment, `not_found` when it was moved to the trash or deleted, `tag_limit_reached` when the note or the space reached its limit in that moment, and `failed` when the database refused the write. `knowledge` comes when the file did something to knowledge info: `{kept, created, removed, renewed, ignored, ignoredComments}`, as for `edit_note` but with no cut: each list holds `{id, heading}` entries (`renewed` entries also carry `from`; `ignored` entries are `{heading, key, value, reason}`), and `ignoredComments` counts knowledge comments that weren't right after a heading. `result` is `unchanged`, `renamed` (the title changed, the text didn't), `tagged` (only the tags changed) or `applied`. `applied` and `same` count the places the file changed, not blocks — `same` the ones where what the file has reads back as what the note already had, so nothing was written there; `editIds` lists the AI edit history rows of this request that the note still keeps. Sending a file back doesn't save a version first. `unboundWikilinks` means the same as for `edit_note`. A new note answers `201` with `id`, `created: true`, `result: "created"`, `base: null`, `unboundWikilinks`, and `knowledge` when its comments set knowledge info; an identical file sent again answers `200` with `id`, `created: false`, `result: "unchanged"` and `base: null`.

The four commands call REST endpoints, so a failure there is an HTTP status with the usual `{"error": {"code", "message"}}` body, not a tool error. `400` means nothing was written, not even the title; every `429` carries `Retry-After`. The statuses and codes are listed under **Bulk transfer** in the [API contract summary](./api.md).

### `move_note_to_group`

**Takes** `note_id` and `group_id`, both required, and optionally `folder_id`, `keep_history` and `copy_references`. It moves one of your own personal notes into one of your groups — what picking a group in **Move to…** does in the web app; moving a note within the space it is in is `move_note_to_folder`. A token or app credential needs `notes:move` for it; one without it isn't offered this tool at all.

**Answers** `note` — the note after the move, in the entry shape `list_notes` returns: its `owner` is the group, its `url` is `/g/<group id>/<slug>`, its `role` is what your role in that group gives you, which can be `viewer`, and its `folder` is where it landed.

- **Only the owner of a personal note can move it.** A note shared with you, and a note already in a group, answer `forbidden`. A single note can't be taken out of a group again — here or in the web app; `copy_note` can copy it out instead.
- **People the note was shared with are notified.** Those who are left without access to the note in the group — not members, or with a role that can't read — get a notification, whether or not `keep_history` is set; it names the note and the credential's agent name (over the web app's sign-in session, which has none, you), and not the group. The others keep the note and hear nothing.
- `group_id` is a group where your role lets you create notes; a group that doesn't exist, one you aren't in, and one where your role can't create notes all answer the same `group_not_found` when there is no `folder_id`. The web app's **Move to…** only lists groups where your role can both create and edit notes; without `folder_id`, this tool only checks create, so it can move a note into a group where the note is then read-only for you.
- **`folder_id` puts the note in one of that group's folders** (`list_folders` with `group_id` lists them) instead of at the group's top level, and then your role there must also be able to edit notes — otherwise `forbidden`. The folder is checked after the note and before the group: a folder you can't see answers `not_found`, the same as one that doesn't exist — which is what a folder of a group you aren't in answers — and a folder you can see that isn't one of that group's answers `invalid_body`.
- **What moving does** is the same as in the web app: the note's per-person shares, and its public link (including a custom public URL) are removed and don't come back; it gets the group's URL, and its old `/n/…` URL forwards to it for a month; from then on the group's roles decide who can read and change it. Its content, AI edit history and attachments stay with it, and its place in `list_notes`' order doesn't change. The move itself is not recorded in any history, except, with `copy_references`, each reference that now points at a copy.
- **`keep_history`** decides what happens to the note's version history and comments. Omitted or `false`, both are cleared and don't come back, and numbering starts again from 1. With `true`, all versions, their names and their numbering stay, and the group's editors can see them with the handles, profile pictures and agent labels of who edited them — which can include people the note was shared with before and who aren't in the group; the comments stay and everyone in the group can read them. The web app's move dialog has this as a box that starts unchecked, so leaving it out matches an untouched dialog.
- **`copy_references`** (default `false`) also copies into the group's library the files and links the note references that you can read and that aren't there already, and points the note at the copies; the people who can read the note, and the library's members, can then open them. Left out, the references stay as they are, and people who can read the note in the group but aren't members of the old library see them as inaccessible. It needs a role in the group that can edit notes (the library's members), otherwise `forbidden`. Each file newly copied uses one upload from the upload budget; links and files already in the group's library use none. Each call copies on its own: the list of copies the web app passes between the notes of one selection isn't available here, so two calls whose notes reference the same file put two copies in the library. Each reference now pointing at a copy is recorded in the note's AI edit history as an addition made over MCP; reverting it removes the reference and leaves the copy (see [AI editing](./ai-editing.md#reference-changes)). The answer doesn't say what was copied: check with `list_note_references`.
- **Errors** `not_found` (the note, or with `folder_id` the folder — also one deleted while the note was being moved), `forbidden`, `group_not_found`, `invalid_body` (with `folder_id`: a folder that isn't one of that group's), `conflict` (the note stopped being your personal note after the access check — for example another request moved it at the same moment; it was not moved), `storage_quota_exceeded` (the group's storage space has no room for the note's files; someone who can see that group's usage also gets `usedBytes`, `quotaBytes` and `incomingBytes`), `server_busy` (a lock or serialization conflict; nothing was moved — try again in a moment), `too_many_requests` (token writes, or with `copy_references` the upload budget). With `copy_references`, `forbidden` also means that your role in the group can't add to its library (without `folder_id` the answer says so, and that leaving out `copy_references` moves the note without its files and links; with a `folder_id` it is the folder's message, since a role that passes the folder check can use the library), and there are two more: `link_limit_reached` (the group's library would pass 10,000 links) and `unauthorized` (the credential was revoked while the call was running).

### `copy_note`

**Takes** `note_id`, and optionally `group_id`, `folder_id` and `copy_references`. It copies a note you can read into a new note — yours, or one of your groups' when you pass `group_id` — what **Make a copy** and **Copy to…** do in the web app; the copy lands at the top level, or in the folder you pass as `folder_id`. With a token or app credential, passing `group_id` needs `notes:move`.

**Answers** `note` — the new copy, in the entry shape `list_notes` returns. A personal copy comes back with `role: "owner"`; a copy in a group has the role your group role gives you, which can be `viewer`.

- Any note you can read can be copied, including one shared with you as a viewer. `group_id` follows the same rule as for `move_note_to_group` without `folder_id`.
- **`folder_id`** is one of your personal folders, for a copy of your own (leave out `group_id`), or one of the folders of the group you pass as `group_id`, where your role must also be able to edit notes — otherwise `forbidden`. Your folders for notes shared with you can't hold a copy. Leaving out `folder_id` doesn't put the copy next to the original: it goes to the top level.
- **With `folder_id`, the folder is checked first** — before `notes:move` is checked, before the note is looked up, and before any of the budgets below is spent: a folder you can't see answers `not_found` (the same as one that doesn't exist), and a folder you can see that doesn't fit the call — a group's folder without that group's `group_id`, a personal folder with a `group_id`, or one of your folders for notes shared with you — answers `invalid_body`. So a call with `folder_id` can get a different error than the same call without it, or than `POST /api/notes/:id/copy`, which looks up the note before the folder: a note you can't see together with a folder you can't see answers the folder's `not_found`, and a group folder you can't see answers `not_found` rather than `insufficient_scope` on a credential without `notes:move`.
- **The copy gets the note's title and its current content**, and usually its own copies of the files uploaded to that note: an image, audio, video or file block pointing at another note's upload, an upload URL inside a text link, and a full `https://…/api/uploads/…` URL keep pointing at the original, and an image whose file is already missing on the server is skipped and keeps its original URL (see [Known limitations](./known-limitations.md)). From then on the two notes change separately.
- The copy keeps the note's references to notes, files and links that still exist, pointing at the same ones even when the copy is in another space, unless you pass `copy_references` (see `POST /api/notes/:id/copy` in the [API contract summary](./api.md)). Per-person shares, the public link, the AI edit history and the version history are not copied, and making the copy isn't recorded in any note's history — the copy starts with none.
- **`copy_references`** (default `false`) copies the files and links the note references that you can read into the copy's library, yours or the group's, and points the copy at them, as described under `move_note_to_group` above; nothing is recorded in any history, as for a copy without it. The upload budget is charged once, before anything is copied, for the note's attached files and these files together, so a refusal leaves nothing charged.
- **Three budgets apply**: with a token, one token write (60 per 10 minutes by default); one write from the 30-writes-per-minute (by default) budget; and, when the copy will include attached files, one upload per file from the 120-per-10-minutes (by default) upload budget it shares with uploading files, counted before anything is copied, and with `copy_references` one more per library file it copies.
- **Errors** `insufficient_scope` (`group_id` was passed and the credential doesn't have `notes:move`; this is checked before the note is looked up or any of the three budgets above is spent — after the folder, when there is a `folder_id` — so nothing is copied, and a `note_id` that doesn't exist answers the same), `not_found` (the note, or the folder), `invalid_body` (a `folder_id` that doesn't fit the call), `forbidden` (a group's folder, and your role there can't edit notes), `group_not_found`, `storage_quota_exceeded` (the target space has no room for the note's files — a copy without attachments is never refused for space, unless `copy_references` brings library files along; someone who can see that space's usage also gets `usedBytes` and `quotaBytes`, and `incomingBytes` when the server got as far as measuring the attachments), `note_too_large` (the note is larger than the site's note size limit, so its copy would be too; carries `limitBytes`; nothing was copied), `too_many_requests` (any of the three budgets), `server_busy` (nothing was copied — try again in a moment). With `copy_references`, `forbidden` also means that your role can't add to the target library, and `link_limit_reached` and `unauthorized` are possible, as for `move_note_to_group`.

### `list_trash`

**Takes** `cursor`, optional (opaque — the `nextCursor` from a previous call; omit it to start with the newest); like every tool, it rejects an argument it doesn't know. Every credential is offered it, a read-only one included.

**Answers** `retentionDays`, `items`, `truncated` and `nextCursor`, plus `pageCutShort: true` when the page was cut short.

- `items` are the notes in your trash: your own personal notes, and the notes of groups where your role can both edit and delete notes. A note you moved to the trash from a group where your role can delete notes but not edit them isn't listed — see [`delete_note`](#delete_note).
- They are newest first, by when they were moved to the trash, counted to the millisecond; notes moved there in the same millisecond come by id, descending — the same order as `GET /api/trash`. A call returns up to 100, fewer when they are large, and then carries `pageCutShort: true`. Pass `nextCursor` back as `cursor` for the next page, until it is `null`; that way you can page through the whole trash. `truncated` is `true` exactly when `nextCursor` isn't `null` — when more notes follow. The pages are read live, not from a snapshot (see [Known limitations](#known-limitations)).
- Each entry is `{id, title, titleTruncated?, deletedAt, purgeAt, deletedBy, group, folderPath, folderPathTruncated?}`. `title` is cut like every other title (see [Limits](#limits)). `deletedBy` is `{handle, displayName, displayNameTruncated?}` of whoever moved the note to the trash, with `displayName` cut the same way, or `null` when that account no longer exists. `group` is `{id, name, nameTruncated?}`, or `null` for a personal note.
- `folderPath` is where [`restore_note`](#restore_note) usually puts the note back: the folder names from the top level down, or `[]` for the top level. While the note's folder still exists, it is that folder's path as it is now, following renames and moves; once the folder has been deleted — by `delete_folder`, for example — it is the path the folder had then, and it no longer follows renames. When the note's group is deleted with its notes handed over to one of its admins, and a top-level folder named after the group is created for them (see [Sharing](./sharing.md#notes-in-a-group)), the note's path starts with that folder — one whose `folderPath` was `[]` then has just that folder as its path. A long path is cut from the top, with `folderPathTruncated: true` (see [Limits](#limits)).
- `retentionDays` is the site's current trash setting — how many days a note stays in the trash before it becomes due to be deleted permanently — or `null` when the site doesn't empty the trash on its own at the moment. `purgeAt` is `deletedAt` plus that many days, or `null`. Both follow the setting as it is now: a site admin can change it, including from not deleting automatically to a number of days, and that moves every note's date, possibly to one that has already passed. A note that is due is usually deleted within the next hour, by the server's clean-up pass (see [Trash](./self-hosting.md#trash)), and someone can delete it permanently sooner in the web app — from the trash, by emptying the trash, or by deleting its group with **Delete everything**.
- Notes in the trash don't appear in `list_notes` or `search_notes`, and every other tool that takes a `note_id` except `restore_note` answers `not_found` for one.

`list_trash` draws on none of the per-tool budgets in [Limits](#limits); a token request to `/api/mcp` still counts against the 300-reads-per-minute token budget, as every request does.

**Errors** `invalid_body` — the `cursor` is not one this server issued. Omit it and start over.

### `delete_note`

**Takes** `note_id`. It moves a note to the trash — what **Delete** in a note's `⋮` menu does in the web app. A token or app credential needs `notes:delete` for it; one without it isn't offered this tool at all.

**Answers** `id`, `title` (cut like every other title, with `titleTruncated: true` when it was) and `purgeAt` — when the note becomes due to be deleted permanently, as described under [`list_trash`](#list_trash), under the site's trash setting at the moment of the reply, or `null` when the site doesn't empty the trash on its own. A site admin can change that setting afterwards; for the notes you can restore, `list_trash` shows the current date.

- **Who can move a note to the trash:** the owner of a personal note, and, for a group note, a member whose role can delete notes. A note shared with you, even as an editor, and a group note your role can see but not delete answer `forbidden`.
- **People the note was shared with are notified.** When a personal note moves to the trash, each person it was shared with gets a notification that it was moved there, naming the credential's agent name (over the web app's sign-in session, which has none, you). A group note notifies nobody, and `restore_note` sends nothing.
- **What moving it does** is the same as in the web app: the note stops appearing in `list_notes` and `search_notes`, reading or editing it answers `not_found`, its per-person shares and public link stop working, and anyone who has it open is disconnected. Nothing is deleted: shares, the public link, versions, the AI edit history and attachments are kept (attachments keep counting toward storage), and `restore_note` brings them back with the note — unless the note's group is deleted, with its notes handed over to one of its admins, while the note is in the trash: that removes its public link and gives it a new owner and URL (see [`restore_note`](#restore_note)).
- **Bringing a group note back** needs a role that can both edit and delete notes. If your role can delete but not edit, you can move a group note to the trash, but then neither `list_trash` nor `restore_note` reaches it — a member whose role has both, such as an Admin, can restore it.
- **This tool deletes nothing permanently, but a note in the trash can still be deleted permanently.** No tool deletes a note permanently or empties the trash. A note in the trash is deleted permanently once it is due under the site's trash setting, when the site empties the trash on its own, or sooner if someone deletes it permanently in the web app.
- A note that is already in the trash answers `not_found`, the same as one that doesn't exist; `list_trash` shows the ones you can restore.
- Moving a note to the trash is not recorded in any note's history; `restore_note` is how to undo it.
- **Two budgets apply**: with a token, one token write (60 per 10 minutes by default), spent before the note is looked up; and one write from the 30-writes-per-minute (by default) budget, spent once the access check has passed and the site's trash setting has been read (if the setting can't be read, the call answers `internal` having spent only the token write). Once spent, they stay spent even when the call then fails without moving the note (see [Known limitations](#known-limitations)).
- **Errors** `not_found`, `forbidden`, `too_many_requests` (either budget), `server_busy` (a lock or serialization conflict; nothing was moved — try again in a moment).

### `restore_note`

**Takes** `note_id` — a note in the trash, as `list_trash` or the reply of `delete_note` or `delete_folder` gives it. It works on any note in your trash — your own personal notes, and the notes of groups where your role can both edit and delete notes — including notes `delete_folder` moved there. It is what **Restore** does in the web app. A token or app credential needs `notes:delete` for it; one without it isn't offered this tool at all.

**Answers** `note` — the note after it was restored, in the entry shape `list_notes` returns.

- The note appears in `list_notes` and `search_notes` again, and the per-person shares and public link it kept while in the trash work again.
- It usually goes back into the folder `list_trash` shows as its `folderPath`, the same as restoring it over the REST API: into the folder it was in or, if that folder has been deleted since — by `delete_folder`, say — into the folders on that path, found again by name or created again (see **Trash** in the [API reference](./api.md)). The reply's `folder` shows where it went.
- **A note whose group was deleted while it was in the trash** — with its notes handed over to one of the group's admins — comes back as that admin's personal note, so its `owner` and `url` are not what they were, and it has no public link any more.
- **Two budgets apply**, the same two as for `delete_note`: the token write before the note is looked up, and the 30-writes-per-minute one once the access check has passed.
- **Errors** `not_found` (no note with that id in a trash you can restore from: it may not exist, may not be in the trash, may have been deleted permanently, may be someone else's, may belong to a group you aren't in, or may be in the trash of a group where your role can't both edit and delete notes — all answer the same), `too_many_requests` (either budget), `server_busy` (a lock or serialization conflict; nothing was restored — try again in a moment).

### `list_folders`

**Takes** `group_id` and `cursor`, both optional. Every credential is offered it, a read-only one included, on every deployment.

**Answers** `folders` and `nextCursor`, which is `null` on the last page, plus `pageCutShort: true` if a page was cut short to keep the reply small.

- `folders` are the folders you can see: your personal folders, the folders of your groups where your role can read notes, and your folders for notes others shared with you, which only you can see. `group_id` lists only that group's folders.
- Up to 50 per call; pass `nextCursor` back as `cursor` for the next page. Folders come grouped by space and, within a space, by id — not in tree order and not by name; use `parentId` to put the tree together. The pages are read live, not from a snapshot, so a folder created while you page may not appear (see [Known limitations](#known-limitations)).
- Each entry is `{id, name, nameTruncated?, parentId, space, path, pathTruncated?}`. `parentId` is `null` for a top-level folder. `space` is `{kind: "personal"}`, `{kind: "shared"}` — your folders for notes others shared with you — or `{kind: "group", groupId, groupName, groupNameTruncated?}`. `path` is the folder names from the top level down, ending with the folder's own name. Names, group names and paths are cut as described in [Limits](#limits).
- A group whose notes your role can read is listed here, with its id as `space.groupId`, as soon as it has a folder — even when it has no notes yet, so that id can go to `create_note`'s `group_id`.
- The other folder tools take a folder by its `id` from here.

`list_folders` draws on none of the per-tool budgets in [Limits](#limits); a token request to `/api/mcp` still counts against the 300-reads-per-minute token budget, as every request does.

**Errors** `group_not_found` (a `group_id` that names a group you aren't in, one where your role can't read notes, or one that doesn't exist — all answer the same), `invalid_body` (the `cursor` is not one this server issued — omit it and start over).

### Writing folders: what the five tools share

`create_folder`, `rename_folder`, `move_folder`, `move_note_to_folder` and `delete_folder` work the same way as the sidebar's folders in the web app (see [Folders](./sharing.md#folders)), with the same role rules:

- **Your personal folders and your folders for notes shared with you** are yours alone, and only you can see them. **A group's folders** are seen by every member whose role can read the group's notes, names included; changing them — creating, renaming, moving, deleting them, and filing the group's notes in them — needs a role that can edit notes, and a member who can see them but whose role can't edit notes gets `forbidden`.
- A token or app credential needs `notes:write` for the first four and `notes:delete` for `delete_folder`; one without it isn't offered the tool.
- **Two budgets apply** to each call: with a token, one token write (60 per 10 minutes by default), spent before anything is looked up; and one from the folder budget (600 per minute per user, shared with the web app's folder changes and separate from the 30-writes-per-minute budget), spent once the checks before the change itself have passed — for `delete_folder`, one however many notes it moves to the trash. Once spent, they stay spent even when the call then fails without changing anything.
- `server_busy` means a lock or serialization conflict: nothing was changed — try again in a moment.
- None of them is recorded in a note's history; after `delete_folder`, `restore_note` is how to bring the notes back.

### `create_folder`

**Takes** `name`, and at most one of `parent_id`, `group_id` and `shared`: `parent_id` creates the folder inside one you can see; `group_id` at the top level of one of your groups' folders; `shared: true` at the top level of your folders for notes others shared with you; and none of them at the top level of your personal folders. `shared: false` counts as not passing it.

**Answers** `folder` — the new folder, in the entry shape `list_folders` returns.

- **Names.** Surrounding whitespace is removed, and what is left must be 1 to 80 characters, with no line breaks, tabs, or other control or text-direction characters, and nothing that can't be stored (a NUL or an unpaired surrogate). A name can't repeat the name of a folder already in the same place; names that differ only in letter case can count as the same, depending on the database (see [Known limitations](./known-limitations.md)).
- **Depth and number.** A new folder can be at most 5 levels deep, a top-level folder being level 1, and a space that already has 1000 folders or more can't get another. Handing a deleted group's notes to an admin, and restoring notes from the trash, aren't held to these limits, so a space can end up with deeper folders or more of them.
- **Errors** `invalid_body` (the name, or more than one of `parent_id`, `group_id` and `shared: true`), `not_found` (`parent_id`), `group_not_found` (`group_id`: a group you aren't in, one where your role can't read notes, and one that doesn't exist all answer the same), `forbidden`, `conflict` (the name is taken in that place, the folder would be too deep, or the space already has the most folders it can hold), `too_many_requests`, `server_busy`.

### `rename_folder`

**Takes** `folder_id` and `name`. It renames a folder you can see; nothing else changes — not where the folder is, not the notes in it, not any URL. The name follows the same rules as for `create_folder`.

**Answers** `folder`, in the entry shape `list_folders` returns.

**Errors** `invalid_body` (the name), `not_found`, `forbidden`, `conflict` (another folder in the same place has that name), `too_many_requests`, `server_busy`.

### `move_folder`

**Takes** `folder_id` and `parent_id` — a folder of the same space to move it into, or `null` for the top level of its space. The folder moves with everything in it; the notes stay in their folders, and who can see them and their URLs don't change.

**Answers** `folder`, in the entry shape `list_folders` returns.

- A folder can't move to another space — out of your personal folders, out of its group, or out of your folders for notes shared with you: that answers `invalid_body`. It can't move into itself or one of its subfolders, end up with itself or anything under it more than 5 levels deep, or land next to a folder with the same name: those answer `conflict`.
- **Errors** `not_found` (`folder_id` or `parent_id`), `invalid_body`, `forbidden`, `conflict`, `too_many_requests`, `server_busy`.

### `move_note_to_folder`

**Takes** `note_id` and `folder_id` — a folder from `list_folders`, or `null` for the top level of the note's space. It files the note there: what **Move to…** does in the web app when you pick a place in the space the note is in.

**Answers** `note` — the note, in the entry shape `list_notes` returns, with its `folder` showing where you filed it.

- **The folder must be in the note's own space:** one of your personal folders for a note of yours; one of the group's folders for a group note; or one of your folders for notes shared with you, for a note someone shared with you, as a viewer or an editor. A folder in any other space answers `invalid_body`. Filing a note someone shared with you is yours alone: its owner and anyone else it is shared with see nothing change, and never see your folders.
- Filing never changes who can see the note, its URL, its content or its `updatedAt`, so it doesn't move the note in `list_notes`' order. It never moves a personal note into a group — that is `move_note_to_group`, which needs `notes:move`.
- The note is checked before the folder: a note you can't see answers `not_found`, the same as one that doesn't exist, before the folder is looked at.
- **Errors** `not_found` (the note or the folder), `forbidden` (for example, a group note and your role in the group can't edit notes), `invalid_body`, `too_many_requests`, `server_busy`.

### `delete_folder`

**Takes** `folder_id`. It deletes that folder and every folder inside it — what deleting a folder, or removing one in **Shared with me**, does in the web app. A token or app credential needs `notes:delete` for it; one without it isn't offered this tool at all.

**Answers** `trashedNoteCount` (how many notes it moved to the trash), `trashedNoteIds` (the ids of up to 100 of them, in id order, with `trashedNoteIdsTruncated: true` when there were more), `deletedFolderCount` (how many folders were deleted, counting the one you named) and `purgeAt` — when the notes it moved to the trash become due to be deleted permanently, under the site's trash setting at the moment of the reply, as under [`delete_note`](#delete_note). `purgeAt` can be `null` — for example when no note was moved to the trash, or when the site doesn't empty the trash on its own; for the notes you can restore, `list_trash` shows the current date.

- **In your personal folders and a group's folders,** every note in them that isn't in the trash yet moves to the trash, each just as `delete_note` would move it, and all at once: if any of them is a note your role can't move to the trash, nothing is deleted and the answer is `forbidden`. In a group, that means deleting a folder needs a role that can edit notes, and one that can also delete notes when notes in it would move to the trash. Notes already in the trash from those folders stay there.
- **People the notes were shared with are notified,** once per note, as with `delete_note`, naming the credential's agent name (over the web app's sign-in session, which has none, you). Deleting one of your folders for notes shared with you notifies nobody.
- **In your folders for notes shared with you,** only the folders go: the notes in them stay shared with you, at the top level, and nothing moves to the trash.
- **Folders don't go to the trash.** `restore_note` usually puts a note back into a folder at the path it had, re-creating the folders on that path — `list_trash` shows that path as `folderPath` — but folders that held no notes don't come back.
- **Errors** `not_found`, `forbidden`, `conflict` (something changed while the folder was being deleted — a note was put into one of the folders, for example; nothing was deleted — try again), `too_many_requests`, `server_busy`.

### `read_note_image`

**Takes** `note_id` and `upload_id` — the id from `/api/uploads/<id>` in the note's markdown; the whole `/api/uploads/<id>` is accepted too.

**Answers** for raster images (`image/png`, `image/jpeg`, `image/gif`, `image/webp`), the image itself as an MCP image content block; for SVG (`image/svg+xml`), its UTF-8 XML source as a text content block (image content blocks are for raster formats models accept); plus `noteId` (the note the image was uploaded to), `uploadId`, `mimeType` and `bytes`.

- Raster images up to 5 242 880 bytes (5 MiB) come back inline as an image block; SVGs up to 102 400 bytes (100 KiB) come back inline as a UTF-8 XML text block. Anything larger answers `file_too_large` with `noteId` and `bytes`: with a token, download it with `create_transfer_token` (`purpose: "download"`) for that `noteId`; over a browser session, open it in the browser.
- You need to be able to read `note_id` **and** the note the image was uploaded to — the same rule as fetching `/api/uploads/<id>` in the browser. An image block copied from another note shows only if you can read that note; an image with an external URL can't be read here.
- It counts as one content read (120 per minute per user by default).
- **Errors** `not_found` (no note you can read with that id; or no image with that id you can read — an image that doesn't exist, one on a note you can't read, and one whose file is missing answer the same — so does an upload that isn't a PNG, JPEG, GIF, WebP or SVG image, such as a PDF or a video; the message names that cause too), `file_too_large`, `too_many_requests`.

**What Claude Code does with an image it receives.** This is the client's behaviour, observed with Claude Code 2.1.295 — Knotebook doesn't control it, and other clients or other Claude Code versions may differ. In that test, an image of up to 512 000 bytes was passed to the model as it is; from 516 096 bytes up (the two nearest sizes tested), it was re-encoded as a JPEG of about 500 KB first, and an image more than 2000 pixels on its longer side was scaled down to 2000. Claude Code also keeps a full-size copy of each image an MCP tool returns on the machine it runs on, under `~/.claude/projects/<project>/<session>/tool-results/`. Claude Code's own documentation lists that directory among the files it deletes once they are older than its `cleanupPeriodDays` setting; if you'd rather not keep note images on that machine for that long, lower the setting or delete the directory yourself.

### `read_note_attachment`

Only on a site with [attachment text extraction](./self-hosting.md#attachment-text-extraction-optional) turned on; otherwise the tool isn't registered.

**Takes** exactly one of `upload_id`, a file attached to a note — the `id` of an `attachment` in `files` of [`search_notes`](#search_notes); the whole `/api/uploads/<id>` is accepted too — and `space_item_id`, a library file — the `id` of a `library` file there, or an `itemId` from [`list_note_references`](#list_note_references) or [`list_space_items`](#list_space_items); `note_id`, the note the file is attached to or referenced by, which `upload_id` always needs and `space_item_id` only when you aren't a member of the file's library; and optionally `section_id`, the part to read (`p<n>` for a page, `s<n>` for a slide, `sh<n>` for a sheet, `sec<n>` for a section; take it from the match's `sectionId`), and `offset`, where to resume in that part, counted in characters. Without `section_id` it starts at the file's first part, which is also how to read a file that matched only by its name.

**Answers** `attachment` (`{uploadId, name, mimeType, status, parts, truncated?}`, with `spaceItemId` in place of `uploadId` for a library file: `name` is the name the file downloads under, `status` is `done` or `partial`, `parts` is how many parts the file has, and `truncated` names the limit the extractor stopped at — `max_pages`, `max_chars`, `max_segments` or `time` — when it didn't reach the end of the file; it is left out when a PDF was cut short because reading it needed too much memory, and `status` is then `partial`), `part` (`{id, kind, number, label?, format, source, machineRecognized?, notRecognized?, text}`), `truncated`, `nextOffset` and `nextSectionId`.

- `text` is at most 4000 characters per call. While `truncated` is `true`, call again with `offset` set to `nextOffset` to read the rest of the part; when `nextOffset` is `null` the part is done, and `nextSectionId` is the next part's id (`null` after the last one).
- `format` is `text` or `markdown`; `source` says where the text came from: `text_layer`, `ocr` or `none`. `machineRecognized: true` means OCR read it and it may contain errors; `notRecognized: true` means the page has no text layer and wasn't recognised, so `text` is empty.
- With `upload_id`, you need to be able to read `note_id` **and**, if the file was uploaded to another note, that note too. The file doesn't have to appear in `note_id`'s content.
- With `space_item_id` and no `note_id`, you must be a member of the library the file is in. Anyone else gets the `not_found` of a file that doesn't exist, also when a note they can see references the file; its message says to give that note.
- With `space_item_id` and `note_id`, the note must reference the file and you must be able to read that note, and the file must be in the note's space unless you are a member of the library it is in (so a member can read a file that a note moved or copied from that space still references). A note in the trash answers as a note that doesn't exist.
- Giving both ids, or neither, answers `invalid_body` (``Give either `upload_id` or `space_item_id`, not both.``) before the note is looked up, and costs no content read; so does `upload_id` without `note_id`.
- It counts as one content read (120 per minute per user by default).
- **Errors** `not_found` (no note you can read with that id, or no file you can read with that id through this note, or a type the site doesn't read text from; every reason a file is refused gets the same message, `No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be one you can read through this note.`; without `note_id` the end of it is about the library instead), `invalid_body`, `not_extracted` (the text isn't there: its `status` is `pending`, `failed` — with a `reason` when the cause is known — or `unsupported`), `section_not_found`, `too_many_requests`.

### `read_comments`

**Takes** `note_id`; optionally `since` (the `nextSince` of an earlier call) or `comment_id`, not both; and `limit`, 1 to 50 (20 if you leave it out).

**Answers** `comments`, oldest first, each with `id`, `author` (`handle`, which is `""` when the person's account was deleted, and `agentLabel` when one of the person's agents wrote it), `createdAt`, `editedAt` (null if it was never edited), `replyToId` (the comment it answers, which may have been deleted since, or null), `anchor` and `body`; then `nextSince`, `truncated`, and `pageCutShort` when the page was cut short. Comments are described in [Comments](./comments.md).

- `body` is the comment as it was written, except that each mention reads as the person's current handle: `@handle`, or `@handle/label` for one of their agents. Text that looks like a mention but isn't one is left as it is.
- `anchor` is null for a comment about the whole note. Otherwise it has `blockId`, the block the passage is in (`/notes/<note id>#b-<blockId>` links to it); `quote`, the quoted text or null; and `sectionId`, the section that holds that block now — for a block inside a list item or a column, the section of the top-level block around it — to pass to `read_note_section`. `sectionId` is null when the block is no longer in the note, or when the note can't be read right now (where `read_note_outline` would answer `server_busy` or `too_complex`); the comments come back all the same.
- Without `comment_id`, a call returns the comments made after `since`, or from the oldest when you leave it out, and leaves out the ones made in the last 2 seconds, which a later call returns. Pass `nextSince` back as `since` to go on: it is your own `since` again when nothing new came back, and null when you passed no `since` and the note has no comments yet. `truncated` is true when more comments are already waiting. A comment edited after you read it isn't returned again; a mention its edit adds reaches the person or agent through [`list_notifications`](#list_notifications).
- `comment_id` returns that one comment at once, without the 2-second wait, and `nextSince` is null.
- A page holds at most `limit` comments, and fewer when they are long — `pageCutShort` is then true — so keep calling with `nextSince` until `truncated` is false.
- It counts as one content read (120 per minute per user by default).
- **Errors** `not_found` (no note you can read with that id), `comment_not_found` (`comment_id` isn't a comment on that note), `invalid_body` (`since` together with `comment_id`, or a `since` this server didn't issue), `too_many_requests`.

### `post_comment`

**Takes** `note_id` and `body`; optionally `reply_to`, the id of the comment on the same note that this one answers; `anchor_section_id`; and `quote`.

**Answers** `comment`, in the shape `read_comments` returns.

- The comment is posted as you, under the credential's agent name (see [API tokens](./api-tokens.md#agent-display-name)); over the web app's sign-in session, without one. Which `@` mentions count, and who is notified, is in [Comments](./comments.md#mentions).
- `anchor_section_id` is a `sectionId` from `read_note_outline`: the comment is then about that section, and points at its heading. `_top` points at the note's first block, and answers `invalid_body` when the note starts with a heading; a section the note doesn't have now answers `section_not_found`. `quote`, 1 to 200 characters, is the text the comment is about; it needs `anchor_section_id`.
- It doesn't change the note's content, its last-updated time or its AI edit history, and no tool edits or deletes a comment.
- It counts against the comment budget (30 per minute per user, shared with the web app and the API) and, with a token, against the token write budget.
- **Errors** `not_found`, `section_not_found`, `invalid_comment` (a `body` or `quote` that is empty, too long or holds a NUL character or an unpaired surrogate, or a `reply_to` that isn't a comment on this note), `invalid_body` (`quote` without `anchor_section_id`, or `_top` on a note that starts with a heading), `conflict` (the note changed owner or group while the comment was being saved; try again), `server_busy` and `too_complex` (reading the note to find the section), `comment_not_found` (the comment was deleted again right after it was saved), `too_many_requests`.

### `list_notifications`

**Takes** optionally `since` (the `nextSince` of an earlier call) and `limit`, 1 to 50 (20 if you leave it out).

**Answers** `notifications`, oldest first, each with `id`, `kind` (`mention`, or `reply` for an answer to a comment written under this name), `noteId`, `noteTitle` (cut as in [Limits](#limits), with `noteTitleTruncated`), `commentId`, `actor` (`handle`, and `agentLabel` when one of the person's agents wrote the comment), `createdAt`, `body` and `bodyTruncated`; then `nextSince`, `truncated`, and `pageCutShort` when the page was cut short.

- With a token or app credential, it lists the notifications addressed to that credential's agent name — mentions of `@handle/label`, and answers to comments written under that name — not the person's own or those of their other agents. Over the web app's sign-in session it lists the ones addressed to the person. Only comment notifications are listed: the web app's **Upload finished** notifications, and the ones that say a note was shared with you or that you lost it, are left out, over a sign-in session too. Listing deletes nothing and doesn't change the web app's bell.
- With a token or app credential, a call that returns notifications, or pages past ones on notes you can no longer read, records the furthest of them as read for the person and that agent name, shared by every credential of the person with the same agent name. It only ever moves forward: a call without `since`, or with an older one, lists those notifications again but doesn't make them unread. This is what the [unread notice](#unread-notice) counts from.
- `body` is the comment's text as it reads now, written as `read_comments` writes it, and cut at 1000 characters with `bodyTruncated: true`; `read_comments` with that `noteId` and `commentId` returns all of it.
- Paging works as in `read_comments`, with `since`, `nextSince` and the same 2-second wait. Notifications on a note you can no longer read are left out and paged past; a call looks at no more than 100 notifications, so a page can be short, or even empty, while `truncated` is true.
- A notification is deleted with its comment, and once the site's retention period has passed (see [Comments](./comments.md#notifications)).
- It counts as one content read (120 per minute per user by default).
- **Errors** `invalid_body` (a `since` this server didn't issue), `too_many_requests`.

### `list_note_references`

**Takes** `note_id`, and optionally `offset` (the `nextOffset` of an earlier call). Every credential is offered it, a read-only one included, on every deployment.

**Answers** `noteId`, `references` and `nextOffset`, which is a number when the list was too long for one reply (pass it back as `offset` for the rest) and `null` on the last page.

- `references` are what the note cites apart from its content: other notes, files from a space's library, and web links; notes first, then files, then links, each kind in the order its references were added. A note has at most 200. The list is read again on each call, so a reference added or removed between two calls can shift what the next page holds.
- Each entry has `referenceId` (the reference's own id, not the id of what it points to), `kind` (`note`, `file` or `link`) and `accessible`. When you can't access what it points to, `accessible` is `false` and the entry has nothing else.
- A note entry has `noteId` and `title`; a file entry has `itemId`, `fileName` (`null` when it has none), `mime` and `size` in bytes; a link entry has `itemId`, `url` and `title` (`null` when none was given). A title is cut as described in [Limits](#limits), with `titleTruncated`. For a link only its address and title are stored, not the page.
- On a deployment with the collaboration component, read a referenced note by passing its `noteId` to `read_note_outline` and `read_note_section`. To download a referenced file with a token or app credential, call `create_transfer_token` with `purpose: "space_file_download"`, this note's id and the file's `itemId` as `space_item_id`; that works for every file listed as `accessible`, including one from another space's library (after the note was moved or copied from another space) when you are a member of that library. A connection made with the web app's own sign-in session has no tool that downloads a referenced file; on a site with attachment text extraction, [`read_note_attachment`](#read_note_attachment) reads the text extracted from one, with its `itemId` as `space_item_id`, and the tool's description says so.
- It counts as one content read (120 per minute per user by default).

**Errors** `not_found` (a note you can't see and one that doesn't exist answer the same), `too_many_requests`.

### `list_space_items`

**Takes** `note_id` and `kind` (`file` or `link`), and optionally `query`, `type`, `cursor` and `limit`.

**Answers** `noteId`, `kind`, `items` and `nextCursor`, which is `null` on the last page, plus `pageCutShort: true` if a page was cut short to keep the reply small.

- It lists the library of the space the note is in — its owner's personal space, or its group — newest first, so that you can find an item's `itemId`. Only that library's members can list it: in a personal space its owner, in a group a member whose role can edit notes or can both manage the group and read notes. Anyone else who can read the note gets `forbidden`.
- `query` (up to 200 characters) is looked for, ignoring case, in a file's name or in a link's title or address. `type` narrows files to `document`, `image`, `media` (audio or video) or `other`, and is ignored for links.
- Up to `limit` per call, 1 to 50 (20 if you leave it out), fewer when the items are long; pass `nextCursor` back as `cursor` for the next page.
- A file item has `itemId`, `kind`, `fileName` (`null` when it has none), `mime`, `size` in bytes, `createdAt` and `createdByHandle` (`null` when who added it is no longer known); a link item has `itemId`, `kind`, `url`, `title` (`null` when none was given, cut as described in [Limits](#limits) with `titleTruncated`), `createdAt` and `createdByHandle`.
- Listing a file doesn't make it downloadable: `create_transfer_token` with `space_file_download` fetches only a file the note references.

`list_space_items` draws on none of the per-tool budgets in [Limits](#limits); a token request to `/api/mcp` still counts against the 300-reads-per-minute token budget, as every request does.

**Errors** `not_found` (a note you can't see and one that doesn't exist answer the same), `forbidden` (you aren't a member of the note's space library; for a credential that can write, the message adds that you can still add links to the note if you can edit it, and — with a token or app credential — upload a file to it), `invalid_body` (the `cursor` is not one this server issued — omit it and start over).

### Changing references: what the three tools share

`add_note_reference`, `add_link_reference` and `remove_note_reference` change only a note's references, never its content, and they work on any deployment, with or without the collaboration component.

- They need `notes:write` and edit access to the note; someone who can only read it gets `forbidden`. A call with a token spends one token write before the note is looked up, and once the access check has passed it also spends one write from the 30-writes-per-minute budget.
- Each change is recorded in the note's reference change log and listed in its AI edit history, where anyone who can edit the note can usually revert it (`GET /api/notes/:id/edits` and `POST …/revert`; see [AI editing](./ai-editing.md#reference-changes)). Reverting an addition takes the reference off the note and leaves the library as it is; reverting a removal puts the reference back only for someone who could add it themselves. There is no MCP tool that reverts: a person does it in the web app, or a program with `POST …/revert`, which needs the collaboration component.
- None of them deletes a library item or changes a link's title; people do that on the space's library page in the web app.
- A note has at most 200 references, notes, files and links together, the ones you can't access included; an addition past that answers `reference_limit_reached` and adds nothing.

### `add_note_reference`

**Takes** `note_id` and exactly one of `target_note_id` (another note of the same space that you can read and that isn't in the trash) and `space_item_id` (a file or link of the library of the note's space, as `list_space_items` gives its `itemId`; only that library's members can add these). Passing both or neither answers `invalid_body`.

**Answers** `referenceId`, `kind` (`note`, `file` or `link`) and `alreadyReferenced`. When the note already references the target, nothing is added or recorded, `alreadyReferenced` is `true` and `referenceId` is the existing reference's.

- A target that doesn't exist, is in another space, is the note itself, is a note you can't read or that is in the trash, or — for a library item — one you aren't a library member for, answers the same `not_found` as a target that doesn't exist, so a target's existence can't be probed.
- To reference a file that isn't in the library yet, or when you aren't a library member, upload it with [`create_transfer_token`](#create_transfer_token) and `space_file_upload`. A sign-in session connected to `/api/mcp` doesn't have that tool; its description of this tool says to ask the user to upload the file in the note's **References** panel instead.

**Errors** `not_found`, `forbidden` (you can read the note but not edit it), `invalid_body`, `reference_limit_reached`, `server_busy` (a lock or serialization conflict; nothing changed — retry), `too_many_requests`, `unauthorized` (the credential was revoked while the request was being handled).

### `add_link_reference`

**Takes** `note_id`, `url` (an `http` or `https` address without a user name or password, at most 2,000 characters as stored) and optionally `title` (at most 200 characters; trimmed, and an empty one counts as none).

**Answers** `referenceId`, `itemId` (the link's id in the library), `url` (the address as stored: the host in lower case and as punycode when it has non-ASCII characters, the default port left out), `created` and `alreadyReferenced`.

- The link goes into the library of the note's space. If the library already has that stored address, that link is reused, keeps its title and ignores the one you sent, and `created` is `false`. You don't need to be a library member.
- When the note already references that link, nothing is added or recorded and `alreadyReferenced` is `true`.
- Only the address and title are stored; the server never fetches the page. Reverting the change takes the link off the note but leaves it in the library.

**Errors** `not_found`, `forbidden`, `invalid_url` (the message says which check failed), `invalid_title`, `reference_limit_reached`, `link_limit_reached` (a new address while the space already holds 10,000 links; an address already in the library is reused, not refused), `server_busy`, `too_many_requests`, `unauthorized` (the credential was revoked while the request was being handled).

### `remove_note_reference`

**Takes** `note_id` and `reference_id`, a `referenceId` from `list_note_references`.

**Answers** `{removed: true}`.

- It takes that reference off the note and deletes nothing else: the note, file or link it pointed to stays. Any reference on the note can be removed, including one you can't access.
- The removal is recorded, and reverting it adds the reference back (with a new id) only for someone who could add that target now — for a file or link, a library member — so if you aren't a library member, a file or link you remove is one you can't put back yourself.

**Errors** `not_found` (also a `reference_id` that isn't on this note, so a second call for the same reference answers it), `forbidden`, `server_busy`, `too_many_requests`, `unauthorized` (the credential was revoked while the request was being handled).

## Images

In a note's markdown, an uploaded file is a reference to its upload, `/api/uploads/<id>`. To add one: `create_transfer_token` with `purpose: "upload"` → run the `curl` it returns with the file's path → `edit_note` with `![description](<url from the reply>)` for an image, `<audio src="<url from the reply>" data-name="name"></audio>` for audio, `<video src="<url from the reply>" data-name="name"></video>` for video, or `<embed src="<url from the reply>" data-name="name">` for any other file. `read_note_section` gives these blocks back in the same form ([AI editing](./ai-editing.md#audio-video-and-files)). The reply names the file's `kind`, and an upload can be an image (PNG, JPEG, GIF, WebP, SVG), audio, video, a PDF, an Office or OpenDocument document, or a text file. To fetch the files of a note you can read: `create_transfer_token` with `purpose: "download"` → run the `curl` with each `<upload_id>` filled in. To look at an image in a note you can read: take the id from `/api/uploads/<id>` in `read_note_section`'s markdown and call `read_note_image`. To read the text extracted from a PDF, Word, PowerPoint, Excel or text file in a note, or from a library file, on a site with attachment text extraction turned on, call `read_note_attachment`; it finds the file by its upload id whether the note shows it as a block or only as a text link, but `search_notes` finds only files shown as blocks. What Claude Code does with an image it receives is described under [`read_note_image`](#read_note_image).

## The read-write loop

Over the REST API the loop is "read the whole note, pick a section, write it back". Over MCP it is not, for two reasons: tools read notes in sections, and none returns a whole note — `open_notes_as_files` instead hands shell commands a token to download notes as files — and an outline carries no content fingerprints. The loop is:

1. `list_notes` or `search_notes` → a note `id`. When `search_notes` already gave you the `sectionId` you want, go straight to step 3 with it.
2. `read_note_outline` → the section ids, headings and lengths.
3. `read_note_section` on the section you mean, paging with `offset` until `truncated` is false. **The last page is where the `fingerprint` arrives.**
4. `edit_note` with that fingerprint as `if_match`.

To rename a note, stop after step 2: pass the outline's `titleFingerprint` to `edit_note`'s `rename` as `if_match`.

After a successful `edit_note` you do not have to go back to step 2: the reply already carries the note's new whole-note `fingerprint` and a page of per-section fingerprints (a rename's reply, the new `titleFingerprint`). The exception is a note with more than 100 sections, where the next section you want can fall outside the page that reply returned — read it back with `read_note_outline`, then `read_note_section`.

**Tools read notes in sections, and what that caps is a single response, not a total.** One call returns at most 4000 characters of body text, at most 100 sections, at most 100 notes; headings and titles are cut at 200 characters as written in JSON. Nothing caps the total — only the rate at which a client can ask; see the reading-budget entry in [Known limitations](#known-limitations). To read or change many notes at once, or much of one note's text, use [`open_notes_as_files`](#open_notes_as_files): its commands download whole notes as files, up to 3 000 at a time by default (a site admin can change it), fetch one note as a file, and send changed files back.

**Writing does not require reading first.** `if_match` is a concurrency check: it refuses a write built on a stale read. It is not a record of what this agent has read, and an `append` sent without `if_match` skips the check by design. What actually bounds an agent is the credential's scope, the sharing on each note (for a group note, your role in its group), and the fact that most writes that put content into a note are recorded in that note's **AI edit history**, where such a write can be undone — while it is still one of the note's 100 most recent recorded writes and nothing has changed those blocks since. A `create_note` with no `content` records nothing, so there is nothing to undo; what keeps a recorded write undoable, and what takes that away, is in [AI editing](./ai-editing.md#revert). Some writes aren't in that history, for example a `rename` (rename it back instead), `move_note_to_group` (a single note can't be moved back out, and the shares, public link and version history it loses don't come back), `copy_note` (the copy starts with no history) and `delete_note` (`restore_note` brings the note back, while it is still in the trash and only for someone who can restore it).

## Limits

The per-user rate budgets in this table (content reads, searches, writes, uploads, token writes, token reads, downloads and files sent back) are defaults, and so is every figure for them elsewhere on this page (for example "the 30-writes-per-minute budget"): a site admin can lower or raise any of them in Site admin → Site limits. The folder and comment budgets are fixed.

| Limit | Value | Applies to | What you get |
|---|---|---|---|
| Heading, title and group name length, and the display name of whoever moved a note to the trash | 200 characters as written in JSON: `"`, `\` and the control characters JSON writes as `\n`, `\t`, `\r`, `\b`, `\f` count as two each, every other control character (U+0000–U+001F) and an unpaired surrogate as six | every tool that returns one; the display name, `list_trash` | cut, with `headingTruncated` / `titleTruncated` / `nameTruncated` / `groupNameTruncated` (`list_folders`) / `displayNameTruncated: true` |
| Folder name length | 80 characters as written in JSON, counted as in the first row | a note's `folder.name`, the `name` of each folder in `list_folders`, and every name in a folder path | cut, with `nameTruncated: true`; a name cut inside a path only sets the path's flag (next row) |
| Folder path length | every name in it cut as in the row above, and the whole path at most 400 characters as written in JSON, counting the quotes around each name and the commas between them | `path` in `list_folders` and in `read_note_outline`'s `folder`, `folderPath` in `list_trash` | names are left out from the top level down until it fits, always keeping at least the last one; `pathTruncated: true` (`folderPathTruncated: true` in `list_trash`) when any name was cut or left out — there is no flag for each name |
| Snippet length | 160 characters as written in JSON, counted as in the first row | `search_notes` | cut, with `…` |
| Places per note or file | 3 | `search_notes` without `file_id` | the rest aren't listed; `places` counts them |
| Sections per page | 100 | `read_note_outline`, and `edit_note`'s reply | `truncated: true` (plus `nextSectionOffset` on `read_note_outline`) |
| Notes per `list_notes` call | `limit` (at most 100), fewer when the notes are large | `list_notes` | `pageCutShort: true` when the page was cut short; page on with `nextCursor` |
| Notes per `list_trash` call | 100, newest first, fewer when the notes are large | `list_trash` | `truncated: true` and a `nextCursor` while more follow, `pageCutShort: true` when the page was cut short |
| Folders per `list_folders` call | 50 | `list_folders` | a `nextCursor` while more follow |
| References per `list_note_references` call | all of the note's (at most 200), fewer when they are long | `list_note_references` | a numeric `nextOffset` while more follow |
| Items per `list_space_items` call | `limit` (at most 50, 20 by default), fewer when the items are long | `list_space_items` | a `nextCursor` while more follow, `pageCutShort: true` when the page was cut short |
| Comments per `read_comments` call | `limit` (at most 50, 20 by default), fewer when the comments are long | `read_comments` | `truncated: true` while more wait, `pageCutShort: true` when the page was cut short |
| Notifications per `list_notifications` call | `limit` (at most 50, 20 by default), out of at most 100 looked at, fewer when they are long | `list_notifications` | `truncated: true` while more wait, `pageCutShort: true` when the page was cut short |
| A comment's text in a notification | 1000 characters (UTF-16 code units; a character outside the Basic Multilingual Plane that would be split is left out whole) | `list_notifications` | cut, with `bodyTruncated: true` |
| Note ids in `delete_folder`'s reply | 100, in id order | `delete_folder` | `trashedNoteIdsTruncated: true`; `trashedNoteCount` still counts them all |
| Blocks after parsing | 2000, counting nested blocks | `edit_note`, `create_note` with `content` | tool error `too_many_blocks` |
| Content reads | default 120 per minute per user (a site admin can change it) | `read_note_outline`, `read_note_section`, `read_note_image`, `read_note_attachment`, `create_transfer_token` with `download` or `space_file_download`, `read_comments`, `list_notifications`, `list_note_references` | tool error `too_many_requests` |
| Searches | default 60 per minute per user (a site admin can change it) | `search_notes` | tool error `too_many_requests` |
| Writes | default 30 per minute per user (a site admin can change it) | `edit_note` (except `rename`), `create_note` **with `content`**, `copy_note`, `delete_note`, `restore_note`, `add_note_reference`, `add_link_reference`, `remove_note_reference` | tool error `too_many_requests` |
| Comments | 30 per minute per user, shared with the web app and the API | `post_comment` | tool error `too_many_requests` |
| Folder changes | 600 per minute per user, shared with the web app's folder changes | `create_folder`, `rename_folder`, `move_folder`, `move_note_to_folder`, `delete_folder` (one however many notes it moves to the trash) | tool error `too_many_requests` |
| Uploads | default 120 files per 10 minutes per user (a site admin can change it) | `copy_note` (one per attached file the copy will include, counted before copying), and `copy_note` or `move_note_to_group` with `copy_references` (one more per library file copied), shared with uploads | tool error `too_many_requests` |
| Token writes | default 60 per 10 minutes per user (a site admin can change it) | `edit_note`, `create_note` **with or without `content`**, `move_note_to_group`, `copy_note` (except one refused for its `folder_id` or for lack of `notes:move`, which spends nothing), `delete_note`, `restore_note`, `create_folder`, `rename_folder`, `move_folder`, `move_note_to_folder`, `delete_folder`, `post_comment`, `add_note_reference`, `add_link_reference`, `remove_note_reference`, and `create_transfer_token` with `upload` or `space_file_upload`, made with a token | tool error `too_many_requests` |
| Concurrent writes to one note | serialised, 10 s wait | `edit_note` (except `rename`) | tool error `server_busy` |
| Reading the markdown | a time limit (default 10 s) and a memory limit (default 1024 MiB) per write, set by the site (see [Self-hosting](./self-hosting.md#parse-workers)) | `edit_note`, `create_note` with `content`, files sent back or created over bulk transfer | tool error `unsupported_block` saying the content is too complex; **HTTP `400 unsupported_block`** for a file |
| Waiting to be read | 45 s by default (4 × the time limit above + 5 s), set by the site, and at most 100 writes waiting | the same | tool error `server_busy`; **HTTP `503 server_busy`** with `Retry-After` for a file |
| Note size | 5 MiB of stored state by default, set by the site (Site admin → Site limits, or the `NOTE_MAX_BYTES` environment variable, which then locks it); only growth past it is refused | `edit_note`, `create_note` with `content`, `copy_note`, files sent back or created over bulk transfer | tool error `note_too_large` with `limitBytes`; **HTTP `413 note_too_large`** for a file |
| Turning a note into markdown, or putting a write into a note | three times the time limit above (default 30 s) and the same memory limit, set by the site, with the same wait for a parse worker | `read_note_outline`, `read_note_section`, `edit_note`'s outline when its fingerprint doesn't match, a note fetched or downloaded over bulk transfer; `edit_note`, `create_note` with `content`, files sent back | reading: tool error `too_complex` (**HTTP `500 too_complex`** for a fetched note; a downloaded note is left out as `skipped`); writing: putting your write into an existing note — tool error `too_complex` (the note is too large or too complex; retrying won't help), reading the markdown you sent or a new note's content — tool error `unsupported_block` saying the content is too complex (a file: **HTTP `400`**, or **`500 too_complex`** when putting it into the note runs out); waiting: tool error `server_busy` (**HTTP `503`** with `Retry-After`) |
| Concurrent writes to one note | serialised | `create_note` with `content` | not observable in practice — a note this call just created has no other writer to contend with, so the 10 s wait never fires |
| Token reads | default 300 per minute per user (a site admin can change it) | every `POST /api/mcp` made with a token, each image download and each space-file download made with a transfer token, and each file sent back with a bulk transfer token that changes nothing | **HTTP `429`** |
| Request body | 262 144 bytes | the whole `POST /api/mcp` request, however many tool calls it carries | **HTTP `413 content_too_large`** |
| Transfer token lifetime | 10 minutes, or less when the credential that asked for it expires sooner | `create_transfer_token` | the token answers `401` once expired |
| Bulk transfer token lifetime | 30 minutes, or less when the credential that asked for it expires sooner | `open_notes_as_files` | the token answers `401` once expired |
| Bulk transfer tokens | 3 per credential that haven't expired | `open_notes_as_files` | tool error `too_many_requests` |
| Notes per download | 3 000 in the token's range by default, set by the site | `export` from `open_notes_as_files` | **HTTP `413 too_many_notes`** |
| Downloads | default 10 per hour per user (a site admin can change it); one packed at a time on the site by default, the rest wait in a queue (up to 45 seconds by default), and one per person queued or running by default | `export` from `open_notes_as_files` | **HTTP `429`**, with `Retry-After` |
| Single-note fetches | the 120-per-minute content-read budget above | `note` from `open_notes_as_files` | **HTTP `429`**, with `Retry-After` |
| Files sent back | default 30 per minute per user (a site admin can change it), separate from the writes and token writes above; a file that changes nothing counts against the token reads above instead. A file whose text differs from its downloaded copy counts before its text is parsed — even if it is then refused with a `400` — and is given back if it turns out to change nothing; once that many are used up, such a file answers `429` unless an earlier check refuses it first (a `409` or `403`, for example), while a file the same as its downloaded copy, or a new-note file identical to one that created a note in the last 30 minutes, still goes through | `write` from `open_notes_as_files` | **HTTP `429`**, with `Retry-After` |
| File size | 262 144 bytes, the same as the request body limit above | `write` from `open_notes_as_files` | **HTTP `413 content_too_large`** |
| Unused upload tokens | 5 per credential, both upload purposes together | `create_transfer_token` with `upload` or `space_file_upload` | tool error `too_many_requests` |
| References per note | 200, notes, files and links together | `add_note_reference`, `add_link_reference`, `create_transfer_token` with `space_file_upload` | tool error `reference_limit_reached` |
| Links per space | 10,000 | `add_link_reference` with an address the library doesn't have yet | tool error `link_limit_reached` |
| Image size | 5 242 880 bytes (5 MiB) for raster images; 102 400 bytes (100 KiB) for SVG | `read_note_image` | tool error `file_too_large` |
| Text per `read_note_attachment` call | 4000 characters | `read_note_attachment` | `truncated: true` with `nextOffset` |
| Results of each kind, or places with `file_id` | `limit` (at most 50, 20 by default), fewer results when they are large | `search_notes` | the rest aren't listed; `totals` counts them. With `file_id`, a `nextCursor` while more follow |
| Search time | about 15 seconds per call | `search_notes` | `incomplete` and `message` |

The rate limits above are counted **per tool call, not per request** — one `POST /api/mcp` can carry several calls — with one exception: the 300-reads-per-minute budget is spent once per request, because the endpoint always declares `notes:read` whatever tools the request goes on to call. Apart from the search budget, which only `search_notes` draws on, these are the same per-user budgets the REST endpoints draw on, and a credential pays both its own and the tighter one; the full accounting is in [API tokens](./api-tokens.md#errors-and-rate-limits) and [AI editing](./ai-editing.md#limits). The rows for the commands of `open_notes_as_files` count requests to the `/api/transfer/*` endpoints instead.

Two limits are deliberately **not** in the table above:

- **`markdown` and `content` have a 262 144 code-unit length limit of their own, but on MCP you cannot reach it.** The request body limit is 262 144 **bytes**; a UTF-8 encoding is never shorter than the UTF-16 code-unit count, and the JSON-RPC envelope adds more than a hundred bytes on top — so over-long markdown is always answered by the HTTP `413` first, never by a length error.
- **The `limit` parameters** on `list_notes` and `search_notes` are enforced by the tool's own input schema, so a value outside the range is refused by the MCP SDK before the tool runs. That refusal is an `isError` result with a message and **no `code`** — see [Errors](#errors).

A tool call is never answered with an HTTP status, so the limits that bind over MCP are tabulated separately, above.

## Errors

Three layers answer differently, and a client has to handle all three.

**The HTTP layer** uses Knotebook's ordinary error body, `{"error": {"code", "message"}}`:

- `401 unauthorized` — no credential, or one that is unknown, expired, or whose account is disabled. Carries the `WWW-Authenticate` challenge.
- `403 forbidden` — the request carried an `Origin` header, and either it or the request's own `Host` did not match the host in `PUBLIC_URL`.
- `413 content_too_large` — the request body was over 262 144 bytes.
- `429 too_many_requests` — the token read budget (300 reads per minute by default), or the per-IP limit on invalid Bearer attempts (30 per minute).
- `415 unsupported_media_type` — the request had a body, and its `Content-Type` was either missing or not `application/json`.
- `400 bad_request` — the body was not valid JSON.

The `/api/transfer/*` endpoints that `open_notes_as_files`'s commands call are REST endpoints with statuses of their own, listed under **Bulk transfer** in the [API contract summary](./api.md).

**We answer `405` ourselves** on `GET` and `DELETE` (with `Allow: POST`) — those two methods are rejected before the request ever reaches the MCP transport, and the body is not the error shape above but the same JSON-RPC error envelope the transport uses. **The MCP transport itself** answers `406` as a JSON-RPC error envelope with an HTTP status of its own, when `Accept` is missing either media type.

**Everything the tools themselves refuse is HTTP `200` with `isError: true`,** and there are two shapes:

- Errors Knotebook produces carry `structuredContent: {code, message, …}`. `code` comes from the same vocabulary the REST API uses: `unauthorized`, `insufficient_scope`, `not_found`, `group_not_found`, `section_not_found`, `not_extracted`, `comment_not_found`, `invalid_comment`, `forbidden`, `conflict`, `invalid_body`, `fingerprint_mismatch`, `unsupported_block`, `unsupported_color`, `unsupported_columns`, `unsupported_size`, `invalid_knowledge`, `empty_content`, `empty_section`, `too_many_blocks`, `too_many_requests`, `server_busy`, `too_complex`, `note_too_large`, `storage_quota_exceeded`, `file_too_large`, `reference_limit_reached`, `link_limit_reached`, `invalid_url`, `invalid_title`, `internal`. `internal` is not tied to any one tool: every tool handler shares the same catch-all for an unexpected exception, so any of them can answer it, not only `create_note` and `delete_note`, whose own references spell out a cause.
- Errors the MCP SDK produces — an unknown tool name, arguments that do not match a tool's input schema, a reply that does not match its output schema, or an unhandled failure — carry **no `code` and no `structuredContent`**, only a text message. **Do not write a client that reads `code` without checking it is there.**

One check the SDK makes sits outside the tool altogether: a reply that doesn't match the protocol's `CallToolResult` shape reaches the client as a JSON-RPC error rather than a tool result. Knotebook's replies always match it; it is listed so that a client knows the shape exists.

## Known limitations

These are the MCP-specific entries in the shared [Known limitations](./known-limitations.md) list. The ones that bite an assistant first are the four about paging through live data rather than a snapshot — `list_notes`, `read_note_outline`, `read_note_section`, and `list_trash` with `list_folders`.

- [A fingerprint is concurrency protection, not permission protection](./known-limitations/api-writes.md)
- [A per-minute read limit is not a per-turn context budget](./known-limitations/mcp.md)
- [Notes other people shared with you, and your groups' notes, end up in your assistant's context](./known-limitations/mcp.md)
- [MCP clients don't list your groups](./known-limitations/sharing-and-groups.md)
- [There is no cross-note view of what an assistant changed](./known-limitations/mcp.md)
- [A wrong `PUBLIC_URL` makes MCP requests that carry an `Origin` header answer `403`](./known-limitations/mcp.md)
- [A client's cached tool list does not shrink on its own](./known-limitations/mcp.md)
- [`list_notes` pages through live data, not a snapshot](./known-limitations/mcp.md)
- [`read_note_outline` pages through live positions, not a snapshot](./known-limitations/mcp.md)
- [`read_note_section` pages through live text, not a snapshot](./known-limitations/mcp.md)
- [`list_trash` and `list_folders` page through live data, not a snapshot](./known-limitations/mcp.md)
- [`edit_note`'s reply carries fingerprints only for the page its change landed on](./known-limitations/api-writes.md)
- [Body-text search can lag the editors by a few seconds](./known-limitations/search.md)
- [Only about the first million characters and the first 2000 sections of a note are searchable](./known-limitations/search.md)
- [Only the first 10,000 parts, or about four million characters, of a note's attachment text are searchable](./known-limitations/search.md)
- [A note's attachment, referenced-file text and referenced file-name matches share its three match slots](./known-limitations/search.md)
- [Text recognised by OCR can contain mistakes](./known-limitations/search.md)
- [Right after an upgrade, older notes can be found by title only until the server has indexed them](./known-limitations/search.md)
- [An assistant tricked by a prompt injection can send your notes' images off-site](./known-limitations/mcp.md)
- [An assistant tricked by a prompt injection can move your personal notes into a group, or copy notes into one](./known-limitations/mcp.md)
- [An assistant tricked by a prompt injection can move your notes to the trash](./known-limitations/mcp.md)
- [An assistant tricked by a prompt injection can delete your folders, or rearrange them](./known-limitations/mcp.md)
- [Reverting an assistant's reference change only changes the reference](./known-limitations/mcp.md)
- [Someone whose role can delete notes but not edit them can't get back a note they deleted](./known-limitations/trash.md)
- [The date a note in the trash is due to be deleted can change](./known-limitations/trash.md)
- [`delete_note` and `restore_note` can use up their budgets without changing anything](./known-limitations/mcp.md)
- [`read_note_image` shows an image only if you can read the note it was uploaded to](./known-limitations/mcp.md)
- [An assistant learns of a mention only on its next tool call](./known-limitations/mcp.md)
- [The unread notice can count a mention on a note the assistant can no longer read](./known-limitations/mcp.md)
- [A comment or notification saved more than 2 seconds late can be skipped by a cursor](./known-limitations/mcp.md)
- [A comment an assistant posts about a section points at the section's heading](./known-limitations/mcp.md)
- [A mention of an agent whose name was changed later still names the old one](./known-limitations/mcp.md)
- [A file uploaded but never written into a note is still an attachment](./known-limitations/mcp.md)
- [The `curl` commands `create_transfer_token` and `open_notes_as_files` return are built from `PUBLIC_URL`](./known-limitations/mcp.md)
- [On a plain-http `PUBLIC_URL` (for example a LAN deployment), transfer tokens cross the network unencrypted](./known-limitations/mcp.md)
- [An MCP connection made with the browser's sign-in session has no `create_transfer_token` or `open_notes_as_files`](./known-limitations/mcp.md)
- [A list or table with block or cell colors reads back as HTML as a whole](./known-limitations/api-writes.md)
- [Some image widths don't travel over the API and MCP, and sizes not written in the form reading gives are refused](./known-limitations/api-writes.md)
- [A table indented under a list item or a paragraph comes back at the top level when its section is written back](./known-limitations/api-writes.md)
- [An image in a cell that is still uploading shows its progress only in the tab that uploads it](./known-limitations/editor.md#images-in-table-cells) — MCP doesn't see it, so rewriting its table removes it
- [An image in a table cell whose address is neither http(s) nor relative can't be written back over the API and MCP](./known-limitations/editor.md#images-in-table-cells) — it reads as `about:blank`, and writing its table back as read is refused with `unsupported_block`
- [A pasted row keeps all of its columns, even more than four](./known-limitations/side-by-side-columns.md)
- [Sending notes back as files (MCP bulk transfer)](./known-limitations/bulk-transfer.md) — the limitations of `open_notes_as_files`, collected on a page of their own

## See also

[API tokens](./api-tokens.md) · [AI editing](./ai-editing.md) · [API contract summary](./api.md) · [Known limitations](./known-limitations.md)
