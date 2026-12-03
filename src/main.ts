import { Notice, Plugin, normalizePath } from 'obsidian';
import { CryptoService } from './crypto';
import { DriveAccount, GoogleDriveClient } from './gdrive';
import { E2EGDriveSyncSettingTab } from './settings';
import { errorMessage, KeyMismatchError, SyncAbortedError, SyncEngine, SyncStats } from './sync';
import {
  DEFAULT_SETTINGS, DeviceWrap, FileSyncRecord, KeyFileData, MAX_SYNC_INTERVAL, MIN_SYNC_INTERVAL, NAME_SUFFIX, PluginSettings,
  SETTINGS_VERSION,
} from './types';

type SecretKind = 'refresh' | 'device';

const DEVICE_ID_KEY = 'encrypted-gdrive-sync-device-id';
const DEVICE_WRAP_KEY = 'encrypted-gdrive-sync-device-wrap';

export default class E2EGDriveSyncPlugin extends Plugin {
  settings: PluginSettings = structuredClone(DEFAULT_SETTINGS);
  cryptoService: CryptoService = new CryptoService();
  driveClient!: GoogleDriveClient;
  syncEngine!: SyncEngine;
  /** The last sync stopped because the Drive folder belongs to a different key. */
  keyMismatch = false;
  /** data.json exists but could not be read: nothing is saved, so the key in it cannot be overwritten. */
  settingsBroken = false;

  private settingTab: E2EGDriveSyncSettingTab | null = null;
  private statusBarEl: HTMLElement | null = null;
  private progressNotice: Notice | null = null;
  private autoSyncIntervalId: number | null = null;
  private lastAutoError = '';
  private unloaded = false;
  private externalChangePending = false;
  private deviceId = '';
  private stateFile = '';

  async onload() {
    await this.loadSettings();

    this.driveClient = new GoogleDriveClient(this.settings, {
      getRefreshToken: () => this.getSecret('refresh') || this.settings.googleRefreshToken,
      setRefreshToken: (token) => {
        // Without secret storage the token falls back to data.json, as in 1.2.x.
        const fallback = this.setSecret('refresh', token) ? '' : token;
        if (this.settings.googleRefreshToken !== fallback) {
          this.settings.googleRefreshToken = fallback;
          void this.saveSettings();
        }
      },
    });

    this.syncEngine = new SyncEngine(this.app.vault, this.cryptoService, this.driveClient, this.settings, {
      saveSettings: () => this.saveSettings(),
      // Follows Obsidian's "Deleted files" option. The copy the other device trashed on Drive stays
      // recoverable in the Drive trash for 30 days either way.
      trashLocal: (file) => this.app.fileManager.trashFile(file),
      progress: (message) => this.progressNotice?.setMessage(`Drive sync: ${message}`),
    });

    this.addRibbonIcon('refresh-cw', 'Sync vault with Google Drive', () => { void this.runSync(); });

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('mod-clickable');
    this.registerDomEvent(this.statusBarEl, 'click', () => { void this.runSync(); });
    this.updateStatusBar();

    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => { void this.runSync(); } });
    this.addCommand({
      id: 'sync-apply-deletions',
      name: 'Sync now and apply deletions',
      callback: () => { void this.runSync({ allowMassDeletion: true }); },
    });
    this.addCommand({
      id: 'stop-sync',
      name: 'Stop sync',
      checkCallback: (checking) => {
        if (!this.syncEngine.isSyncing()) return false;
        if (!checking) this.syncEngine.abort();
        return true;
      },
    });
    this.addCommand({
      id: 'lock',
      name: 'Lock encryption',
      callback: () => {
        this.syncEngine.abort();
        this.cryptoService.lock();
        this.updateStatusBar();
        this.refreshSettings();
        new Notice('Master key locked');
      },
    });

    this.settingTab = new E2EGDriveSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.app.workspace.onLayoutReady(() => { void this.autoUnlock(); });
    this.setupAutoSync();
  }

  onunload() {
    this.unloaded = true;
    this.syncEngine?.abort();
    this.driveClient?.cancelAuthorization();
    this.clearAutoSync();
    this.cryptoService.lock();
    this.progressNotice?.hide();
  }

  // ─── Settings ─────────────────────────────────────────────

  async loadSettings() {
    let loaded: unknown = null;
    try {
      loaded = await this.loadData();
    } catch (e) {
      console.error('Encrypted Google Drive Sync: could not read settings', e);
    }
    const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    if (loaded == null && await this.app.vault.adapter.exists(normalizePath(`${dir}/data.json`))) {
      // An unreadable file must not be mistaken for a fresh install: that would replace the key in it.
      this.settingsBroken = true;
      new Notice('Encrypted Google Drive Sync could not read its settings file (data.json). ' +
        'Nothing will be saved until it is fixed or restored from a backup.', 0);
      return;
    }

    const raw = (loaded && typeof loaded === 'object' ? loaded : {}) as Record<string, unknown>;
    this.settings = sanitizeSettings(raw);
    this.deviceId = this.loadDeviceId();
    this.stateFile = normalizePath(`${dir}/sync-state-${this.deviceId}.json`);

    let changed = false;
    const state = await this.readState();
    if (state) {
      this.settings.syncState = state.syncState;
      this.settings.syncRootId = state.syncRootId;
    } else if (typeof raw.settingsVersion !== 'number' && raw.syncState && typeof raw.syncState === 'object') {
      // Upgrade from 1.2.x: its history lived in data.json and belongs to the folder configured then.
      // It may have been shared with or copied from another device, so it cannot justify deletions yet.
      this.settings.syncRootId = this.settings.driveFolderId;
      for (const record of Object.values(this.settings.syncState)) record.legacy = true;
      changed = true;
    } else {
      // No history of this device for this vault (new device, copied vault, or data.json shared with
      // another device): start empty, so the first sync only compares files and deletes nothing.
      this.settings.syncState = {};
      this.settings.syncRootId = '';
    }
    if (typeof raw.settingsVersion !== 'number' || raw.settingsVersion < SETTINGS_VERSION) {
      this.settings.settingsVersion = SETTINGS_VERSION;
      changed = true;
    }
    if (this.settings.googleRefreshToken && this.setSecret('refresh', this.settings.googleRefreshToken)) {
      this.settings.googleRefreshToken = '';
      changed = true;
    }
    if (typeof raw.keyBackupOnDrive !== 'boolean' && this.settings.keyData) {
      // Users upgrading with an existing key opt in themselves: the backup is only as strong as the password.
      this.settings.keyBackupOnDrive = false;
      changed = true;
    }
    if (changed) await this.saveSettings();
  }

  /**
   * data.json changed on disk, for example through Obsidian Sync from another device. Take over the shared
   * settings, keep this device's own history, and do it after a running sync so its saves do not undo it.
   */
  async onExternalSettingsChange() {
    if (this.settingsBroken || this.unloaded) return;
    if (this.syncEngine?.isSyncing()) {
      this.externalChangePending = true;
      return;
    }
    let loaded: unknown;
    try {
      loaded = await this.loadData();
    } catch {
      return;
    }
    if (!loaded || typeof loaded !== 'object') return;
    const fresh = sanitizeSettings(loaded as Record<string, unknown>);
    fresh.syncState = this.settings.syncState;
    fresh.syncRootId = this.settings.syncRootId;
    if (fresh.googleRefreshToken && this.setSecret('refresh', fresh.googleRefreshToken)) fresh.googleRefreshToken = '';
    // Keep the same object: the engine and the Drive client hold references to it.
    Object.assign(this.settings, fresh);
    this.setupAutoSync();
    this.updateStatusBar();
    this.refreshSettings();
  }

  /**
   * A random ID for this vault on this device, kept in the vault's localStorage (outside data.json).
   * It names this device's sync history file and its secrets, so devices sharing data.json, or a copied
   * vault, never use another device's history or tokens.
   */
  private loadDeviceId(): string {
    const stored: unknown = this.app.loadLocalStorage(DEVICE_ID_KEY);
    if (typeof stored === 'string' && /^[0-9a-f]{16}$/.test(stored)) return stored;
    const id = randomId();
    this.app.saveLocalStorage(DEVICE_ID_KEY, id);
    if (this.app.loadLocalStorage(DEVICE_ID_KEY) !== id) {
      console.warn('Encrypted Google Drive Sync: could not save the device ID; sync history will not persist');
    }
    return id;
  }

  private async readState(): Promise<{ syncRootId: string; syncState: PluginSettings['syncState'] } | null> {
    try {
      if (!await this.app.vault.adapter.exists(this.stateFile)) return null;
      const parsed = JSON.parse(await this.app.vault.adapter.read(this.stateFile)) as Record<string, unknown>;
      const clean = sanitizeSettings({ syncRootId: parsed.syncRootId, syncState: parsed.syncState });
      return { syncRootId: clean.syncRootId, syncState: clean.syncState };
    } catch (e) {
      // A damaged history is dropped: an empty one only makes the next sync compare files.
      console.error('Encrypted Google Drive Sync: could not read the sync history', e);
      return null;
    }
  }

  async saveSettings() {
    if (this.unloaded || this.settingsBroken) return;
    const { syncState, syncRootId, ...shared } = this.settings;
    // The device history first: losing data.json's write is harmless, losing the history only costs a compare.
    try {
      await this.app.vault.adapter.write(this.stateFile, JSON.stringify({ version: 1, syncRootId, syncState }));
    } catch (e) {
      console.error('Encrypted Google Drive Sync: could not save the sync history', e);
    }
    // Shared settings changed elsewhere and not read yet: writing ours now would undo that change.
    if (!this.externalChangePending) await this.saveData(shared);
    this.syncEngine?.updateSettings(this.settings);
    this.driveClient?.updateSettings(this.settings);
    if (!this.syncEngine?.isSyncing()) this.updateStatusBar();
  }

  private secretName(kind: SecretKind): string {
    return `egds-${this.deviceId}-${kind}`;
  }

  private getSecret(kind: SecretKind): string {
    try {
      return this.app.secretStorage.getSecret(this.secretName(kind)) ?? '';
    } catch {
      return '';
    }
  }

  /** Returns false if Obsidian's secret storage is unavailable. */
  private setSecret(kind: SecretKind, value: string): boolean {
    try {
      this.app.secretStorage.setSecret(this.secretName(kind), value);
      return true;
    } catch (e) {
      console.error('Encrypted Google Drive Sync: secret storage unavailable', e);
      return false;
    }
  }

  // ─── Key management ───────────────────────────────────────

  private async autoUnlock() {
    if (this.settingsBroken || !this.settings.keyData || this.cryptoService.isUnlocked()) return;
    const legacyPassword = this.settings.encryptionPassword;
    try {
      const wrap = this.getDeviceWrap();
      if (wrap) {
        const deviceKey = this.getSecret('device');
        if (deviceKey) await this.cryptoService.unlockWithDevice(deviceKey, wrap);
      } else if (legacyPassword) {
        // 1.0.x–1.2.x stored the password itself. Replace it with a device key kept outside the vault.
        await this.cryptoService.unlock(legacyPassword, this.settings.keyData);
        try {
          await this.rememberOnDevice();
        } catch (e) {
          new Notice(`Encrypted Google Drive Sync: unlocked, but the key could not be remembered on this device (${errorMessage(e)}).`);
        }
      }
    } catch (e) {
      new Notice(`Encrypted Google Drive Sync: automatic unlock failed (${errorMessage(e)}). Unlock in settings.`);
    } finally {
      if (legacyPassword) {
        this.settings.encryptionPassword = '';
        await this.saveSettings();
      }
      this.updateStatusBar();
      this.refreshSettings();
    }
  }

  /** Settings that change what a sync does must not change while one runs. */
  private assertIdle() {
    if (this.syncEngine.isSyncing()) throw new Error('Wait for the current sync to finish');
  }

  async createKey(password: string) {
    this.assertIdle();
    this.settings.keyData = await this.cryptoService.initializeKeyFile(password);
    this.settings.keyBackupPending = true;
    this.clearDeviceWrap();
    this.keyMismatch = false;
    await this.saveSettings();
  }

  async unlock(password: string) {
    if (!this.settings.keyData) throw new Error('Create an encryption key first');
    await this.cryptoService.unlock(password, this.settings.keyData);
    this.updateStatusBar();
  }

  async changePassword(oldPassword: string, newPassword: string) {
    if (!this.settings.keyData) throw new Error('Create an encryption key first');
    this.assertIdle();
    // The master key stays the same, so files and any device key remain valid.
    this.settings.keyData = await this.cryptoService.changePassword(oldPassword, newPassword, this.settings.keyData);
    this.settings.keyBackupPending = true;
    await this.saveSettings();
  }

  async restoreKeyFromDrive(password: string) {
    if (!this.driveClient.isConfigured()) throw new Error('Connect Google Drive first');
    this.assertIdle();
    const keyData: KeyFileData = await this.syncEngine.downloadKeyBackup();
    await this.cryptoService.unlock(password, keyData);
    this.assertIdle();
    this.settings.keyData = keyData;
    this.settings.keyBackupPending = false;
    this.clearDeviceWrap();
    this.keyMismatch = false;
    await this.saveSettings();
  }

  async rememberOnDevice() {
    const { deviceKey, wrap } = await this.cryptoService.createDeviceWrap();
    if (!this.setSecret('device', deviceKey)) throw new Error('Obsidian secret storage is unavailable on this device');
    this.app.saveLocalStorage(DEVICE_WRAP_KEY, wrap);
  }

  async forgetOnDevice() {
    this.clearDeviceWrap();
    await this.saveSettings();
  }

  private clearDeviceWrap() {
    if (this.getDeviceWrap()) this.setSecret('device', '');
    this.app.saveLocalStorage(DEVICE_WRAP_KEY, null);
  }

  getDeviceWrap(): DeviceWrap | null {
    const wrap = this.app.loadLocalStorage(DEVICE_WRAP_KEY) as { iv?: unknown; data?: unknown } | null;
    return wrap && typeof wrap.iv === 'string' && typeof wrap.data === 'string' ? { iv: wrap.iv, data: wrap.data } : null;
  }

  // ─── Google Drive ─────────────────────────────────────────

  async connectDrive() {
    const account: DriveAccount = await this.driveClient.authorize();
    this.assertIdle();
    if (this.settings.googleAccountId && this.settings.googleAccountId !== account.id) {
      // Folder IDs from another account mean nothing here; the folder is looked up again by name.
      this.settings.driveFolderId = '';
    }
    this.settings.googleAccountId = account.id;
    this.settings.googleAccountEmail = account.email;
    await this.saveSettings();
  }

  async disconnectDrive() {
    this.driveClient.disconnect();
    this.settings.googleAccountEmail = '';
    await this.saveSettings();
  }

  async setEncryptNames(enabled: boolean) {
    this.assertIdle();
    const name = this.settings.driveFolderName;
    this.settings.encryptNames = enabled;
    if (enabled && !name.endsWith(NAME_SUFFIX)) this.settings.driveFolderName = `${name}${NAME_SUFFIX}`;
    if (!enabled && name.endsWith(NAME_SUFFIX)) this.settings.driveFolderName = name.slice(0, -NAME_SUFFIX.length);
    this.settings.driveFolderId = '';
    await this.saveSettings();
  }

  // ─── Sync ─────────────────────────────────────────────────

  async runSync(options: { auto?: boolean; allowMassDeletion?: boolean } = {}) {
    const auto = options.auto === true;
    const refuse = (message: string) => { if (!auto) new Notice(message); };
    if (this.settingsBroken) return refuse('Settings could not be read; sync is disabled');
    if (!this.cryptoService.isUnlocked()) return refuse('Unlock the master key in settings first');
    if (!this.driveClient.isConfigured()) return refuse('Connect Google Drive in settings first');
    if (this.syncEngine.isSyncing()) return refuse('Sync is already running');
    if (this.settingTab?.isBusy()) return refuse('Finish the action in settings first');

    this.progressNotice = auto ? null : new Notice('Drive sync: starting…', 0);
    this.updateStatusBar('syncing…');
    this.refreshSettings();
    try {
      const stats = await this.syncEngine.performSync({ allowMassDeletion: options.allowMassDeletion });
      this.keyMismatch = false;
      this.lastAutoError = '';
      this.report(stats, auto);
    } catch (e: unknown) {
      if (e instanceof SyncAbortedError) {
        this.updateStatusBar('stopped');
        return;
      }
      if (e instanceof KeyMismatchError) this.keyMismatch = true;
      const message = errorMessage(e);
      console.error('Encrypted Google Drive Sync:', e);
      if (!auto || message !== this.lastAutoError) new Notice(`Sync error: ${message}`, 15000);
      if (auto) this.lastAutoError = message;
      this.updateStatusBar('error');
    } finally {
      this.progressNotice?.hide();
      this.progressNotice = null;
      this.refreshSettings();
      if (this.externalChangePending) {
        this.externalChangePending = false;
        await this.onExternalSettingsChange();
      }
    }
  }

  private report(stats: SyncStats, auto: boolean) {
    const parts: string[] = [];
    if (stats.uploaded) parts.push(`uploaded ${stats.uploaded}`);
    if (stats.downloaded) parts.push(`downloaded ${stats.downloaded}`);
    const deleted = stats.deletedLocal + stats.deletedRemote;
    if (deleted) parts.push(`moved to trash ${deleted}`);
    if (stats.conflicts) parts.push(`conflict copies ${stats.conflicts}`);

    if (stats.skipped.length) console.warn('Encrypted Google Drive Sync:\n' + stats.skipped.join('\n'));
    if (stats.failed.length) {
      console.error('Encrypted Google Drive Sync failures:\n' + stats.failed.join('\n'));
      const shown = stats.failed.slice(0, 3).join('\n');
      const more = stats.failed.length > 3 ? `\n…and ${stats.failed.length - 3} more (see the developer console)` : '';
      new Notice(`Sync finished with ${stats.failed.length} error(s)${parts.length ? ` (${parts.join(', ')})` : ''}:\n${shown}${more}`, 15000);
      this.updateStatusBar('errors');
      return;
    }

    this.updateStatusBar();
    const notes = stats.skipped.length
      ? `\n${stats.skipped.slice(0, 3).join('\n')}${stats.skipped.length > 3 ? '\n…' : ''}`
      : '';
    if (parts.length) new Notice(`Sync done: ${parts.join(', ')}${notes}`, notes ? 10000 : undefined);
    else if (!auto) new Notice(`Sync: everything is up to date${notes}`);
    else if (notes) new Notice(`Sync: ${notes.trim()}`, 10000);
  }

  setupAutoSync() {
    this.clearAutoSync();
    if (!this.settings.autoSync) return;
    const minutes = clampInterval(this.settings.syncIntervalMinutes);
    this.autoSyncIntervalId = window.setInterval(() => { void this.runSync({ auto: true }); }, minutes * 60 * 1000);
    this.registerInterval(this.autoSyncIntervalId);
  }

  private clearAutoSync() {
    if (this.autoSyncIntervalId !== null) {
      window.clearInterval(this.autoSyncIntervalId);
      this.autoSyncIntervalId = null;
    }
  }

  private refreshSettings() {
    this.settingTab?.refreshDomState();
  }

  updateStatusBar(text?: string) {
    if (!this.statusBarEl) return;
    if (text) {
      this.statusBarEl.setText(`Google Drive: ${text}`);
      return;
    }
    let state = 'ready';
    if (this.settingsBroken) state = 'settings unreadable';
    else if (!this.settings.keyData) state = 'no key';
    else if (!this.cryptoService.isUnlocked()) state = 'locked';
    else if (!this.driveClient?.isConfigured()) state = 'not connected';
    this.statusBarEl.setText(`Google Drive: ${state}`);
  }
}

// ─── Settings validation ───────────────────────────────────

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
}

function clampInterval(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SETTINGS.syncIntervalMinutes;
  return Math.min(MAX_SYNC_INTERVAL, Math.max(MIN_SYNC_INTERVAL, Math.round(value)));
}

export function sanitizeSettings(raw: Record<string, unknown>): PluginSettings {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const str = (key: keyof PluginSettings) => {
    if (typeof raw[key] === 'string') (settings as unknown as Record<string, unknown>)[key] = raw[key];
  };
  const bool = (key: keyof PluginSettings) => {
    if (typeof raw[key] === 'boolean') (settings as unknown as Record<string, unknown>)[key] = raw[key];
  };
  for (const key of ['encryptionPassword', 'googleClientId', 'googleClientSecret', 'googleRefreshToken',
    'googleAccountId', 'googleAccountEmail', 'driveFolderId', 'syncRootId'] as const) str(key);
  for (const key of ['encryptNames', 'keyBackupOnDrive', 'keyBackupPending', 'keyBackupTrashPending', 'syncDeletions',
    'autoSync'] as const) bool(key);

  if (typeof raw.settingsVersion === 'number') settings.settingsVersion = raw.settingsVersion;
  if (typeof raw.driveFolderName === 'string' && raw.driveFolderName.trim()) {
    settings.driveFolderName = raw.driveFolderName.trim();
  }
  if (typeof raw.syncIntervalMinutes === 'number') settings.syncIntervalMinutes = clampInterval(raw.syncIntervalMinutes);
  if (raw.keyData && typeof raw.keyData === 'object') settings.keyData = raw.keyData as KeyFileData;
  if (Array.isArray(raw.excludePatterns)) {
    settings.excludePatterns = raw.excludePatterns.filter((p): p is string => typeof p === 'string');
  }
  if (raw.syncState && typeof raw.syncState === 'object') {
    for (const [path, value] of Object.entries(raw.syncState as Record<string, unknown>)) {
      const record = value as Partial<FileSyncRecord> | null;
      if (record && typeof record.driveFileId === 'string' && typeof record.contentHash === 'string' &&
          typeof record.remoteChecksum === 'string') {
        settings.syncState[path] = {
          driveFileId: record.driveFileId,
          contentHash: record.contentHash,
          remoteChecksum: record.remoteChecksum,
          localMtime: typeof record.localMtime === 'number' ? record.localMtime : undefined,
          lastSynced: typeof record.lastSynced === 'number' ? record.lastSynced : undefined,
          legacy: record.legacy === true ? true : undefined,
        };
      }
    }
  }
  return settings;
}
