const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fnmusic', {
  checkServer: url => ipcRenderer.invoke('api:checkServer', url),
  login: (url, u, p) => ipcRenderer.invoke('api:login', url, u, p),
  call: (method, args) => ipcRenderer.invoke('api:call', method, args),
  configGet: (k, d) => ipcRenderer.invoke('config:get', k, d),
  configSet: (k, v) => ipcRenderer.invoke('config:set', k, v),
  sessionGet: () => ipcRenderer.invoke('session:get'),
  proxyPort: () => ipcRenderer.invoke('proxy:port'),
  // 自定义窗口拖拽
  winDrag: (dx, dy) => ipcRenderer.send('win:drag', dx, dy),
  // 自定义标题栏窗口控制
  winMinimize: () => ipcRenderer.send('win:minimize'),
  winMaximize: () => ipcRenderer.send('win:maximize'),
  winClose: () => ipcRenderer.send('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  toggleLyric: show => ipcRenderer.invoke('lyric:toggle', show),
  lyricVisible: () => ipcRenderer.invoke('lyric:visible'),
  // 主窗口发送播放状态
  sendPlayerState: state => ipcRenderer.send('player:state', state),
  sendLyricPosition: pos => ipcRenderer.send('lyric:position', pos),
  setLyricLock: locked => ipcRenderer.send('lyric:lock', locked),
  hoverLyric: interactive => ipcRenderer.send('lyric:hover', interactive),
  setLyricConfig: cfg => ipcRenderer.send('lyric:config', cfg),
  moveLyric: (dx, dy) => ipcRenderer.send('lyric:move', dx, dy),
  hideLyric: () => ipcRenderer.send('lyric:hide'),
  // 事件监听
  on: (channel, cb) => ipcRenderer.on(channel, (_, data) => cb(data))
});
