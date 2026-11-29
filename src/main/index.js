/**
 * FnMusic Local Client - 非官方飞牛 NAS 音乐客户端 · 主进程
 */
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, globalShortcut } = require('electron');
// 飞牛 NAS 局域网自签证书：客户端允许连接（仅用于本地 NAS，请在可信网络使用）
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
app.commandLine.appendSwitch('ignore-certificate-errors');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { MusicApi } = require('./api');

let mainWindow = null;
let lyricWindow = null;
let tray = null;
let proxyServer = null;
let proxyPort = 0;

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
    title: 'FnMusic Local Client - 飞牛 NAS 音乐（非官方）',
    frame: false,          // 去掉系统标题栏和菜单栏，用自定义标题栏融入主题
    backgroundColor: '#14121b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.on('close', e => {
    if (store.get('minimizeToTray', true)) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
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
  lyricWindow.setIgnoreMouseEvents(true, { forward: true });
  lyricWindow.loadFile(path.join(__dirname, '../lyric/lyric.html'));
  lyricWindow.on('closed', () => { lyricWindow = null; });
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '../../assets/tray.png');
    tray = new Tray(iconPath);
    tray.setToolTip('FnMusic Local Client（非官方）');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
      { label: '桌面歌词', type: 'checkbox', checked: !!lyricWindow, click: m => m.checked ? createLyricWindow() : lyricWindow?.close() },
      { type: 'separator' },
      { label: '退出', click: () => { store.set('minimizeToTray', false); app.quit(); } }
    ]));
    tray.on('click', () => mainWindow?.show());
  } catch (e) { console.error('tray error', e); }
}

// ============ IPC ============
function registerIPC() {
  const send = (channel, data) => mainWindow?.webContents.send(channel, data);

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
    // 触发与原生关闭一致的"最小化到托盘"逻辑
    mainWindow?.close();
  });
  ipcMain.handle('win:isMaximized', () => !!mainWindow?.isMaximized());
  mainWindow?.on('maximize', () => send('win:maximized', true));
  mainWindow?.on('unmaximize', () => send('win:maximized', false));

  // 桌面歌词
  ipcMain.handle('lyric:toggle', (_, show) => {
    if (show) createLyricWindow(); else lyricWindow?.close();
    return !!lyricWindow;
  });
  ipcMain.handle('lyric:visible', () => !!lyricWindow);

  // 主窗口 -> 歌词窗口 状态同步
  ipcMain.on('player:state', (_, state) => { lyricWindow?.webContents.send('player:state', state); });
  ipcMain.on('lyric:position', (_, pos) => { lyricWindow?.webContents.send('lyric:position', pos); });
  ipcMain.on('lyric:lock', (_, locked) => {
    if (!lyricWindow) return;
    lyricWindow.setIgnoreMouseEvents(locked, { forward: true });
    lyricWindow.setFocusable(!locked);
  });
  ipcMain.on('lyric:move', (_, dx, dy) => {
    if (!lyricWindow) return;
    const p = lyricWindow.getPosition();
    const nx = p[0] + dx, ny = p[1] + dy;
    lyricWindow.setPosition(nx, ny);
    store.set('lyricX', nx); store.set('lyricY', ny);
  });
  ipcMain.on('lyric:hide', () => { lyricWindow?.hide(); send('lyric:hidden'); });

  // 媒体键
  globalShortcut.register('MediaPlayPause', () => send('media:playpause'));
  globalShortcut.register('MediaNextTrack', () => send('media:next'));
  globalShortcut.register('MediaPreviousTrack', () => send('media:prev'));
}

app.whenReady().then(async () => {
  await startProxy();
  registerIPC();
  createMainWindow();
  createTray();
  // 恢复 token
  const saved = store.get('server');
  if (saved?.url && saved?.token) {
    api.setServer(saved.url);
    api.token = saved.token;
    mainWindow.webContents.once('did-finish-load', () => {
      mainWindow.webContents.send('session:restored', saved);
    });
  }
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createMainWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { store.set('minimizeToTray', false); });
app.on('will-quit', () => globalShortcut.unregisterAll());
