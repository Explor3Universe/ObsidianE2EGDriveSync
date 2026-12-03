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

/** The master key wrapped with a random per-device key kept in Obsidian's secret storage. */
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
  deviceWrap: DeviceWrap | null;
  /** Random ID that keeps this vault's entries in the app-wide secret storage apart from other vaults. */
  secretId: string;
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
  deviceWrap: null,
  secretId: '',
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
  syncDeletions: true,
  autoSync: false,
  syncIntervalMinutes: 30,
  excludePatterns: [],
  syncState: {},
};

export const MIN_SYNC_INTERVAL = 1;
export const MAX_SYNC_INTERVAL = 10080;
