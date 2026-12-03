import { requestUrl } from 'obsidian';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { createServer } from 'node:http';
import { DriveFile, PluginSettings } from './types';

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

interface DriveListResponse {
  files: DriveFile[];
  nextPageToken?: string;
}

/** Where the refresh token lives. The plugin backs this with Obsidian's secret storage. */
export interface TokenStore {
  getRefreshToken(): string;
  setRefreshToken(token: string): void;
}

export interface DriveAccount {
  id: string;
  email: string;
}

interface DriveRequest extends RequestUrlParam {
  /** Safe to repeat after a server error. Creates are not: a lost response may hide a created file. */
  idempotent?: boolean;
}

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,modifiedTime,createdTime,md5Checksum,size,trashed,appProperties';
const MAX_RETRIES = 5;
const AUTH_TIMEOUT_MS = 300000;

export class DriveError extends Error {
  constructor(readonly status: number, readonly reason: string, message: string) {
    super(message);
    this.name = 'DriveError';
  }
}

/** The refresh token is missing, expired or revoked: the user must reconnect. */
export class AuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

export class GoogleDriveClient {
  /** Base delay for retries; tests set it to 0. */
  static retryDelayMs = 1000;

  private settings: PluginSettings;
  private tokens: TokenStore;
  private accessToken = '';
  private tokenExpiry = 0;
  private refreshing: Promise<void> | null = null;
  private cancelAuth: ((error: Error) => void) | null = null;

  constructor(settings: PluginSettings, tokens: TokenStore) {
    this.settings = settings;
    this.tokens = tokens;
  }

  updateSettings(settings: PluginSettings): void {
    this.settings = settings;
  }

  isConfigured(): boolean {
    return !!(this.settings.googleClientId && this.tokens.getRefreshToken());
  }

  isAuthorizing(): boolean {
    return this.cancelAuth !== null;
  }

  /** Forgets the tokens on this device. */
  disconnect(): void {
    this.tokens.setRefreshToken('');
    this.accessToken = '';
    this.tokenExpiry = 0;
  }

  cancelAuthorization(): void {
    this.cancelAuth?.(new Error('Authorization cancelled'));
  }

  // --- OAuth 2.0 with loopback redirect and PKCE ---

  async authorize(): Promise<DriveAccount> {
    if (this.cancelAuth) throw new Error('Authorization is already in progress');
    const randomHex = (length: number) => Array.from(
      crypto.getRandomValues(new Uint8Array(length)),
      byte => byte.toString(16).padStart(2, '0')
    ).join('');
    const verifier = randomHex(32);
    const state = randomHex(16);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    return new Promise<DriveAccount>((resolve, reject) => {
      let finished = false;
      let exchanging = false;
      let timer: number | undefined;
      const finish = (error: Error | null, account?: DriveAccount) => {
        if (finished) return;
        finished = true;
        this.cancelAuth = null;
        if (timer !== undefined) window.clearTimeout(timer);
        if (server.listening) server.close();
        if (error) reject(error);
        else resolve(account!);
      };
      this.cancelAuth = (error) => finish(error);

      const server = createServer((req, res) => {
        const reply = (status: number, html: string) => {
          if (res.writableEnded) return;
          res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        };
        const requestUrlText = req.url;
        if (finished || exchanging || !requestUrlText) {
          reply(409, this.authPage('This authorization request is no longer active.', false));
          return;
        }

        void (async () => {
          try {
            const url = new URL(requestUrlText, 'http://127.0.0.1');
            if (url.pathname !== '/' || url.searchParams.get('state') !== state) {
              reply(400, this.authPage('Invalid authorization state.', false));
              return;
            }
            const error = url.searchParams.get('error');
            if (error) {
              reply(200, this.authPage(`Error: ${error}`, false));
              finish(new Error(`Google authorization failed: ${error}`));
              return;
            }
            const code = url.searchParams.get('code');
            if (!code) {
              reply(400, this.authPage('Missing authorization code.', false));
              return;
            }

            exchanging = true;
            if (timer !== undefined) window.clearTimeout(timer);
            const tokens = await this.exchangeCode(code, redirectUri(), verifier);
            if (finished) {
              reply(409, this.authPage('Authorization was cancelled in Obsidian.', false));
              return;
            }
            if (!tokens.refresh_token) throw new Error('Google did not return a refresh token; try connecting again');
            const account = await this.fetchAccount(tokens.access_token);
            if (finished) {
              reply(409, this.authPage('Authorization was cancelled in Obsidian.', false));
              return;
            }
            // Only a completed authorization replaces the tokens of the current account.
            this.accessToken = tokens.access_token;
            this.tokenExpiry = Date.now() + tokens.expires_in * 1000;
            this.tokens.setRefreshToken(tokens.refresh_token);
            reply(200, this.authPage('Authorization successful! You can close this tab.', true));
            finish(null, account);
          } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            reply(500, this.authPage(`Error: ${message}`, false));
            finish(e instanceof Error ? e : new Error(message));
          }
        })();
      });

      const redirectUri = (): string => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          throw new Error('Authorization callback server is not listening');
        }
        return `http://127.0.0.1:${address.port}`;
      };
      server.on('error', (error) => finish(error));
      server.listen(0, '127.0.0.1', () => {
        const params = new URLSearchParams({
          client_id: this.settings.googleClientId,
          redirect_uri: redirectUri(),
          response_type: 'code',
          scope: SCOPE,
          access_type: 'offline',
          prompt: 'consent',
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        });
        try {
          window.open(`${GOOGLE_AUTH_URL}?${params.toString()}`);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });

      timer = window.setTimeout(
        () => finish(new Error('Authorization timed out: no response within 5 minutes')), AUTH_TIMEOUT_MS
      );
    });
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private authPage(message: string, success: boolean): string {
    const color = success ? '#4caf50' : '#f44336';
    const icon = success ? '&#10004;' : '&#10008;';
    const safeMessage = this.escapeHtml(message);
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
      <style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;
      align-items:center;min-height:100vh;margin:0;background:#1e1e1e;color:#fff}
      .card{text-align:center;padding:3em;border-radius:12px;background:#2d2d2d}
      .icon{font-size:3em;color:${color}}</style></head>
      <body><div class="card"><div class="icon">${icon}</div>
      <h1>${safeMessage}</h1><p>Return to Obsidian.</p></div></body></html>`;
  }

  private async exchangeCode(code: string, redirectUri: string, verifier: string): Promise<TokenResponse> {
    const response = await requestUrl({
      url: GOOGLE_TOKEN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: this.settings.googleClientId,
        client_secret: this.settings.googleClientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }).toString(),
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Google rejected the authorization (${tokenError(response) || response.status})`);
    }
    return readToken(response.json);
  }

  private async fetchAccount(accessToken: string): Promise<DriveAccount> {
    const response = await requestUrl({
      url: `${DRIVE_API}/about?fields=${encodeURIComponent('user(permissionId,emailAddress)')}`,
      headers: { Authorization: `Bearer ${accessToken}` },
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Could not read the Google account (status ${response.status})`);
    }
    const user = (response.json as { user?: { permissionId?: unknown; emailAddress?: unknown } } | null)?.user;
    if (!user || typeof user.permissionId !== 'string') throw new Error('Invalid Google account response');
    return { id: user.permissionId, email: typeof user.emailAddress === 'string' ? user.emailAddress : '' };
  }

  // --- Tokens ---

  async ensureToken(): Promise<void> {
    if (this.accessToken && Date.now() < this.tokenExpiry - 60000) return;
    if (!this.tokens.getRefreshToken()) throw new AuthExpiredError('Google Drive is not connected');
    if (!this.refreshing) {
      this.refreshing = this.refreshAccessToken().finally(() => { this.refreshing = null; });
    }
    await this.refreshing;
  }

  private async refreshAccessToken(): Promise<void> {
    let response: RequestUrlResponse | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await requestUrl({
          url: GOOGLE_TOKEN_URL,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: this.settings.googleClientId,
            client_secret: this.settings.googleClientSecret,
            refresh_token: this.tokens.getRefreshToken(),
            grant_type: 'refresh_token',
          }).toString(),
          throw: false,
        });
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw error;
        await sleep(backoff(attempt));
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
        await sleep(backoff(attempt, response));
        continue;
      }
      break;
    }

    if (response.status === 400 || response.status === 401) {
      const error = tokenError(response);
      if (error === 'invalid_grant') {
        this.disconnect();
        throw new AuthExpiredError('Google authorization expired or was revoked. Reconnect Google Drive in settings.');
      }
      if (error === 'invalid_client' || error === 'unauthorized_client') {
        throw new AuthExpiredError('Google rejected the client ID or client secret. Check them in settings.');
      }
    }
    if (response.status < 200 || response.status >= 300) {
      throw new DriveError(response.status, tokenError(response), `Token refresh failed (status ${response.status})`);
    }

    const data = readToken(response.json);
    this.accessToken = data.access_token;
    this.tokenExpiry = Date.now() + data.expires_in * 1000;
    if (data.refresh_token) this.tokens.setRefreshToken(data.refresh_token);
  }

  // --- Requests ---

  private async request(params: DriveRequest): Promise<RequestUrlResponse> {
    const { idempotent, ...request } = params;
    let authRetried = false;
    for (let attempt = 0; ; attempt++) {
      await this.ensureToken();
      let response: RequestUrlResponse;
      try {
        response = await requestUrl({
          ...request,
          headers: { ...request.headers, Authorization: `Bearer ${this.accessToken}` },
          throw: false,
        });
      } catch (error) {
        if (idempotent && attempt < MAX_RETRIES) {
          await sleep(backoff(attempt));
          continue;
        }
        throw error;
      }

      if (response.status >= 200 && response.status < 300) return response;
      if (response.status === 401 && !authRetried) {
        authRetried = true;
        this.accessToken = '';
        attempt--;
        continue;
      }
      const { reason, message } = driveError(response);
      const rateLimited = response.status === 429 ||
        (response.status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(reason));
      if ((rateLimited || (idempotent && response.status >= 500)) && attempt < MAX_RETRIES) {
        await sleep(backoff(attempt, response));
        continue;
      }
      if (response.status === 403 && reason === 'storageQuotaExceeded') {
        throw new DriveError(403, reason, 'Google Drive storage is full');
      }
      throw new DriveError(response.status, reason,
        `Google Drive request failed (status ${response.status}${message ? `: ${message}` : ''})`);
    }
  }

  // --- Files and folders ---

  async getFile(fileId: string): Promise<DriveFile | null> {
    assertId(fileId);
    try {
      const response = await this.request({
        url: `${DRIVE_API}/files/${fileId}?fields=${FILE_FIELDS}`,
        idempotent: true,
      });
      return readDriveFile(response.json);
    } catch (error) {
      if (error instanceof DriveError && error.status === 404) return null;
      throw error;
    }
  }

  /** Lists the non-trashed children of a folder with this exact name, oldest first. */
  async findChildren(parentId: string, name: string, folder?: boolean): Promise<DriveFile[]> {
    assertId(parentId);
    const escapedName = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let q = `name = '${escapedName}' and trashed = false and '${parentId}' in parents`;
    if (folder === true) q += ` and mimeType = '${FOLDER_MIME}'`;
    if (folder === false) q += ` and mimeType != '${FOLDER_MIME}'`;
    // Drive may match names regardless of letter case; only an exact match counts.
    return (await this.list(q)).filter(file => file.name === name);
  }

  async findOrCreateFolder(name: string, parentId = 'root'): Promise<string> {
    const found = await this.findChildren(parentId, name, true);
    if (found.length > 1 && parentId === 'root') {
      throw new Error(`Multiple Google Drive folders named "${name}"; rename or remove the extra one`);
    }
    if (found.length > 0) return found[0].id;

    const create = await this.request({
      url: `${DRIVE_API}/files?fields=${FILE_FIELDS}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return readDriveFile(create.json).id;
  }

  /** Lists every non-trashed child of a folder, oldest first. */
  async listFiles(folderId: string): Promise<DriveFile[]> {
    assertId(folderId);
    return this.list(`'${folderId}' in parents and trashed = false`);
  }

  private async list(q: string): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        pageSize: '1000',
        orderBy: 'createdTime',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const response = await this.request({ url: `${DRIVE_API}/files?${params.toString()}`, idempotent: true });
      const page = readDriveList(response.json);
      files.push(...page.files);
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  async createFile(name: string, data: ArrayBuffer, parentId: string): Promise<DriveFile> {
    assertId(parentId);
    const boundary = `egds-${Array.from(crypto.getRandomValues(new Uint8Array(16)),
      b => b.toString(16).padStart(2, '0')).join('')}`;
    const response = await this.request({
      url: `${DRIVE_UPLOAD}/files?uploadType=multipart&fields=${FILE_FIELDS}`,
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: buildMultipartBody(boundary, { name, parents: [parentId] }, data),
    });
    return readDriveFile(response.json);
  }

  /** Replaces a file's content without touching its name or location. */
  async updateContent(fileId: string, data: ArrayBuffer): Promise<DriveFile> {
    assertId(fileId);
    const response = await this.request({
      url: `${DRIVE_UPLOAD}/files/${fileId}?uploadType=media&fields=${FILE_FIELDS}`,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: data,
      idempotent: true,
    });
    return readDriveFile(response.json);
  }

  async setAppProperties(fileId: string, appProperties: Record<string, string>): Promise<void> {
    assertId(fileId);
    await this.request({
      url: `${DRIVE_API}/files/${fileId}?fields=id`,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appProperties }),
      idempotent: true,
    });
  }

  /** Moves a file to the Drive trash, where it stays recoverable for 30 days. */
  async trashFile(fileId: string): Promise<void> {
    assertId(fileId);
    await this.request({
      url: `${DRIVE_API}/files/${fileId}?fields=id`,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
      idempotent: true,
    });
  }

  async downloadFile(fileId: string): Promise<ArrayBuffer> {
    assertId(fileId);
    const response = await this.request({ url: `${DRIVE_API}/files/${fileId}?alt=media`, idempotent: true });
    return response.arrayBuffer;
  }
}

// --- Helpers ---

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

/** Exponential backoff with jitter; honours Retry-After (in seconds) up to one minute. */
function backoff(attempt: number, response?: RequestUrlResponse): number {
  const base = GoogleDriveClient.retryDelayMs;
  if (base === 0) return 0;
  const retryAfter = Number(response?.headers?.['retry-after'] ?? response?.headers?.['Retry-After']);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 60000);
  return Math.min(base * 2 ** attempt, 32000) + Math.random() * base;
}

function assertId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid Google Drive ID');
}

function safeJson(response: RequestUrlResponse): unknown {
  try {
    return response.json as unknown;
  } catch {
    return null;
  }
}

function tokenError(response: RequestUrlResponse): string {
  const data = safeJson(response) as { error?: unknown } | null;
  return typeof data?.error === 'string' ? data.error : '';
}

function driveError(response: RequestUrlResponse): { reason: string; message: string } {
  const data = safeJson(response) as {
    error?: { message?: unknown; errors?: Array<{ reason?: unknown }> };
  } | null;
  const reason = data?.error?.errors?.[0]?.reason;
  const message = data?.error?.message;
  return {
    reason: typeof reason === 'string' ? reason : '',
    message: typeof message === 'string' ? message : '',
  };
}

function readToken(value: unknown): TokenResponse {
  if (!value || typeof value !== 'object') throw new Error('Invalid token response');
  const data = value as Record<string, unknown>;
  if (typeof data.access_token !== 'string' || typeof data.expires_in !== 'number') {
    throw new Error('Invalid token response');
  }
  return {
    access_token: data.access_token,
    expires_in: data.expires_in,
    refresh_token: typeof data.refresh_token === 'string' ? data.refresh_token : undefined,
  };
}

function readDriveFile(value: unknown): DriveFile {
  if (!value || typeof value !== 'object') throw new Error('Invalid Google Drive response');
  const data = value as Record<string, unknown>;
  if (typeof data.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(data.id) ||
      typeof data.name !== 'string') {
    throw new Error('Invalid Google Drive response');
  }
  let appProperties: Record<string, string> | undefined;
  if (data.appProperties && typeof data.appProperties === 'object') {
    appProperties = {};
    for (const [key, val] of Object.entries(data.appProperties as Record<string, unknown>)) {
      if (typeof val === 'string') appProperties[key] = val;
    }
  }
  return {
    id: data.id,
    name: data.name,
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : 'application/octet-stream',
    modifiedTime: typeof data.modifiedTime === 'string' ? data.modifiedTime : undefined,
    createdTime: typeof data.createdTime === 'string' ? data.createdTime : undefined,
    md5Checksum: typeof data.md5Checksum === 'string' ? data.md5Checksum : undefined,
    size: typeof data.size === 'string' ? data.size : undefined,
    trashed: data.trashed === true,
    appProperties,
  };
}

function readDriveList(value: unknown): DriveListResponse {
  if (!value || typeof value !== 'object') throw new Error('Invalid Google Drive file listing');
  const data = value as Record<string, unknown>;
  if (!Array.isArray(data.files)) throw new Error('Invalid Google Drive file listing');
  return {
    files: data.files.map(item => {
      try {
        return readDriveFile(item);
      } catch {
        throw new Error('Invalid Google Drive file listing');
      }
    }),
    nextPageToken: typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined,
  };
}

function buildMultipartBody(
  boundary: string,
  metadata: { name: string; parents: string[] },
  fileData: ArrayBuffer
): ArrayBuffer {
  const header = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const footer = `\r\n--${boundary}--`;
  const headerBytes = new TextEncoder().encode(header);
  const footerBytes = new TextEncoder().encode(footer);
  const result = new Uint8Array(headerBytes.length + fileData.byteLength + footerBytes.length);
  result.set(headerBytes, 0);
  result.set(new Uint8Array(fileData), headerBytes.length);
  result.set(footerBytes, headerBytes.length + fileData.byteLength);
  return result.buffer;
}
