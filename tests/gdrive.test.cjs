const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { load, obsidian } = require('./harness.cjs');

const { GoogleDriveClient, AuthExpiredError, DriveError } = load('gdrive');
GoogleDriveClient.retryDelayMs = 0;

const json = (status, body, headers = {}) => ({
  status, headers, text: JSON.stringify(body), arrayBuffer: new ArrayBuffer(0),
  get json() { return body; },
});
const tokenOk = (extra = {}) => json(200, { access_token: 'access', expires_in: 3600, ...extra });

function client(refresh = 'refresh') {
  const store = { token: refresh };
  const settings = { googleClientId: 'cid', googleClientSecret: 'secret' };
  const drive = new GoogleDriveClient(settings, {
    getRefreshToken: () => store.token,
    setRefreshToken: (t) => { store.token = t; },
  });
  return { drive, store, settings };
}

let calls;
function route(handler) {
  calls = [];
  obsidian.requestUrlImpl = async (req) => {
    calls.push(req);
    if (req.url.startsWith('https://oauth2.googleapis.com/token')) return handler.token ? handler.token(req) : tokenOk();
    return handler.api(req);
  };
}

beforeEach(() => { calls = []; });

test('a 401 forces one token refresh and retries the request', async () => {
  const { drive } = client();
  let first = true;
  route({ api: () => {
    if (first) { first = false; return json(401, { error: { message: 'expired' } }); }
    return json(200, { files: [] });
  } });
  assert.deepEqual(await drive.listFiles('folder1'), []);
  assert.equal(calls.filter(c => c.url.includes('/token')).length, 2);
});

test('rate limits and server errors are retried; creates are not retried on 5xx', async () => {
  const { drive } = client();
  let n = 0;
  route({ api: () => (++n < 3 ? json(429, {}) : json(200, { files: [] })) });
  await drive.listFiles('folder1');
  assert.equal(n, 3);

  n = 0;
  route({ api: () => (++n < 2 ? json(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }) : json(200, { files: [] })) });
  await drive.listFiles('folder1');
  assert.equal(n, 2);

  n = 0;
  route({ api: () => { n++; return json(503, {}); } });
  await assert.rejects(drive.createFile('x', new ArrayBuffer(1), 'folder1'), DriveError);
  assert.equal(n, 1);
});

test('an expired or revoked refresh token asks the user to reconnect and forgets it', async () => {
  const { drive, store } = client();
  route({ token: () => json(400, { error: 'invalid_grant' }), api: () => json(200, {}) });
  await assert.rejects(drive.listFiles('folder1'), (e) => e instanceof AuthExpiredError && /Reconnect/.test(e.message));
  assert.equal(store.token, '');
  assert.equal(drive.isConfigured(), false);
});

test('concurrent requests share one token refresh, and a rotated refresh token is kept', async () => {
  const { drive, store } = client();
  route({ token: () => tokenOk({ refresh_token: 'rotated' }), api: () => json(200, { files: [] }) });
  await Promise.all([drive.listFiles('a1'), drive.listFiles('b2'), drive.listFiles('c3')]);
  assert.equal(calls.filter(c => c.url.includes('/token')).length, 1);
  assert.equal(store.token, 'rotated');
});

test('listings follow every page and reject malformed responses', async () => {
  const { drive } = client();
  route({ api: (req) => {
    const token = new URL(req.url).searchParams.get('pageToken');
    return token ? json(200, { files: [{ id: 'b', name: 'B', mimeType: 'x' }] })
      : json(200, { files: [{ id: 'a', name: 'A', mimeType: 'x' }], nextPageToken: 'p2' });
  } });
  assert.deepEqual((await drive.listFiles('folder1')).map(f => f.id), ['a', 'b']);

  route({ api: () => json(200, { nextPageToken: '' }) });
  await assert.rejects(drive.listFiles('folder1'), /Invalid Google Drive file listing/);
});

test('folder lookup pages through results before creating a folder', async () => {
  const { drive } = client();
  route({ api: (req) => {
    if (req.method === 'POST') throw new Error('must not create');
    const url = new URL(req.url);
    assert.match(url.searchParams.get('q'), /'root' in parents/);
    return url.searchParams.get('pageToken')
      ? json(200, { files: [{ id: 'found', name: 'Vault', mimeType: 'application/vnd.google-apps.folder' }] })
      : json(200, { files: [], nextPageToken: 'more' });
  } });
  assert.equal(await drive.findOrCreateFolder('Vault'), 'found');
});

test('IDs are validated before they reach a query or URL', async () => {
  const { drive } = client();
  route({ api: () => json(200, { files: [] }) });
  await assert.rejects(drive.listFiles("x' or '1'='1"), /Invalid Google Drive ID/);
  await assert.rejects(drive.downloadFile('../../etc'), /Invalid Google Drive ID/);
  assert.equal(calls.length, 0);
});

test('content updates send only bytes, never a new name', async () => {
  const { drive } = client();
  route({ api: () => json(200, { id: 'abc', name: 'kept', md5Checksum: 'm' }) });
  await drive.updateContent('abc', new Uint8Array([1, 2, 3]).buffer);
  const req = calls.find(c => c.method === 'PATCH');
  assert.match(req.url, /uploadType=media/);
  assert.equal(req.body.byteLength, 3);
});

test('a missing file is reported as null, other errors are thrown', async () => {
  const { drive } = client();
  route({ api: () => json(404, { error: { message: 'not found' } }) });
  assert.equal(await drive.getFile('gone'), null);
  route({ api: () => json(403, { error: { errors: [{ reason: 'storageQuotaExceeded' }] } }) });
  await assert.rejects(drive.updateContent('abc', new ArrayBuffer(1)), /storage is full/);
});

test('OAuth loopback checks state, uses PKCE, stores the refresh token and returns the account', async () => {
  const { drive, store } = client('');
  let opened;
  let invalidStatus;
  globalThis.open = (url) => {
    opened = new URL(url);
    const redirect = new URL(opened.searchParams.get('redirect_uri'));
    void (async () => {
      const invalid = new URL(redirect);
      invalid.searchParams.set('state', 'wrong-state');
      invalid.searchParams.set('code', 'bad-code');
      invalidStatus = (await fetch(invalid)).status;
      redirect.searchParams.set('state', opened.searchParams.get('state'));
      redirect.searchParams.set('code', 'good-code');
      await fetch(redirect);
    })();
  };
  route({
    token: (req) => {
      const body = new URLSearchParams(req.body);
      assert.equal(body.get('code'), 'good-code');
      const hash = createHash('sha256').update(body.get('code_verifier')).digest('base64url');
      assert.equal(opened.searchParams.get('code_challenge'), hash);
      return tokenOk({ refresh_token: 'new-refresh' });
    },
    api: (req) => {
      assert.match(req.url, /\/about\?/);
      return json(200, { user: { permissionId: 'acct-1', emailAddress: 'me@example.com' } });
    },
  });
  const account = await drive.authorize();
  assert.equal(invalidStatus, 400);
  assert.deepEqual(account, { id: 'acct-1', email: 'me@example.com' });
  assert.equal(store.token, 'new-refresh');
  assert.equal(drive.isAuthorizing(), false);
  delete globalThis.open;
});

test('a pending authorization can be cancelled', async () => {
  const { drive } = client('');
  globalThis.open = () => {};
  const pending = drive.authorize();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(drive.isAuthorizing(), true);
  drive.cancelAuthorization();
  await assert.rejects(pending, /cancelled/);
  assert.equal(drive.isAuthorizing(), false);
  delete globalThis.open;
});

test('name lookups ignore Drive matches that differ only in letter case', async () => {
  const { drive } = client();
  let created = false;
  route({ api: (req) => {
    if (req.method === 'POST') { created = true; return json(200, { id: 'newfolder', name: 'Vault' }); }
    return json(200, { files: [{ id: 'lower', name: 'vault', mimeType: 'application/vnd.google-apps.folder' }] });
  } });
  assert.equal(await drive.findOrCreateFolder('Vault'), 'newfolder');
  assert.equal(created, true);
});

test('a failed authorization keeps using the current account', async () => {
  const { drive, store } = client('old-refresh');
  globalThis.open = (url) => {
    const opened = new URL(url);
    const redirect = new URL(opened.searchParams.get('redirect_uri'));
    redirect.searchParams.set('state', opened.searchParams.get('state'));
    redirect.searchParams.set('code', 'code');
    void fetch(redirect);
  };
  route({
    token: (req) => new URLSearchParams(req.body).get('grant_type') === 'authorization_code'
      ? tokenOk({ access_token: 'other-account', refresh_token: 'other-refresh' }) : tokenOk({ access_token: 'own' }),
    api: (req) => (req.url.includes('/about') ? json(500, {}) : json(200, { files: [] })),
  });
  await assert.rejects(drive.authorize(), /Could not read the Google account/);
  assert.equal(store.token, 'old-refresh');
  await drive.listFiles('folder1');
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer own');
  delete globalThis.open;
});
