const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, Notice } = require('./harness.cjs');

const { E2EGDriveSyncSettingTab } = load('settings');
const { sanitizeSettings } = load('main');
const { DEFAULT_SETTINGS } = load('types');

function fixture() {
  let syncing = false;
  const calls = { saves: 0, timers: 0, remembered: 0, forgotten: 0, disconnects: 0 };
  const plugin = {
    settings: {
      ...structuredClone(DEFAULT_SETTINGS), keyData: {}, googleClientId: 'cid', googleClientSecret: 'secret',
      driveFolderName: 'Backup', driveFolderId: 'old-folder',
    },
    keyMismatch: false,
    cryptoService: { isUnlocked: () => true, getKeyId: () => 'abcdef0123456789' },
    driveClient: { isConfigured: () => true, isAuthorizing: () => false, disconnect: () => { calls.disconnects++; } },
    syncEngine: { isSyncing: () => syncing },
    saveSettings: async () => { calls.saves++; },
    setupAutoSync: () => { calls.timers++; },
    wrap: null,
    getDeviceWrap: () => plugin.wrap,
    rememberOnDevice: async () => { calls.remembered++; plugin.wrap = { iv: 'a', data: 'b' }; },
    forgetOnDevice: async () => { calls.forgotten++; plugin.wrap = null; },
  };
  const tab = new E2EGDriveSyncSettingTab({}, plugin);
  return { tab, plugin, calls, beginSync: () => { syncing = true; } };
}

const flatten = (items) => items.flatMap(item => [item, ...flatten(item.items || [])]);

test('settings expose named, searchable controls without doing I/O', () => {
  const f = fixture();
  const names = flatten(f.tab.getSettingDefinitions()).map(item => item.name).filter(Boolean);
  for (const name of ['Client ID', 'Client secret', 'Remember on this device', 'Auto-sync', 'Sync interval (minutes)',
    'Sync deletions', 'Encrypt file and folder names', 'Keep a key backup on Google Drive', 'Exclude patterns',
    'Restore key from Google Drive', 'Disconnect Google Drive']) {
    assert.ok(names.includes(name), name);
  }
  assert.equal(new Set(names).size, names.length, 'no two settings share a name');
  assert.equal(f.calls.saves, 0);
});

test('remembering the key on this device never stores the password', async () => {
  const f = fixture();
  assert.equal(f.tab.getControlValue('rememberDevice'), false);
  await f.tab.applyControl('rememberDevice', true);
  assert.equal(f.calls.remembered, 1);
  assert.equal(f.plugin.settings.encryptionPassword, '');
  await f.tab.applyControl('rememberDevice', false);
  assert.equal(f.calls.forgotten, 1);
});

test('interval changes persist and reset the timer; invalid values do neither', async () => {
  const f = fixture();
  await f.tab.applyControl('syncIntervalMinutes', 10);
  assert.equal(f.plugin.settings.syncIntervalMinutes, 10);
  assert.deepEqual([f.calls.saves, f.calls.timers], [1, 1]);
  for (const value of [0, -1, 2.5, NaN, Infinity, '5', 10081]) {
    await assert.rejects(f.tab.applyControl('syncIntervalMinutes', value));
  }
  assert.deepEqual([f.calls.saves, f.calls.timers], [1, 1]);
});

test('changing the client disconnects Drive; an unchanged value does nothing', async () => {
  const f = fixture();
  await f.tab.applyControl('googleClientId', ' cid ');
  assert.equal(f.calls.disconnects, 0);
  await f.tab.applyControl('googleClientId', 'new-client');
  assert.equal(f.calls.disconnects, 1);
  assert.equal(f.plugin.settings.googleClientId, 'new-client');
});

test('a new folder name forgets the old folder ID', async () => {
  const f = fixture();
  await f.tab.applyControl('driveFolderName', '  Other  ');
  assert.equal(f.plugin.settings.driveFolderName, 'Other');
  assert.equal(f.plugin.settings.driveFolderId, '');
  await assert.rejects(f.tab.applyControl('driveFolderName', '   '), /folder name/);
});

test('connection, folder and exclusions cannot change during a sync, and errors become notices', async () => {
  const f = fixture();
  f.beginSync();
  for (const key of ['googleClientId', 'googleClientSecret', 'driveFolderName', 'excludePatterns', 'syncDeletions']) {
    await assert.rejects(f.tab.applyControl(key, key === 'syncDeletions' ? false : 'changed'), /current sync/);
  }
  assert.equal(f.calls.saves, 0);
  Notice.shown = [];
  await f.tab.setControlValue('driveFolderName', 'changed');
  assert.match(Notice.shown[0], /current sync/);
});

test('switching the key backup on or off is what schedules creating or trashing it', async () => {
  const f = fixture();
  f.plugin.settings.keyBackupOnDrive = false;
  await f.tab.applyControl('keyBackupOnDrive', true);
  assert.deepEqual([f.plugin.settings.keyBackupPending, f.plugin.settings.keyBackupTrashPending], [true, false]);
  await f.tab.applyControl('keyBackupOnDrive', false);
  assert.deepEqual([f.plugin.settings.keyBackupPending, f.plugin.settings.keyBackupTrashPending], [false, true]);
});

test('the Sync now button starts a sync directly', () => {
  const f = fixture();
  let runs = 0;
  f.plugin.runSync = async () => { runs++; };
  flatten(f.tab.getSettingDefinitions()).find(item => item.name === 'Sync now').action();
  assert.equal(runs, 1);
});

test('exclude patterns round-trip between the text area and the stored list', async () => {
  const f = fixture();
  await f.tab.applyControl('excludePatterns', ' *.tmp \n\n private/ ');
  assert.deepEqual(f.plugin.settings.excludePatterns, ['*.tmp', 'private/']);
  assert.equal(f.tab.getControlValue('excludePatterns'), '*.tmp\nprivate/');
});

test('loaded settings are validated and never share the default objects', () => {
  const a = sanitizeSettings({});
  a.syncState['x'] = { driveFileId: 'i', contentHash: 'h', remoteChecksum: 'c' };
  assert.deepEqual(sanitizeSettings({}).syncState, {});

  const s = sanitizeSettings({
    syncIntervalMinutes: 99999999, autoSync: 'yes', driveFolderName: '  ', excludePatterns: ['ok', 5],
    syncState: { good: { driveFileId: 'i', contentHash: 'h', remoteChecksum: 'c' }, bad: { driveFileId: 1 } },
    deviceWrap: { iv: 'a', data: 'b' }, folderCache: { stale: 'x' }, googleAccessToken: 'old',
  });
  assert.equal(s.syncIntervalMinutes, 10080);
  assert.equal(s.autoSync, false);
  assert.equal(s.driveFolderName, DEFAULT_SETTINGS.driveFolderName);
  assert.deepEqual(s.excludePatterns, ['ok']);
  assert.deepEqual(Object.keys(s.syncState), ['good']);
  assert.equal('deviceWrap' in s, false, 'the device wrap lives in localStorage, not data.json');
  assert.equal('folderCache' in s, false);
  assert.equal('googleAccessToken' in s, false);
});
