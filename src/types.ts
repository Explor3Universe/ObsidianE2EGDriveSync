export interface KeyFileData {
  version: number;
  kdf: {
    algorithm: string;
    hash: string;
    iterations: number;
    salt: string;
  };
  masterKey: {
    algorithm: string;
    iv: string;
    data: string;
  };
}

/**
 * The master key wrapped with a random device key kept in Obsidian's secret storage. Stored in this
 * vault's localStorage on this device, not in data.json, so devices that share data.json keep their own.
 */
export interface DeviceWrap {
  iv: string;
  data: string;
}

export interface FileSyncRecord {
  driveFileId: string;
  contentHash: string;
  remoteChecksum: string;
  localMtime?: number;
  lastSynced?: number;
  /**
   * Adopted from 1.2.x, whose history could be shared between devices or copied: it may describe files
   * this device never had. Such a record never leads to a deletion until a sync confirms it.
   */
  legacy?: boolean;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  createdTime?: string;
  md5Checksum?: string;
  size?: string;
  trashed?: boolean;
  appProperties?: Record<string, string>;
}

export interface PluginSettings {
  settingsVersion: number;
  /** Legacy plaintext password from 1.0.x–1.2.x. Migrated to a device key and cleared on load. */
  encryptionPassword: string;
  keyData: KeyFileData | null;
  googleClientId: string;
  googleClientSecret: string;
  /** Legacy location of the refresh token. Migrated to secret storage and cleared on load. */
  googleRefreshToken: string;
  googleAccountId: string;
  googleAccountEmail: string;
  driveFolderId: string;
  driveFolderName: string;
  /**
   * The Drive folder that syncState describes; a different folder starts with an empty state.
   * Both live in this device's own sync-state file, not in data.json.
   */
  syncRootId: string;
  encryptNames: boolean;
  keyBackupOnDrive: boolean;
  /** Create or replace the key backup at the next sync: set by a new key, a new password, or turning the backup on. */
  keyBackupPending: boolean;
  /** Move the key backup to the Drive trash at the next sync: set only by turning the backup off. */
  keyBackupTrashPending: boolean;
  syncDeletions: boolean;
  autoSync: boolean;
  syncIntervalMinutes: number;
  excludePatterns: string[];
  syncState: Record<string, FileSyncRecord>;
}

export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS: PluginSettings = {
  settingsVersion: SETTINGS_VERSION,
  encryptionPassword: '',
  keyData: null,
  googleClientId: '',
  googleClientSecret: '',
  googleRefreshToken: '',
  googleAccountId: '',
  googleAccountEmail: '',
  driveFolderId: '',
  driveFolderName: 'ObsidianEncryptedSync',
  syncRootId: '',
  encryptNames: false,
  keyBackupOnDrive: true,
  keyBackupPending: false,
  keyBackupTrashPending: false,
  syncDeletions: true,
  autoSync: false,
  syncIntervalMinutes: 30,
  excludePatterns: [],
  syncState: {},
};

/** Added to the Drive folder name when file names are encrypted, because that needs a new folder. */
export const NAME_SUFFIX = ' (encrypted names)';

export const MIN_SYNC_INTERVAL = 1;
export const MAX_SYNC_INTERVAL = 10080;
