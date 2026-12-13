/**
 * FnMusicDesktop - 非官方飞牛 NAS 音乐客户端 · 主进程
 */
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, globalShortcut, dialog, shell } = require('electron');
// 飞牛 NAS 局域网自签证书：客户端允许连接（仅用于本地 NAS，请在可信网络使用）
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
app.commandLine.appendSwitch('ignore-certificate-errors');
// GPU 稳定性：关闭窗口遮挡检测即可；
// 注意：不要使用 disable-gpu-compositing——软件合成下透明窗口(transparent:true)不会渲染，
// 会导致桌面歌词窗口"创建了但看不见"。真正的 GPU 崩溃诱因是 CSS color-mix()，已移除。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { MusicApi } = require('./api');

let mainWindow = null;
let lyricWindow = null;
let tray = null;
let proxyServer = null;
let proxyPort = 0;
// 只有真正退出（托盘退出 / 系统关机）才允许窗口销毁；点 X 一律隐藏到托盘
let isQuitting = false;

const api = new MusicApi();
const store = createStore();

function createStore() {
  const file = path.join(app.getPath('userData'), 'settings.json');
  let data = {};
  try { if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  return {
    get(k, d) { return data[k] !== undefined ? data[k] : d; },
    set(k, v) { data[k] = v; try { fs.writeFileSync(file, JSON.stringify(data)); } catch {} }
  };
}

/* ===== 本地曲库清单：记录已下载文件（绝对路径，跨目录变更仍可定位） ===== */
function manifestFile() { return path.join(app.getPath('userData'), 'downloads.json'); }
function readManifest() {
  try { const f = manifestFile(); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : []; } catch { return []; }
}
function writeManifest(list) { try { fs.writeFileSync(manifestFile(), JSON.stringify(list)); } catch {} }
function downloadExt(ct) {
  return ct.includes('flac') ? '.flac' : ct.includes('mpeg') || ct.includes('mp3') ? '.mp3'
    : ct.includes('m4a') || ct.includes('mp4') ? '.m4a' : ct.includes('wav') ? '.wav' : '';
}
function safeFileName(name, guid) {
  return String(name || guid).replace(/[\\/:*?"<>|]/g, '_').slice(0, 150);
}

/* ===== 本地文件代理的活动读流：覆盖下载前先关闭，规避 Windows 文件锁 =====
   复现到的真实报错：正在通过 /localfile 播放的歌曲，重复下载覆盖时
   fs.renameSync 抛 EPERM（文件被读流占用）。这里登记所有活动读流，覆盖前 destroy。 */
const activeLocalStreams = new Map(); // resolved path -> Set<ReadStream>
function trackLocalStream(file, stream) {
  const key = path.resolve(file);
  let set = activeLocalStreams.get(key);
  if (!set) { set = new Set(); activeLocalStreams.set(key, set); }
  set.add(stream);
  const drop = () => { set.delete(stream); if (!set.size) activeLocalStreams.delete(key); };
  stream.on('close', drop); stream.on('error', drop);
  return stream;
}
function closeLocalStreams(file) {
  const key = path.resolve(file);
  const set = activeLocalStreams.get(key);
  if (set) for (const s of Array.from(set)) { try { s.destroy(); } catch {} }
}

/* ===== 下载任务队列：支持暂停 / 继续 / 取消的可中止任务 ===== */
const downloadTasks = new Map();
let taskSeq = 0;
function taskView(t) {
  return {
    id: t.id, guid: t.guid, title: t.title || t.filename || t.guid, artist: t.artist || '',
    status: t.status, received: t.received || 0, total: t.total || 0,
    error: t.error || '', path: t.filePath || '', time: t.startedAt || 0
  };
}
function emitTasks() { send('download:tasks', Array.from(downloadTasks.values()).map(taskView)); }
async function closeTaskWS(t) {
  const ws = t.ws; t.ws = null;
  if (!ws) return;
  try { await Promise.race([new Promise(r => ws.end(r)), new Promise(r => setTimeout(r, 300))]); } catch {}
}

/* 封面与歌词伴随文件：下载音轨后尽力拉取，失败不影响音轨本身 */
function sidecarBase(filePath) { return filePath.replace(/\.[^.\\/]+$/, ''); }
async function fetchCoverBuffer(coverId, size) {
  if (!coverId) return null;
  try {
    const url = api.coverUrl(coverId, size || 480);
    const r = await fetch(url, { headers: api.signedHeaders('GET', url), signal: AbortSignal.timeout(12000) });
    const ct = r.headers.get('content-type') || '';
    if (!r.ok || ct.includes('json')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) return null;
    const ext = ct.includes('png') ? '.png' : '.jpg';
    return { buf, ext };
  } catch { return null; }
}
async function saveSidecars(task, filePath) {
  const out = {};
  const base = sidecarBase(filePath);
  // 封面
  try {
    const cover = await fetchCoverBuffer(task.coverId, 480);
    if (cover) {
      const p = base + '-cover' + cover.ext;
      fs.writeFileSync(p, cover.buf);
      out.coverPath = p;
    }
  } catch {}
  // 歌词：优先复用登录态 API，取 content 存为 .lrc
  try {
    const list = await api.lyrics(task.guid);
    const raw = list && list[0] && list[0].content;
    if (raw) { const p = base + '.lrc'; fs.writeFileSync(p, String(raw), 'utf8'); out.lyricPath = p; }
  } catch {}
  return out;
}

// ============ 本地代理：为 audio/img 提供带签名的资源 ============
function startProxy() {
  return new Promise(resolve => {
    proxyServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      try {
        if (url.pathname === '/stream') {
          const guid = url.searchParams.get('guid');
          if (!guid) { res.writeHead(400).end('missing guid'); return; }
          const target = api.streamUrl(guid);
          const headers = api.signedHeaders('GET', target);
          // 透传 Range 实现拖动进度
          if (req.headers.range) headers.Range = req.headers.range;
          const upstream = await fetch(target, { headers });
          const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
          // 服务端资源失效时返回 JSON 错误体，转成 502 让 audio 触发 error 事件
          if (contentType.includes('json')) {
            const errBody = await upstream.text();
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(errBody);
            return;
          }
          const passthrough = {};
          for (const h of ['content-range', 'accept-ranges', 'content-length', 'content-type']) {
            const v = upstream.headers.get(h);
            if (v && !contentType.includes('json')) passthrough[h] = v;
          }
          // Web Audio 的 MediaElementSource 需要 CORS 头才能读取频谱数据；
          // 本地代理同源解析，加通配头不影响局域网自用场景。
          passthrough['Access-Control-Allow-Origin'] = '*';
          res.writeHead(upstream.status, passthrough);
          if (upstream.body) {
            const reader = upstream.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(Buffer.from(value));
            }
          }
          res.end();
        } else if (url.pathname === '/cover') {
          const coverId = url.searchParams.get('coverId');
          const size = url.searchParams.get('size') || '400';
          if (!coverId) { res.writeHead(400).end('missing coverId'); return; }
          const target = api.coverUrl(coverId, size);
          const upstream = await fetch(target, { headers: api.signedHeaders('GET', target) });
          const ct = upstream.headers.get('content-type') || 'image/jpeg';
          res.writeHead(upstream.status, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' });
          res.write(Buffer.from(await upstream.arrayBuffer()));
          res.end();
        } else if (url.pathname === '/localfile') {
          // 本地曲库播放：从磁盘读取已下载文件，支持 Range 拖动进度，同源供 Web Audio 分析
          const file = url.searchParams.get('path');
          if (!file || !fs.existsSync(file)) { res.writeHead(404).end('local file not found'); return; }
          const stat = fs.statSync(file);
          if (!stat.isFile()) { res.writeHead(404).end('not a file'); return; }
          const ext = path.extname(file).toLowerCase();
          const ct = ext === '.flac' ? 'audio/flac' : ext === '.mp3' ? 'audio/mpeg'
            : ext === '.m4a' ? 'audio/mp4' : ext === '.wav' ? 'audio/wav'
            : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png'
            : ext === '.lrc' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
          const base = {
            'Content-Type': ct,
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-cache'
          };
          const range = req.headers.range;
          if (range) {
            const m = /bytes=(\d+)-(\d*)/.exec(range);
            if (m) {
              const start = Math.min(Number(m[1]), stat.size - 1);
              const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
              res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
              trackLocalStream(file, fs.createReadStream(file, { start, end })).pipe(res);
              return;
            }
          }
          res.writeHead(200, { ...base, 'Content-Length': stat.size });
          trackLocalStream(file, fs.createReadStream(file)).pipe(res);
        } else {
          res.writeHead(404).end('not found');
        }
      } catch (err) {
        res.writeHead(502).end(String(err.message || err));
      }
    });
    proxyServer.listen(0, '127.0.0.1', () => {
      proxyPort = proxyServer.address().port;
      global.__proxyPort = proxyPort;
      resolve(proxyPort);
    });
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    title: 'FnMusicDesktop - 飞牛 NAS 音乐（非官方）',
    frame: false,          // 去掉系统标题栏和菜单栏，用自定义标题栏融入主题
    backgroundColor: '#14121b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // 隐藏到托盘后仍继续播放，不被后台节流暂停
    }
  });
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.on('close', e => {
    // 点 X / win:close：拦截并隐藏到托盘，保持音乐继续播放
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

/* 显示主窗口：若已销毁则重建，避免托盘菜单点击 "Object has been destroyed" */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

function createLyricWindow() {
  if (lyricWindow) return;
  const display = screen.getPrimaryDisplay().workArea;
  const width = store.get('lyricWidth', 720);
  const height = store.get('lyricHeight', 240);
  const x = store.get('lyricX', Math.round(display.x + (display.width - width) / 2));
  const y = store.get('lyricY', Math.round(display.y + display.height - height - 80));
  lyricWindow = new BrowserWindow({
    width, height, x, y,
    transparent: true,
    frame: false,
    resizable: false,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  // 默认可交互，用户可直接拖动歌词调整位置；仅"锁定"时鼠标穿透。
  const locked = !!store.get('lyricLocked', false);
  lyricWindow.setIgnoreMouseEvents(locked, { forward: true });
  lyricWindow.setFocusable(!locked);
  lyricWindow.loadFile(path.join(__dirname, '../lyric/lyric.html'));
  lyricWindow.on('closed', () => { lyricWindow = null; refreshTrayMenu(); });
}

function buildTrayTemplate() {
  return [
    { label: '显示主窗口', click: () => showMainWindow() },
    { label: '桌面歌词', type: 'checkbox', checked: !!lyricWindow && !lyricWindow.isDestroyed(), click: m => {
        if (m.checked) { createLyricWindow(); refreshTrayMenu(); }
        else if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close();
        // close 事件会置空 lyricWindow 并调 refreshTrayMenu 同步 UI/托盘
      } },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } }
  ];
}

/* 歌词窗口状态变化后调用：刷新托盘勾选 + 通知渲染层同步按钮 */
function refreshTrayMenu() {
  try { if (tray) tray.setContextMenu(Menu.buildFromTemplate(buildTrayTemplate())); } catch {}
  send('lyric:state', !!lyricWindow && !lyricWindow.isDestroyed());
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '../../assets/tray.png');
    tray = new Tray(iconPath);
    tray.setToolTip('FnMusicDesktop（非官方）');
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayTemplate()));
    tray.on('click', () => showMainWindow());
  } catch (e) { console.error('tray error', e); }
}

// ============ IPC ============
const send = (channel, data) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
};

function registerIPC() {

  ipcMain.handle('api:checkServer', async (_, url) => { api.setServer(url); return api.checkServer(); });
  ipcMain.handle('api:login', async (_, url, username, password) => {
    api.setServer(url);
    return api.login(username, password);
  });
  ipcMain.handle('api:call', async (_, method, args) => {
    try {
      const fn = api[method];
      if (typeof fn !== 'function') throw new Error('未知接口: ' + method);
      return { ok: true, data: await fn.apply(api, args || []) };
    } catch (e) {
      return { ok: false, error: e.message, code: e.code };
    }
  });
  ipcMain.handle('config:get', (_, key, def) => store.get(key, def));
  ipcMain.handle('config:set', (_, key, value) => store.set(key, value));
  ipcMain.handle('proxy:port', () => proxyPort);
  // 渲染层主动拉取会话：不受 did-finish-load 事件时序影响，保证自动登录可靠
  ipcMain.handle('session:get', () => {
    const s = store.get('server');
    if (s?.url && s?.token) { api.setServer(s.url); api.token = s.token; return s; }
    return null;
  });

  // 自定义窗口拖拽（替代 -webkit-app-region:drag，避免吞掉按钮/输入框点击）
  ipcMain.on('win:drag', (_, dx, dy) => {
    if (!mainWindow || mainWindow.isMaximized()) return;
    const [x, y] = mainWindow.getPosition();
    mainWindow.setPosition(x + dx, y + dy);
  });

  // 自定义标题栏：窗口控制
  ipcMain.on('win:minimize', () => mainWindow?.minimize());
  ipcMain.on('win:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => {
    // 触发与原生关闭一致的"隐藏到托盘"逻辑（close 事件里拦截）
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
  ipcMain.handle('win:isMaximized', () => !!mainWindow?.isMaximized());
  mainWindow?.on('maximize', () => send('win:maximized', true));
  mainWindow?.on('unmaximize', () => send('win:maximized', false));

  // 桌面歌词
  ipcMain.handle('lyric:toggle', (_, show) => {
    if (show) createLyricWindow();
    else if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close();
    refreshTrayMenu();
    return !!lyricWindow && !lyricWindow.isDestroyed();
  });
  ipcMain.handle('lyric:visible', () => !!lyricWindow && !lyricWindow.isDestroyed());

  // 主窗口 -> 歌词窗口 状态同步
  ipcMain.on('player:state', (_, state) => { lyricWindow?.webContents.send('player:state', state); });
  ipcMain.on('lyric:position', (_, pos) => { lyricWindow?.webContents.send('lyric:position', pos); });
  ipcMain.on('lyric:lock', (_, locked) => {
    store.set('lyricLocked', !!locked);
    if (!lyricWindow) return;
    lyricWindow.setIgnoreMouseEvents(!!locked, { forward: true });
    lyricWindow.setFocusable(!locked);
  });
  // 锁定时窗口整体鼠标穿透；鼠标移到悬浮选项（仅"锁定"可点）上时临时恢复可点击，
  // 以便解锁。锁定时拖动/字号颜色调整一律拒绝，不因悬浮而放行。
  ipcMain.on('lyric:hover', (_, interactive) => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    const locked = !!store.get('lyricLocked', false);
    lyricWindow.setIgnoreMouseEvents(locked && !interactive, { forward: true });
  });
  // 推送字号/颜色配置；锁定状态下忽略，保证锁定后字体效果不被改变
  ipcMain.on('lyric:config', (_, cfg) => {
    if (store.get('lyricLocked', false)) return;
    lyricWindow?.webContents.send('lyric:config', cfg);
  });
  ipcMain.on('lyric:move', (_, dx, dy) => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    if (store.get('lyricLocked', false)) return; // 锁定时禁止调整位置
    const p = lyricWindow.getPosition();
    const nx = p[0] + dx, ny = p[1] + dy;
    lyricWindow.setPosition(nx, ny);
    store.set('lyricX', nx); store.set('lyricY', ny);
  });
  // 歌词窗 ✕：真正关闭并置空引用，保证 lyricVisible / 托盘 / 开关三处状态一致
  // （旧实现仅 hide() 不置空，导致 lyricVisible 仍为 true，再点播放栏图标时反而执行关闭，歌词打不开）
  ipcMain.on('lyric:hide', () => {
    if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close();
    else { lyricWindow = null; refreshTrayMenu(); send('lyric:hidden'); }
  });

  // ============ 下载与目录配置 ============
  ipcMain.handle('path:defaultDirs', () => {
    const base = app.getPath('music') || app.getPath('downloads');
    return {
      cache: path.join(base, 'FnMusicDesktop', 'cache'),
      download: path.join(base, 'FnMusicDesktop', 'downloads')
    };
  });
  ipcMain.handle('dialog:selectDir', async (_, current) => {
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: current || undefined
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.on('shell:openPath', (_, p) => { if (p) shell.openPath(p); });

  // ===== 下载任务：可暂停 / 继续 / 取消的流式下载 =====
  function startDownloadTask(opts) {
    const { guid, filename, dir, overwrite, title, artist, coverId } = opts || {};
    if (!guid || !dir) return { ok: false, error: '缺少歌曲标识或保存目录' };
    // 同曲目已有进行中任务则直接复用，避免重复排队
    const active = Array.from(downloadTasks.values()).find(t =>
      t.guid === guid && (t.status === 'queued' || t.status === 'downloading' || t.status === 'paused'));
    if (active) return { ok: true, id: active.id, reused: true };
    const id = `dl-${Date.now()}-${++taskSeq}`;
    const t = {
      id, guid, filename, dir, overwrite: !!overwrite, title, artist, coverId,
      status: 'queued', received: 0, total: 0, error: '', filePath: '', ext: '',
      startedAt: Date.now(), controller: null, ws: null
    };
    downloadTasks.set(id, t);
    emitTasks();
    runDownloadTask(t); // 不阻塞 IPC：立即返回 id，渲染层靠事件刷新进度
    return { ok: true, id };
  }

  async function runDownloadTask(t) {
    t.status = 'downloading'; t.error = '';
    const controller = new AbortController();
    t.controller = controller;
    emitTasks();
    try {
      const target = api.streamUrl(t.guid);
      const headers = api.signedHeaders('GET', target);
      const resumeFrom = t.received || 0;
      if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`;
      const upstream = await fetch(target, { headers, signal: controller.signal });
      const ct = upstream.headers.get('content-type') || '';
      if (!upstream.ok || ct.includes('json')) throw new Error('音源不可用');
      // 服务端支持 Range 时 206 表示断点续传；否则从头开始
      const partial = upstream.status === 206 && resumeFrom > 0;
      const startAt = partial ? resumeFrom : 0;
      if (!partial) t.received = 0;
      const len = Number(upstream.headers.get('content-length') || 0);
      t.total = partial ? startAt + len : len;

      fs.mkdirSync(t.dir, { recursive: true });
      const safe = safeFileName(t.filename || t.guid, t.guid);
      const ext = t.ext || downloadExt(ct);
      t.ext = ext;
      let filePath = path.join(t.dir, safe + ext);
      if (!t.overwrite) {
        let n = 1;
        while (fs.existsSync(filePath)) filePath = path.join(t.dir, `${safe} (${n++})${ext}`);
      }
      t.filePath = filePath;
      const tmp = filePath + '.part';
      t.tmpPath = tmp;
      const ws = fs.createWriteStream(tmp, { flags: partial && fs.existsSync(tmp) ? 'a' : 'w' });
      t.ws = ws;
      let written = startAt;
      if (upstream.body) {
        const reader = upstream.body.getReader();
        while (true) {
          let chunk;
          try { chunk = await reader.read(); }
          catch (e) { if (controller.signal.aborted) break; throw e; }
          if (chunk.done) break;
          if (chunk.value && chunk.value.length) {
            ws.write(Buffer.from(chunk.value));
            written += chunk.value.length;
            t.received = written;
            send('download:progress', { id: t.id, guid: t.guid, received: written, total: t.total });
            emitTasks();
          }
        }
      }
      await closeTaskWS(t);
      if (t.status === 'cancelled' || controller.signal.aborted && t.status !== 'paused') {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        downloadTasks.delete(t.id); emitTasks(); return;
      }
      if (t.status === 'paused') { emitTasks(); return; } // 保留 .part，等待继续

      // 落盘：先关闭正在读取该文件的本地流（Windows 文件锁），再重试替换
      closeLocalStreams(filePath);
      await new Promise(r => setTimeout(r, 60));
      let renamed = false, lastErr = null;
      for (let i = 0; i < 6 && !renamed; i++) {
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
          fs.renameSync(tmp, filePath);
          renamed = true;
        } catch (e) {
          lastErr = e;
          closeLocalStreams(filePath);
          await new Promise(r => setTimeout(r, 180));
        }
      }
      if (!renamed) throw lastErr || new Error('无法写入目标文件（可能被播放器占用）');

      // 伴随文件：封面 + 歌词（尽力而为，不影响音轨结果）
      const extra = await saveSidecars(t, filePath);
      // 更新本地曲库清单：按 guid 去重，重下载替换旧记录
      const manifest = readManifest().filter(x => x.guid !== t.guid);
      manifest.unshift({
        guid: t.guid, path: filePath, title: t.title || t.filename || t.guid, artist: t.artist || '',
        size: written, ext, time: Date.now(), coverPath: extra.coverPath || '', lyricPath: extra.lyricPath || ''
      });
      writeManifest(manifest);
      t.status = 'done'; t.received = written;
      send('download:progress', { id: t.id, guid: t.guid, received: written, total: written, done: true });
      emitTasks();
    } catch (e) {
      // 暂停/取消导致的 abort 不是错误
      if (controller.signal.aborted && (t.status === 'paused' || t.status === 'cancelled')) return;
      t.status = 'error'; t.error = e.message || String(e);
      emitTasks();
    } finally {
      t.controller = null;
    }
  }

  ipcMain.handle('download:track', async (_, opts) => startDownloadTask(opts)); // 兼容旧调用
  ipcMain.handle('download:start', async (_, opts) => startDownloadTask(opts));
  ipcMain.handle('download:tasks', () => Array.from(downloadTasks.values()).map(taskView));
  ipcMain.handle('download:pause', (_, id) => {
    const t = downloadTasks.get(id);
    if (!t || (t.status !== 'downloading' && t.status !== 'queued')) return { ok: false, error: '任务不可暂停' };
    t.status = 'paused';
    try { t.controller?.abort(); } catch {}
    emitTasks();
    return { ok: true };
  });
  ipcMain.handle('download:resume', (_, id) => {
    const t = downloadTasks.get(id);
    if (!t || t.status !== 'paused') return { ok: false, error: '任务不可继续' };
    runDownloadTask(t);
    return { ok: true };
  });
  ipcMain.handle('download:cancel', async (_, id) => {
    const t = downloadTasks.get(id);
    if (!t) return { ok: false };
    t.status = 'cancelled';
    try { t.controller?.abort(); } catch {}
    await closeTaskWS(t);
    try { if (t.tmpPath && fs.existsSync(t.tmpPath)) fs.unlinkSync(t.tmpPath); } catch {}
    downloadTasks.delete(id);
    emitTasks();
    return { ok: true };
  });
  ipcMain.handle('download:clearFinished', () => {
    for (const [id, t] of downloadTasks) if (t.status === 'done' || t.status === 'error') downloadTasks.delete(id);
    emitTasks();
    return { ok: true };
  });

  // 本地曲库：读取已下载清单（过滤已不存在的物理文件）
  ipcMain.handle('library:list', () => {
    return readManifest().filter(x => { try { return x.path && fs.existsSync(x.path); } catch { return false; } });
  });
  // 查询某 guid 是否已下载（用于下载前重复提示 / 搜索本地标记）
  ipcMain.handle('library:has', (_, guid) => {
    const hit = readManifest().find(x => x.guid === guid && fs.existsSync(x.path));
    return hit ? { path: hit.path, size: hit.size, time: hit.time } : null;
  });
  // 读取本地歌词 / 封面伴随文件（离线可显示）
  ipcMain.handle('library:lyric', (_, guid) => {
    const hit = readManifest().find(x => x.guid === guid && x.lyricPath && fs.existsSync(x.lyricPath));
    if (!hit) return '';
    try { return fs.readFileSync(hit.lyricPath, 'utf8'); } catch { return ''; }
  });
  // 删除本地歌曲（音轨 + 封面 + 歌词 + 清单）
  ipcMain.handle('library:remove', (_, guid) => {
    try {
      const manifest = readManifest();
      const hit = manifest.find(x => x.guid === guid);
      if (hit) {
        for (const p of [hit.path, hit.coverPath, hit.lyricPath]) {
          if (p && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch {} }
        }
      }
      writeManifest(manifest.filter(x => x.guid !== guid));
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
  // 打开本地文件所在目录并选中
  ipcMain.handle('shell:showItem', (_, p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); });

  // 媒体键
  globalShortcut.register('MediaPlayPause', () => send('media:playpause'));
  globalShortcut.register('MediaNextTrack', () => send('media:next'));
  globalShortcut.register('MediaPreviousTrack', () => send('media:prev'));
}

/* 单实例：同一 userData 下只允许一个客户端；重复启动时唤醒并聚焦已有窗口（含从托盘隐藏的情况） */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => { showMainWindow(); });

  app.whenReady().then(async () => {
    await startProxy();
    registerIPC();
    createMainWindow();
    createTray();
    // 恢复 token（主进程侧：代理/签名用）。渲染层改为主动拉取 session，避免 did-finish-load 事件时序丢失
    const saved = store.get('server');
    if (saved?.url && saved?.token) {
      api.setServer(saved.url);
      api.token = saved.token;
    }
    app.on('activate', () => showMainWindow());
  });
}

// 所有窗口关闭（含隐藏后系统级关闭）时真正退出
app.on('window-all-closed', () => { if (process.platform !== 'darwin') { isQuitting = true; app.quit(); } });
// 只有真正退出才置标志，不再持久化 minimizeToTray（否则一次退出后所有后续点 X 都会真退出）
app.on('before-quit', () => { isQuitting = true; });
app.on('will-quit', () => globalShortcut.unregisterAll());
