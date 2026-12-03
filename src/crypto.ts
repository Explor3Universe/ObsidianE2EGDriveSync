import { DeviceWrap, KeyFileData } from './types';

const PBKDF2_ITERATIONS = 600000;
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 10000000;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 256;
const SIV_LENGTH = 16;

/** Content format 1: no associated data. Written in plaintext-name mode for compatibility with 1.2.x. */
export const CONTENT_V1 = 0x01;
/** Content format 2: the vault path is authenticated, so blobs cannot be swapped between paths. */
export const CONTENT_V2 = 0x02;

type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });

export class CryptoService {
  private masterKey: CryptoKey | null = null;
  /** Extractable copy used only to create a device wrap; never exported in raw form. */
  private wrapHandle: CryptoKey | null = null;
  private nameMacKey: CryptoKey | null = null;
  private nameCtrKey: CryptoKey | null = null;
  private keyId = '';

  isUnlocked(): boolean {
    return this.masterKey !== null;
  }

  lock(): void {
    this.masterKey = null;
    this.wrapHandle = null;
    this.nameMacKey = null;
    this.nameCtrKey = null;
    this.keyId = '';
  }

  /** A stable, non-secret identifier of the master key, used to detect a different key on Drive. */
  getKeyId(): string {
    if (!this.keyId) throw new Error('Master key is locked');
    return this.keyId;
  }

  async initializeKeyFile(password: string): Promise<KeyFileData> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
    const wrappingKey = await this.deriveKey(password, salt, PBKDF2_ITERATIONS);
    const masterKey = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: KEY_LENGTH }, true, ['encrypt', 'decrypt']
    );
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const wrapped = new Uint8Array(await crypto.subtle.wrapKey(
      'raw', masterKey, wrappingKey, { name: 'AES-GCM', iv }
    ));
    await this.loadFromWrapped(wrappingKey, wrapped, iv);
    return this.keyFile(salt, iv, wrapped);
  }

  async unlock(password: string, keyData: KeyFileData): Promise<void> {
    validateKeyData(keyData);
    const salt = base64ToBytes(keyData.kdf.salt);
    const wrappingKey = await this.deriveKey(password, salt, keyData.kdf.iterations);
    try {
      await this.loadFromWrapped(
        wrappingKey, base64ToBytes(keyData.masterKey.data), base64ToBytes(keyData.masterKey.iv)
      );
    } catch {
      // A failed attempt leaves an already unlocked key as it was.
      throw new Error('Wrong password or damaged key data');
    }
  }

  async changePassword(oldPassword: string, newPassword: string, keyData: KeyFileData): Promise<KeyFileData> {
    validateKeyData(keyData);
    const oldWrappingKey = await this.deriveKey(
      oldPassword, base64ToBytes(keyData.kdf.salt), keyData.kdf.iterations
    );
    let extractable: CryptoKey;
    try {
      extractable = await crypto.subtle.unwrapKey(
        'raw', base64ToBytes(keyData.masterKey.data), oldWrappingKey,
        { name: 'AES-GCM', iv: base64ToBytes(keyData.masterKey.iv) },
        { name: 'AES-GCM', length: KEY_LENGTH }, true, ['encrypt', 'decrypt']
      );
    } catch {
      throw new Error('Wrong current password');
    }

    const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
    const wrappingKey = await this.deriveKey(newPassword, salt, PBKDF2_ITERATIONS);
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const wrapped = new Uint8Array(await crypto.subtle.wrapKey(
      'raw', extractable, wrappingKey, { name: 'AES-GCM', iv }
    ));
    await this.loadFromWrapped(wrappingKey, wrapped, iv);
    return this.keyFile(salt, iv, wrapped);
  }

  /** Wraps the unlocked master key with a new random device key. The device key goes to secret storage. */
  async createDeviceWrap(): Promise<{ deviceKey: string; wrap: DeviceWrap }> {
    if (!this.wrapHandle) throw new Error('Master key is locked');
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const deviceKey = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['wrapKey']);
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const wrapped = new Uint8Array(await crypto.subtle.wrapKey(
      'raw', this.wrapHandle, deviceKey, { name: 'AES-GCM', iv }
    ));
    return {
      deviceKey: bytesToBase64(raw),
      wrap: { iv: bytesToBase64(iv), data: bytesToBase64(wrapped) },
    };
  }

  async unlockWithDevice(deviceKeyBase64: string, wrap: DeviceWrap): Promise<void> {
    try {
      const deviceKey = await crypto.subtle.importKey(
        'raw', base64ToBytes(deviceKeyBase64), { name: 'AES-GCM' }, false, ['unwrapKey']
      );
      await this.loadFromWrapped(deviceKey, base64ToBytes(wrap.data), base64ToBytes(wrap.iv));
    } catch {
      throw new Error('The key remembered on this device no longer matches');
    }
  }

  // --- Content ---

  /** Encrypts file content. With a path, writes format 2 and authenticates the path. */
  async encrypt(data: ArrayBuffer, path?: string): Promise<ArrayBuffer> {
    const key = this.requireMaster();
    const version = path === undefined ? CONTENT_V1 : CONTENT_V2;
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const params: AesGcmParams = { name: 'AES-GCM', iv };
    if (path !== undefined) params.additionalData = contentAad(path);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt(params, key, data));

    const result = new Uint8Array(1 + IV_LENGTH + encrypted.byteLength);
    result[0] = version;
    result.set(iv, 1);
    result.set(encrypted, 1 + IV_LENGTH);
    return result.buffer;
  }

  /**
   * Decrypts file content. Format 2 requires the path it was written for.
   * With requireV2, format 1 is refused so a stored blob cannot be downgraded to drop the path check.
   */
  async decrypt(data: ArrayBuffer, path?: string, requireV2 = false): Promise<ArrayBuffer> {
    const key = this.requireMaster();
    const bytes = new Uint8Array(data);
    if (bytes.length < 1 + IV_LENGTH + TAG_LENGTH) throw new Error('Encrypted data too short');

    const version = bytes[0];
    const params: AesGcmParams = { name: 'AES-GCM', iv: bytes.subarray(1, 1 + IV_LENGTH) };
    if (version === CONTENT_V2) {
      if (path === undefined) throw new Error('Encrypted data is bound to a path');
      params.additionalData = contentAad(path);
    } else if (version !== CONTENT_V1 || requireV2) {
      throw new Error(`Unsupported encryption format: ${version}`);
    }

    try {
      return await crypto.subtle.decrypt(params, key, bytes.subarray(1 + IV_LENGTH));
    } catch {
      throw new Error('Decryption failed: data corrupted, moved, or encrypted with another key');
    }
  }

  async hashContent(data: ArrayBuffer): Promise<string> {
    return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
  }

  // --- Names (deterministic authenticated encryption, SIV built from HMAC-SHA256 and AES-CTR) ---

  /**
   * Encrypts one path segment. The result depends on the parent folder's plaintext path, so equal
   * names in different folders look unrelated and an entry moved to another folder fails to decode.
   */
  async encryptName(parentPath: string, name: string): Promise<string> {
    const { mac, ctr } = this.requireNameKeys();
    const plain = encoder.encode(name);
    const siv = await this.nameSiv(mac, parentPath, plain);
    const padded = pad16(plain);
    const cipher = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-CTR', counter: sivCounter(siv), length: 64 }, ctr, padded
    ));
    const out = new Uint8Array(SIV_LENGTH + cipher.length);
    out.set(siv);
    out.set(cipher, SIV_LENGTH);
    return bytesToBase64Url(out);
  }

  /** Returns the plaintext name, or null if the entry was not written by this key for this folder. */
  async decryptName(parentPath: string, encoded: string): Promise<string | null> {
    const { mac, ctr } = this.requireNameKeys();
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    let bytes: Bytes;
    try {
      bytes = base64UrlToBytes(encoded);
    } catch {
      return null;
    }
    if (bytes.length < SIV_LENGTH + 16 || (bytes.length - SIV_LENGTH) % 16 !== 0) return null;

    const siv = bytes.slice(0, SIV_LENGTH);
    const padded = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-CTR', counter: sivCounter(siv), length: 64 }, ctr, bytes.subarray(SIV_LENGTH)
    ));
    const plain = unpad16(padded);
    if (!plain) return null;
    const expected = await this.nameSiv(mac, parentPath, plain);
    if (!constantTimeEqual(expected, siv)) return null;
    try {
      return strictDecoder.decode(plain);
    } catch {
      return null;
    }
  }

  // --- Internals ---

  private async loadFromWrapped(wrappingKey: CryptoKey, wrapped: Bytes, iv: Bytes): Promise<void> {
    const wrap = { name: 'AES-GCM', iv };
    const master = await crypto.subtle.unwrapKey(
      'raw', wrapped, wrappingKey, wrap, { name: 'AES-GCM', length: KEY_LENGTH }, false, ['encrypt', 'decrypt']
    );
    const handle = await crypto.subtle.unwrapKey(
      'raw', wrapped, wrappingKey, wrap, { name: 'AES-GCM', length: KEY_LENGTH }, true, ['encrypt', 'decrypt']
    );
    const ikm = await crypto.subtle.unwrapKey(
      'raw', wrapped, wrappingKey, wrap, 'HKDF', false, ['deriveKey']
    );
    const hkdf = (info: string): HkdfParams => ({
      name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('egds/hkdf/v1'), info: encoder.encode(info),
    });
    const hmac = { name: 'HMAC', hash: 'SHA-256', length: 256 };
    const nameMac = await crypto.subtle.deriveKey(hkdf('egds/name-mac/v1'), ikm, hmac, false, ['sign']);
    const nameCtr = await crypto.subtle.deriveKey(
      hkdf('egds/name-ctr/v1'), ikm, { name: 'AES-CTR', length: 256 }, false, ['encrypt', 'decrypt']
    );
    const keyIdKey = await crypto.subtle.deriveKey(hkdf('egds/key-id/v1'), ikm, hmac, false, ['sign']);
    const keyId = bytesToHex(new Uint8Array(
      await crypto.subtle.sign('HMAC', keyIdKey, encoder.encode('egds-key-id'))
    ).subarray(0, 16));

    this.masterKey = master;
    this.wrapHandle = handle;
    this.nameMacKey = nameMac;
    this.nameCtrKey = nameCtr;
    this.keyId = keyId;
  }

  private keyFile(salt: Bytes, iv: Bytes, wrapped: Bytes): KeyFileData {
    return {
      version: 1,
      kdf: { algorithm: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: bytesToBase64(salt) },
      masterKey: { algorithm: 'AES-256-GCM', iv: bytesToBase64(iv), data: bytesToBase64(wrapped) },
    };
  }

  private requireMaster(): CryptoKey {
    if (!this.masterKey) throw new Error('Master key is locked');
    return this.masterKey;
  }

  private requireNameKeys(): { mac: CryptoKey; ctr: CryptoKey } {
    if (!this.nameMacKey || !this.nameCtrKey) throw new Error('Master key is locked');
    return { mac: this.nameMacKey, ctr: this.nameCtrKey };
  }

  private async nameSiv(mac: CryptoKey, parentPath: string, name: Bytes): Promise<Bytes> {
    const label = encoder.encode('egds-name-v1\0');
    const parent = encoder.encode(parentPath);
    const input = new Uint8Array(label.length + 4 + parent.length + name.length);
    input.set(label);
    new DataView(input.buffer).setUint32(label.length, parent.length);
    input.set(parent, label.length + 4);
    input.set(name, label.length + 4 + parent.length);
    return new Uint8Array(await crypto.subtle.sign('HMAC', mac, input)).slice(0, SIV_LENGTH);
  }

  private async deriveKey(password: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
    const passwordKey = await crypto.subtle.importKey(
      'raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      passwordKey,
      { name: 'AES-GCM', length: KEY_LENGTH },
      false,
      ['wrapKey', 'unwrapKey']
    );
  }
}

export function validateKeyData(value: unknown): asserts value is KeyFileData {
  const fail = () => { throw new Error('Unsupported or damaged key data'); };
  if (!value || typeof value !== 'object') fail();
  const data = value as Partial<KeyFileData>;
  const kdf = data.kdf;
  const master = data.masterKey;
  if (data.version !== 1 || !kdf || !master) return fail();
  if (kdf.algorithm !== 'PBKDF2' || kdf.hash !== 'SHA-256') fail();
  if (!Number.isInteger(kdf.iterations) || kdf.iterations < MIN_ITERATIONS || kdf.iterations > MAX_ITERATIONS) fail();
  if (master.algorithm !== 'AES-256-GCM') fail();
  for (const field of [kdf.salt, master.iv, master.data]) {
    if (typeof field !== 'string' || !field || !/^[A-Za-z0-9+/]+=*$/.test(field)) fail();
  }
}

function contentAad(path: string): Bytes {
  return encoder.encode(`egds-content-v2\0${path}`);
}

function sivCounter(siv: Bytes): Bytes {
  // RFC 5297 §2.6: clear the 31st and 63rd bits so the counter cannot carry into the SIV's upper half.
  const counter = siv.slice();
  counter[8] &= 0x7f;
  counter[12] &= 0x7f;
  return counter;
}

/** ISO/IEC 7816-4 padding to a multiple of 16 bytes: hides exact name length within a block. */
function pad16(data: Bytes): Bytes {
  const length = (Math.floor(data.length / 16) + 1) * 16;
  const out = new Uint8Array(length);
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

function unpad16(data: Bytes): Bytes | null {
  let i = data.length - 1;
  while (i >= 0 && data[i] === 0) i--;
  if (i < 0 || data[i] !== 0x80 || data.length - i > 16) return null;
  return data.slice(0, i);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Bytes {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(text: string): Bytes {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  return base64ToBytes(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
