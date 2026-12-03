# Encrypted Google Drive Sync

Sync your Obsidian vault with Google Drive using AES-256-GCM encryption, with encryption keys kept on your device. File contents are always encrypted; file and folder names can be encrypted too.

Requires **Obsidian 1.13.0 or later on desktop**. Settings are indexed by Obsidian's global settings search.

This plugin needs your own Google account and a Google Cloud OAuth client. It sends authorization and encrypted file data only to Google (`accounts.google.com`, `oauth2.googleapis.com`, and `www.googleapis.com`). It does not upload your vault to any other server.

## Access and privacy

- Synchronization lists the vault's note and attachment paths to find changes, then reads non-excluded files for hashing and encryption. Runs are manual unless you enable auto-sync.
- File **contents** are always encrypted. By default, file and folder **names**, the folder structure, encrypted file sizes and modification times are visible to Google Drive. With **Encrypt file and folder names** turned on, Drive sees only random names; the number of files, their sizes, the shape of the folder tree and timestamps remain visible.
- The vault configuration folder and hidden (dot) files are not synced. Additional exclusions are available in settings.
- Authorization uses a temporary server bound to `127.0.0.1`, protected by OAuth state and PKCE. No telemetry is collected.

## Features

- **End-to-end encryption** — AES-256-GCM via the Web Crypto API. Files are encrypted before they leave your machine.
- **Optional name encryption** — file and folder names are encrypted with a deterministic, authenticated scheme (SIV built from HMAC-SHA256 and AES-CTR), and each file's content is bound to its path.
- **Two-layer key hierarchy** — a random master key encrypts your files; a key derived from your password (PBKDF2, 600 000 iterations) protects the master key. Changing your password does not re-encrypt the vault.
- **Key backup on Drive** — a password-protected copy of the key lets a new device start with only your password.
- **Two-way sync with deletions** — uploads and downloads changes, propagates deletions and renames through the trash, and keeps both versions when a file changed on both sides.
- **Auto-sync** — optional periodic sync that stays quiet unless something changed or went wrong.
- **Desktop only** — uses Node.js for the OAuth loopback flow.

## How it works

```
Password
  │  PBKDF2 (SHA-256, 600K iterations, random salt)
  ▼
Password-derived key
  │  AES-256-GCM wrap/unwrap
  ▼
Master key  ← stored wrapped in plugin data (and in the key backup on Drive)
  ├─ AES-256-GCM, fresh 12-byte IV per file
  │    Encrypted file: [format · 1B] [IV · 12B] [ciphertext + tag]
  │    Format 2 (with name encryption) authenticates the file's vault path.
  └─ HKDF-SHA256 → name keys
       Name on Drive: base64url( SIV · 16B ‖ AES-CTR(padded name) ), bound to the parent folder
```

Each file is encrypted independently. The master key never leaves your device in plaintext.

## Installation

### From Community Plugins

1. Open **Settings → Community plugins → Browse**.
2. Search for **Encrypted Google Drive Sync**.
3. Click **Install**, then **Enable**.

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/Explor3Universe/ObsidianE2EGDriveSync/releases/latest).
2. Create a folder: `<your-vault>/.obsidian/plugins/encrypted-gdrive-sync/` (use your vault's configured settings folder if it is not `.obsidian`).
3. Place the three files inside it.
4. Reload Obsidian and enable the plugin in **Settings → Community plugins**.

## Setup

### 1. Create a Google Cloud OAuth client

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create a project (or use an existing one).
2. Go to **APIs & Services → Library** and enable the **Google Drive API**.
3. Open **Google Auth Platform**:
   - **Branding** — enter an app name and your email.
   - **Audience** — choose **External**, then click **Publish app**. While an app is in *Testing*, Google expires its authorization every 7 days. The `drive.file` scope is not sensitive, so publishing needs no verification.
   - **Clients → Create client** — choose **Desktop app**.
4. Copy the **Client ID** and **Client secret**. Google shows the secret only once, so keep it somewhere safe.

**Use the same client ID and secret on every device.** The `drive.file` scope only shows files created with the same OAuth client; a different client sees an empty Drive.

### 2. Configure the plugin

Open **Settings → Encrypted Google Drive Sync**:

1. **Encryption** — set a password (at least 8 characters) and click **Create encryption key**. The password cannot be recovered. Optionally turn on **Remember on this device**.
2. **Google Drive** — paste the client ID and client secret, then click **Connect Google Drive** and allow access in the browser.
3. **Sync** — click **Sync now**, the ribbon icon, or the status bar item. Optionally enable auto-sync.

### Adding another device

1. Install the plugin and enter the **same client ID and secret**, then connect Google Drive.
2. In **Encryption**, enter your existing password and click **Restore key from Google Drive**.
3. If you turned on name encryption, turn it on here too, so both devices use the same Drive folder.
4. Sync. Files that are identical on both sides are matched without creating copies.

If **Keep a key backup on Google Drive** is off, copy `keyData` from the first device's `data.json` instead. A device that creates a new key cannot read an existing backup, and the plugin refuses to upload to a folder encrypted with a different key.

## Encrypted file and folder names

Click **Encrypt file and folder names** in the Sync settings to turn it on. Encrypted names need a new, empty Drive folder, so the folder name gets the suffix ` (encrypted names)` and the next sync uploads the whole vault there. Your previous folder is left untouched; delete it on Google Drive once every device has switched.

1. Update the plugin on **every** device to 1.3.0 or later and sync each one.
2. Turn on name encryption on one device and sync.
3. Turn it on on the other devices and sync.

Devices with older versions must not sync the encrypted folder: they cannot read it. Restoring single files from the Drive web interface is no longer practical with encrypted names; use a synced device instead.

## Sync behavior

| Scenario | Action |
|---|---|
| New local file | Encrypt → upload |
| New file on Drive | Download → decrypt |
| Changed on one side | Copy the change to the other side |
| Changed on both sides | Save the Drive version as a `(conflict …)` copy, upload the local version |
| Present on both sides without a sync record (new device, reset) | Identical: just record it. Different: as above |
| Deleted or renamed locally | Move the Drive copy to the Drive trash (kept for 30 days) |
| Deleted on another device | Move the local copy to the trash, following Obsidian's **Deleted files** option |
| Deleted on one side, edited on the other | The edit wins and the file is restored |
| Two copies of one file on Drive | Keep one, save a differing copy as a conflict copy, move the extra to the Drive trash |

- If one sync would move many files to the trash (10 or more, and over a fifth of the synced files), it stops without changing anything. Run **Sync now and apply deletions** to confirm.
- Turn off **Sync deletions** to stop propagating deletions and renames, as in versions before 1.3.0. Extra duplicate copies on Drive are still moved to the Drive trash after their content is kept.
- A deletion is always recoverable from the Drive trash for 30 days, even if Obsidian is set to delete files permanently on the other devices.
- Before every upload the plugin checks that the file on Drive has not changed since the scan, so a concurrent edit from another device becomes a conflict copy instead of being overwritten.
- Each device keeps its own sync history in the plugin folder (`sync-state-<id>.json`), apart from `data.json`, so devices that share the plugin settings (for example through Obsidian Sync) never use each other's history. When Obsidian reports that `data.json` changed on another device, the plugin takes over the new settings. With tools Obsidian does not notice, change settings while the plugin is not running on the other devices.
- A copied vault starts with an empty history: its first sync only compares files and deletes nothing. A copied or moved vault, or a reinstalled Obsidian, counts as a new device, so connect Google Drive and unlock again there.
- The history taken over from 1.2.x never causes deletions until a sync has confirmed it.
- Exclude patterns: `*.ext` matches an extension in any letter case; `folder/` matches a folder of that name at any depth; `a/b/` matches from the vault root; any other text matches paths that contain it. Excluded files are never deleted on either side.

## Security

- Encryption uses the **Web Crypto API** (`crypto.subtle`), not a custom cipher implementation.
- **AES-256-GCM** detects modified or truncated files. With name encryption, each file's content is also bound to its path, so Drive cannot swap files between names. A rollback of a file to an older version of itself is not detected.
- The master key is wrapped with a key derived from your password. The raw master key is never written to disk.
- **Remember on this device** does not store your password. It wraps the master key with a random device key kept in Obsidian's secret storage, outside the vault. A copy of the vault or of its settings cannot unlock with it.
- The Google refresh token is kept in Obsidian's secret storage as well.
- The key backup on Drive is protected only by your password and PBKDF2, so its strength depends on the password. Use a long, unique password, or turn the backup off and keep your own copy of `keyData`. Turning it off moves the backup to the Drive trash; Drive may keep earlier revisions of the file for a while.
- Only the device where you created the key or changed the password updates the key backup. Other devices keep unlocking with their own copy until you restore the key from Google Drive there.
- Changing the password re-wraps the same master key. It does not make copies of the old key data, or the old password, useless; anyone holding both can still decrypt the backup.
- Google Drive scope is `drive.file`: the plugin can only see files created through your OAuth client.

## Upgrading

### To 1.3.0

- **Update every device.** A device still on 1.2.x keeps syncing plain-name folders, but it re-uploads files that were deleted or renamed on other devices.
- A password saved by **Remember password** in earlier versions is replaced by a device key on first start and removed from `data.json`.
- Existing Drive folders keep working with plain names. The first sync marks the folder with the key it belongs to.
- Deletions and renames are now synced through the trash; turn off **Sync deletions** to keep the old behavior.
- The key backup on Drive stays off for existing installations; turn on **Keep a key backup on Google Drive** if you want it.

### From a manually installed 1.0.x

Version 1.1.0 and later use the plugin ID `encrypted-gdrive-sync`, and version 1.1.1 adopts the name **Encrypted Google Drive Sync**. The encrypted file format is unchanged.

1. Disable the old plugin and close Obsidian.
2. Install the new release in `encrypted-gdrive-sync` as described above.
3. Copy the existing `data.json` from the old `e2e-gdrive-sync` folder to the new plugin folder. It contains your wrapped encryption key, Google authorization, and sync state.
4. Reopen Obsidian, enable only the new installation, and unlock it with your existing password.
5. Delete the old `e2e-gdrive-sync` folder and any copies of its `data.json`: versions 1.0.0 and 1.0.1 stored your password in that file in plain text.

## Building from source

```bash
npm ci
npm run lint
npm test
npm run build      # production build
npm run dev        # watch mode
```

Tagged releases are built and tested in GitHub Actions. The workflow verifies the committed bundle and publishes signed artifact attestations for `main.js`, `manifest.json`, and `styles.css`.

## License

[MIT](LICENSE)
