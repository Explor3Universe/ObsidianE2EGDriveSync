// Test harness: builds src/*.ts with esbuild and provides fakes for Obsidian, the vault and Google Drive.
const { createHash, webcrypto } = require('node:crypto');
const { Module } = require('node:module');
const esbuild = require('esbuild');

if (!globalThis.crypto) globalThis.crypto = webcrypto;
globalThis.window = globalThis;

class TFile {
  constructor(path, data) {
    this.path = path;
    this.name = path.split('/').pop();
    this.data = Buffer.from(data);
    this.stat = { mtime: Date.now(), size: this.data.length };
  }
}

class Notice {
  constructor(message) { this.message = message; Notice.shown.push(String(message)); }
  setMessage(message) { this.message = message; return this; }
  hide() {}
}
Notice.shown = [];

const obsidian = {
  TFile,
  Notice,
  Modal: class {},
  Setting: class {},
  PluginSettingTab: class { update() {} refreshDomState() {} },
  Plugin: class {},
  normalizePath: (p) => p,
  requestUrl: (...args) => obsidian.requestUrlImpl(...args),
  requestUrlImpl: async () => { throw new Error('requestUrl not mocked'); },
};

function load(file) {
  const built = esbuild.buildSync({
    entryPoints: [`src/${file}.ts`], bundle: true, platform: 'node', format: 'cjs',
    external: ['obsidian'], write: false, target: 'es2022',
  });
  const mod = new Module(file, module);
  mod.require = (name) => name === 'obsidian' ? obsidian : require(name);
  mod._compile(built.outputFiles[0].text, `${file}.js`);
  return mod.exports;
}

const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const FOLDER = 'application/vnd.google-apps.folder';

/** In-memory Google Drive with real folders, IDs, checksums, trash and appProperties. */
class FakeDrive {
  constructor() {
    this.items = new Map();
    this.seq = 0;
    this.calls = [];
    this.hooks = {};
  }

  add({ name, parent = 'root', folder = false, bytes = Buffer.alloc(0) }) {
    const id = `f${++this.seq}`;
    this.items.set(id, {
      id, name, parent, mimeType: folder ? FOLDER : 'application/octet-stream',
      bytes: Buffer.from(bytes), md5Checksum: folder ? undefined : md5(bytes), trashed: false,
      created: this.seq, appProperties: {}, size: String(Buffer.from(bytes).length),
    });
    return id;
  }

  meta(item) {
    return {
      id: item.id, name: item.name, mimeType: item.mimeType, md5Checksum: item.md5Checksum,
      createdTime: `2026-01-01T00:00:${String(item.created).padStart(6, '0')}Z`,
      size: item.size, trashed: item.trashed, appProperties: { ...item.appProperties },
    };
  }

  live() {
    return [...this.items.values()].filter(i => !i.trashed).sort((a, b) => a.created - b.created);
  }

  children(parent) {
    return this.live().filter(i => i.parent === parent);
  }

  /** Returns the client object the SyncEngine talks to. */
  client() {
    const drive = this;
    const call = (name) => { drive.calls.push(name); };
    return {
      isConfigured: () => true,
      async getFile(id) {
        call('getFile');
        const item = drive.items.get(id);
        return item ? drive.meta(item) : null;
      },
      async findChildren(parent, name, folder) {
        call('findChildren');
        return drive.children(parent)
          .filter(i => i.name === name && (folder === undefined || (i.mimeType === FOLDER) === folder))
          .map(i => drive.meta(i));
      },
      async findOrCreateFolder(name, parent = 'root') {
        call('findOrCreateFolder');
        const found = drive.children(parent).filter(i => i.name === name && i.mimeType === FOLDER);
        if (found.length > 1 && parent === 'root') throw new Error('Multiple folders');
        if (found.length) return found[0].id;
        return drive.add({ name, parent, folder: true });
      },
      async listFiles(folderId) {
        call('listFiles');
        const result = drive.children(folderId).map(i => drive.meta(i));
        if (drive.hooks.afterList) {
          const hook = drive.hooks.afterList;
          drive.hooks.afterList = null;
          await hook();
        }
        return result;
      },
      async createFile(name, data, parent) {
        call('createFile');
        if (drive.hooks.createFile) await drive.hooks.createFile(name);
        return drive.meta(drive.items.get(drive.add({ name, parent, bytes: Buffer.from(data) })));
      },
      async updateContent(id, data) {
        call('updateContent');
        if (drive.hooks.updateContent) await drive.hooks.updateContent(id);
        const item = drive.items.get(id);
        item.bytes = Buffer.from(data);
        item.md5Checksum = md5(item.bytes);
        item.size = String(item.bytes.length);
        return drive.meta(item);
      },
      async setAppProperties(id, props) {
        call('setAppProperties');
        Object.assign(drive.items.get(id).appProperties, props);
      },
      async trashFile(id) {
        call('trashFile');
        drive.items.get(id).trashed = true;
      },
      async downloadFile(id) {
        call('downloadFile');
        const bytes = drive.items.get(id).bytes;
        return Uint8Array.from(bytes).buffer;
      },
    };
  }

  /** Plaintext-name view: path → item, for the plain-name mode. */
  tree(parent, base = '') {
    const out = new Map();
    for (const item of this.children(parent)) {
      const path = base ? `${base}/${item.name}` : item.name;
      if (item.mimeType === FOLDER) for (const [p, i] of this.tree(item.id, path)) out.set(p, i);
      else out.set(path, item);
    }
    return out;
  }
}

/** In-memory vault. With caseInsensitive, creating a path that differs only in case fails like on macOS. */
class FakeVault {
  constructor(files = {}, { caseInsensitive = false } = {}) {
    this.configDir = '.obsidian';
    this.files = new Map();
    this.folders = new Set();
    this.trashed = [];
    this.caseInsensitive = caseInsensitive;
    for (const [path, data] of Object.entries(files)) this.put(path, data);
  }

  put(path, data) {
    const file = new TFile(path, data);
    this.files.set(path, file);
    const parts = path.split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i++) this.folders.add(parts.slice(0, i).join('/'));
    return file;
  }

  text(path) { return this.files.get(path)?.data.toString(); }
  getFiles() { return [...this.files.values()]; }
  getFileByPath(path) { return this.files.get(path) ?? null; }
  getFolderByPath(path) { return this.folders.has(path) ? { path } : null; }
  async readBinary(file) {
    if (!this.files.has(file.path)) throw new Error(`ENOENT: ${file.path}`);
    return Uint8Array.from(file.data).buffer;
  }
  async modifyBinary(file, data) {
    file.data = Buffer.from(data);
    file.stat = { mtime: Date.now(), size: file.data.length };
  }
  async createBinary(path, data) {
    const clash = [...this.files.keys()].find(p => this.caseInsensitive ? p.toLowerCase() === path.toLowerCase() : p === path);
    if (clash) throw new Error('File already exists.');
    this.put(path, data);
  }
  async createFolder(path) {
    if (this.folders.has(path)) throw new Error('Folder already exists.');
    this.folders.add(path);
  }
  async trash(file) {
    this.files.delete(file.path);
    this.trashed.push(file.path);
  }
}

module.exports = { load, obsidian, Notice, TFile, FakeDrive, FakeVault, md5, FOLDER };
