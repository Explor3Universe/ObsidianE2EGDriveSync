const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load, FakeDrive, FakeVault } = require('./harness.cjs');

const { SyncEngine, MassDeletionError, KeyMismatchError, SyncAbortedError, KEY_BACKUP_NAME } = load('sync');
const { CryptoService } = load('crypto');
const { DEFAULT_SETTINGS } = load('types');

let sharedKey;
async function sharedCrypto() {
  if (!sharedKey) {
    const crypto = new CryptoService();
    const keyData = await crypto.initializeKeyFile('correct horse battery');
    sharedKey = { crypto, keyData };
  }
  return sharedKey;
}

async function device(drive, files = {}, overrides = {}, options = {}) {
  const { crypto, keyData } = options.key ?? await sharedCrypto();
  const vault = new FakeVault(files, options.vault);
  // Like a fresh install right after "Create encryption key": the key backup is due.
  const settings = { ...structuredClone(DEFAULT_SETTINGS), driveFolderName: 'Vault', keyData, keyBackupPending: true, ...overrides };
  const state = { saves: 0 };
  const engine = new SyncEngine(vault, crypto, drive.client(), settings, {
    saveSettings: async () => { state.saves++; },
    trashLocal: (file) => vault.trash(file),
    progress: () => {},
  });
  return { vault, settings, engine, state, crypto, sync: (o) => engine.performSync(o) };
}

function root(drive, name = 'Vault') {
  return drive.children('root').find(i => i.name === name);
}

async function remoteText(drive, dev, path) {
  const item = drive.tree(root(drive).id).get(`${path}.enc`);
  if (!item) return undefined;
  return Buffer.from(await dev.crypto.decrypt(Uint8Array.from(item.bytes).buffer, path)).toString();
}

const conflicts = (vault) => [...vault.files.keys()].filter(p => p.includes('(conflict '));

test('first sync mirrors folders with encrypted content; a second sync changes nothing', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'note.md': 'hello', 'Projects/plan.md': 'secret plan' });
  const stats = await a.sync();
  assert.equal(stats.uploaded, 2);
  const tree = drive.tree(root(drive).id);
  assert.ok(tree.has('note.md.enc'));
  assert.ok(tree.has('Projects/plan.md.enc'));
  assert.ok(!tree.get('Projects/plan.md.enc').bytes.toString().includes('secret plan'));
  assert.equal(await remoteText(drive, a, 'Projects/plan.md'), 'secret plan');

  drive.calls = [];
  const again = await a.sync();
  assert.deepEqual([again.uploaded, again.downloaded, again.conflicts], [0, 0, 0]);
  assert.ok(!drive.calls.includes('createFile') && !drive.calls.includes('updateContent'));
});

test('a second device downloads everything, then edits flow both ways', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'a.md': 'from A', 'dir/b.md': 'nested' });
  await a.sync();
  const b = await device(drive);
  await b.sync();
  assert.equal(b.vault.text('a.md'), 'from A');
  assert.equal(b.vault.text('dir/b.md'), 'nested');

  b.vault.put('a.md', 'edited on B');
  await b.sync();
  await a.sync();
  assert.equal(a.vault.text('a.md'), 'edited on B');
  assert.deepEqual(conflicts(a.vault), []);
});

test('rename propagates without resurrecting the old name', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'dir/old.md': 'body' });
  await a.sync();
  const b = await device(drive);
  await b.sync();

  a.vault.files.delete('dir/old.md');
  a.vault.put('dir/new.md', 'body');
  await a.sync();
  assert.equal(a.vault.getFileByPath('dir/old.md'), null, 'old name must not come back on A');
  assert.ok(!drive.tree(root(drive).id).has('dir/old.md.enc'), 'old Drive copy goes to the Drive trash');

  await b.sync();
  assert.equal(b.vault.text('dir/new.md'), 'body');
  assert.equal(b.vault.getFileByPath('dir/old.md'), null);
  assert.deepEqual(b.vault.trashed, ['dir/old.md'], 'B moves its copy to the Obsidian trash');
});

test('an edit on one device wins over a deletion on another', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'v1' });
  await a.sync();
  const b = await device(drive);
  await b.sync();

  b.vault.put('n.md', 'v2 from B');
  await b.sync();
  a.vault.files.delete('n.md');
  await a.sync();
  assert.equal(a.vault.text('n.md'), 'v2 from B');
  assert.equal(await remoteText(drive, a, 'n.md'), 'v2 from B');
});

test('with sync deletions off, nothing is ever deleted', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'keep' }, { syncDeletions: false });
  await a.sync();
  a.vault.files.delete('n.md');
  await a.sync();
  assert.equal(a.vault.text('n.md'), 'keep');
  assert.ok(!drive.calls.includes('trashFile'));
});

test('many deletions at once stop the sync until confirmed', async () => {
  const drive = new FakeDrive();
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.md`, `body ${i}`]));
  const a = await device(drive, files);
  await a.sync();
  a.vault.files.clear();
  drive.calls = [];
  await assert.rejects(a.sync(), MassDeletionError);
  assert.ok(!drive.calls.includes('trashFile'));
  assert.equal(drive.tree(root(drive).id).size, 13, '12 files plus the key backup are still there');

  const stats = await a.sync({ allowMassDeletion: true });
  assert.equal(stats.deletedRemote, 12);
});

test('reset sync state with identical content creates no conflict copies', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'x.md': 'same', 'y.md': 'same too' });
  await a.sync();
  a.settings.syncState = {};
  const stats = await a.sync();
  assert.equal(stats.conflicts, 0);
  assert.deepEqual(conflicts(a.vault), []);
  assert.equal(Object.keys(a.settings.syncState).length, 2);
});

test('a copied vault on a new device does not duplicate every file', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'x.md': 'same', 'y.md': 'same too' });
  await a.sync();
  const b = await device(drive, { 'x.md': 'same', 'y.md': 'different on B' });
  const stats = await b.sync();
  assert.equal(stats.conflicts, 1);
  assert.equal(conflicts(b.vault).length, 1);
  assert.equal(b.vault.text(conflicts(b.vault)[0]), 'same too');
  assert.equal(await remoteText(drive, b, 'y.md'), 'different on B');
});

test('both sides changed: the Drive version becomes a conflict copy, the local version is uploaded', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'base' });
  await a.sync();
  const b = await device(drive);
  await b.sync();
  b.vault.put('n.md', 'B edit');
  await b.sync();
  a.vault.put('n.md', 'A edit');
  const stats = await a.sync();
  assert.equal(stats.conflicts, 1);
  assert.equal(a.vault.text(conflicts(a.vault)[0]), 'B edit');
  assert.equal(await remoteText(drive, a, 'n.md'), 'A edit');
});

test('an upload re-checks Drive first, so a concurrent edit from another device is not lost', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'base' });
  await a.sync();
  const b = await device(drive);
  await b.sync();

  a.vault.put('n.md', 'A edit');
  // B uploads after A has listed Drive but before A writes.
  drive.hooks.afterList = async () => {
    b.vault.put('n.md', 'B edit');
    await b.sync();
  };
  await a.sync();
  assert.equal(await remoteText(drive, a, 'n.md'), 'A edit');
  assert.deepEqual(conflicts(a.vault).map(p => a.vault.text(p)), ['B edit']);
});

test('a retry after a failed upload does not create a second conflict copy', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'base' });
  await a.sync();
  const b = await device(drive);
  await b.sync();
  b.vault.put('n.md', 'B');
  await b.sync();
  a.vault.put('n.md', 'A');
  let failures = 1;
  drive.hooks.updateContent = async () => { if (failures-- > 0) throw new Error('network'); };
  const first = await a.sync();
  assert.equal(first.failed.length, 1);
  await a.sync();
  assert.equal(conflicts(a.vault).length, 1);
  assert.equal(await remoteText(drive, a, 'n.md'), 'A');
});

test('duplicate Drive copies of one path no longer stop the sync', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'daily.md': 'A wrote this' });
  await a.sync();
  const rootId = root(drive).id;
  const enc = await a.crypto.encrypt(new TextEncoder().encode('B wrote this').buffer);
  drive.add({ name: 'daily.md.enc', parent: rootId, bytes: Buffer.from(enc) });
  const same = await a.crypto.encrypt(new TextEncoder().encode('A wrote this').buffer);
  drive.add({ name: 'daily.md.enc', parent: rootId, bytes: Buffer.from(same) });

  const stats = await a.sync();
  assert.deepEqual(stats.failed, []);
  assert.equal(conflicts(a.vault).length, 1, 'only the differing copy is kept as a conflict copy');
  assert.equal(a.vault.text(conflicts(a.vault)[0]), 'B wrote this');
  assert.equal(drive.children(rootId).filter(i => i.name === 'daily.md.enc').length, 1);
});

test('the Drive folder is marked with its format and key, and a different key is refused before any upload', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' });
  await a.sync();
  const props = root(drive).appProperties;
  assert.equal(props.egdsFormat, '1');
  assert.equal(props.egdsKeyId, a.crypto.getKeyId());

  const other = new CryptoService();
  const otherKey = await other.initializeKeyFile('another password');
  const b = await device(drive, { 'Welcome.md': 'new device' }, {}, { key: { crypto: other, keyData: otherKey } });
  drive.calls = [];
  await assert.rejects(b.sync(), KeyMismatchError);
  assert.ok(!drive.calls.includes('createFile'));
});

test('a legacy unmarked folder is checked by decrypting a file before anything is uploaded', async () => {
  const drive = new FakeDrive();
  const folder = drive.add({ name: 'Vault', folder: true });
  const other = new CryptoService();
  await other.initializeKeyFile('old key password');
  const blob = await other.encrypt(new TextEncoder().encode('old').buffer);
  drive.add({ name: 'old.md.enc', parent: folder, bytes: Buffer.from(blob) });

  const a = await device(drive, { 'mine.md': 'new' });
  drive.calls = [];
  await assert.rejects(a.sync(), KeyMismatchError);
  assert.ok(!drive.calls.includes('createFile'));
  assert.ok(!drive.calls.includes('setAppProperties'));
});

test('a password-protected key backup lets a new device restore the key', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' });
  await a.sync();
  const backup = drive.children(root(drive).id).find(i => i.name === KEY_BACKUP_NAME);
  assert.ok(backup);
  assert.ok(!backup.bytes.toString().includes('correct horse'));

  const fresh = new CryptoService();
  const b = await device(drive, {}, { keyData: null }, { key: { crypto: fresh, keyData: null } });
  const restored = await b.engine.downloadKeyBackup();
  await fresh.unlock('correct horse battery', restored);
  assert.equal(fresh.getKeyId(), a.crypto.getKeyId());
});

test('a trashed Drive folder stops the sync instead of uploading into the trash', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' });
  await a.sync();
  root(drive).trashed = true;
  drive.calls = [];
  await assert.rejects(a.sync(), /in the Drive trash/);
  assert.ok(!drive.calls.includes('createFile') && !drive.calls.includes('updateContent'));
});

test('switching to another Drive folder starts fresh and deletes nothing', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${i}.md`, `${i}`])));
  await a.sync();
  a.settings.driveFolderName = 'Elsewhere';
  a.settings.driveFolderId = '';
  const stats = await a.sync();
  assert.equal(stats.uploaded, 15);
  assert.equal(a.vault.files.size, 15);
  assert.equal(stats.deletedLocal + stats.deletedRemote, 0);
});

test('exclude patterns: folder names match at any depth, extensions ignore case, excluded files are never deleted', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, {
    'proj/node_modules/x.js': 'dep', 'img/Photo.PNG': 'png', 'keep.md': 'k', 'Private/diary.md': 'd',
  }, { excludePatterns: ['node_modules/', '*.png', '/Private/'] });
  await a.sync();
  const tree = drive.tree(root(drive).id);
  assert.deepEqual([...tree.keys()].filter(p => p !== KEY_BACKUP_NAME), ['keep.md.enc']);

  // Excluding a file that was already synced must not delete it anywhere.
  const b = await device(drive, { 'keep.md': 'k' });
  await b.sync();
  b.settings.excludePatterns = ['keep.md'];
  b.vault.files.delete('keep.md');
  await b.sync();
  assert.ok(drive.tree(root(drive).id).has('keep.md.enc'));
});

test('a name that differs only in letter case is skipped on a case-insensitive disk', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'Note.md': 'upper', 'note.md': 'lower' });
  await a.sync();
  const mac = await device(drive, {}, {}, { vault: { caseInsensitive: true } });
  const stats = await mac.sync();
  assert.equal(mac.vault.files.size, 1);
  assert.equal(stats.failed.length, 0);
  assert.ok(stats.skipped.some(s => s.includes('letter case')));
});

test('a file that disappears during the scan is reported, and other files still sync', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'a.md': 'a', 'b.md': 'b' });
  await a.sync();
  a.vault.put('a.md', 'a2');
  a.vault.put('b.md', 'b2');
  const original = a.vault.readBinary.bind(a.vault);
  a.vault.readBinary = async (file) => {
    if (file.path === 'a.md') throw new Error('ENOENT');
    return original(file);
  };
  const stats = await a.sync();
  assert.equal(stats.failed.length, 1);
  assert.equal(await remoteText(drive, a, 'b.md'), 'b2');
});

test('unsafe or hidden remote names are skipped instead of aborting the sync', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'ok.md': 'ok' });
  await a.sync();
  const rootId = root(drive).id;
  drive.add({ name: '..', parent: rootId, folder: true });
  drive.add({ name: '.hidden.enc', parent: rootId, bytes: Buffer.from('x') });
  drive.add({ name: '.enc', parent: rootId, bytes: Buffer.from('x') });
  const stats = await a.sync();
  assert.deepEqual(stats.failed, []);
  assert.deepEqual([...a.vault.files.keys()], ['ok.md']);
});

test('stopping a sync ends it at the next file without saving', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' });
  drive.hooks.createFile = async () => { a.engine.abort(); };
  const savesBefore = a.state.saves;
  await assert.rejects(a.sync(), SyncAbortedError);
  assert.equal(a.state.saves, savesBefore);
  assert.equal(a.engine.isSyncing(), false);
});

test('checkpoints are throttled instead of saving after every file', async () => {
  const drive = new FakeDrive();
  const files = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`n${i}.md`, `${i}`]));
  const a = await device(drive, files);
  await a.sync();
  assert.ok(a.state.saves <= 5, `saved ${a.state.saves} times`);
});

// --- Encrypted names ---

test('encrypted names: Drive shows no plaintext names, another device reads everything', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'Secrets/Bank passwords.md': 'pin 1234', 'Diary/README.md': 'r', 'Work/README.md': 'w' },
    { encryptNames: true });
  await a.sync();
  const names = [...drive.items.values()].filter(i => i.name !== 'Vault' && i.name !== KEY_BACKUP_NAME).map(i => i.name);
  for (const name of names) {
    assert.match(name, /^[A-Za-z0-9_-]+$/);
    assert.ok(!/Secrets|Bank|Diary|README|Work|\.md|\.enc/.test(name), name);
  }
  const readmes = names.filter((n, i, all) => all.indexOf(n) !== i);
  assert.deepEqual(readmes, [], 'equal names in different folders look unrelated');
  assert.equal(root(drive).appProperties.egdsFormat, '2');

  const b = await device(drive, {}, { encryptNames: true });
  await b.sync();
  assert.equal(b.vault.text('Secrets/Bank passwords.md'), 'pin 1234');
  assert.equal(b.vault.text('Work/README.md'), 'w');

  b.vault.files.delete('Diary/README.md');
  b.vault.put('Diary/renamed.md', 'r');
  await b.sync();
  await a.sync();
  assert.equal(a.vault.getFileByPath('Diary/README.md'), null);
  assert.equal(a.vault.text('Diary/renamed.md'), 'r');
});

test('encrypted names: content is bound to its path, so swapped blobs are rejected', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'public.md': 'public', 'private.md': 'private' }, { encryptNames: true });
  await a.sync();
  const files = drive.children(root(drive).id).filter(i => i.name !== KEY_BACKUP_NAME);
  const [x, y] = files;
  [x.bytes, y.bytes] = [y.bytes, x.bytes];
  [x.md5Checksum, y.md5Checksum] = [y.md5Checksum, x.md5Checksum];

  const b = await device(drive, {}, { encryptNames: true });
  const stats = await b.sync();
  assert.equal(stats.failed.length, 2);
  assert.equal(b.vault.files.size, 0);
});

test('a folder in one name mode is refused by a device in the other mode', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' }, { encryptNames: true });
  await a.sync();
  const plain = await device(drive, { 'n.md': 'x' });
  await assert.rejects(plain.sync(), /uses encrypted file names/);

  const legacy = new FakeDrive();
  const old = await device(legacy, { 'n.md': 'x' });
  await old.sync();
  delete root(legacy).appProperties.egdsFormat;
  delete root(legacy).appProperties.egdsKeyId;
  const enc = await device(legacy, {}, { encryptNames: true });
  await assert.rejects(enc.sync(), /plain names/);
});

test('entries an older version uploads into an encrypted-name folder are ignored, not downloaded', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' }, { encryptNames: true });
  await a.sync();
  const blob = await a.crypto.encrypt(new TextEncoder().encode('from 1.2.0').buffer);
  drive.add({ name: 'stray.md.enc', parent: root(drive).id, bytes: Buffer.from(blob) });
  const stats = await a.sync();
  assert.deepEqual([...a.vault.files.keys()], ['n.md']);
  assert.ok(stats.skipped.some(s => s.includes('could not be decrypted')));
});

// --- Regressions found by the pre-release review ---

test('two devices resolving the same duplicate keep the same copy, so the note survives', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'daily.md': 'same text' });
  const b = await device(drive, { 'daily.md': 'same text' });
  // Both create the file at the same time: Drive ends up with two copies, each device tracking its own.
  await Promise.all([a.sync(), b.sync()]);
  const copies = () => drive.children(root(drive).id).filter(i => i.name === 'daily.md.enc');
  if (copies().length < 2) {
    const blob = await a.crypto.encrypt(new TextEncoder().encode('same text').buffer);
    drive.add({ name: 'daily.md.enc', parent: root(drive).id, bytes: Buffer.from(blob) });
    b.settings.syncState['daily.md'].driveFileId = copies()[1].id;
    b.settings.syncState['daily.md'].remoteChecksum = copies()[1].md5Checksum;
  }
  await Promise.all([a.sync(), b.sync()]);
  await Promise.all([a.sync(), b.sync()]);
  await Promise.all([a.sync(), b.sync()]);
  assert.equal(copies().length, 1);
  assert.equal(a.vault.text('daily.md'), 'same text');
  assert.equal(b.vault.text('daily.md'), 'same text');
  assert.deepEqual([...conflicts(a.vault), ...conflicts(b.vault)], []);
});

test('a local file is not deleted while the Drive copy it was synced with still exists elsewhere', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'note.md': 'body' });
  await a.sync();
  // Renamed in the Drive web interface: the tracked copy lives on under another name.
  drive.children(root(drive).id).find(i => i.name === 'note.md.enc').name = 'renamed.md.enc';
  await a.sync();
  assert.equal(a.vault.text('note.md'), 'body');
  assert.equal(a.vault.text('renamed.md'), 'body');
});

test('an older device never puts back a key backup that opens with an old password', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' }, { keyBackupPending: true });
  await a.sync();
  const b = await device(drive, {}, { keyBackupPending: false });
  await b.sync();

  a.settings.keyData = await a.crypto.changePassword('correct horse battery', 'new password 2', a.settings.keyData);
  a.settings.keyBackupPending = true;
  await a.sync();
  drive.calls = [];
  await b.sync();
  await b.sync();
  assert.ok(!drive.calls.includes('updateContent'));
  const restored = await b.engine.downloadKeyBackup();
  const probe = new CryptoService();
  await probe.unlock('new password 2', restored);
  await assert.rejects(new CryptoService().unlock('correct horse battery', restored));
  // Put the shared key's password back for the other tests.
  a.settings.keyData = await a.crypto.changePassword('new password 2', 'correct horse battery', a.settings.keyData);
});

test('turning the key backup off moves it to the Drive trash', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'x' }, { keyBackupPending: true });
  await a.sync();
  assert.ok(drive.children(root(drive).id).some(i => i.name === KEY_BACKUP_NAME));
  a.settings.keyBackupOnDrive = false;
  a.settings.keyBackupTrashPending = true;
  await a.sync();
  assert.ok(!drive.children(root(drive).id).some(i => i.name === KEY_BACKUP_NAME));
  assert.equal(a.settings.keyBackupTrashPending, false);
});

test('removing an exclusion does not delete the files that were excluded', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'Archive/1.md': 'one', 'Archive/2.md': 'two', 'n.md': 'n' });
  await a.sync();
  const b = await device(drive);
  await b.sync();
  b.settings.excludePatterns = ['Archive/'];
  await b.sync();
  b.vault.files.delete('Archive/1.md');
  b.vault.files.delete('Archive/2.md');
  await b.sync();
  b.settings.excludePatterns = [];
  const stats = await b.sync();
  assert.equal(stats.deletedRemote, 0);
  assert.equal(b.vault.text('Archive/1.md'), 'one');
  await a.sync();
  assert.equal(a.vault.text('Archive/2.md'), 'two');
});

test('deleting a note that also has an identical extra copy on Drive does not bring it back', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'n.md': 'same' });
  await a.sync();
  const blob = await a.crypto.encrypt(new TextEncoder().encode('same').buffer);
  drive.add({ name: 'n.md.enc', parent: root(drive).id, bytes: Buffer.from(blob) });
  a.vault.files.delete('n.md');
  await a.sync();
  await a.sync();
  assert.equal(a.vault.files.size, 0);
  assert.deepEqual(conflicts(a.vault), []);
});

test('a mass-deletion stop names the files it would delete', async () => {
  const drive = new FakeDrive();
  const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`gone${i}.md`, `${i}`]));
  const a = await device(drive, files);
  await a.sync();
  a.vault.files.clear();
  await assert.rejects(a.sync(), (e) => e instanceof MassDeletionError && /gone0\.md/.test(e.message));
});

test('changing the name mode during a sync does not mix plain and encrypted names', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'x/one.md': '1', 'x/two.md': '2' }, { encryptNames: true });
  drive.hooks.createFile = async () => { a.settings.encryptNames = false; };
  await a.sync();
  const names = [...drive.items.values()].filter(i => i.name !== 'Vault' && i.name !== KEY_BACKUP_NAME).map(i => i.name);
  assert.ok(names.every(n => /^[A-Za-z0-9_-]+$/.test(n)), names.join(', '));
});

test('two devices creating the same file with different text keep both versions, whichever syncs first', async () => {
  for (const firstToResolve of ['A', 'B']) {
    const drive = new FakeDrive();
    const a = await device(drive, { 'meeting.md': 'notes from A' });
    await a.sync();
    const b = await device(drive, { 'meeting.md': 'notes from B' });
    // B created its file at the same moment: Drive holds both copies, B tracks its own (newer) one.
    const blob = await b.crypto.encrypt(new TextEncoder().encode('notes from B').buffer);
    const id = drive.add({ name: 'meeting.md.enc', parent: root(drive).id, bytes: Buffer.from(blob) });
    const hash = require('node:crypto').createHash('sha256').update('notes from B').digest('hex');
    b.settings.syncRootId = root(drive).id;
    b.settings.syncState['meeting.md'] = { driveFileId: id, contentHash: hash, remoteChecksum: drive.items.get(id).md5Checksum };

    const order = firstToResolve === 'A' ? [a, b, a, b] : [b, a, b, a];
    for (const dev of order) await dev.sync();
    const texts = [a, b].flatMap(dev => [...dev.vault.files.values()].map(f => f.data.toString()));
    assert.ok(texts.includes('notes from A'), `${firstToResolve} first: A's text kept`);
    assert.ok(texts.includes('notes from B'), `${firstToResolve} first: B's text kept`);
  }
});

test('devices with different key backup settings do not fight over the backup', async () => {
  const drive = new FakeDrive();
  const fresh = await device(drive, { 'n.md': 'x' }, { keyBackupOnDrive: true, keyBackupPending: true });
  const upgraded = await device(drive, {}, { keyBackupOnDrive: false });
  for (let i = 0; i < 3; i++) {
    await fresh.sync();
    await upgraded.sync();
  }
  const backups = [...drive.items.values()].filter(i => i.name === KEY_BACKUP_NAME);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].trashed, false);
});

test('a duplicate is left alone while this device still tracks it (the kept copy failed to download)', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'm.md': 'A text' });
  await a.sync();
  const b = await device(drive, { 'm.md': 'B text' });
  const blob = await b.crypto.encrypt(new TextEncoder().encode('B text').buffer);
  const id = drive.add({ name: 'm.md.enc', parent: root(drive).id, bytes: Buffer.from(blob) });
  const hash = require('node:crypto').createHash('sha256').update('B text').digest('hex');
  b.settings.syncRootId = root(drive).id;
  b.settings.syncState['m.md'] = { driveFileId: id, contentHash: hash, remoteChecksum: drive.items.get(id).md5Checksum };
  const primaryId = drive.children(root(drive).id).find(i => i.name === 'm.md.enc').id;
  const client = b.engine.drive;
  const download = client.downloadFile;
  client.downloadFile = async (fileId) => { if (fileId === primaryId) throw new Error('offline'); return download(fileId); };
  await b.sync();
  assert.equal(drive.items.get(id).trashed, false, 'the extra holding B text stays');
  client.downloadFile = download;
  await b.sync();
  await a.sync();
  const texts = [a, b].flatMap(dev => [...dev.vault.files.values()].map(f => f.data.toString()));
  assert.ok(texts.includes('A text') && texts.includes('B text'));
});

test('a new password replaces an existing backup even where this device keeps the backup off', async () => {
  const drive = new FakeDrive();
  const d = await device(drive, { 'n.md': 'x' }, { keyBackupOnDrive: true, keyBackupPending: true });
  await d.sync();
  const a = await device(drive, {}, { keyBackupOnDrive: false, keyBackupPending: false });
  await a.sync();
  a.settings.keyData = await a.crypto.changePassword('correct horse battery', 'rotated password', a.settings.keyData);
  a.settings.keyBackupPending = true;
  await a.sync();
  await d.sync();
  await new CryptoService().unlock('rotated password', await d.engine.downloadKeyBackup());
  a.settings.keyData = await a.crypto.changePassword('rotated password', 'correct horse battery', a.settings.keyData);
});

test('history adopted from 1.2.x never deletes until a sync confirms it', async () => {
  const drive = new FakeDrive();
  const a = await device(drive, { 'old.md': 'o', 'new.md': 'created on A' });
  await a.sync();
  // B upgrades with a history shared from A that also lists new.md, which B never downloaded.
  const b = await device(drive, { 'old.md': 'o' });
  b.settings.syncRootId = root(drive).id;
  b.settings.syncState = structuredClone(a.settings.syncState);
  for (const record of Object.values(b.settings.syncState)) record.legacy = true;
  const stats = await b.sync();
  assert.equal(stats.deletedRemote + stats.deletedLocal, 0);
  assert.equal(b.vault.text('new.md'), 'created on A');
  assert.ok(Object.values(b.settings.syncState).every(r => !r.legacy), 'confirmed records lose the flag');

  b.vault.files.delete('old.md');
  const after = await b.sync();
  assert.equal(after.deletedRemote, 1, 'once confirmed, deletions work again');
});
