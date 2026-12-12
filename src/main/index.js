/**
 * FnMusicDesktop - 非官方飞牛 NAS 音乐客户端 · 主进程
 */
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, globalShortcut } = require('electron');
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
