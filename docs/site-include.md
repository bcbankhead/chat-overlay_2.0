# TDF Chat 2.0 — site include

For the site admin. This loads TDF Chat 2.0 for every member, with no browser extension
needed. The same source and command also build two userscripts: `tdf-chat.user.js`, for local
development only, and `tdf-chat.publish.user.js`, which members can install through a userscript
listing site (see [Published userscript](#published-userscript)).

## Build

The userscript's `@match` comes from `build.local.json`, which is not committed. Before the first
build, copy `build.local.example.json` to `build.local.json` and set `"match"` to the chat's URL
pattern. The build fails, naming the example file, while `build.local.json` is missing, and also when
`"match"` is empty or spans more than one line.

The published userscript needs `"author"` (its `@author` line) and `"forumMatch"` (its `@match`,
covering the whole forum) in the same file, each a single line; the build fails while either is
missing. `"syncPage"` is optional: the address of the listing's admin page, which the deploy report
prints.

```sh
npm ci
cp build.local.example.json build.local.json   # then set the values
npm run build
```

This writes four files:

- `dist/tdf-chat.js`: the site include. `npm run deploy` uploads this one.
- `dist/tdf-chat.user.js`: the userscript, for local development only.
- `dist/tdf-forum-sticky-header.js`: the forum pages' include (see
  [Forum sticky header](#forum-sticky-header)). `npm run deploy` uploads this one too.
- `dist/tdf-chat.publish.user.js`: the listed userscript, both of the above in one file (see
  [Published userscript](#published-userscript)). `npm run deploy` uploads this one too.

The build exits with an error (do not upload its output) if any file would use a userscript-manager API
(`GM_*`, `GM.*`, `unsafeWindow`), or if a second copy on the same page would do anything.

## Install

1. Sign in to AWS, then deploy:

   ```sh
   aws sso login --profile conduit
   npm run deploy
   ```

   `npm run deploy` runs the tests and the build, then uploads `dist/tdf-forum-sticky-header.js`,
   `dist/tdf-chat.js` and `dist/tdf-chat.publish.user.js`, in that order, to `s3://sb76images/tdf_chat_2.0/` with
   `Content-Type: text/javascript` and `Cache-Control: max-age=300`. Each include's first line
   is its own live version marker (the forum include versions separately; see below); the
   published userscript's is its `@version` line. Each upload replaces one whole object, so if an upload fails, that file's live version is unchanged
   and the deploy can simply be re-run. If the tests or the build fail, nothing is
   uploaded and the command exits with an error. The script uses the AWS profile `conduit`; no credentials are
   stored in the repository.
2. In the chat's `index.php`, add a script tag. It works anywhere on the page; inside
   `<head>` is recommended:

   ```html
   <head>
     …
     <script src="https://sb76images.s3.us-west-2.amazonaws.com/tdf_chat_2.0/tdf-chat.js"></script>
   </head>
   ```

   Placed in `<head>`, the script keeps the page transparent (showing only its background
   colour, and taking no clicks or keystrokes) until the page has finished loading and been laid out by the
   chat engine, and the overlay and every feature — the sidebar, the composer, the gallery,
   reactions and settings — have finished starting. It then fades the page in, so members
   never see the original chat, or a half-styled overlay, on a slow load. If that has not
   happened after 8 seconds the page is shown anyway, and the browser console names what was
   still starting. A tag at the end of the body does not hide the page at all. A member who
   has unchecked `Use Chat 2.0` in Settings gets none of this: the page is never hidden, and
   the original chat shows with only a small `Switch to Chat 2.0` link in its corner.

   Wherever the tag sits, the script waits until the page has been parsed, then needs the
   chat container and the engine's globals (`roomID`, `handleMessages`, `receiveMesReq`, …).
   If the engine is not there, members see a small "TDF Chat 2.0 did not start" notice and
   keep the original chat. A tag placed just before `</body>`, after the engine's own script
   tags, also works; it simply cannot prevent the flash.

## Several chat tabs

Members can keep the chat open in several tabs; each tab shows the overlay and saves
history. The one exception follows an update: a tab still running an older copy of the
script can hold the database open on the old version. The new tab then shows the original
chat with a notice, "TDF Chat 2.0 is waiting for another TDF Chat tab to close", and the
overlay appears by itself as soon as that old tab is closed or reloaded.

## What it stores

Nothing on the server. Every member's history, settings and theme are kept in that
member's own browser (IndexedDB, database `tdf-chat-2`). The server serves only the static
file. Clearing site data in the browser clears that member's history, gallery and settings.

Each load asks the browser for persistent storage, once the chat is shown, until it is granted.
Granted, the browser no longer deletes this data by itself when disk space is low. Chrome
decides without asking and may refuse; Firefox asks the member. While it is not granted,
Settings says "Storage not protected" under the gallery size limit. A grant does not stop a
deliberate clear, by the member, an extension or the site, and does not restore lost media.

## Running the userscript locally

A developer running the userscript on a page that also loads the include gets one interface.
Whichever copy runs first sets `window.__tdfChat2Loaded`, and the other copy does nothing. The
userscript runs with `@grant none` so that both copies share the same `window` and see the same
flag. The build checks this.

The userscript's `@namespace` is `tdf-chat-2`. Userscript managers identify a script by its
`@name` and `@namespace`, so a copy installed under the earlier GitHub namespace is not updated
in place: installing the new build adds a second script, and the old one, if it runs first, sets
the flag and the new one does nothing. Remove the old copy in Tampermonkey before installing the
new build.

## Updating

Bump the version of each include whose build changed — `version` in `package.json` for the chat
(`tdf-chat.js` and the userscript), `version` in `src/forum/version.json` for the forum include —
then run `npm run deploy` (after `aws sso login --profile
conduit` if the session has expired). The file is served with `max-age=300`, so members pick
up the new build within about 5 minutes. Adding a `?v=<version>` query string to the script
tag is optional; it makes browsers fetch the new build immediately.

The published userscript has no version of its own (see
[Published userscript](#published-userscript)). If a change alters only that file, such as its
header or wrapper in `build.mjs`, bump `version` in `package.json`; otherwise its `@version` stays
the same. That bump also changes the version in `tdf-chat.js`.

To check which version is live, read the bundle's first line, which names the
`package.json` version (the forum include's names its own; see below):

```sh
curl -s https://sb76images.s3.us-west-2.amazonaws.com/tdf_chat_2.0/tdf-chat.js | head -1
# // TDF Chat 2.0 v<version> — site include build …
```

`curl -I https://sb76images.s3.us-west-2.amazonaws.com/tdf_chat_2.0/tdf-chat.js` shows the
headers, including `Content-Type` and `Cache-Control`.

## Published userscript

`dist/tdf-chat.publish.user.js` is for members who install through a userscript listing site. It
holds the chat and the sticky header: the chat starts on the chat page (the path of `"match"`), the
header on every other forum page. It loads no other script, and the build fails if it contains a
link to the storage it is uploaded to.

Its `@version` is the chat version plus one number made from the forum include's
(major x 10000 + minor x 100 + patch), so raising either raises it. The forum minor and patch must
stay at or below 99.

The listing site is set once, on the script's admin page, to sync automatically from the uploaded
file. Its automatic sync can take about half a day; `Update and sync now` on that page syncs at once.

## Forum sticky header

A second site include, for the forum pages rather than the chat. It replaces the "TDF: Chatting
users in nav + sticky navbar" userscript:

- The Chat link and the "Chatting users" list (from the "Who is online" block) move into a row
  under the breadcrumbs.
- The navbar block moves out of the page header, so it stays pinned to the top of the window
  while the whole page scrolls.

Anything the page lacks (the Chat link, the online list, the header) is skipped; the rest still
happens.

### Forum search

A search input sits at the right of the chat row, so it stays pinned with the navbar. Clicking or
typing in it opens a small search window holding part of the forum's advanced search:

- **Keywords**, matching any term by default; tick "Match all terms" to require every term.
- **Author**, where `*` is a wildcard for partial matches.
- **Search only in &lt;forum&gt;**, shown inside a forum (and in its topics), ticked by default.
  Untick it to search all forums. On the board index every forum is searched.

The rest is fixed: subforums included, post subjects and text searched, results shown as posts,
newest first, with the first 300 characters of each. Enter searches; Esc or a click outside closes
the window. "More options" opens the forum's own advanced search (scoped to the forum while the
box is ticked) without the typed keywords or author, because `search.php` runs a search as soon as
it receives either.

The input appears only on pages that show the forum's own header search box, so members without
search permission (often guests) do not see it. Members who also run the userscript get the input
in the userscript's row.

### Build and deploy

`npm run build` writes it as `dist/tdf-forum-sticky-header.js`, beside the chat files, and checks it
the same way: the build fails, writing nothing, if it uses a userscript-manager API or a second copy
would do anything. `npm run deploy` uploads it to
`s3://sb76images/tdf_chat_2.0/tdf-forum-sticky-header.js`, with the same `Content-Type` and
`Cache-Control` as `tdf-chat.js`, before `tdf-chat.js`. The forum include carries its own version,
from `src/forum/version.json`, not `package.json`'s: a deploy that changes only one include bumps only
that include's version, so each live banner names a version that changed only when its code did (the
exception is a userscript-only change; see [Updating](#updating)).
`npm run deploy` still uploads every file; an unchanged include is re-uploaded byte for byte.

### Install

In the forum's header template, add a script tag beside the forum's other header scripts:

```html
<script src="https://sb76images.s3.us-west-2.amazonaws.com/tdf_chat_2.0/tdf-forum-sticky-header.js"></script>
```

Inside `<head>`, its style is added at once, before the page first paints, and the moves wait until
the page has been parsed. Placed at the end of `<body>`, it does everything immediately; the navbar
may then be seen in its old place for a moment.

### Members who also run the userscript

They get one row. The include does nothing on a second load (`window.__tdfChat2ForumLoaded`), builds
no row when the userscript's `#tm-chat-row` is already there, and leaves a navbar that is already out
of the header where it is. If the userscript runs second, it finds nothing left to move. Members can
uninstall the userscript once the tag is live.

### Checking the live copy

```sh
curl -s https://sb76images.s3.us-west-2.amazonaws.com/tdf_chat_2.0/tdf-forum-sticky-header.js | head -1
# // TDF Forum sticky header v<version> — site include build …
curl -I https://sb76images.s3.us-west-2.amazonaws.com/tdf_chat_2.0/tdf-forum-sticky-header.js
```
