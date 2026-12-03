const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./harness.cjs');

const { CryptoService, validateKeyData } = load('crypto');

const enc = (text) => new TextEncoder().encode(text).buffer;
const dec = (buffer) => Buffer.from(buffer).toString();

let shared;
async function unlocked() {
  if (!shared) {
    const crypto = new CryptoService();
    const keyData = await crypto.initializeKeyFile('first-password');
    shared = { crypto, keyData };
  }
  return shared;
}

test('password change keeps the same key; the old password stops working', async () => {
  const crypto = new CryptoService();
  const key = await crypto.initializeKeyFile('first-password');
  const id = crypto.getKeyId();
  const ciphertext = await crypto.encrypt(enc('original notes'));
  const next = await crypto.changePassword('first-password', 'second-password', key);
  crypto.lock();
  await assert.rejects(crypto.unlock('first-password', next), /Wrong password/);
  await crypto.unlock('second-password', next);
  assert.equal(crypto.getKeyId(), id);
  assert.equal(dec(await crypto.decrypt(ciphertext)), 'original notes');
  await assert.rejects(crypto.changePassword('wrong', 'x'.repeat(8), next), /Wrong current password/);
});

test('a device key unlocks without the password and yields the same keys', async () => {
  const { crypto, keyData } = await unlocked();
  const { deviceKey, wrap } = await crypto.createDeviceWrap();
  const blob = await crypto.encrypt(enc('hello'), 'a.md');
  const name = await crypto.encryptName('', 'a.md');

  const other = new CryptoService();
  await other.unlockWithDevice(deviceKey, wrap);
  assert.equal(other.getKeyId(), crypto.getKeyId());
  assert.equal(dec(await other.decrypt(blob, 'a.md')), 'hello');
  assert.equal(await other.decryptName('', name), 'a.md');

  const wrongKey = Buffer.alloc(32, 1).toString('base64');
  await assert.rejects(new CryptoService().unlockWithDevice(wrongKey, wrap), /no longer matches/);
  assert.ok(!JSON.stringify(wrap).includes(keyData.masterKey.data));
});

test('format 2 binds content to its path and cannot be downgraded', async () => {
  const { crypto } = await unlocked();
  const v2 = await crypto.encrypt(enc('secret'), 'Private/diary.md');
  assert.equal(new Uint8Array(v2)[0], 2);
  assert.equal(dec(await crypto.decrypt(v2, 'Private/diary.md', true)), 'secret');
  await assert.rejects(crypto.decrypt(v2, 'Public/todo.md'), /Decryption failed/);
  await assert.rejects(crypto.decrypt(v2), /bound to a path/);

  const v1 = await crypto.encrypt(enc('legacy'));
  assert.equal(new Uint8Array(v1)[0], 1);
  assert.equal(dec(await crypto.decrypt(v1, 'any.md')), 'legacy');
  await assert.rejects(crypto.decrypt(v1, 'any.md', true), /Unsupported encryption format/);

  const tampered = new Uint8Array(v2.slice(0));
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(crypto.decrypt(tampered.buffer, 'Private/diary.md'), /Decryption failed/);
});

test('empty files round-trip', async () => {
  const { crypto } = await unlocked();
  assert.equal((await crypto.decrypt(await crypto.encrypt(new ArrayBuffer(0)))).byteLength, 0);
  assert.equal((await crypto.decrypt(await crypto.encrypt(new ArrayBuffer(0), 'e.md'), 'e.md', true)).byteLength, 0);
});

test('encrypted names are deterministic, bound to their folder, and authenticated', async () => {
  const { crypto } = await unlocked();
  const a = await crypto.encryptName('Diary', 'README.md');
  assert.equal(await crypto.encryptName('Diary', 'README.md'), a);
  assert.notEqual(await crypto.encryptName('Work', 'README.md'), a);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.equal(await crypto.decryptName('Diary', a), 'README.md');
  assert.equal(await crypto.decryptName('Work', a), null, 'moved to another folder');

  const flipped = (a[0] === 'A' ? 'B' : 'A') + a.slice(1);
  assert.equal(await crypto.decryptName('Diary', flipped), null);
  for (const junk of ['', 'plain.md.enc', 'abc', 'a/b', '..']) assert.equal(await crypto.decryptName('', junk), null);

  for (const name of ['é', 'Заметки и идеи 📝.md', 'x'.repeat(15), 'x'.repeat(16), 'y'.repeat(255)]) {
    const encoded = await crypto.encryptName('Папка/Sub', name);
    assert.equal(await crypto.decryptName('Папка/Sub', encoded), name);
  }
  // Names up to 15 bytes share one length on Drive.
  assert.equal((await crypto.encryptName('', 'a')).length, (await crypto.encryptName('', 'abcdefghijklmno')).length);
});

test('key data is validated before use', async () => {
  const { keyData } = await unlocked();
  validateKeyData(keyData);
  for (const bad of [null, {}, { ...keyData, version: 2 },
    { ...keyData, kdf: { ...keyData.kdf, iterations: 10 } },
    { ...keyData, kdf: { ...keyData.kdf, hash: 'SHA-1' } },
    { ...keyData, masterKey: { ...keyData.masterKey, data: '' } }]) {
    assert.throws(() => validateKeyData(bad), /Unsupported or damaged key data/);
  }
  await assert.rejects(new CryptoService().unlock('first-password', { ...keyData, version: 9 }), /Unsupported/);
});

test('locking clears every key', async () => {
  const crypto = new CryptoService();
  await crypto.initializeKeyFile('password-1');
  crypto.lock();
  assert.equal(crypto.isUnlocked(), false);
  assert.throws(() => crypto.getKeyId(), /locked/);
  await assert.rejects(crypto.encrypt(enc('x')), /locked/);
  await assert.rejects(crypto.encryptName('', 'x'), /locked/);
  await assert.rejects(crypto.createDeviceWrap(), /locked/);
});

test('a wrong password does not lock a key that is already unlocked', async () => {
  const crypto = new CryptoService();
  const key = await crypto.initializeKeyFile('right-password');
  await assert.rejects(crypto.unlock('wrong-password', key), /Wrong password/);
  assert.equal(crypto.isUnlocked(), true);
});
