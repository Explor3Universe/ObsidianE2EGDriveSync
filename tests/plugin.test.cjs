const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness.cjs');

const Plugin = load('main').default;

/** One device: its own localStorage and secret storage. Files can be shared between devices. */
function fakeDevice(files = new Map()) {
  const storage = new Map();
  const secrets = new Map();
  return {
    storage, secrets, files,
    vault: {
      configDir: '.obsidian',
      adapter: {
        exists: async (path) => files.has(path),
        read: async (path) => files.get(path),
        write: async (path, text) => { files.set(path, text); },
      },
    },
    loadLocalStorage: (key) => storage.get(key) ?? null,
    saveLocalStorage: (key, value) => { if (value === null) storage.delete(key); else storage.set(key, value); },
    secretStorage: {
      getSecret: (id) => secrets.get(id) ?? null,
      setSecret: (id, value) => { secrets.set(id, value); },
    },
  };
}

const DATA = '.obsidian/plugins/encrypted-gdrive-sync/data.json';

async function start(app) {
  const p = new Plugin();
  p.app = app;
  p.manifest = { id: 'encrypted-gdrive-sync', dir: '.obsidian/plugins/encrypted-gdrive-sync' };
  p.loadData = async () => (app.files.has(DATA) ? JSON.parse(app.files.get(DATA)) : null);
  p.saveData = async (value) => { app.files.set(DATA, JSON.stringify(value)); };
  await p.loadSettings();
  return p;
}

const legacy = () => JSON.stringify({
  keyData: { version: 1 }, encryptionPassword: 'pw', googleRefreshToken: 'refresh-1', googleAccessToken: 'a',
  driveFolderId: 'folder1', folderCache: { x: 'y' },
  syncState: { 'n.md': { driveFileId: 'd', contentHash: 'h', remoteChecksum: 'c' } },
});

test('upgrading from 1.2.x keeps the history in a device file, moves the token, and leaves the key backup off', async () => {
  const app = fakeDevice(new Map([[DATA, legacy()]]));
  const p = await start(app);
  assert.equal(p.settings.syncRootId, 'folder1');
  assert.deepEqual(Object.keys(p.settings.syncState), ['n.md']);
  assert.equal(p.settings.keyBackupOnDrive, false);
  assert.equal([...app.secrets.values()][0], 'refresh-1');

  const data = app.files.get(DATA);
  assert.ok(!data.includes('refresh-1') && !data.includes('syncState') && !data.includes('folderCache'));
  const stateFile = [...app.files.keys()].find(k => /sync-state-[0-9a-f]{16}\.json$/.test(k));
  assert.ok(stateFile);
  assert.deepEqual(Object.keys(JSON.parse(app.files.get(stateFile)).syncState), ['n.md']);

  const again = await start(app);
  assert.deepEqual(Object.keys(again.settings.syncState), ['n.md'], 'a restart keeps the history');
  assert.equal(again.driveClient, undefined);
});

test('history adopted from 1.2.x is marked so it cannot delete before a sync confirms it', async () => {
  const p = await start(fakeDevice(new Map([[DATA, legacy()]])));
  assert.equal(p.settings.syncState['n.md'].legacy, true);
});

test('settings changed on another device are taken over without losing this device history', async () => {
  const shared = new Map([[DATA, legacy()]]);
  const one = fakeDevice(shared);
  const p = await start(one);
  p.settings.syncState['mine.md'] = { driveFileId: 'm', contentHash: 'h', remoteChecksum: 'c' };
  const data = JSON.parse(shared.get(DATA));
  data.driveFolderName = 'Renamed elsewhere';
  data.keyData = { version: 1, changed: true };
  shared.set(DATA, JSON.stringify(data));
  p.setupAutoSync = () => {};
  p.updateStatusBar = () => {};
  await p.onExternalSettingsChange();
  assert.equal(p.settings.driveFolderName, 'Renamed elsewhere');
  assert.equal(p.settings.keyData.changed, true);
  assert.ok('mine.md' in p.settings.syncState);
});

test('a fresh install keeps the key backup on', async () => {
  const p = await start(fakeDevice());
  assert.equal(p.settings.keyBackupOnDrive, true);
  assert.equal(p.settingsBroken, false);
});

test('devices sharing data.json keep separate histories and never reset each other', async () => {
  const shared = new Map([[DATA, legacy()]]);
  const one = fakeDevice(shared);
  const p1 = await start(one);
  p1.settings.syncState['only-on-one.md'] = { driveFileId: 'x', contentHash: 'h', remoteChecksum: 'c' };
  await p1.saveSettings();

  const two = fakeDevice(shared);
  const p2 = await start(two);
  assert.deepEqual(p2.settings.syncState, {}, 'another device starts with its own empty history');
  p2.settings.syncState['only-on-two.md'] = { driveFileId: 'y', contentHash: 'h', remoteChecksum: 'c' };
  await p2.saveSettings();

  for (let i = 0; i < 3; i++) {
    assert.ok('only-on-one.md' in (await start(one)).settings.syncState);
    assert.ok('only-on-two.md' in (await start(two)).settings.syncState);
  }
});

test('a copied vault starts with an empty history and without the original secrets', async () => {
  const original = fakeDevice(new Map([[DATA, legacy()]]));
  await start(original);
  const copy = fakeDevice(new Map(original.files));
  const p = await start(copy);
  assert.deepEqual(p.settings.syncState, {});
  assert.equal(copy.secrets.size, 0);
});

test('an unreadable settings file is never overwritten', async () => {
  const app = fakeDevice(new Map([[DATA, 'not json']]));
  const p = new Plugin();
  p.app = app;
  p.manifest = { id: 'encrypted-gdrive-sync', dir: '.obsidian/plugins/encrypted-gdrive-sync' };
  p.loadData = async () => undefined;
  p.saveData = async () => { throw new Error('must not save'); };
  await p.loadSettings();
  assert.equal(p.settingsBroken, true);
  await p.saveSettings();
  assert.equal(app.files.get(DATA), 'not json');
});
