# Drive Vault Sync

Free two-way sync of an Obsidian vault through your own Google Drive. Desktop and mobile.
No build step: `main.js` is the plugin.

## 1. One-time Google setup (about 5 minutes)

Google's console changes its labels now and then, so treat the names below as a guide.

1. Go to https://console.cloud.google.com and create a project (any name, e.g. `obsidian-sync`).
2. **APIs & Services → Library** → search for **Google Drive API** → **Enable**.
3. **OAuth consent screen** (now called *Google Auth Platform*):
   - User type **External**, fill in app name and your email.
   - Add the scope `https://www.googleapis.com/auth/drive.file`.
   - **Publishing status: set it to "In production" (Publish app).**
     Do **not** leave it in "Testing": in Testing mode Google expires refresh tokens after 7 days,
     which is exactly the weekly breakage you had. `drive.file` is a non-sensitive scope, so
     publishing should not need Google's verification. If you see a "Google hasn't verified this app"
     screen once, choose Advanced → continue.
4. **Credentials → Create credentials → OAuth client ID** → application type
   **"TVs and Limited Input devices"** (other types do not work with the device flow).
   Copy the **Client ID** and **Client secret**.

Use this same client on every device. If you ever create a new client, the plugin can no longer see the
files the old one made (the `drive.file` scope is per client).

## 2. Install

Put these three files in `<your vault>/.obsidian/plugins/drive-vault-sync/`:

- `main.js`
- `manifest.json`
- `styles.css`

Then Settings → Community plugins → turn off Restricted mode → enable **Drive Vault Sync**.

On your phone, the same three files go in the same folder inside the phone's copy of the vault. Easiest
ways to get them there: copy them with a USB cable or the Files app, or put them in a Drive folder,
download them on the phone and move them into the vault's `.obsidian/plugins/drive-vault-sync/` folder.
(On Android the vault has to live in a folder your file manager can see.)

Remove or disable the old *Google Drive Sync* plugin first so the two do not fight.

## 3. Connect

1. Plugin settings → paste **Client ID** and **Client secret**.
2. Press **Connect** → open the shown page on any device, enter the code, approve.
3. On the phone, use **Setup string**: press *Copy* on the desktop, send it to yourself, paste it into
   the phone's *Paste a setup string* field, then press **Connect** there too. (Treat the string like a
   password, it contains the client secret.)

## 4. First sync

Back up the vault first. Then sync on the computer first (it uploads everything), then on the phone
(it downloads). If a file with the same name but different content exists on both sides, you get asked.

Files go to a Drive folder called `Obsidian - <vault name>`. The name can be changed in settings but must
be the same on every device.

## How it decides what to do

It does not trust clocks. It keeps a record of every file as of the last successful sync and compares
content hashes:

| Changed since last sync | Result |
| --- | --- |
| only this device | upload |
| only Drive | download |
| both | popup: keep this device / keep Drive / keep both / decide later |
| deleted on one side, untouched on the other | deletion is copied (Drive deletions go to the Drive trash) |
| deleted on one side, edited on the other | the edit wins, the file comes back |

Safety nets: more than ~25% of files deleted in one sync is blocked until you confirm; files you are
typing in are never overwritten by a download; Drive keeps trashed files for 30 days and keeps file
revisions.

Background syncs never pop up dialogs. If both sides changed a file, the status bar shows a warning and
the file waits until you press the sync button.

## When it syncs

On startup, every N seconds while Obsidian is open (default 60), a few seconds after you stop typing,
and when the app comes back to the foreground. Phones suspend apps in the background, so there is no
push sync: open Obsidian and it catches up within seconds.

## Known limits

- Renames are handled as delete + create (nothing is lost, Drive trash has the old one).
- Conflicts are resolved per file, there is no line-level auto-merge.
- Files over 50 MB are skipped by default (setting).
- "Sync Obsidian settings folder" is off by default. When on, it never syncs this plugin's own folder or
  the workspace layout, but it does sync other plugins' settings, including any tokens they store.
- Only files this plugin created are visible to it (that is what keeps the permission small).
- Tested against a simulated Drive and a mock Obsidian, not yet against the real thing. Use a throwaway
  vault for the first run.

The command palette has *Sync now*, *Sync now and resolve conflicts* and *Show sync log*. The log is the
first thing to look at if something seems off.
