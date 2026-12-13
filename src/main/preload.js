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
  // 下载与目录
  defaultDirs: () => ipcRenderer.invoke('path:defaultDirs'),
  selectDir: current => ipcRenderer.invoke('dialog:selectDir', current),
  downloadTrack: opts => ipcRenderer.invoke('download:track', opts),
  downloadStart: opts => ipcRenderer.invoke('download:start', opts),
  downloadTasks: () => ipcRenderer.invoke('download:tasks'),
  downloadPause: id => ipcRenderer.invoke('download:pause', id),
  downloadResume: id => ipcRenderer.invoke('download:resume', id),
  downloadCancel: id => ipcRenderer.invoke('download:cancel', id),
  downloadClearFinished: () => ipcRenderer.invoke('download:clearFinished'),
  libraryList: () => ipcRenderer.invoke('library:list'),
  libraryHas: guid => ipcRenderer.invoke('library:has', guid),
  libraryLyric: guid => ipcRenderer.invoke('library:lyric', guid),
  libraryRemove: guid => ipcRenderer.invoke('library:remove', guid),
  showItem: p => ipcRenderer.invoke('shell:showItem', p),
  openPath: p => ipcRenderer.send('shell:openPath', p),
  // 事件监听
  on: (channel, cb) => ipcRenderer.on(channel, (_, data) => cb(data))
});
