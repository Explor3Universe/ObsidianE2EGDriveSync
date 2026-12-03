import { TFile, Vault } from 'obsidian';
import { CryptoService, validateKeyData } from './crypto';
import { FOLDER_MIME, GoogleDriveClient } from './gdrive';
import { DriveFile, FileSyncRecord, KeyFileData, NAME_SUFFIX, PluginSettings } from './types';

/** Password-protected copy of the key file in the root of the Drive folder. */
export const KEY_BACKUP_NAME = 'egds-key.json';
const KEY_BACKUP_FORMAT = 'encrypted-gdrive-sync-key';
const FORMAT_PLAIN_NAMES = '1';
const FORMAT_ENCRYPTED_NAMES = '2';

/** A sync that would trash at least this many files, and more than this share of tracked files, needs confirmation. */
const MASS_DELETE_MIN = 10;
const MASS_DELETE_RATIO = 0.2;
const CHECKPOINT_MS = 2000;
const CHECKPOINT_FILES = 50;

export interface SyncOptions {
  allowMassDeletion?: boolean;
}

export interface SyncStats {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  skipped: string[];
  failed: string[];
}

export interface SyncHost {
  saveSettings(): Promise<void>;
  /** Moves a local file to the trash the user configured in Obsidian. */
  trashLocal(file: TFile): Promise<void>;
  progress(message: string): void;
}

export class SyncAbortedError extends Error {
  constructor() {
    super('Sync was stopped');
    this.name = 'SyncAbortedError';
  }
}

export class MassDeletionError extends Error {
  constructor(readonly paths: string[]) {
    super(`This sync would move ${paths.length} files to the trash, so nothing was changed: ` +
      `${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ', …' : ''}. ` +
      'If you deleted or moved them on purpose, run the command "Sync now and apply deletions".');
    this.name = 'MassDeletionError';
  }
}

export class KeyMismatchError extends Error {
  constructor() {
    super('This Google Drive folder was encrypted with a different key. Nothing was uploaded. ' +
      'Use "Restore key from Google Drive" in settings, or choose another folder name.');
    this.name = 'KeyMismatchError';
  }
}

type Action =
  | { type: 'upload'; path: string; file: TFile; remote?: DriveFile }
  | { type: 'download'; path: string; remote: DriveFile }
  | { type: 'reconcile'; path: string; file: TFile; remote: DriveFile }
  | { type: 'delete-remote'; path: string; remote: DriveFile }
  | { type: 'delete-local'; path: string; file: TFile }
  | { type: 'duplicate'; path: string; remote: DriveFile; primary: DriveFile; known: string[] }
  | { type: 'forget'; path: string };

const ACTION_ORDER: Record<Action['type'], number> = {
  // Deletions first, so a case-only rename never collides with the old name on case-insensitive disks.
  'delete-local': 0, 'delete-remote': 0, forget: 0,
  reconcile: 1, upload: 1, download: 1,
  // Extra Drive copies last, when the primary copy is already on disk to compare against.
  duplicate: 2,
};

interface RemoteTree {
  files: Map<string, DriveFile>;
  /** Further Drive copies of a path, next to the copy every device keeps (the oldest). */
  extras: Array<{ path: string; file: DriveFile; primary: DriveFile }>;
  /** Plaintext folder path → Drive folder ID. The root is ''. */
  folders: Map<string, string>;
  undecodable: number;
  keyBackup?: DriveFile;
}

export class SyncEngine {
  private vault: Vault;
  private crypto: CryptoService;
  private drive: GoogleDriveClient;
  private settings: PluginSettings;
  private host: SyncHost;
  private syncing = false;
  private aborted = false;
  private folders = new Map<string, string>();
  private localLower = new Map<string, string>();
  private stats: SyncStats = emptyStats();
  private lastSave = 0;
  private unsaved = 0;
  /** Name mode for the running sync; a settings change mid-sync must not mix modes. */
  private names = false;
  private trashedThisRun = new Set<string>();

  constructor(vault: Vault, crypto: CryptoService, drive: GoogleDriveClient, settings: PluginSettings, host: SyncHost) {
    this.vault = vault;
    this.crypto = crypto;
    this.drive = drive;
    this.settings = settings;
    this.host = host;
  }

  isSyncing(): boolean {
    return this.syncing;
  }

  /** Stops a running sync at the next file boundary. */
  abort(): void {
    if (this.syncing) this.aborted = true;
  }

  updateSettings(settings: PluginSettings): void {
    this.settings = settings;
  }

  async performSync(options: SyncOptions = {}): Promise<SyncStats> {
    if (this.syncing) throw new Error('Sync already in progress');
    if (!this.crypto.isUnlocked()) throw new Error('Master key is locked');
    if (!this.drive.isConfigured()) throw new Error('Google Drive not configured');

    this.syncing = true;
    this.aborted = false;
    this.stats = emptyStats();
    this.names = this.settings.encryptNames;
    this.trashedThisRun = new Set();
    this.lastSave = Date.now();
    this.unsaved = 0;

    try {
      this.host.progress('Checking the Google Drive folder…');
      const root = await this.prepareRoot();
      this.checkAborted();

      this.host.progress('Scanning files…');
      const local = this.getLocalFiles();
      const tree = await this.buildRemoteTree(root.id);
      this.folders = tree.folders;
      this.checkAborted();

      await this.verifyRoot(root, tree);
      await this.syncKeyBackup(root.id, tree.keyBackup);
      if (tree.undecodable > 0) {
        this.stats.skipped.push(`${tree.undecodable} Drive item(s) could not be decrypted and were ignored`);
      }

      const actions = await this.computeActions(local, tree);
      this.enforceDeletionLimit(actions, options);
      actions.sort((a, b) => ACTION_ORDER[a.type] - ACTION_ORDER[b.type]);

      let done = 0;
      for (const action of actions) {
        this.checkAborted();
        done++;
        if (action.type !== 'forget') this.host.progress(`Syncing ${done}/${actions.length}: ${action.path}`);
        try {
          await this.run(action);
        } catch (e: unknown) {
          if (e instanceof SyncAbortedError || this.aborted) throw new SyncAbortedError();
          console.error(`Encrypted Google Drive Sync: ${action.path}`, e);
          this.stats.failed.push(`${action.path}: ${errorMessage(e)}`);
        }
        await this.checkpoint();
      }
      return this.stats;
    } finally {
      this.syncing = false;
      if (!this.aborted) await this.host.saveSettings();
      this.aborted = false;
    }
  }

  /** Downloads and validates the key backup stored in the Drive folder, without creating anything. */
  async downloadKeyBackup(): Promise<KeyFileData> {
    const name = this.settings.driveFolderName;
    const base = name.endsWith(NAME_SUFFIX) ? name.slice(0, -NAME_SUFFIX.length) : name;
    const folders: DriveFile[] = [];
    for (const candidate of new Set([name, base, `${base}${NAME_SUFFIX}`])) {
      folders.push(...await this.drive.findChildren('root', candidate, true));
    }
    if (folders.length === 0) throw new Error(`No folder named "${name}" on Google Drive`);
    for (const folder of folders) {
      const backups = await this.drive.findChildren(folder.id, KEY_BACKUP_NAME, false);
      if (backups.length === 0) continue;
      const text = new TextDecoder().decode(await this.drive.downloadFile(backups[0].id));
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('The key backup on Google Drive is damaged');
      }
      const backup = parsed as { format?: unknown; keyData?: unknown };
      if (backup.format !== KEY_BACKUP_FORMAT) throw new Error('The key backup on Google Drive is damaged');
      validateKeyData(backup.keyData);
      return backup.keyData;
    }
    throw new Error(`No key backup in the Google Drive folder "${this.settings.driveFolderName}"`);
  }

  // --- Root folder ---

  private async prepareRoot(): Promise<DriveFile> {
    let root: DriveFile | null = null;
    if (this.settings.driveFolderId) {
      root = await this.drive.getFile(this.settings.driveFolderId);
      if (root?.trashed) {
        throw new Error(`The Google Drive folder "${root.name}" is in the Drive trash. ` +
          'Restore it there, or choose another folder name.');
      }
    }
    if (!root) {
      const id = await this.drive.findOrCreateFolder(this.settings.driveFolderName);
      root = await this.drive.getFile(id);
      if (!root) throw new Error('The Google Drive folder could not be opened');
      this.settings.driveFolderId = id;
    }
    if (this.settings.syncRootId !== root.id) {
      // Records describe one specific folder. Any other folder starts fresh; nothing is deleted.
      this.settings.syncState = {};
      this.settings.syncRootId = root.id;
    }

    const props = root.appProperties ?? {};
    const format = this.names ? FORMAT_ENCRYPTED_NAMES : FORMAT_PLAIN_NAMES;
    if (props.egdsFormat && props.egdsFormat !== format) {
      throw new Error(props.egdsFormat === FORMAT_ENCRYPTED_NAMES
        ? 'This Google Drive folder uses encrypted file names. Turn on "Encrypt file and folder names" or choose another folder.'
        : 'This Google Drive folder uses plain file names. Encrypted names need a new, empty folder.');
    }
    if (props.egdsKeyId && props.egdsKeyId !== this.crypto.getKeyId()) throw new KeyMismatchError();
    return root;
  }

  /** Marks an unmarked folder with its format and key, after proving the key can read what is there. */
  private async verifyRoot(root: DriveFile, tree: RemoteTree): Promise<void> {
    const props = root.appProperties ?? {};
    if (props.egdsFormat && props.egdsKeyId) return;

    if (this.names && tree.undecodable > 0) {
      throw new Error('This Google Drive folder already holds files synced with plain names. ' +
        'Choose a new, empty folder for encrypted names.');
    }
    const sample = [...tree.files.entries()]
      .sort(([, a], [, b]) => Number(a.size ?? 0) - Number(b.size ?? 0))[0];
    if (sample) {
      const [path, file] = sample;
      const data = await this.drive.downloadFile(file.id);
      try {
        await this.decryptContent(data, path);
      } catch {
        throw new KeyMismatchError();
      }
    }
    await this.drive.setAppProperties(root.id, {
      egdsFormat: this.names ? FORMAT_ENCRYPTED_NAMES : FORMAT_PLAIN_NAMES,
      egdsKeyId: this.crypto.getKeyId(),
    });
  }

  /**
   * Acts on the key backup only after a change made on this device: a new key, a new password, or the
   * setting switched on (create or replace) or off (trash). Devices that did not change anything leave
   * the backup alone, so they cannot fight over it or put back a copy that opens with an old password.
   */
  private async syncKeyBackup(rootId: string, existing?: DriveFile): Promise<void> {
    const enabled = this.settings.keyBackupOnDrive;
    if (!enabled && this.settings.keyBackupTrashPending) {
      if (existing) await this.drive.trashFile(existing.id);
      this.settings.keyBackupTrashPending = false;
      this.unsaved++;
      return;
    }
    if (!this.settings.keyData || !this.settings.keyBackupPending) return;
    if (!enabled && !existing) {
      // Nothing to keep up to date here.
      this.settings.keyBackupPending = false;
      this.unsaved++;
      return;
    }
    // A backup another device turned on must not keep opening with an old password, so a new password
    // replaces it even where this device's own setting is off.
    const content = JSON.stringify({
      format: KEY_BACKUP_FORMAT, version: 1, keyId: this.crypto.getKeyId(), keyData: this.settings.keyData,
    }, null, 2);
    const bytes = new TextEncoder().encode(content).buffer;
    if (existing) await this.drive.updateContent(existing.id, bytes);
    else await this.drive.createFile(KEY_BACKUP_NAME, bytes, rootId);
    this.settings.keyBackupPending = false;
    this.unsaved++;
  }

  // --- Scanning ---

  private getLocalFiles(): Map<string, TFile> {
    const files = new Map<string, TFile>();
    this.localLower = new Map();
    for (const file of this.vault.getFiles()) {
      this.localLower.set(file.path.toLowerCase(), file.path);
      if (!this.shouldExclude(file.path)) files.set(file.path, file);
    }
    return files;
  }

  shouldExclude(path: string): boolean {
    const configDir = this.vault.configDir;
    if (path === configDir || path.startsWith(`${configDir}/`)) return true;
    if (path.split('/').some(segment => segment.startsWith('.'))) return true;

    const isFolder = path.endsWith('/');
    const lower = path.toLowerCase();
    for (const raw of this.settings.excludePatterns) {
      const pattern = raw.trim().replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');
      if (!pattern) continue;
      if (pattern.startsWith('*.')) {
        if (!isFolder && lower.endsWith(pattern.slice(1).toLowerCase())) return true;
      } else if (pattern.endsWith('/')) {
        const folder = pattern.slice(0, -1);
        if (folder.includes('/')) {
          if (path.startsWith(pattern)) return true;
        } else if (path.startsWith(pattern) || path.includes(`/${pattern}`)) {
          // A single folder name matches at any depth, like node_modules/.
          return true;
        }
      } else if (path.includes(pattern)) {
        return true;
      }
    }
    return false;
  }

  private async buildRemoteTree(rootId: string): Promise<RemoteTree> {
    const tree: RemoteTree = {
      files: new Map(), extras: [], folders: new Map([['', rootId]]), undecodable: 0,
    };
    const visited = new Set<string>();
    const byPath = new Map<string, DriveFile[]>();

    const walk = async (folderId: string, basePath: string): Promise<void> => {
      if (visited.has(folderId)) return;
      visited.add(folderId);
      for (const child of await this.drive.listFiles(folderId)) {
        this.checkAborted();
        const isFolder = child.mimeType === FOLDER_MIME;
        if (!basePath && !isFolder && child.name === KEY_BACKUP_NAME) {
          tree.keyBackup ??= child;
          continue;
        }

        let name: string | null;
        if (this.names) {
          name = await this.crypto.decryptName(basePath, child.name);
          if (name === null) {
            tree.undecodable++;
            continue;
          }
        } else if (isFolder) {
          name = child.name;
        } else {
          name = child.name.endsWith('.enc') ? child.name.slice(0, -4) : null;
          if (name === null) continue;
        }
        name = name.normalize('NFC');
        if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || name.startsWith('.')) continue;

        const path = basePath ? `${basePath}/${name}` : name;
        if (isFolder) {
          if (this.shouldExclude(`${path}/`)) continue;
          if (!tree.folders.has(path)) tree.folders.set(path, child.id);
          await walk(child.id, path);
        } else {
          if (this.shouldExclude(path)) continue;
          const copies = byPath.get(path);
          if (copies) copies.push(child);
          else byPath.set(path, [child]);
        }
      }
    };

    await walk(rootId, '');
    for (const [path, copies] of byPath) {
      // Every device must keep the same copy, or two devices could each trash the other's.
      copies.sort(compareAge);
      const [primary, ...extras] = copies;
      tree.files.set(path, primary);
      for (const file of extras) tree.extras.push({ path, file, primary });
    }
    return tree;
  }

  // --- Planning ---

  private async computeActions(local: Map<string, TFile>, tree: RemoteTree): Promise<Action[]> {
    const actions: Action[] = [];
    const records = this.settings.syncState;
    const deletions = this.settings.syncDeletions;
    const paths = new Set<string>([...local.keys(), ...tree.files.keys()]);
    for (const path of Object.keys(records)) {
      if (this.shouldExclude(path)) {
        // Excluded files are left alone; a later un-exclude must not read as a deletion.
        delete records[path];
        this.unsaved++;
      } else {
        paths.add(path);
      }
    }

    for (const path of paths) {
      this.checkAborted();
      const file = local.get(path);
      const remote = tree.files.get(path);
      const record = records[path];
      try {
        if (file && remote) {
          if (!record) {
            actions.push({ type: 'reconcile', path, file, remote });
            continue;
          }
          if (!remote.md5Checksum || !record.remoteChecksum) {
            // Without a checksum the remote state is unknown; compare content instead of guessing.
            actions.push({ type: 'reconcile', path, file, remote });
            continue;
          }
          const localChanged = await this.hashFile(file) !== record.contentHash;
          if (remote.id !== record.driveFileId) {
            actions.push(localChanged ? { type: 'reconcile', path, file, remote } : { type: 'download', path, remote });
            continue;
          }
          const remoteChanged = remote.md5Checksum !== record.remoteChecksum;
          if (localChanged && remoteChanged) actions.push({ type: 'reconcile', path, file, remote });
          else if (localChanged) actions.push({ type: 'upload', path, file, remote });
          else if (remoteChanged) actions.push({ type: 'download', path, remote });
          else if (record.legacy) {
            // Both sides match the record: it describes this device's files after all.
            delete record.legacy;
            this.unsaved++;
          }
        } else if (file) {
          if (record && !record.legacy && deletions && await this.hashFile(file) === record.contentHash) {
            actions.push({ type: 'delete-local', path, file });
          } else {
            actions.push({ type: 'upload', path, file });
          }
        } else if (remote) {
          if (record && !record.legacy && deletions && remote.id === record.driveFileId &&
              !!remote.md5Checksum && remote.md5Checksum === record.remoteChecksum) {
            actions.push({ type: 'delete-remote', path, remote });
          } else {
            actions.push({ type: 'download', path, remote });
          }
        } else if (record) {
          actions.push({ type: 'forget', path });
        }
      } catch (e: unknown) {
        // A file deleted or renamed during the scan is picked up again by the next sync.
        this.stats.failed.push(`${path}: ${errorMessage(e)}`);
      }
    }

    const deletedRemotely = new Set(actions.filter(a => a.type === 'delete-remote').map(a => a.path));
    for (const extra of tree.extras) {
      // When this sync deletes the path on purpose, an extra equal to the deleted version needs no copy.
      const record = records[extra.path];
      const known = deletedRemotely.has(extra.path) && record ? [record.contentHash] : [];
      actions.push({ type: 'duplicate', path: extra.path, remote: extra.file, primary: extra.primary, known });
    }
    return actions;
  }

  private enforceDeletionLimit(actions: Action[], options: SyncOptions): void {
    if (options.allowMassDeletion) return;
    const paths = actions.filter(a => a.type === 'delete-local' || a.type === 'delete-remote').map(a => a.path);
    const tracked = Object.keys(this.settings.syncState).length;
    if (paths.length >= MASS_DELETE_MIN && paths.length > tracked * MASS_DELETE_RATIO) {
      throw new MassDeletionError(paths);
    }
  }

  // --- Execution ---

  private async run(action: Action): Promise<void> {
    switch (action.type) {
      case 'upload': return this.upload(action.path, action.file, action.remote, 0);
      case 'download': return this.download(action.path, action.remote);
      case 'reconcile': return this.reconcile(action.path, action.file, action.remote, 0);
      case 'delete-remote': return this.deleteRemote(action.path, action.remote);
      case 'delete-local': return this.deleteLocal(action.path);
      case 'duplicate': return this.resolveDuplicate(action.path, action.remote, action.primary, action.known);
      case 'forget':
        delete this.settings.syncState[action.path];
        this.unsaved++;
        return;
    }
  }

  private async upload(path: string, file: TFile, remote: DriveFile | undefined, depth: number): Promise<void> {
    const content = await this.vault.readBinary(file);
    const contentHash = await this.crypto.hashContent(content);
    const encrypted = await this.encryptContent(content, path);

    let saved: DriveFile | null = null;
    if (remote) {
      // Re-check right before writing: another device may have uploaded since the listing.
      const fresh = await this.drive.getFile(remote.id);
      if (fresh && !fresh.trashed) {
        if (fresh.md5Checksum !== remote.md5Checksum) return this.reconcile(path, file, fresh, depth + 1);
        saved = await this.drive.updateContent(remote.id, encrypted);
      }
    }
    if (!saved) {
      const { parentId, name } = await this.remoteLocation(path);
      const existing = await this.drive.findChildren(parentId, name, false);
      if (existing.length > 0) return this.reconcile(path, file, existing[0], depth + 1);
      saved = await this.drive.createFile(name, encrypted, parentId);
    }
    if (!saved.md5Checksum) saved = await this.drive.getFile(saved.id) ?? saved;

    this.record(path, saved, contentHash, file);
    this.stats.uploaded++;
  }

  private async download(path: string, remote: DriveFile): Promise<void> {
    const content = await this.decryptContent(await this.drive.downloadFile(remote.id), path);
    const contentHash = await this.crypto.hashContent(content);

    const existing = this.vault.getFileByPath(path);
    if (existing) {
      const current = await this.crypto.hashContent(await this.vault.readBinary(existing));
      if (current !== contentHash) {
        if (current !== this.settings.syncState[path]?.contentHash) {
          throw new Error('Local file changed while syncing; it will be compared again next time');
        }
        await this.vault.modifyBinary(existing, content);
      }
    } else {
      const clash = this.localLower.get(path.toLowerCase());
      if (clash && clash !== path) {
        this.stats.skipped.push(`${path}: differs only in letter case from ${clash}`);
        return;
      }
      await this.ensureLocalFolders(path);
      await this.vault.createBinary(path, content);
      this.localLower.set(path.toLowerCase(), path);
    }

    this.record(path, remote, contentHash, this.vault.getFileByPath(path));
    this.stats.downloaded++;
  }

  /** Both sides have the file and may differ: keep both versions unless the content is identical. */
  private async reconcile(path: string, file: TFile, remote: DriveFile, depth: number): Promise<void> {
    if (depth > 2) throw new Error('The file keeps changing on Google Drive; it will be retried next time');
    const remoteContent = await this.decryptContent(await this.drive.downloadFile(remote.id), path);
    const remoteHash = await this.crypto.hashContent(remoteContent);
    const localHash = await this.crypto.hashContent(await this.vault.readBinary(file));

    if (remoteHash === localHash) {
      this.record(path, remote, localHash, file);
      return;
    }

    const copy = await this.writeConflictCopy(path, remoteContent);
    this.stats.conflicts++;
    this.stats.skipped.push(`${path}: changed on both sides; the Drive version was saved as ${copy}`);
    // Record the Drive version as known, so a failed upload below cannot create a second copy on retry.
    this.record(path, remote, remoteHash, null);
    await this.checkpoint(true);
    await this.upload(path, file, remote, depth);
  }

  private async deleteRemote(path: string, remote: DriveFile): Promise<void> {
    const fresh = await this.drive.getFile(remote.id);
    if (fresh && !fresh.trashed) {
      if (fresh.md5Checksum !== this.settings.syncState[path]?.remoteChecksum) {
        // Edited on another device after this one deleted it: the edit wins.
        return this.download(path, fresh);
      }
      await this.drive.trashFile(remote.id);
      this.trashedThisRun.add(remote.id);
    }
    delete this.settings.syncState[path];
    this.unsaved++;
    this.stats.deletedRemote++;
  }

  private async deleteLocal(path: string): Promise<void> {
    const current = this.vault.getFileByPath(path);
    const tracked = this.settings.syncState[path]?.driveFileId;
    const stillOnDrive = current && tracked ? await this.drive.getFile(tracked) : null;
    if (current && stillOnDrive && !stillOnDrive.trashed) {
      // The Drive copy this device knows still exists, just not at this path (renamed or moved on Drive).
      // Not a deletion: keep the file and upload it again.
      return this.upload(path, current, undefined, 0);
    }
    if (current) {
      const hash = await this.crypto.hashContent(await this.vault.readBinary(current));
      if (hash !== this.settings.syncState[path]?.contentHash) {
        // Edited here after another device deleted it: the edit wins and goes back to Drive.
        return this.upload(path, current, undefined, 0);
      }
      await this.host.trashLocal(current);
      this.localLower.delete(path.toLowerCase());
    }
    delete this.settings.syncState[path];
    this.unsaved++;
    this.stats.deletedLocal++;
  }

  /** An extra Drive copy of a path, usually from two devices creating the same file at once. */
  private async resolveDuplicate(path: string, extra: DriveFile, primary: DriveFile, known: string[]): Promise<void> {
    if (this.settings.syncState[path]?.driveFileId === extra.id) {
      // This device has not switched to the kept copy yet (its download failed): its own version may
      // exist only in this extra, so leave it for the next sync.
      return;
    }
    if (!this.trashedThisRun.has(primary.id)) {
      const survivor = await this.drive.getFile(primary.id);
      if (!survivor || survivor.trashed) {
        // The copy every device keeps is gone; leave this one for the next sync to treat as the file.
        return;
      }
    }
    const content = await this.decryptContent(await this.drive.downloadFile(extra.id), path);
    const hash = await this.crypto.hashContent(content);
    // Only content that still exists after this sync counts as kept: the file on disk now, and the
    // recorded version when the record already points at the copy every device keeps.
    const hashes = new Set(known);
    const local = this.vault.getFileByPath(path);
    if (local) hashes.add(await this.crypto.hashContent(await this.vault.readBinary(local)));
    const record = this.settings.syncState[path];
    if (record && record.driveFileId === primary.id) hashes.add(record.contentHash);
    if (!hashes.has(hash)) {
      const copy = await this.writeConflictCopy(path, content);
      this.stats.conflicts++;
      this.stats.skipped.push(`${path}: an extra copy on Google Drive was saved as ${copy}`);
    }
    await this.drive.trashFile(extra.id);
    this.trashedThisRun.add(extra.id);
  }

  // --- Helpers ---

  private record(path: string, remote: DriveFile, contentHash: string, file: TFile | null): void {
    const entry: FileSyncRecord = {
      driveFileId: remote.id,
      contentHash,
      remoteChecksum: remote.md5Checksum ?? '',
      lastSynced: Date.now(),
    };
    if (file) entry.localMtime = file.stat.mtime;
    this.settings.syncState[path] = entry;
    this.unsaved++;
  }

  private async checkpoint(force = false): Promise<void> {
    if (this.aborted) return;
    if (!force && this.unsaved < CHECKPOINT_FILES && Date.now() - this.lastSave < CHECKPOINT_MS) return;
    if (this.unsaved === 0) return;
    await this.host.saveSettings();
    this.lastSave = Date.now();
    this.unsaved = 0;
  }

  private checkAborted(): void {
    if (this.aborted) throw new SyncAbortedError();
  }

  private async hashFile(file: TFile): Promise<string> {
    return this.crypto.hashContent(await this.vault.readBinary(file));
  }

  private encryptContent(content: ArrayBuffer, path: string): Promise<ArrayBuffer> {
    return this.names ? this.crypto.encrypt(content, path) : this.crypto.encrypt(content);
  }

  private decryptContent(data: ArrayBuffer, path: string): Promise<ArrayBuffer> {
    return this.crypto.decrypt(data, path, this.names);
  }

  /** Finds or creates the remote parent folder and returns the Drive name for a vault path. */
  private async remoteLocation(path: string): Promise<{ parentId: string; name: string }> {
    const parts = path.split('/');
    const fileName = parts.pop()!;
    let parentPath = '';
    let parentId = this.folders.get('')!;
    for (const part of parts) {
      const current = parentPath ? `${parentPath}/${part}` : part;
      let id = this.folders.get(current);
      if (!id) {
        const name = this.names ? await this.crypto.encryptName(parentPath, part) : part;
        id = await this.drive.findOrCreateFolder(name, parentId);
        this.folders.set(current, id);
      }
      parentId = id;
      parentPath = current;
    }
    const name = this.names
      ? await this.crypto.encryptName(parentPath, fileName)
      : `${fileName}.enc`;
    return { parentId, name };
  }

  private async writeConflictCopy(path: string, content: ArrayBuffer): Promise<string> {
    const lastDot = path.lastIndexOf('.');
    const lastSlash = path.lastIndexOf('/');
    const dot = lastDot > lastSlash + 1 ? lastDot : -1;
    const stem = dot >= 0 ? path.slice(0, dot) : path;
    const extension = dot >= 0 ? path.slice(dot) : '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let copy = `${stem} (conflict ${stamp})${extension}`;
    for (let n = 2; this.localLower.has(copy.toLowerCase()); n++) {
      copy = `${stem} (conflict ${stamp} ${n})${extension}`;
    }
    await this.ensureLocalFolders(copy);
    await this.vault.createBinary(copy, content);
    this.localLower.set(copy.toLowerCase(), copy);
    return copy;
  }

  private async ensureLocalFolders(filePath: string): Promise<void> {
    const parts = filePath.split('/');
    parts.pop();
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.vault.getFolderByPath(current)) await this.vault.createFolder(current);
    }
  }
}

/** Oldest first by creation time, then by ID, so every device orders copies the same way. */
function compareAge(a: DriveFile, b: DriveFile): number {
  const at = a.createdTime ?? '';
  const bt = b.createdTime ?? '';
  if (at !== bt) return at < bt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function emptyStats(): SyncStats {
  return { uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, conflicts: 0, skipped: [], failed: [] };
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
