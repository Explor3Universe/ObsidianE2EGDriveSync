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
  /** Random ID that keeps this vault's entries in the app-wide secret storage apart from other vaults. */
  secretId: string;
  /**
   * Also kept in this vault's localStorage on this device. A mismatch means data.json was copied from
   * another vault or device, so its sync history does not describe the files here.
   */
  bindingId: string;
  googleClientId: string;
  googleClientSecret: string;
  /** Legacy location of the refresh token. Migrated to secret storage and cleared on load. */
  googleRefreshToken: string;
  googleAccountId: string;
  googleAccountEmail: string;
  driveFolderId: string;
  driveFolderName: string;
  /** The Drive folder that syncState describes. A different folder starts with an empty state. */
  syncRootId: string;
  encryptNames: boolean;
  keyBackupOnDrive: boolean;
  /** The local key data changed (new key or new password) and the Drive backup must be replaced. */
  keyBackupPending: boolean;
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
  secretId: '',
  bindingId: '',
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
