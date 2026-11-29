'use strict';

/*
 * Drive Vault Sync
 * ----------------
 * Two-way vault sync through your own Google Drive, for Obsidian desktop and mobile.
 * Plain JavaScript, no build step: this file is the plugin.
 *
 * How it works
 *  - Auth: Google OAuth "device flow" (scope drive.file). The plugin shows a code, you approve it
 *    once per device on google.com/device. A refresh token is stored in this plugin's data.json.
 *  - The plugin only sees files it created itself (drive.file scope). It keeps your vault in one
 *    Drive folder and mirrors the folder structure.
 *  - Change detection uses content hashes plus a manifest of the state at the last successful sync,
 *    not wall-clock timestamps, so clock differences between phone and computer cannot cause
 *    overwrites. If only one side changed a file, that side wins. If both changed, you are asked.
 */

const obsidian = require('obsidian');
const { Plugin, PluginSettingTab, Setting, Modal, Notice, TFile, Platform, requestUrl, debounce } = obsidian;

const PLUGIN_ID = 'drive-vault-sync';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,md5Checksum,size,modifiedTime';
const TEXT_EXT = new Set(['md', 'txt', 'json', 'csv', 'canvas', 'css', 'js', 'ts', 'html', 'htm', 'xml', 'yml', 'yaml', 'toml', 'ini', 'log', 'tex', 'bib']);

const DEFAULT_SETTINGS = {
  clientId: '',
  clientSecret: '',
  refreshToken: '',
  driveFolderName: '',
  autoSyncSeconds: 60,
  syncOnStartup: true,
  syncOnFocus: true,
  syncAfterEdit: true,
  syncConfigFolder: false,
  excludePaths: '',
  maxFileSizeMB: 50,
};

/* ------------------------------------------------------------------ utilities */

const enc = (s) => new TextEncoder().encode(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const formEncode = (o) => Object.keys(o).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(o[k])).join('&');

function safeJson(r) {
  try { return r.json; } catch (e) { return null; }
}
function safeText(r) {
  try { return r.text; } catch (e) { return ''; }
}
function dirname(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}
function basename(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}
function extname(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i + 1).toLowerCase() : '';
}
function underPrefix(path, prefix) {
  return path === prefix || path.startsWith(prefix + '/');
}
function fmtTime(ms) {
  try { return new Date(ms).toLocaleString(); } catch (e) { return '?'; }
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
function sigOf(f) {
  return f.md5Checksum || 's' + (f.size || 0);
}
function byCreated(a, b) {
  const x = a.createdTime || '';
  const y = b.createdTime || '';
  if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
function hex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}
function toB64(str) {
  let bin = '';
  enc(str).forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function fromB64(b64) {
  const bin = atob(b64.trim());
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function fallbackHash(bytes) {
  let h1 = 0xdeadbeef ^ bytes.length;
  let h2 = 0x41c6ce57 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'f' + (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

async function hashBuffer(buf) {
  const bytes = new Uint8Array(buf);
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    }
  } catch (e) { /* fall through */ }
  return fallbackHash(bytes);
}

async function runPool(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

function multipartBody(boundary, meta, buf) {
  const head = enc('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + boundary + '\r\nContent-Type: application/octet-stream\r\n\r\n');
  const tail = enc('\r\n--' + boundary + '--');
  const data = new Uint8Array(buf);
  const out = new Uint8Array(head.length + data.length + tail.length);
  out.set(head, 0);
  out.set(data, head.length);
  out.set(tail, head.length + data.length);
  return out.buffer;
}

function isSyncablePath(path, opt) {
  const name = basename(path);
  if (name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini') return false;
  if (underPrefix(path, opt.configDir)) {
    if (!opt.syncConfig) return false;
    const rel = path === opt.configDir ? '' : path.slice(opt.configDir.length + 1);
    if (/^workspace[^/]*\.json$/.test(rel)) return false;
    if (underPrefix(rel, 'cache')) return false;
    if (underPrefix(rel, 'plugins/' + PLUGIN_ID)) return false; // never sync our own folder (holds the token)
  } else if (path.split('/').some((seg) => seg.startsWith('.'))) {
    return false;
  }
  for (const ex of opt.excludes) if (underPrefix(path, ex)) return false;
  return true;
}

function conflictCopyPath(path, n) {
  const d = dirname(path);
  const b = basename(path);
  const dot = b.lastIndexOf('.');
  const name = dot > 0 ? b.slice(0, dot) : b;
  const ext = dot > 0 ? b.slice(dot) : '';
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '-');
  return (d ? d + '/' : '') + name + ' (Drive copy ' + stamp + (n > 1 ? ' ' + n : '') + ')' + ext;
}

class AuthError extends Error {}
class DriveError extends Error {
  constructor(status, text) {
    super('Drive API ' + status + ': ' + String(text || '').slice(0, 200));
    this.status = status;
  }
}

/* ------------------------------------------------------------------ Google auth (device flow) */

async function requestDeviceCode(clientId) {
  const r = await requestUrl({
    url: 'https://oauth2.googleapis.com/device/code',
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded',
    body: formEncode({ client_id: clientId, scope: DRIVE_SCOPE }),
    throw: false,
  });
  const j = safeJson(r);
  if (r.status !== 200 || !j || !j.device_code) {
    const msg = (j && (j.error_description || j.error)) || 'HTTP ' + r.status;
    const hint = /invalid_client|unauthorized_client|invalid_request/.test(JSON.stringify(j || {}))
      ? ' (the OAuth client type must be "TVs and Limited Input devices")'
      : '';
    throw new Error('Google refused the request: ' + msg + hint);
  }
  return j;
}

async function pollDeviceToken(settings, deviceCode) {
  const r = await requestUrl({
    url: 'https://oauth2.googleapis.com/token',
    method: 'POST',
    contentType: 'application/x-www-form-urlencoded',
    body: formEncode({
      client_id: settings.clientId.trim(),
      client_secret: settings.clientSecret.trim(),
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
    throw: false,
  });
  return { status: r.status, json: safeJson(r) || {} };
}

/* ------------------------------------------------------------------ Drive client */

class DriveClient {
  constructor(plugin) {
    this.plugin = plugin;
    this.accessToken = '';
    this.expiresAt = 0;
  }

  get s() { return this.plugin.data.settings; }

  isConfigured() {
    return !!(this.s.clientId && this.s.clientSecret && this.s.refreshToken);
  }

  setAccess(token, expiresIn) {
    this.accessToken = token || '';
    this.expiresAt = Date.now() + (expiresIn || 3600) * 1000;
  }

  async token() {
    if (this.accessToken && Date.now() < this.expiresAt - 60000) return this.accessToken;
    let r;
    try {
      r = await requestUrl({
        url: 'https://oauth2.googleapis.com/token',
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded',
        body: formEncode({
          client_id: this.s.clientId.trim(),
          client_secret: this.s.clientSecret.trim(),
          refresh_token: this.s.refreshToken,
          grant_type: 'refresh_token',
        }),
        throw: false,
      });
    } catch (e) {
      throw new Error('Network error while refreshing login: ' + (e && e.message ? e.message : e));
    }
    const j = safeJson(r);
    if (r.status !== 200 || !j || !j.access_token) {
      if (j && (j.error === 'invalid_grant' || j.error === 'invalid_client' || j.error === 'unauthorized_client')) {
        throw new AuthError('Google rejected the saved login (' + j.error + '). Open the plugin settings and connect again.');
      }
      throw new Error('Could not refresh Google login: HTTP ' + r.status + ' ' + safeText(r).slice(0, 150));
    }
    this.setAccess(j.access_token, j.expires_in);
    return this.accessToken;
  }

  async api(opts, attempt) {
    attempt = attempt || 0;
    const token = await this.token();
    const headers = Object.assign({}, opts.headers || {}, { Authorization: 'Bearer ' + token });
    let r;
    try {
      r = await requestUrl(Object.assign({}, opts, { headers, throw: false }));
    } catch (e) {
      if (attempt < 3) {
        await sleep(800 * Math.pow(2, attempt));
        return this.api(opts, attempt + 1);
      }
      throw new Error('Network error: ' + (e && e.message ? e.message : e));
    }
    if (r.status === 401 && attempt < 2) {
      this.accessToken = '';
      return this.api(opts, attempt + 1);
    }
    const rateLimited = r.status === 403 && /rateLimit|quotaExceeded/i.test(safeText(r));
    if ((r.status === 429 || r.status >= 500 || rateLimited) && attempt < 4) {
      await sleep(1000 * Math.pow(2, attempt));
      return this.api(opts, attempt + 1);
    }
    if (r.status < 200 || r.status >= 300) throw new DriveError(r.status, safeText(r));
    return r;
  }

  async listAll() {
    const files = [];
    let pageToken = '';
    const fields = 'nextPageToken,files(id,name,mimeType,parents,md5Checksum,modifiedTime,createdTime,size)';
    do {
      let url = 'https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent('trashed=false') +
        '&fields=' + encodeURIComponent(fields) + '&pageSize=1000&spaces=drive';
      if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
      const j = (await this.api({ url, method: 'GET' })).json;
      for (const f of j.files || []) files.push(f);
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  async createFolder(name, parentId) {
    const r = await this.api({
      url: 'https://www.googleapis.com/drive/v3/files?fields=' + encodeURIComponent('id,name,createdTime'),
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return r.json;
  }

  async createFile(name, parentId, buf, modifiedIso) {
    const boundary = 'dvs' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const meta = { name, parents: [parentId] };
    if (modifiedIso) meta.modifiedTime = modifiedIso;
    const r = await this.api({
      url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=' + encodeURIComponent(FILE_FIELDS),
      method: 'POST',
      contentType: 'multipart/related; boundary=' + boundary,
      body: multipartBody(boundary, meta, buf),
    });
    return r.json;
  }

  async updateFile(id, buf, modifiedIso) {
    const boundary = 'dvs' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const meta = {};
    if (modifiedIso) meta.modifiedTime = modifiedIso;
    const r = await this.api({
      url: 'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(id) + '?uploadType=multipart&fields=' + encodeURIComponent(FILE_FIELDS),
      method: 'PATCH',
      contentType: 'multipart/related; boundary=' + boundary,
      body: multipartBody(boundary, meta, buf),
    });
    return r.json;
  }

  async getMeta(id) {
    const r = await this.api({
      url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?fields=' + encodeURIComponent(FILE_FIELDS),
      method: 'GET',
    });
    return r.json;
  }

  async download(id) {
    const r = await this.api({
      url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media',
      method: 'GET',
    });
    return r.arrayBuffer;
  }

  async trash(id) {
    await this.api({
      url: 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id),
      method: 'PATCH',
      contentType: 'application/json',
      body: JSON.stringify({ trashed: true }),
    });
  }
}

/* ------------------------------------------------------------------ local file access */

class LocalFS {
  constructor(app) {
    this.app = app;
    this.adapter = app.vault.adapter;
  }

  isHidden(path) {
    return path.split('/').some((seg) => seg.startsWith('.'));
  }

  tfile(path) {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f : null;
  }

  async list(isSyncable) {
    const paths = [];
    const walk = async (dir) => {
      const res = await this.adapter.list(dir); // errors propagate on purpose: an incomplete listing must abort the sync
      for (const f of res.files) if (isSyncable(f)) paths.push(f);
      for (const d of res.folders) if (isSyncable(d)) await walk(d);
    };
    await walk('/');
    const out = [];
    await runPool(paths, 8, async (p) => {
      const st = await this.stat(p);
      if (st) out.push({ path: p, mtime: st.mtime, size: st.size });
    });
    return out;
  }

  async stat(path) {
    const f = this.tfile(path);
    if (f) return { mtime: f.stat.mtime, size: f.stat.size };
    const st = await this.adapter.stat(path);
    return st && st.type === 'file' ? { mtime: st.mtime, size: st.size } : null;
  }

  async read(path) {
    const f = this.tfile(path);
    return f ? this.app.vault.readBinary(f) : this.adapter.readBinary(path);
  }

  async ensureDir(dir) {
    const parts = dir.split('/');
    let cur = '';
    for (const part of parts) {
      cur = cur ? cur + '/' + part : part;
      if (!(await this.adapter.exists(cur))) await this.adapter.mkdir(cur);
    }
  }

  async write(path, buf) {
    const dir = dirname(path);
    if (dir) await this.ensureDir(dir);
    const existing = this.tfile(path);
    if (existing) {
      await this.app.vault.modifyBinary(existing, buf);
    } else if (!this.isHidden(path)) {
      try {
        await this.app.vault.createBinary(path, buf);
      } catch (e) {
        await this.adapter.writeBinary(path, buf);
      }
    } else {
      await this.adapter.writeBinary(path, buf);
    }
    return (await this.stat(path)) || { mtime: Date.now(), size: buf.byteLength };
  }

  async remove(path) {
    const f = this.tfile(path);
    if (f) {
      if (this.app.fileManager && this.app.fileManager.trashFile) await this.app.fileManager.trashFile(f);
      else await this.app.vault.trash(f, false);
    } else if (await this.adapter.exists(path)) {
      await this.adapter.remove(path);
    }
  }
}

/* ------------------------------------------------------------------ sync engine */

class SyncEngine {
  constructor(deps) {
    this.drive = deps.drive;
    this.fs = deps.fs;
    this.hash = deps.hash || hashBuffer;
    this.isSyncable = deps.isSyncable;
    this.manifest = deps.manifest;
    this.rootName = deps.rootName;
    this.maxBytes = (deps.maxFileSizeMB || 50) * 1048576;
    this.log = deps.log || function () {};
    this.ui = deps.ui || {};
    this.save = deps.save || (async function () {});
    this.onProgress = deps.onProgress || function () {};
    this.concurrency = deps.concurrency || 4;
  }

  fail(path, e) {
    this.stats.errors++;
    this.log('ERROR ' + path + ': ' + (e && e.message ? e.message : e));
  }

  async guard(path, fn) {
    if (this.aborted) return;
    try {
      await fn();
    } catch (e) {
      if (e instanceof AuthError) this.aborted = e;
      this.fail(path, e);
    }
    this.done++;
    this.onProgress(this.done, this.totalWork);
    if (this.done % 20 === 0) await this.save().catch(function () {});
  }

  async findOrCreateRoot(raw) {
    const ids = new Set(raw.map((f) => f.id));
    const cands = raw.filter((f) => f.mimeType === FOLDER_MIME && f.name === this.rootName && !(f.parents && f.parents.some((p) => ids.has(p))));
    if (cands.length) {
      cands.sort(byCreated);
      if (cands.length > 1) this.log('Several Drive folders named "' + this.rootName + '"; using the oldest.');
      return cands[0];
    }
    this.log('Creating Drive folder "' + this.rootName + '"');
    return this.drive.createFolder(this.rootName, 'root');
  }

  buildRemote(raw, rootId) {
    const byId = new Map(raw.map((f) => [f.id, f]));
    const cache = new Map();
    const pathOf = (id, depth) => {
      if (id === rootId) return '';
      if (cache.has(id)) return cache.get(id);
      const f = byId.get(id);
      let p = null;
      if (f && depth < 64 && f.parents && f.parents.length && f.name && !/[\\/]/.test(f.name)) {
        const pp = pathOf(f.parents[0], depth + 1);
        if (pp !== null) p = pp ? pp + '/' + f.name : f.name;
      }
      cache.set(id, p);
      return p;
    };
    const folderRec = new Map();
    const files = new Map();
    for (const f of raw) {
      if (f.id === rootId) continue;
      const p = pathOf(f.id, 0);
      if (p === null) continue;
      if (f.mimeType === FOLDER_MIME) {
        const cur = folderRec.get(p);
        if (!cur || byCreated(f, cur) < 0) folderRec.set(p, f);
        continue;
      }
      if (f.mimeType && f.mimeType.indexOf('application/vnd.google-apps.') === 0) continue; // Docs/Sheets etc. have no binary content
      const rec = { id: f.id, sig: sigOf(f), size: f.size != null ? Number(f.size) : 0, modified: Date.parse(f.modifiedTime) || 0 };
      const prev = files.get(p);
      if (!prev) {
        files.set(p, rec);
      } else {
        this.log('Duplicate file on Drive (using the newest): ' + p);
        if (rec.modified > prev.modified) files.set(p, rec);
      }
    }
    const folders = new Map();
    folderRec.forEach((f, p) => folders.set(p, f.id));
    return { files, folders };
  }

  async ensureRemoteFolder(dir) {
    if (!dir) return this.rootId;
    if (this.folderIds.has(dir)) return this.folderIds.get(dir);
    if (this.folderPromises.has(dir)) return this.folderPromises.get(dir);
    const promise = (async () => {
      const parentId = await this.ensureRemoteFolder(dirname(dir));
      const f = await this.drive.createFolder(basename(dir), parentId);
      this.folderIds.set(dir, f.id);
      return f.id;
    })();
    this.folderPromises.set(dir, promise);
    try {
      return await promise;
    } catch (e) {
      this.folderPromises.delete(dir);
      throw e;
    }
  }

  async localChanged(path, L, m) {
    if (!m) return true;
    if (m.lMtime === L.mtime && m.lSize === L.size) return false;
    const h = await this.hash(await this.fs.read(path));
    if (h === m.lHash) {
      m.lMtime = L.mtime;
      m.lSize = L.size;
      return false;
    }
    return true;
  }

  async classify(path, L, R, m, plan) {
    if (!L && !R) {
      delete this.manifest.files[path];
      return;
    }
    if (L && !R) {
      if (!m || (await this.localChanged(path, L, m))) plan.up.push({ path, L, R: null }); // new, or edited while deleted remotely
      else plan.delLocal.push({ path, L }); // deleted on Drive
      return;
    }
    if (!L && R) {
      if (!m || R.sig !== m.rSig) plan.down.push({ path, L: null, R }); // new, or edited while deleted locally
      else plan.delRemote.push({ path, R }); // deleted on this device
      return;
    }
    if (!m) {
      plan.compare.push({ path, L, R });
      return;
    }
    const lc = await this.localChanged(path, L, m);
    const rc = R.sig !== m.rSig;
    if (lc && rc) plan.compare.push({ path, L, R });
    else if (lc) plan.up.push({ path, L, R });
    else if (rc) plan.down.push({ path, L, R });
  }

  async sync(opts) {
    const interactive = !!(opts && opts.interactive);
    const st = {
      uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0,
      conflicts: 0, conflictPaths: [], skipped: 0, errors: 0, deletionsBlocked: 0,
    };
    this.stats = st;
    this.aborted = null;
    this.done = 0;
    this.totalWork = 0;

    const raw = await this.drive.listAll();
    const root = await this.findOrCreateRoot(raw);
    if (this.manifest.rootId !== root.id) {
      if (this.manifest.rootId) this.log('Drive folder changed; re-comparing every file by content.');
      this.manifest.files = {};
      this.manifest.rootId = root.id;
    }
    this.rootId = root.id;
    const remote = this.buildRemote(raw, root.id);
    this.folderIds = remote.folders;
    this.folderPromises = new Map();

    const local = new Map((await this.fs.list(this.isSyncable)).map((f) => [f.path, f]));
    const M = this.manifest.files;

    const plan = { up: [], down: [], delLocal: [], delRemote: [], compare: [] };
    const paths = new Set([...local.keys(), ...remote.files.keys(), ...Object.keys(M)]);
    for (const path of paths) {
      if (!this.isSyncable(path)) {
        delete M[path];
        continue;
      }
      try {
        await this.classify(path, local.get(path), remote.files.get(path), M[path], plan);
      } catch (e) {
        this.fail(path, e);
      }
    }

    // Safety: refuse to mass-delete unless the user confirms (guards against a bad listing).
    const delCount = plan.delLocal.length + plan.delRemote.length;
    const limit = Math.max(10, Math.ceil(Object.keys(M).length * 0.25));
    if (delCount > limit) {
      let ok = false;
      if (interactive && this.ui.confirmDeletes) {
        ok = await this.ui.confirmDeletes({ local: plan.delLocal.length, remote: plan.delRemote.length });
      }
      if (!ok) {
        this.log('Skipped ' + delCount + ' deletions (more than ' + limit + ' at once). Run a manual sync to review them.');
        st.deletionsBlocked = delCount;
        st.skipped += delCount;
        plan.delLocal = [];
        plan.delRemote = [];
      }
    }

    const transfers = [];
    plan.up.forEach((a) => transfers.push(() => this.doUpload(a)));
    plan.down.forEach((a) => transfers.push(() => this.doDownload(a)));
    const conflicts = [];
    plan.compare.forEach((a) => transfers.push(() => this.doCompare(a, conflicts)));
    this.totalWork = transfers.length + plan.delLocal.length + plan.delRemote.length;

    const names = [];
    plan.up.forEach((a) => names.push(a.path));
    plan.down.forEach((a) => names.push(a.path));
    plan.compare.forEach((a) => names.push(a.path));
    let ti = 0;
    const labelled = transfers.map((fn) => ({ fn, path: names[ti++] }));
    await runPool(labelled, this.concurrency, (t) => this.guard(t.path, t.fn));

    for (const a of plan.delLocal) await this.guard(a.path, () => this.doDelLocal(a));
    for (const a of plan.delRemote) await this.guard(a.path, () => this.doDelRemote(a));

    await this.resolveConflicts(conflicts, interactive);

    await this.save();
    if (this.aborted) throw this.aborted;
    return st;
  }

  /* ----- actions ----- */

  async doUpload(a) {
    if (a.L.size > this.maxBytes) {
      this.stats.skipped++;
      this.log('Skipped (larger than limit): ' + a.path);
      return;
    }
    const buf = await this.fs.read(a.path);
    await this.pushBuffer(a.path, buf, a.L, a.R);
  }

  async pushBuffer(path, buf, lstat, R) {
    const hash = await this.hash(buf);
    const parentId = await this.ensureRemoteFolder(dirname(path));
    const iso = new Date(lstat.mtime).toISOString();
    let res = null;
    if (R) {
      try {
        res = await this.drive.updateFile(R.id, buf, iso);
      } catch (e) {
        if (!(e instanceof DriveError && e.status === 404)) throw e;
      }
    }
    if (!res) res = await this.drive.createFile(basename(path), parentId, buf, iso);
    if (!res.md5Checksum && buf.byteLength > 0) res = Object.assign({}, res, await this.drive.getMeta(res.id));
    // Store the stat we saw *before* reading, paired with the hash of what we read:
    // if the file changed in between, the next sync notices (mtime differs) and re-checks by hash.
    this.manifest.files[path] = { id: res.id, lMtime: lstat.mtime, lSize: lstat.size, lHash: hash, rSig: sigOf(res) };
    this.stats.uploaded++;
    this.log('Uploaded ' + path);
  }

  async doDownload(a) {
    if (a.R.size > this.maxBytes) {
      this.stats.skipped++;
      this.log('Skipped (larger than limit): ' + a.path);
      return;
    }
    const buf = await this.drive.download(a.R.id);
    if (buf.byteLength !== a.R.size) throw new Error('download size mismatch (' + buf.byteLength + ' vs ' + a.R.size + ')');
    // Re-check right before writing: never overwrite something edited while we were downloading.
    const cur = await this.fs.stat(a.path);
    const same = a.L ? cur && cur.mtime === a.L.mtime && cur.size === a.L.size : !cur;
    if (!same) {
      this.stats.skipped++;
      this.log('Skipped download, file changed locally during sync: ' + a.path);
      return;
    }
    await this.writeLocal(a.path, buf, a.R);
  }

  async writeLocal(path, buf, R) {
    const hash = await this.hash(buf);
    const st = await this.fs.write(path, buf);
    this.manifest.files[path] = { id: R.id, lMtime: st.mtime, lSize: st.size, lHash: hash, rSig: R.sig };
    this.stats.downloaded++;
    this.log('Downloaded ' + path);
  }

  async doCompare(a, conflicts) {
    const lh = await this.hash(await this.fs.read(a.path));
    let rbuf = null;
    if (a.L.size === a.R.size) {
      rbuf = await this.drive.download(a.R.id);
      if ((await this.hash(rbuf)) === lh) {
        this.manifest.files[a.path] = { id: a.R.id, lMtime: a.L.mtime, lSize: a.L.size, lHash: lh, rSig: a.R.sig };
        return;
      }
    }
    conflicts.push({ path: a.path, L: a.L, R: a.R, rbuf });
  }

  async doDelLocal(a) {
    const cur = await this.fs.stat(a.path);
    if (cur && (cur.mtime !== a.L.mtime || cur.size !== a.L.size)) {
      this.stats.skipped++;
      this.log('Skipped local delete, file changed: ' + a.path);
      return;
    }
    if (cur) await this.fs.remove(a.path);
    delete this.manifest.files[a.path];
    this.stats.deletedLocal++;
    this.log('Deleted locally (removed on Drive): ' + a.path);
  }

  async doDelRemote(a) {
    try {
      await this.drive.trash(a.R.id);
    } catch (e) {
      if (!(e instanceof DriveError && e.status === 404)) throw e;
    }
    delete this.manifest.files[a.path];
    this.stats.deletedRemote++;
    this.log('Moved to Drive trash (deleted here): ' + a.path);
  }

  /* ----- conflicts ----- */

  async conflictInfo(c, remaining) {
    const lbuf = await this.fs.read(c.path);
    if (!c.rbuf) c.rbuf = await this.drive.download(c.R.id);
    const text = TEXT_EXT.has(extname(c.path));
    const preview = (b) => (text ? new TextDecoder().decode(new Uint8Array(b).slice(0, 4000)).slice(0, 1500) : null);
    return {
      path: c.path,
      remaining,
      local: { mtime: c.L.mtime, size: lbuf.byteLength, preview: preview(lbuf) },
      remote: { mtime: c.R.modified, size: c.rbuf.byteLength, preview: preview(c.rbuf) },
    };
  }

  async resolveConflicts(conflicts, interactive) {
    let applyAll = null;
    for (let i = 0; i < conflicts.length; i++) {
      const c = conflicts[i];
      if (this.aborted) break;
      if (!interactive || !this.ui.askConflict) {
        this.stats.conflicts++;
        this.stats.conflictPaths.push(c.path);
        continue;
      }
      let choice = applyAll;
      if (!choice) {
        let info;
        try {
          info = await this.conflictInfo(c, conflicts.length - i - 1);
        } catch (e) {
          if (e instanceof AuthError) this.aborted = e;
          this.fail(c.path, e);
          continue;
        }
        const ans = await this.ui.askConflict(info);
        choice = (ans && ans.choice) || 'skip';
        if (ans && ans.all && choice !== 'skip') applyAll = choice;
      }
      if (choice === 'skip') {
        this.stats.conflicts++;
        this.stats.conflictPaths.push(c.path);
        continue;
      }
      await this.guard(c.path, () => this.applyChoice(c, choice));
    }
  }

  async applyChoice(c, choice) {
    if (choice === 'remote') {
      const rbuf = c.rbuf || (await this.drive.download(c.R.id));
      await this.writeLocal(c.path, rbuf, c.R);
      return;
    }
    if (choice === 'both') {
      const rbuf = c.rbuf || (await this.drive.download(c.R.id));
      let n = 1;
      let copy = conflictCopyPath(c.path, n);
      while (await this.fs.stat(copy)) copy = conflictCopyPath(c.path, ++n);
      await this.fs.write(copy, rbuf); // uploaded as a new file on the next sync
      this.log('Saved Drive version of ' + c.path + ' as ' + copy);
    }
    // 'local' and 'both': this device's version becomes the main file on Drive
    const lstat = await this.fs.stat(c.path);
    const buf = await this.fs.read(c.path);
    await this.pushBuffer(c.path, buf, lstat, c.R);
  }
}

/* ------------------------------------------------------------------ modals */

class ConflictModal extends Modal {
  constructor(app, info) {
    super(app);
    this.info = info;
    this.done = false;
    this.applyAll = false;
  }

  ask() {
    return new Promise((resolve) => {
      this.resolveFn = resolve;
      this.open();
    });
  }

  finish(choice) {
    if (this.done) return;
    this.done = true;
    this.resolveFn({ choice, all: this.applyAll });
    this.close();
  }

  onOpen() {
    const { contentEl } = this;
    const i = this.info;
    this.titleEl.setText('Sync conflict');
    contentEl.createEl('p', { text: '"' + i.path + '" was changed on this device and on Google Drive since the last sync. Which version do you want to keep?' });
    const grid = contentEl.createDiv({ cls: 'dvs-grid' });
    const col = (title, side, newer) => {
      const c = grid.createDiv({ cls: 'dvs-col' });
      c.createEl('h4', { text: title + (newer ? ' (newer)' : '') });
      c.createEl('div', { cls: 'setting-item-description', text: fmtTime(side.mtime) + ' · ' + fmtSize(side.size) });
      c.createEl('pre', { cls: 'dvs-pre', text: side.preview != null ? side.preview : '(no text preview for this file type)' });
    };
    col('This device', i.local, i.local.mtime > i.remote.mtime);
    col('Google Drive', i.remote, i.remote.mtime > i.local.mtime);
    if (i.remaining > 0) {
      const row = contentEl.createDiv({ cls: 'dvs-check' });
      const cb = row.createEl('input', { type: 'checkbox' });
      cb.addEventListener('change', () => { this.applyAll = cb.checked; });
      row.createEl('span', { text: 'Use this choice for the other ' + i.remaining + ' conflict(s) in this sync' });
    }
    const btns = contentEl.createDiv({ cls: 'dvs-buttons' });
    const mk = (text, choice, cta, title) => {
      const b = btns.createEl('button', { text });
      if (cta) b.addClass('mod-cta');
      if (title) b.setAttr('title', title);
      b.addEventListener('click', () => this.finish(choice));
    };
    mk('Keep this device', 'local', true);
    mk('Keep Drive', 'remote');
    mk('Keep both', 'both', false, 'This device stays the main file; the Drive version is saved next to it as a copy.');
    mk('Decide later', 'skip');
  }

  onClose() {
    this.contentEl.empty();
    if (!this.done) {
      this.done = true;
      this.resolveFn({ choice: 'skip', all: false });
    }
  }
}

class ConfirmModal extends Modal {
  constructor(app, title, message, okText) {
    super(app);
    this.title = title;
    this.message = message;
    this.okText = okText;
    this.done = false;
  }

  static ask(app, title, message, okText) {
    return new Promise((resolve) => {
      const m = new ConfirmModal(app, title, message, okText);
      m.resolveFn = resolve;
      m.open();
    });
  }

  finish(v) {
    if (this.done) return;
    this.done = true;
    this.resolveFn(v);
    this.close();
  }

  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl('p', { text: this.message });
    const btns = this.contentEl.createDiv({ cls: 'dvs-buttons' });
    const ok = btns.createEl('button', { text: this.okText, cls: 'mod-warning' });
    ok.addEventListener('click', () => this.finish(true));
    const no = btns.createEl('button', { text: 'Cancel' });
    no.addEventListener('click', () => this.finish(false));
  }

  onClose() {
    this.contentEl.empty();
    if (!this.done) {
      this.done = true;
      this.resolveFn(false);
    }
  }
}

class LogModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    this.titleEl.setText('Drive Vault Sync log');
    const text = this.plugin.logLines.length ? this.plugin.logLines.join('\n') : '(nothing logged yet this session)';
    this.contentEl.createEl('pre', { cls: 'dvs-log', text });
    const row = this.contentEl.createDiv({ cls: 'dvs-buttons' });
    const b = row.createEl('button', { text: 'Copy log' });
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); new Notice('Log copied'); } catch (e) { new Notice('Could not copy'); }
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class DeviceFlowModal extends Modal {
  constructor(app, plugin, onDone) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
    this.closed = false;
  }

  async onOpen() {
    const { contentEl } = this;
    const s = this.plugin.data.settings;
    this.titleEl.setText('Connect Google Drive');
    const body = contentEl.createDiv();
    body.setText('Requesting a code from Google…');
    let dc;
    try {
      dc = await requestDeviceCode(s.clientId.trim());
    } catch (e) {
      body.setText(String(e && e.message ? e.message : e));
      return;
    }
    if (this.closed) return;
    body.empty();
    body.createEl('p', { text: '1. Open this page and sign in with the Google account that holds your Drive:' });
    body.createEl('a', { text: dc.verification_url, href: dc.verification_url });
    body.createEl('p', { text: '2. Enter this code:' });
    body.createDiv({ cls: 'dvs-code', text: dc.user_code });
    const row = body.createDiv({ cls: 'dvs-row' });
    const copy = row.createEl('button', { text: 'Copy code' });
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(dc.user_code); new Notice('Code copied'); } catch (e) { new Notice('Could not copy'); }
    });
    const status = body.createEl('p', { cls: 'setting-item-description', text: 'Waiting for you to approve…' });

    const deadline = Date.now() + (dc.expires_in || 900) * 1000;
    let wait = Math.max(5, dc.interval || 5) * 1000;
    while (!this.closed && Date.now() < deadline) {
      await sleep(wait);
      if (this.closed) return;
      let res;
      try {
        res = await pollDeviceToken(s, dc.device_code);
      } catch (e) {
        continue; // transient network error, keep polling
      }
      const j = res.json;
      if (j.access_token && j.refresh_token) {
        s.refreshToken = j.refresh_token;
        this.plugin.drive.setAccess(j.access_token, j.expires_in);
        await this.plugin.persist();
        new Notice('Drive Vault Sync: connected to Google Drive.');
        if (this.onDone) this.onDone();
        this.close();
        return;
      }
      if (j.access_token && !j.refresh_token) {
        status.setText('Google did not return a refresh token. Remove this app at myaccount.google.com/permissions and try again.');
        return;
      }
      if (j.error === 'authorization_pending') continue;
      if (j.error === 'slow_down') { wait += 5000; continue; }
      if (j.error === 'access_denied') { status.setText('Access was denied.'); return; }
      if (j.error === 'expired_token') break;
      status.setText('Google said: ' + (j.error_description || j.error || 'HTTP ' + res.status));
      return;
    }
    if (!this.closed) status.setText('The code expired. Close this window and try again.');
  }

  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }
}

/* ------------------------------------------------------------------ settings tab */

class SyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const p = this.plugin;
    const s = p.data.settings;
    const save = async () => { await p.persist(); p.refreshRules(); };

    new Setting(containerEl).setName('Google account').setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'Create your own free OAuth client (type "TVs and Limited Input devices") in Google Cloud Console, set the consent screen to "In production", and use the same client on every device. See the README for the exact steps.',
    });

    new Setting(containerEl).setName('Client ID').addText((t) => t
      .setPlaceholder('1234567890-abc.apps.googleusercontent.com')
      .setValue(s.clientId)
      .onChange(async (v) => { s.clientId = v.trim(); await save(); }));

    new Setting(containerEl).setName('Client secret').addText((t) => {
      t.inputEl.type = 'password';
      t.setValue(s.clientSecret).onChange(async (v) => { s.clientSecret = v.trim(); await save(); });
    });

    new Setting(containerEl)
      .setName('Setup string')
      .setDesc('Copy it here, paste it on your other devices to fill in client ID, secret and folder name at once. Treat it like a password.')
      .addButton((b) => b.setButtonText('Copy').onClick(async () => {
        try {
          await navigator.clipboard.writeText(toB64(JSON.stringify({ v: 1, c: s.clientId, s: s.clientSecret, f: s.driveFolderName })));
          new Notice('Setup string copied');
        } catch (e) { new Notice('Could not copy'); }
      }))
      .addText((t) => t.setPlaceholder('Paste a setup string').onChange(async (v) => {
        if (!v.trim()) return;
        try {
          const o = JSON.parse(fromB64(v));
          if (!o || typeof o.c !== 'string') return;
          s.clientId = o.c;
          s.clientSecret = o.s || '';
          if (o.f) s.driveFolderName = o.f;
          await save();
          new Notice('Setup applied. Now press Connect.');
          this.display();
        } catch (e) { /* not a valid string yet, keep waiting */ }
      }));

    const connected = !!s.refreshToken;
    new Setting(containerEl)
      .setName('Connection')
      .setDesc(connected ? 'Connected to Google Drive on this device.' : 'Not connected.')
      .addButton((b) => b.setButtonText(connected ? 'Reconnect' : 'Connect').setCta().onClick(() => {
        if (!s.clientId.trim() || !s.clientSecret.trim()) { new Notice('Enter the client ID and secret first.'); return; }
        new DeviceFlowModal(this.app, p, () => this.display()).open();
      }))
      .addButton((b) => b.setButtonText('Disconnect').setDisabled(!connected).onClick(async () => {
        s.refreshToken = '';
        p.drive.setAccess('', 0);
        await save();
        this.display();
      }));

    new Setting(containerEl).setName('Sync').setHeading();

    new Setting(containerEl)
      .setName('Drive folder name')
      .setDesc('Folder on your Drive that holds this vault. Must be the same on every device. Leave empty for "Obsidian - <vault name>".')
      .addText((t) => t.setPlaceholder('Obsidian - ' + this.app.vault.getName()).setValue(s.driveFolderName).onChange(async (v) => { s.driveFolderName = v.trim(); await save(); }));

    new Setting(containerEl)
      .setName('Sync every (seconds)')
      .setDesc('While Obsidian is open. 0 turns the timer off. Minimum 15.')
      .addText((t) => t.setValue(String(s.autoSyncSeconds)).onChange(async (v) => {
        const n = parseInt(v, 10);
        s.autoSyncSeconds = isNaN(n) || n < 0 ? 60 : n === 0 ? 0 : Math.max(15, n);
        await save();
      }));

    const toggle = (name, desc, key) => new Setting(containerEl).setName(name).setDesc(desc)
      .addToggle((t) => t.setValue(s[key]).onChange(async (v) => { s[key] = v; await save(); }));
    toggle('Sync on startup', 'Run a sync shortly after Obsidian opens.', 'syncOnStartup');
    toggle('Sync when the app comes to the foreground', 'Important on phones, where Obsidian is paused in the background.', 'syncOnFocus');
    toggle('Sync after editing', 'Sync a few seconds after you stop typing.', 'syncAfterEdit');
    toggle('Sync Obsidian settings folder', 'Syncs themes, snippets, hotkeys and plugins (never this plugin, never the workspace layout).', 'syncConfigFolder');

    new Setting(containerEl)
      .setName('Excluded paths')
      .setDesc('One vault-relative folder or file per line, for example "Templates" or "Private/diary.md".')
      .addTextArea((t) => t.setValue(s.excludePaths).onChange(async (v) => { s.excludePaths = v; await save(); }));

    new Setting(containerEl)
      .setName('Skip files larger than (MB)')
      .addText((t) => t.setValue(String(s.maxFileSizeMB)).onChange(async (v) => {
        const n = parseFloat(v);
        s.maxFileSizeMB = isNaN(n) || n <= 0 ? 50 : n;
        await save();
      }));

    new Setting(containerEl).setName('Maintenance').setHeading();

    new Setting(containerEl).setName('Sync now')
      .addButton((b) => b.setButtonText('Sync now').onClick(() => p.syncNow({ interactive: true })))
      .addButton((b) => b.setButtonText('Show log').onClick(() => new LogModal(this.app, p).open()));

    new Setting(containerEl)
      .setName('Reset sync state')
      .setDesc('Forgets what was synced before. The next sync compares every file by content; identical files are left alone and differing ones ask you. Nothing is deleted.')
      .addButton((b) => b.setButtonText('Reset').onClick(async () => {
        p.data.manifest = { rootId: '', files: {} };
        await p.persist();
        new Notice('Sync state reset.');
      }));
  }
}

/* ------------------------------------------------------------------ plugin */

class DriveVaultSync extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.data = {
      settings: Object.assign({}, DEFAULT_SETTINGS, saved.settings || {}),
      manifest: Object.assign({ rootId: '', files: {} }, saved.manifest || {}),
      lastSyncAt: saved.lastSyncAt || 0,
    };
    this.logLines = [];
    this.syncing = false;
    this.lastEnd = 0;
    this.lastConflictCount = 0;
    this.lastAuthNotice = 0;
    this.timerId = null;
    this.drive = new DriveClient(this);
    this.localFs = new LocalFS(this.app);
    this.refreshRules();

    this.statusEl = this.addStatusBarItem();
    this.setStatus(this.drive.isConfigured() ? 'idle' : 'not connected');

    this.addRibbonIcon('refresh-cw', 'Drive Vault Sync: sync now', () => this.syncNow({ interactive: true }));
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => this.syncNow({ interactive: true }) });
    this.addCommand({ id: 'resolve-conflicts', name: 'Sync now and resolve conflicts', callback: () => this.syncNow({ interactive: true }) });
    this.addCommand({ id: 'show-log', name: 'Show sync log', callback: () => new LogModal(this.app, this).open() });
    this.addSettingTab(new SyncSettingTab(this.app, this));

    this.onEdit = debounce(() => this.autoSync(), 8000, true);
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.data.settings.syncOnFocus) this.autoSync();
    });
    this.registerDomEvent(window, 'focus', () => {
      if (this.data.settings.syncOnFocus) this.autoSync();
    });

    this.app.workspace.onLayoutReady(() => {
      const h = (f) => {
        if (!this.data.settings.syncAfterEdit || this.syncing) return;
        if (f && f.path && !this.isSyncable(f.path)) return;
        this.onEdit();
      };
      this.registerEvent(this.app.vault.on('modify', h));
      this.registerEvent(this.app.vault.on('create', h));
      this.registerEvent(this.app.vault.on('delete', h));
      this.registerEvent(this.app.vault.on('rename', h));
      if (this.data.settings.syncOnStartup && this.drive.isConfigured()) {
        window.setTimeout(() => this.autoSync(), 3000);
      }
    });
  }

  async persist() {
    await this.saveData(this.data);
  }

  refreshRules() {
    const s = this.data.settings;
    const excludes = String(s.excludePaths || '').split('\n').map((x) => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
    const opt = { configDir: this.app.vault.configDir, syncConfig: !!s.syncConfigFolder, excludes };
    this.isSyncable = (path) => isSyncablePath(path, opt);
    this.setupTimers();
  }

  setupTimers() {
    if (this.timerId) window.clearInterval(this.timerId);
    this.timerId = null;
    const sec = Number(this.data.settings.autoSyncSeconds) || 0;
    if (sec <= 0) return;
    this.timerId = window.setInterval(() => this.autoSync(), Math.max(15, sec) * 1000);
    this.registerInterval(this.timerId);
  }

  log(msg) {
    const t = new Date().toTimeString().slice(0, 8);
    this.logLines.push('[' + t + '] ' + msg);
    if (this.logLines.length > 600) this.logLines.splice(0, this.logLines.length - 600);
  }

  setStatus(text) {
    if (this.statusEl) this.statusEl.setText('Drive: ' + text);
  }

  autoSync() {
    if (!this.drive.isConfigured() || this.syncing) return;
    if (Date.now() - this.lastEnd < 5000) return;
    this.syncNow({ interactive: false });
  }

  async syncNow(opts) {
    const interactive = !!(opts && opts.interactive);
    if (!this.drive.isConfigured()) {
      if (interactive) new Notice('Drive Vault Sync: connect Google Drive in the plugin settings first.');
      return;
    }
    if (this.syncing) {
      if (interactive) new Notice('Drive Vault Sync: a sync is already running.');
      return;
    }
    this.syncing = true;
    this.setStatus('syncing…');
    const s = this.data.settings;
    try {
      const engine = new SyncEngine({
        drive: this.drive,
        fs: this.localFs,
        manifest: this.data.manifest,
        rootName: s.driveFolderName.trim() || 'Obsidian - ' + this.app.vault.getName(),
        maxFileSizeMB: s.maxFileSizeMB,
        isSyncable: this.isSyncable,
        concurrency: Platform.isMobile ? 3 : 5,
        log: (m) => this.log(m),
        save: () => this.persist(),
        onProgress: (d, t) => this.setStatus('syncing ' + d + '/' + t),
        ui: {
          askConflict: (info) => new ConflictModal(this.app, info).ask(),
          confirmDeletes: (info) => ConfirmModal.ask(
            this.app,
            'Many deletions',
            'This sync would delete ' + info.local + ' file(s) on this device and move ' + info.remote + ' file(s) to the Drive trash. That is a lot at once. Continue?',
            'Yes, delete'
          ),
        },
      });
      const st = await engine.sync({ interactive });
      this.data.lastSyncAt = Date.now();
      await this.persist();

      const parts = [];
      if (st.uploaded) parts.push(st.uploaded + ' uploaded');
      if (st.downloaded) parts.push(st.downloaded + ' downloaded');
      if (st.deletedLocal || st.deletedRemote) parts.push(st.deletedLocal + st.deletedRemote + ' deleted');
      if (st.errors) parts.push(st.errors + ' failed');
      const summary = parts.length ? parts.join(', ') : 'everything up to date';
      this.log('Sync finished: ' + summary);

      if (st.conflicts) {
        this.setStatus('⚠ ' + st.conflicts + ' conflict(s)');
        if (st.conflicts !== this.lastConflictCount || interactive) {
          new Notice('Drive Vault Sync: ' + st.conflicts + ' file(s) changed on both sides. Press the sync button to choose which version to keep.', 8000);
        }
      } else if (st.errors) {
        this.setStatus('⚠ ' + st.errors + ' error(s), see log');
      } else {
        this.setStatus('synced ' + new Date().toTimeString().slice(0, 5));
      }
      this.lastConflictCount = st.conflicts;
      if (st.deletionsBlocked && interactive) new Notice('Drive Vault Sync: ' + st.deletionsBlocked + ' deletions were skipped.');
      if (interactive) new Notice('Drive Vault Sync: ' + summary + '.');
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this.log('SYNC FAILED: ' + msg);
      this.setStatus('⚠ failed');
      const authNoticeDue = e instanceof AuthError && Date.now() - this.lastAuthNotice > 30 * 60 * 1000;
      if (interactive || authNoticeDue) {
        if (e instanceof AuthError) this.lastAuthNotice = Date.now();
        new Notice('Drive Vault Sync failed: ' + msg, 10000);
      }
    } finally {
      this.syncing = false;
      this.lastEnd = Date.now();
    }
  }
}

module.exports = DriveVaultSync;
module.exports.internals = {
  SyncEngine, DriveClient, LocalFS, hashBuffer, fallbackHash, isSyncablePath,
  AuthError, DriveError, conflictCopyPath, toB64, fromB64, multipartBody,
};
