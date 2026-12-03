import { App, Modal, Notice, PluginSettingTab, Setting } from 'obsidian';
import type { SettingDefinitionAction, SettingDefinitionItem, SettingDefinitionRender } from 'obsidian';
import type E2EGDriveSyncPlugin from './main';
import { MAX_SYNC_INTERVAL, MIN_SYNC_INTERVAL } from './types';

type PasswordField = 'password' | 'confirmation' | 'oldPassword' | 'newPassword' | 'newConfirmation';
type TextKey = 'googleClientId' | 'googleClientSecret' | 'driveFolderName';

const SETUP_URL = 'https://github.com/Explor3Universe/ObsidianE2EGDriveSync#setup';

/** Asks for confirmation before an action with consequences. Resolves true only on confirm. */
export function confirmAction(app: App, title: string, message: string, confirmText: string): Promise<boolean> {
  return new Promise(resolve => {
    let confirmed = false;
    const modal = new Modal(app);
    modal.setTitle(title);
    modal.contentEl.createEl('p', { text: message });
    new Setting(modal.contentEl)
      .addButton(button => button.setButtonText('Cancel').onClick(() => modal.close()))
      .addButton(button => button.setButtonText(confirmText).setDestructive().onClick(() => {
        confirmed = true;
        modal.close();
      }));
    modal.onClose = () => resolve(confirmed);
    modal.open();
  });
}

export class E2EGDriveSyncSettingTab extends PluginSettingTab {
  plugin: E2EGDriveSyncPlugin;
  private busy = false;
  private inputs: Record<PasswordField, string> = {
    password: '', confirmation: '', oldPassword: '', newPassword: '', newConfirmation: '',
  };

  constructor(app: App, plugin: E2EGDriveSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  isBusy(): boolean {
    return this.busy;
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const settings = () => this.plugin.settings;
    const hasKey = () => !!settings().keyData;
    const unlocked = () => this.plugin.cryptoService.isUnlocked();
    const connected = () => this.plugin.driveClient.isConfigured();
    const syncing = () => this.plugin.syncEngine.isSyncing();
    const locked = () => this.busy || syncing();

    const keyStatus = () => {
      if (!hasKey()) return 'No key yet. Create one, or restore the key backup from Google Drive.';
      if (!unlocked()) return 'Locked.';
      return `Unlocked. Key ID ${this.plugin.cryptoService.getKeyId().slice(0, 8)}.`;
    };

    return [
      {
        type: 'group', heading: 'Encryption', items: [
          { name: 'Status', desc: keyStatus() },
          this.passwordInput('Password', 'password', () => !hasKey(), 'At least 8 characters. It cannot be recovered.'),
          this.passwordInput('Confirm password', 'confirmation', () => !hasKey()),
          this.actionSetting('Create encryption key', async () => {
            const { password, confirmation } = this.inputs;
            this.validatePassword(password, confirmation);
            await this.plugin.createKey(password);
            this.clearInputs();
            new Notice('Encryption key created');
          }, () => !hasKey()),
          this.actionSetting('Restore key from Google Drive', async () => {
            if (!this.inputs.password) throw new Error('Enter the password of the existing key');
            await this.plugin.restoreKeyFromDrive(this.inputs.password);
            this.clearInputs();
            new Notice('Key restored from Google Drive');
          }, () => !hasKey() || this.plugin.keyMismatch, () => !connected(),
          'Use the key that already protects the Drive folder. Enter its password above, and connect Google Drive first.'),
          this.passwordInput('Unlock password', 'password', () => hasKey() && !unlocked()),
          this.passwordInput('Password of the key on Drive', 'password',
            () => hasKey() && unlocked() && this.plugin.keyMismatch),
          this.actionSetting('Unlock master key', async () => {
            await this.plugin.unlock(this.inputs.password);
            this.clearInputs();
          }, () => hasKey() && !unlocked()),
          {
            name: 'Remember on this device',
            desc: 'Unlock automatically. The key is wrapped with a device key kept in Obsidian\'s secret storage, ' +
              'not in the vault. Your password is never stored.',
            visible: hasKey,
            control: {
              type: 'toggle', key: 'rememberDevice',
              disabled: () => locked() || (!unlocked() && !this.plugin.getDeviceWrap()),
            },
          },
        ],
      },
      {
        type: 'page', name: 'Change password', visible: () => hasKey() && unlocked(), items: [
          this.passwordInput('Current password', 'oldPassword'),
          this.passwordInput('New password', 'newPassword', undefined, 'At least 8 characters.'),
          this.passwordInput('Confirm new password', 'newConfirmation'),
          this.actionSetting('Save new password', async () => {
            const { oldPassword, newPassword, newConfirmation } = this.inputs;
            this.validatePassword(newPassword, newConfirmation);
            await this.plugin.changePassword(oldPassword, newPassword);
            this.clearInputs();
            new Notice('Password changed. The key backup on Google Drive is updated at the next sync. ' +
              'Other devices keep unlocking with the old password until you restore the key from Google Drive there.', 10000);
          }),
        ],
      },
      {
        type: 'group', heading: 'Google Drive', items: [
          {
            name: 'Setup instructions',
            desc: 'Create a desktop OAuth client in Google Cloud. Use the same client ID and secret on every device.',
            action: () => { window.open(SETUP_URL); },
          },
          this.textInput('Client ID', 'Saved when you leave the field.', 'googleClientId', '…apps.googleusercontent.com'),
          this.textInput('Client secret', 'Saved when you leave the field.', 'googleClientSecret', '', true),
          this.actionSetting('Connect Google Drive', async () => {
            new Notice('Opening the Google authorization page…');
            await this.plugin.connectDrive();
            new Notice('Google Drive connected');
          }, () => !this.plugin.driveClient.isAuthorizing(),
          () => !settings().googleClientId || !settings().googleClientSecret,
          connected()
            ? `Connected${settings().googleAccountEmail ? ` as ${settings().googleAccountEmail}` : ''}. Click to reconnect.`
            : 'Not connected.'),
          {
            name: 'Cancel authorization',
            desc: 'Stop waiting for the browser.',
            visible: () => this.plugin.driveClient.isAuthorizing(),
            action: () => { this.plugin.driveClient.cancelAuthorization(); },
          },
          this.actionSetting('Disconnect Google Drive', async () => {
            await this.plugin.disconnectDrive();
            new Notice('Google Drive disconnected on this device');
          }, connected),
          this.textInput('Drive folder name',
            'Folder for encrypted files in the root of your Drive. Saved when you leave the field.', 'driveFolderName'),
        ],
      },
      {
        type: 'group', heading: 'Sync', items: [
          {
            name: 'Auto-sync', desc: 'Sync at a regular interval. Problems are shown once, not on every run.',
            control: { type: 'toggle', key: 'autoSync' },
          },
          {
            name: 'Sync interval (minutes)',
            control: {
              type: 'number', key: 'syncIntervalMinutes', min: MIN_SYNC_INTERVAL, max: MAX_SYNC_INTERVAL, step: 1,
              defaultValue: 30,
              validate: value => Number.isInteger(value) && value >= MIN_SYNC_INTERVAL && value <= MAX_SYNC_INTERVAL
                ? undefined : `Enter a whole number from ${MIN_SYNC_INTERVAL} to ${MAX_SYNC_INTERVAL}.`,
            },
          },
          {
            name: 'Sync deletions',
            desc: 'Deleting or renaming a file moves the old copy to the trash on the other side (the Drive trash keeps it for 30 days). ' +
              'An edit always wins over a deletion. Large deletions need the "Sync now and apply deletions" command.',
            control: { type: 'toggle', key: 'syncDeletions', disabled: locked },
          },
          this.actionSetting('Encrypt file and folder names', () => this.toggleNameEncryption(), undefined, () => !hasKey(),
            settings().encryptNames
              ? 'On: Google Drive shows only random names. Click to switch back to plain names.'
              : 'Off: Google Drive shows your file and folder names; contents are always encrypted. Click to encrypt names too.'),
          {
            name: 'Keep a key backup on Google Drive',
            desc: 'Stores your key, protected by your password, in the Drive folder, so a new device can restore it with the password alone. ' +
              'Its strength depends on your password. Turning this off moves the backup to the Drive trash at the next sync.',
            control: { type: 'toggle', key: 'keyBackupOnDrive', disabled: locked },
          },
          {
            // Not through runAction: a sync must not wait on the settings tab's own busy state.
            name: 'Sync now',
            action: () => { void this.plugin.runSync(); },
            disabled: () => this.busy || syncing() || !unlocked() || !connected(),
          },
          this.actionSetting('Reset sync state', async () => {
            const ok = await confirmAction(this.app, 'Reset sync state?',
              'The next sync compares every file with Google Drive again. Identical files are kept as they are; ' +
              'files that differ get a conflict copy. Nothing is deleted.', 'Reset');
            if (!ok) return;
            if (this.plugin.syncEngine.isSyncing()) throw new Error('Wait for the current sync to finish');
            this.plugin.settings.syncState = {};
            await this.plugin.saveSettings();
            new Notice('Sync state reset');
          }, undefined, undefined, `Tracked files: ${Object.keys(settings().syncState).length}`),
          {
            name: 'Exclude patterns',
            desc: 'One per line: *.ext (any case), folder/ (at any depth; a/b/ only from the vault root), or text the path contains.',
            control: { type: 'textarea', key: 'excludePatterns', placeholder: '*.tmp\nnode_modules/\nPrivate/', disabled: locked },
          },
        ],
      },
    ];
  }

  getControlValue(key: string): unknown {
    const settings = this.plugin.settings;
    switch (key) {
      case 'rememberDevice': return !!this.plugin.getDeviceWrap();
      case 'excludePatterns': return settings.excludePatterns.join('\n');
      case 'googleClientId': return settings.googleClientId;
      case 'googleClientSecret': return settings.googleClientSecret;
      case 'driveFolderName': return settings.driveFolderName;
      case 'autoSync': return settings.autoSync;
      case 'syncIntervalMinutes': return settings.syncIntervalMinutes;
      case 'syncDeletions': return settings.syncDeletions;
      case 'keyBackupOnDrive': return settings.keyBackupOnDrive;
      default: return undefined;
    }
  }

  /** Called by Obsidian without awaiting: errors are shown here instead of being lost. */
  async setControlValue(key: string, value: unknown): Promise<void> {
    try {
      await this.applyControl(key, value);
    } catch (error: unknown) {
      new Notice(error instanceof Error ? error.message : String(error));
      this.update();
    }
  }

  async applyControl(key: string, value: unknown): Promise<void> {
    const settings = this.plugin.settings;
    if (this.plugin.syncEngine.isSyncing() && key !== 'autoSync' && key !== 'syncIntervalMinutes') {
      throw new Error('Wait for the current sync to finish before changing this setting');
    }
    switch (key) {
      case 'rememberDevice':
        if (typeof value !== 'boolean') throw new Error('Invalid value');
        if (value) {
          if (!this.plugin.cryptoService.isUnlocked()) throw new Error('Unlock the master key first');
          await this.plugin.rememberOnDevice();
        } else {
          await this.plugin.forgetOnDevice();
        }
        this.refreshDomState();
        return;
      case 'excludePatterns':
        if (typeof value !== 'string') throw new Error('Invalid exclude patterns');
        settings.excludePatterns = value.split('\n').map(pattern => pattern.trim()).filter(Boolean);
        break;
      case 'googleClientId':
      case 'googleClientSecret': {
        if (typeof value !== 'string') throw new Error('Invalid client credentials');
        const trimmed = value.trim();
        if (settings[key] === trimmed) return;
        settings[key] = trimmed;
        // Tokens belong to the old client; Drive access must be granted again.
        this.plugin.driveClient.disconnect();
        settings.googleAccountEmail = '';
        break;
      }
      case 'driveFolderName': {
        if (typeof value !== 'string' || !value.trim()) throw new Error('Enter a folder name');
        if (settings.driveFolderName === value.trim()) return;
        settings.driveFolderName = value.trim();
        settings.driveFolderId = '';
        break;
      }
      case 'keyBackupOnDrive':
        if (typeof value !== 'boolean') throw new Error('Invalid value');
        if (settings.keyBackupOnDrive === value) return;
        settings.keyBackupOnDrive = value;
        // Only an explicit switch on this device creates or trashes the backup at the next sync.
        settings.keyBackupPending = value;
        settings.keyBackupTrashPending = !value;
        break;
      case 'autoSync':
      case 'syncDeletions':
        if (typeof value !== 'boolean') throw new Error('Invalid value');
        settings[key] = value;
        break;
      case 'syncIntervalMinutes':
        if (typeof value !== 'number' || !Number.isInteger(value) ||
            value < MIN_SYNC_INTERVAL || value > MAX_SYNC_INTERVAL) {
          throw new Error(`Sync interval must be a whole number from ${MIN_SYNC_INTERVAL} to ${MAX_SYNC_INTERVAL} minutes`);
        }
        settings.syncIntervalMinutes = value;
        break;
      default: throw new Error(`Unknown setting: ${key}`);
    }
    await this.plugin.saveSettings();
    if (key === 'autoSync' || key === 'syncIntervalMinutes') this.plugin.setupAutoSync();
    this.refreshDomState();
  }

  hide(): void {
    this.clearInputs();
  }

  private async toggleNameEncryption(): Promise<void> {
    const enable = !this.plugin.settings.encryptNames;
    const ok = await confirmAction(this.app,
      enable ? 'Encrypt file and folder names?' : 'Switch back to plain names?',
      enable
        ? 'Encrypted names need a new, empty Drive folder, so the folder name gets the suffix " (encrypted names)" and the next sync uploads the whole vault there. ' +
          'Your current Drive folder is left untouched; delete it yourself once every device has switched. ' +
          'Update every device to this version first, then turn this on and sync on each of them. Devices on older versions must not sync the new folder.'
        : 'Plain names go back to the folder without the " (encrypted names)" suffix. The next sync compares every file with that folder; nothing is deleted.',
      enable ? 'Encrypt names' : 'Use plain names');
    if (!ok) return;
    await this.plugin.setEncryptNames(enable);
    new Notice(`Drive folder is now "${this.plugin.settings.driveFolderName}". Run a sync to upload.`);
  }

  private textInput(name: string, desc: string, key: TextKey, placeholder = '', secret = false): SettingDefinitionRender {
    return {
      name, desc,
      render: setting => {
        setting.addText(text => {
          text.setValue(this.plugin.settings[key])
            .setPlaceholder(placeholder)
            .setDisabled(this.busy || this.plugin.syncEngine.isSyncing());
          if (secret) text.inputEl.type = 'password';
          const commit = () => { void this.setControlValue(key, text.getValue()); };
          text.inputEl.addEventListener('change', commit);
        });
      },
    };
  }

  private passwordInput(
    name: string, field: PasswordField, visible?: () => boolean, desc?: string
  ): SettingDefinitionRender {
    return {
      name, desc, visible,
      render: setting => {
        setting.addText(text => text
          .setValue(this.inputs[field])
          .setDisabled(this.busy || this.plugin.syncEngine.isSyncing())
          .then(component => { component.inputEl.type = 'password'; })
          .onChange(value => { this.inputs[field] = value; }));
      },
    };
  }

  private actionSetting(
    name: string, action: () => Promise<void>, visible?: () => boolean,
    disabled?: () => boolean, desc?: string
  ): SettingDefinitionAction {
    return {
      name, desc, visible,
      disabled: () => this.busy || this.plugin.syncEngine.isSyncing() || !!disabled?.(),
      action: () => { void this.runAction(action, disabled); },
    };
  }

  private async runAction(action: () => Promise<void>, disabled?: () => boolean): Promise<void> {
    if (this.busy || this.plugin.syncEngine.isSyncing() || disabled?.()) return;
    this.busy = true;
    this.update();
    try {
      await action();
    } catch (error: unknown) {
      new Notice(error instanceof Error ? error.message : String(error));
    } finally {
      this.busy = false;
      this.update();
    }
  }

  private validatePassword(password: string, confirmation: string): void {
    if (password.length < 8) throw new Error('Password must be at least 8 characters');
    if (password !== confirmation) throw new Error('Passwords do not match');
  }

  private clearInputs(): void {
    this.inputs = { password: '', confirmation: '', oldPassword: '', newPassword: '', newConfirmation: '' };
  }
}
