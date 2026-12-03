const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness.cjs');

const plugin = load('main');
const Plugin = plugin.default;

function fakeApp(storage = new Map(), secrets = new Map()) {
  return {
    storage, secrets,
    vault: { configDir: '.obsidian', adapter: { exists: async () => true } },
    loadLocalStorage: (key) => storage.get(key) ?? null,
    saveLocalStorage: (key, value) => { if (value === null) storage.delete(key); else storage.set(key, value); },
    secretStorage: {
      getSecret: (id) => secrets.get(id) ?? null,
      setSecret: (id, value) => { secrets.set(id, value); },
    },
  };
}

async function start(data, app) {
  const p = new Plugin();
  p.app = app;
  p.manifest = { id: 'encrypted-gdrive-sync', dir: '.obsidian/plugins/encrypted-gdrive-sync' };
  p.saved = null;
  p.loadData = async () => data;
  p.saveData = async (value) => { p.saved = structuredClone(value); };
  await p.loadSettings();
  return p;
}

const legacy = () => ({
  keyData: { version: 1 }, encryptionPassword: 'pw', googleRefreshToken: 'refresh-1', googleAccessToken: 'a',
  driveFolderId: 'folder1', folderCache: { x: 'y' },
  syncState: { 'n.md': { driveFileId: 'd', contentHash: 'h', remoteChecksum: 'c' } },
});

test('upgrading from 1.2.x keeps the sync history, moves the token and opts out of the key backup', async () => {
  const app = fakeApp();
  const p = await start(legacy(), app);
  assert.equal(p.settings.syncRootId, 'folder1');
  assert.deepEqual(Object.keys(p.settings.syncState), ['n.md']);
  assert.equal(p.settings.googleRefreshToken, '');
  assert.equal([...app.secrets.values()][0], 'refresh-1');
  assert.equal(p.settings.keyBackupOnDrive, false);
  assert.ok(p.settings.bindingId);
  assert.equal(app.storage.get('encrypted-gdrive-sync-binding'), p.settings.bindingId);
  assert.ok(!JSON.stringify(p.saved).includes('refresh-1'));
});

test('a fresh install keeps the key backup on', async () => {
  const p = await start(null, { ...fakeApp(), vault: { configDir: '.obsidian', adapter: { exists: async () => false } } });
  assert.equal(p.settings.keyBackupOnDrive, true);
  assert.equal(p.settingsBroken, false);
});

test('settings copied from another vault or device start a fresh sync history', async () => {
  const first = fakeApp();
  const p = await start(legacy(), first);
  const copied = structuredClone(p.saved);
  const elsewhere = await start(copied, fakeApp());
  assert.deepEqual(elsewhere.settings.syncState, {});
  assert.equal(elsewhere.settings.syncRootId, '');
  assert.notEqual(elsewhere.settings.bindingId, copied.bindingId);

  const again = await start(structuredClone(p.saved), first);
  assert.deepEqual(Object.keys(again.settings.syncState), ['n.md'], 'the same vault on the same device keeps its history');
});

test('an unreadable settings file is never overwritten', async () => {
  const p = await start(undefined, fakeApp());
  assert.equal(p.settingsBroken, true);
  await p.saveSettings();
  assert.equal(p.saved, null);
});
