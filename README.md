# Drive Vault Sync

A free Obsidian plugin that syncs a vault between devices (desktop and phone) through **your own Google Drive**.
Made as a replacement for paid Obsidian Sync and for the old "Google Drive Sync" plugin, whose tokens kept expiring.

- Plain JavaScript, no build step: `main.js` *is* the plugin.
- Works on desktop and mobile (`isDesktopOnly: false`).
- No server. Your notes go straight between your device and Google Drive.
- Last updated: 2026-11-29

---

## Contents

1. [Repo layout](#repo-layout)
2. [How it works (short version)](#how-it-works-short-version)
3. [One-time Google setup](#one-time-google-setup)
4. [Installing the plugin](#installing-the-plugin)
5. [Connecting and first sync](#connecting-and-first-sync)
6. [Daily use](#daily-use)
7. [Settings reference](#settings-reference)
8. [Troubleshooting](#troubleshooting)
9. [Security: what must never be public](#security-what-must-never-be-public)
10. [Limitations](#limitations)
11. [Updating, resetting, uninstalling](#updating-resetting-uninstalling)

---

## Repo layout

Two GitHub repos are involved:

```
ob-sync/                  -> published at https://0ndyy.github.io/ob-sync/
├── index.html            <- home page
├── privacy.html          <- privacy policy
├── terms.html            <- terms of service
├── README.md             <- this file
├── .gitignore            <- must contain: data.json  and  .obsidian/
└── plugin/
    ├── main.js
    ├── manifest.json
    └── styles.css

0ndyy.github.io/          -> personal site at https://0ndyy.github.io/
└── google….html          <- Search Console verification file (name is given by Google)
```

The three HTML pages exist only because Google wants a home page, privacy policy and terms link for an app in
"production" mode (see [Google setup](#one-time-google-setup)). The plugin itself is the three files in `plugin/`.

The verification file lives in the personal-site repo because Google needs it at the root of
`https://0ndyy.github.io/`. A property for that root covers every project site below it, including `/ob-sync/`.

---

## How it works (short version)

**Change detection uses content hashes and a record of the last sync, not timestamps.**
Clocks differ between phone and computer, so comparing "which file is newer" can silently overwrite notes.
Instead, the plugin remembers each file as it was at the last successful sync (Drive file ID, local size/mtime/hash,
Drive checksum) and asks, per file: *what changed since then, and where?*

| Changed since last sync | What happens |
| --- | --- |
| only on this device | upload |
| only on Drive | download |
| on both | popup: **Keep this device / Keep Drive / Keep both / Decide later** |
| deleted on one side, untouched on the other | the deletion is copied (Drive deletions go to the Drive **trash**) |
| deleted on one side, edited on the other | the edit wins, the file comes back |
| same content on both sides (e.g. first sync) | nothing is transferred |

"Keep both" keeps this device's version as the main file and saves the Drive version next to it as
`name (Drive copy <date>).md`, which then syncs like any other file.

**Safety nets**
- A sync that would delete more than about 25% of your files (minimum 10) is blocked until you confirm in a dialog.
- A file you are typing in is never overwritten by a download.
- A failed local file listing aborts the sync instead of being treated as "everything was deleted".
- Local deletions go through Obsidian's trash. Remote deletions go to the Drive trash (kept 30 days).
- Background syncs never show popups. If a conflict is waiting, the status bar shows a warning until you press sync.

**Login: Google OAuth "device flow".**
The plugin shows a short code, you approve it at google.com/device on any device, and it receives a refresh token.
Works identically on phone and desktop (no localhost redirect needed).
It asks for one scope, `drive.file`: the plugin can only see files **it created itself**, nothing else in your Drive.

**Where things go.** Everything is in one Drive folder named `Obsidian - <vault name>` (configurable), mirroring your
folder structure. Drive stores files by ID, and the plugin maps IDs to paths.

---

## One-time Google setup

You need your own free OAuth client. Google's console is called **Google Auth Platform** now; its left menu has
**Branding, Audience, Clients, Data Access**. Labels change now and then, so treat the names as a guide.

### A. Minimum setup (Testing mode, works today)

1. Create a project at <https://console.cloud.google.com> and **enable the Google Drive API** (APIs & Services → Library).
2. **Data Access** → Add or remove scopes → search `drive.file` → tick it → Update → **Save**.
3. **Audience** → User type **External**, publishing status **Testing**. Under **Test users** → Add users →
   **add your own Gmail address**. (Skipping this gives "access blocked" at login.)
4. **Clients** → Create client → application type **TVs and Limited Input devices**
   (other types do not work with the device flow). Copy the **Client ID** and **Client secret**.

**The catch:** in Testing mode Google expires refresh tokens after **7 days**. About once a week the plugin says the
login was rejected; press **Connect** again in its settings (about 15 seconds, no website tokens needed).

### B. Optional: get rid of the weekly reconnect (publish the app)

Moving the app to **In production** (Audience → **Publish app**) removes the 7-day expiry. Google requires, for an
external app in production, a **home page, privacy policy and terms link** on a domain you own and have verified, and that
domain listed under **Authorized domains**. That is what the three HTML pages are for.

Steps:
1. GitHub Pages is enabled on the `ob-sync` repo, so the pages are at `https://0ndyy.github.io/ob-sync/`,
   `https://0ndyy.github.io/ob-sync/privacy.html` and `https://0ndyy.github.io/ob-sync/terms.html`.
2. [Search Console](https://search.google.com/search-console), signed in with the Google account that owns the Cloud project
   → Add property → **URL prefix** → `https://0ndyy.github.io/` (with `https` and the trailing slash) → verification method
   **HTML file** → download the file → upload it, unchanged, to the **root of the `0ndyy.github.io` repo** → check that
   `https://0ndyy.github.io/<that file>.html` opens → press **Verify**. Keep the file there permanently.
   (Fallback if Google doesn't accept this: a property `https://0ndyy.github.io/ob-sync/` with the file in the root of the
   `ob-sync` repo, or the "HTML tag" method with a `<meta>` line in `index.html`.)
3. Google Cloud → **Branding**: home page `https://0ndyy.github.io/ob-sync/`, privacy policy
   `https://0ndyy.github.io/ob-sync/privacy.html`, terms `https://0ndyy.github.io/ob-sync/terms.html`,
   **Authorized domains** → `0ndyy.github.io`. Fill in support and developer emails.
4. **Audience** → **Publish app**. (Try this before step 2; if Google doesn't complain about the domain, step 2 may not be needed.)
5. Afterwards press **Connect** once more in the plugin to get a fresh token.

**Status / notes (fill in):**
- [ ] Tried publishing with the GitHub Pages site: _result:_
- Unknown when this was written: whether Google accepts a `github.io` address as an "owned, verified domain".
  If it refuses, options are a cheap custom domain pointed at GitHub Pages, or staying in Testing mode.

### Things to know about the Google client

- Use the **same client on every device.** With `drive.file`, files are visible only to the client that created them.
  If you ever create a new client, the plugin can no longer see the files the old one made, and it would create a
  *new* Drive folder with duplicates. Old files must then be moved/deleted by hand in Drive.
- Files you upload **by hand** into the Drive folder are **not seen** by the plugin (same reason). Add notes through
  Obsidian, not through the Drive website.
- The setup string and the client secret are credentials. See [Security](#security-what-must-never-be-public).

---

## Installing the plugin

Put the three files from `plugin/` into your vault at:

```
<vault>/.obsidian/plugins/drive-vault-sync/
    main.js
    manifest.json
    styles.css
```

Then Obsidian → Settings → Community plugins → turn off Restricted mode → enable **Drive Vault Sync**.
Disable the old *Google Drive Sync* plugin first so the two don't fight.

**On the phone (Android):** the vault must live in a folder your file manager can reach. Copy the same three files into
the phone vault's `.obsidian/plugins/drive-vault-sync/` (USB cable, Files app, or download them from the repo there).
Restart Obsidian, enable the plugin.

---

## Connecting and first sync

1. Plugin settings → paste **Client ID** and **Client secret**.
2. Press **Connect** → open the shown link, enter the code, approve with the Google account that owns the Drive.
   Google may show "app not verified": choose Advanced → continue (it is your own app).
3. **Phone shortcut:** on a connected device press **Copy** next to *Setup string*; paste it on the phone into
   *Paste a setup string* (fills in client ID, secret and folder name), then press **Connect** there.
4. **Back up your vault first.** Sync the computer first (it uploads everything), then the phone (it downloads).
   If a note exists on both sides with different content, you get asked which to keep.

---

## Daily use

It syncs automatically:
- shortly after Obsidian starts,
- every 60 seconds while Obsidian is open (setting),
- about 8 seconds after you stop typing,
- when the app returns to the foreground (important on phones).

Phones suspend Obsidian in the background, so there is **no push sync**: open the app and it catches up within seconds.

Manual controls: ribbon button (circular arrows), or the command palette:
- **Sync now**
- **Sync now and resolve conflicts** (pops up the dialogs)
- **Show sync log** (first place to look when something seems off)

The status bar shows `Drive: synced 14:32`, `syncing 3/12`, `⚠ 1 conflict(s)` or `⚠ failed`.

---

## Settings reference

| Setting | Meaning |
| --- | --- |
| Client ID / Client secret | From your Google OAuth client (type: TVs and Limited Input devices) |
| Setup string | Copy/paste client ID + secret + folder name between devices. Treat like a password |
| Connection | Connect / Reconnect / Disconnect |
| Drive folder name | Default `Obsidian - <vault name>`. Must be identical on all devices |
| Sync every (seconds) | Default 60, minimum 15, 0 = off |
| Sync on startup / on foreground / after editing | Triggers, all on by default |
| Sync Obsidian settings folder | Off by default. Syncs themes, snippets, hotkeys, other plugins. Never syncs this plugin's own folder or `workspace*.json` |
| Excluded paths | One folder/file per line, vault-relative (e.g. `Templates`, `Private/diary.md`) |
| Skip files larger than (MB) | Default 50 |
| Reset sync state | Forgets the sync record; next sync compares every file by content. Deletes nothing |

Never synced: hidden folders (`.git`, `.trash`, …), `.DS_Store`/`Thumbs.db`, and (unless enabled) `.obsidian`.

---

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| "Google rejected the saved login (invalid_grant)" | Token expired or revoked. In Testing mode this happens every 7 days. Settings → **Connect** again |
| "Access blocked" / "app has not completed verification" at login | Your Gmail is not in Audience → **Test users** (or the app is not published) |
| "Google refused the request … (must be TVs and Limited Input devices)" | Wrong OAuth client type. Create a new client of the right type |
| "Google did not return a refresh token" | Remove the app at <https://myaccount.google.com/permissions>, then Connect again |
| A conflict popup keeps coming back | You pressed *Decide later*, or the file changes on both sides each time. Choose Keep this device / Keep Drive |
| "Skipped N deletions" | The 25% safety guard. Run a manual sync and review before confirming |
| A file isn't syncing | Check *Excluded paths*, hidden folders, the size limit, and the log |
| Notes uploaded by hand in Drive are ignored | Expected (`drive.file` scope). Add them through Obsidian |
| Everything duplicated after changing the Drive folder name or OAuth client | The plugin started a new folder. Use the old name/client again, or clean up Drive manually, then *Reset sync state* |
| Phone doesn't sync in the background | Normal. Open Obsidian; it syncs on foreground |
| Anything else | **Show sync log**, and look at the last `ERROR` lines |

---

## Security: what must never be public

The plugin code contains **no secrets**. Your credentials live in `data.json`, which Obsidian creates next to
`main.js` in `.obsidian/plugins/drive-vault-sync/`. It contains:
- your client secret and your Google **refresh token** (which can read/write the whole synced vault), and
- the sync record, i.e. the **path of every note** you have.

So:
- **Only copy** `main.js`, `manifest.json`, `styles.css` (and docs) into this repo. Never the plugin folder as a whole.
- `.gitignore` must contain `data.json` and `.obsidian/`.
- **Never** turn the vault or its `.obsidian` folder into a git repo that gets pushed here.
- Don't post the setup string anywhere.
- If a secret ever gets pushed: deleting it in a later commit doesn't help (it stays in history). Delete that OAuth client in
  Google Cloud and create a new one, remove the app at <https://myaccount.google.com/permissions>, reconnect.
- Public on purpose: the three HTML pages and the Search Console verification file. The pages show the alias and contact
  email you put in them. Commits show your git name/email, so use the GitHub noreply address
  ("Keep my email private") and a git name you're happy to have public.

---

## Limitations

- No push sync on mobile (OS suspends the app).
- Conflicts are resolved per file; there is no line-level auto-merge.
- A rename is handled as delete + create (nothing is lost; the old copy is in the trash).
- Google Docs/Sheets files on Drive are skipped (no binary content).
- Duplicate-named files in the same Drive folder: the newest is used, the rest are logged.
- Only files created by this plugin's Google client are visible to it.
- It was developed against a **simulated** Drive and a mock Obsidian (about 30 scenarios: edits both ways, conflicts,
  deletions, safety guards, retries, token refresh), not against the real thing for long. Keep a separate backup of your
  vault, at least for the first weeks.

---

## Updating, resetting, uninstalling

- **Update:** replace `main.js` (and the other two files if changed), then reload Obsidian or toggle the plugin off/on.
  Settings and the sync record stay in `data.json`.
- **Sync seems confused:** *Reset sync state*. Identical files are left alone; differing ones ask you. Nothing is deleted.
- **Uninstall:** Disconnect in settings, remove the plugin folder, revoke access at
  <https://myaccount.google.com/permissions>. The Drive folder stays until you delete it yourself.
