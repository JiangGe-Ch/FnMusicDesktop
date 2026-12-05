/**
 * 飞牛 NAS 音乐 API 客户端（主进程）
 * 基于公开接口分析实现，包含 authx 逐请求签名算法
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SIGN_SECRET = 'NDzZTVxnRKP8Z0jXg1VAMonaG8akvh';

const md5 = s => createHash('md5').update(s, 'utf8').digest('hex');
const sha256 = s => createHash('sha256').update(s, 'utf8').digest('hex');

function goEscape(s) {
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

function getPayloadForSign(params) {
  const encoded = Object.keys(params).sort()
    .map(k => `${goEscape(k)}=${goEscape(String(params[k]))}`).join('&');
  try { return decodeURIComponent(encoded.replace(/%(?![0-9A-Fa-f]{2})/g, '%25')); }
  catch { return encoded; }
}

function makeAuthx(method, fullUrl, body, apiKey = '') {
  const u = new URL(fullUrl, 'https://localhost');
  const pathname = u.pathname;
  const params = {};
  u.searchParams.forEach((v, k) => {
    if (v !== 'undefined' && v !== 'null') params[k] = v;
  });
  const isGet = method.toUpperCase() === 'GET';
  const payload = isGet ? getPayloadForSign(params) : (body == null ? '' : JSON.stringify(body));
  const payloadHash = md5(payload);
  const nonce = String(Math.floor(Math.random() * 900000) + 100000);
  const timestamp = String(Date.now());
  const raw = [SIGN_SECRET, pathname, nonce, timestamp, payloadHash, apiKey].join('_');
  return `nonce=${nonce}&timestamp=${timestamp}&sign=${md5(raw)}`;
}

function loadDeviceId() {
  try {
    const file = path.join(os.homedir(), '.fnmusic-desktop-device');
    if (fs.existsSync(file)) {
      const v = fs.readFileSync(file, 'utf8').trim();
      if (/^[a-f0-9]{32}$/i.test(v)) return v;
    }
    const id = createHash('sha256').update(String(Date.now()) + Math.random()).digest('hex').slice(0, 32);
    fs.writeFileSync(file, id, { mode: 0o600 });
    return id;
  } catch {
    return createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 32);
  }
}

/* 规范化服务器地址：支持 http(s):// 前缀、域名、IPv4、IPv6（含方括号），带或不带端口 */
function normalizeServer(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  let proto = null;
  const pm = s.match(/^(https?):\/\//i);
  if (pm) { proto = pm[1].toLowerCase(); s = s.slice(pm[0].length); }
  s = s.replace(/\/+$/, '');
  const slash = s.indexOf('/');
  if (slash >= 0) s = s.slice(0, slash);
  if (!s) return '';

  // 裸 IPv6（无方括号且含多个冒号）按无端口 IPv6 处理
  if (!s.startsWith('[') && (s.match(/:/g) || []).length > 1) s = '[' + s + ']';

  let host, port = '';
  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close < 0) return '';
    host = s.slice(0, close + 1);
    const rest = s.slice(close + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
    else if (rest) return '';
  } else {
    const colon = s.lastIndexOf(':');
    if (colon > 0) {
      const maybePort = s.slice(colon + 1);
      if (/^\d+$/.test(maybePort)) { host = s.slice(0, colon); port = maybePort; }
      else host = s;
    } else host = s;
  }
  if (!host || (port && !/^\d+$/.test(port))) return '';

  // 未显式指定端口时默认走飞牛音乐服务端口 5667，
  // 这样只输入 IP / IPv6 / 域名即可登录
  if (!port) port = '5667';

  if (!proto) {
    if (port === '5666' || port === '5667') proto = 'https';
    else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) proto = 'http';
    else if (host.startsWith('[')) proto = 'http';
    else proto = 'https'; // 域名默认走 https
  }
  return `${proto}://${host}${port ? ':' + port : ''}`;
}

class MusicApi {
  constructor(serverUrl = '', token = '') {
    this.setServer(serverUrl);
    this.token = token;
    this.deviceId = loadDeviceId();
  }

  setServer(url) {
    this.base = normalizeServer(url);
  }

  async checkServer() {
    const url = `${this.base}/music/api/v1/initialization/state`;
    const r = await fetch(url, {
      headers: { authx: makeAuthx('GET', url) },
      signal: AbortSignal.timeout(8000)
    });
    return r.json();
  }

  async login(username, password) {
    const body = { username, password: sha256(password), deviceId: this.deviceId };
    const url = `${this.base}/music/api/v1/user/password-login`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { authx: makeAuthx('POST', url, body), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    const json = await r.json();
    if (json.code !== 0) throw new Error(json.msg || '登录失败');
    this.token = json.data.userToken;
    return json.data;
  }

  async me() { return this.request('/user/me'); }

  async request(path, { method = 'GET', query = {}, body, raw = false, apiVersion = 'v1' } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v != null && v !== '') qs.append(k, v);
    const full = `${this.base}/music/api/${apiVersion}${path}${qs.toString() ? '?' + qs.toString() : ''}`;
    const headers = { authx: makeAuthx(method, full, body), 'X-Music-API': apiVersion };
    if (this.token) headers.Authorization = this.token;
    if (body != null) headers['Content-Type'] = 'application/json';
    const r = await fetch(full, {
      method, headers,
      body: body != null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000)
    });
    if (raw) return r;
    const json = await r.json().catch(() => ({ code: -1, msg: '响应解析失败' }));
    if (json.code === 120001 || json.code === 100003) {
      const e = new Error('登录已过期'); e.code = 'TOKEN_EXPIRED'; throw e;
    }
    return json;
  }

  trackList(page = 1, size = 50) { return this.request('/track/list', { query: { page, size } }); }
  albumList(page = 1, size = 50) { return this.request('/album/list', { query: { page, size } }); }
  artistList(page = 1, size = 50) { return this.request('/artist/list', { query: { page, size } }); }
  artistListAll() { return this.request('/artist/list-all'); }
  playlistList(page = 1, size = 50) { return this.request('/playlist/list', { query: { page, size } }); }
  favoriteList(page = 1, size = 50) { return this.request('/favorite-track/list', { query: { page, size } }); }
  albumDetail(guid) { return this.request('/album/detail', { query: { guid } }); }
  artistDetail(guid) { return this.request('/artist/detail', { query: { guid } }); }
  playlistDetail(guid) { return this.request('/playlist/detail', { query: { guid } }); }
  tracksOfAlbum(guid, page = 1, size = 100) { return this.request('/track/album-detail/list', { query: { albumGUID: guid, page, size } }); }
  tracksOfArtist(guid, page = 1, size = 100) { return this.request('/track/artist-detail/list', { query: { artistGUID: guid, page, size } }); }
  tracksOfPlaylist(guid, page = 1, size = 100) { return this.request('/track/playlist-detail/list', { query: { playlistGUID: guid, page, size } }); }
  searchTracks(q, page = 1, size = 50) { return this.request('/search/track', { query: { q, page, size } }); }
  searchAlbums(q, page = 1, size = 50) { return this.request('/search/album', { query: { q, page, size } }); }
  searchArtists(q, page = 1, size = 50) { return this.request('/search/artist', { query: { q, page, size } }); }
  searchPlaylists(q, page = 1, size = 50) { return this.request('/search/playlist', { query: { q, page, size } }); }

  async lyrics(trackGUID) {
    const r = await this.request('/lyric/list', { query: { trackGUID } });
    if (r.code !== 0) return [];
    return r.data?.list || [];
  }

  addFavorite(trackGUID) { return this.request('/favorite-track/create', { method: 'POST', body: { trackGUID } }); }
  removeFavorite(trackGUID) { return this.request('/favorite-track/delete', { method: 'POST', body: { trackGUID } }); }

  // 最近播放 / 风格 / 文件夹（对应 web 端页面）
  playHistory(page = 1, size = 100) { return this.request('/play-history/list', { query: { page, size } }); }
  genreList(page = 1, size = 200) { return this.request('/genre/list', { query: { page, size } }); }
  genreDetail(guid) { return this.request('/genre/detail', { query: { guid } }); }
  tracksOfGenre(guid, page = 1, size = 300, sort = '') { return this.request('/track/genre-detail/list', { query: { genreGUID: guid, page, size, ...(sort ? { sort } : {}) } }); }
  folderView(parentPath) { return this.request('/folder-view/list', { query: { parentPath } }); }
  sharedLibrary() { return this.request('/shared-library/list'); }
  initializationState() { return this.request('/initialization/state'); }
  sysConfig() { return this.request('/sys/config'); }

  // 歌曲元信息（歌曲信息弹窗：码率/采样率/声道/大小/路径等）
  trackMetadata(guid) { return this.request('/track/metadata', { query: { guid } }); }
  // 歌单写操作（更多菜单：添加到歌单 / 新建歌单 / 删除歌单）
  createPlaylist(name, coverId) { return this.request('/playlist/create', { method: 'POST', body: { name, coverId } }); }
  addTracksToPlaylist(guid, trackGUIDs) { return this.request('/playlist/add-track', { method: 'POST', body: { guid, trackGUIDs } }); }
  removeTracksFromPlaylist(guid, trackGUIDs) { return this.request('/playlist/remove-track', { method: 'POST', body: { guid, trackGUIDs } }); }
  deletePlaylist(guid) { return this.request('/playlist/delete', { method: 'POST', body: { guid } }); }
  createPlaylistCover() { return this.request('/static/cover/playlist', { method: 'POST' }); }
  reportPlay(trackGUID) { return this.request('/event/report', { method: 'POST', body: { events: [{ eventType: 'track_play', occurredAt: Date.now(), payload: { trackGUID } }] } }); }

  coverProxyUrl(coverId, size) {
    return `http://127.0.0.1:${global.__proxyPort || 0}/cover?coverId=${encodeURIComponent(coverId)}&size=${size || 400}`;
  }
  streamProxyUrl(trackGUID) {
    return `http://127.0.0.1:${global.__proxyPort || 0}/stream?guid=${encodeURIComponent(trackGUID)}`;
  }

  coverUrl(coverId, size) {
    const q = new URLSearchParams({ coverId });
    if (size) q.set('size', String(size));
    return `${this.base}/music/api/v1/static/cover?${q.toString()}`;
  }
  streamUrl(trackGUID) {
    return `${this.base}/music/api/v1/track/stream?guid=${encodeURIComponent(trackGUID)}`;
  }
  signedHeaders(method, fullUrl, body = null) {
    const h = { authx: makeAuthx(method, fullUrl, body), 'X-Music-API': 'v1' };
    if (this.token) h.Authorization = this.token;
    return h;
  }
}

module.exports = { MusicApi, makeAuthx, md5, sha256 };
