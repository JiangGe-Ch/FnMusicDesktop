/* FnMusicDesktop - 非官方飞牛 NAS 音乐客户端 · 渲染进程逻辑 */
const $ = id => document.getElementById(id);
const api = window.fnmusic;

const state = {
  server: '', token: '', user: null, accountKey: '',
  view: 'library', searchTab: 'track', searchQuery: '',
  queue: [], index: -1, playing: false,
  mode: 'loop', // loop | single | shuffle
  volume: 80, proxyPort: 0,
  lyrics: [], lyricIndex: -1,
  detail: null,
  playerOpen: false
};

const audio = $('audio');
let playFailCount = 0; // 连续播放失败计数，防止队列全部失效时死循环

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2200);
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtTime(sec) { if (!isFinite(sec)) return '0:00'; sec = Math.floor(sec); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; }
/* 同步进度条：value 为 0-1000，--pct 驱动已播部分填充色 */
function setSeek(id, pct) {
  const el = $(id);
  if (!el) return;
  const v = Math.max(0, Math.min(1000, Math.round(pct || 0)));
  el.value = v;
  el.style.setProperty('--pct', (v / 10) + '%');
}
function artists(t) { return (t.artists || []).map(a => a.name).join(' / '); }
// 加载失败时的默认封面（内嵌音符 SVG，避免破损图标）
const DEFAULT_COVER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3a2230"/><stop offset="1" stop-color="#1e1b26"/></linearGradient></defs>' +
  '<rect width="120" height="120" fill="url(#g)"/>' +
  '<text x="60" y="78" font-size="58" text-anchor="middle" fill="#e01e3a">♪</text></svg>');
function coverUrl(coverId, size = 300) { return coverId ? `http://127.0.0.1:${state.proxyPort}/cover?coverId=${encodeURIComponent(coverId)}&size=${size}` : DEFAULT_COVER; }
function streamUrl(guid) { return `http://127.0.0.1:${state.proxyPort}/stream?guid=${encodeURIComponent(guid)}`; }

async function call(method, args = []) {
  const r = await api.call(method, args);
  if (!r.ok) {
    if (r.code === 'TOKEN_EXPIRED') { toast('登录已过期，请重新登录'); logout(); }
    throw new Error(r.error);
  }
  return r.data;
}

// ============ 自定义标题栏 & 窗口拖拽 ============
// 弃用 -webkit-app-region:drag（会吞掉其区域内按钮/输入框的真实鼠标事件），
// 改为在指定的非交互区域监听鼠标并通过 IPC 移动窗口。
function bindWindowDrag() {
  let dragging = false, lastX = 0, lastY = 0;
  const zones = [
    () => $('loginPage') && !$('loginPage').classList.contains('hidden') ? document.querySelector('.login-brand') : null,
    () => document.querySelector('.side-brand'),
    () => document.querySelector('.topbar'),
    () => state.playerOpen && !$('playerPage').classList.contains('hidden') ? $('playerPage') : null
  ];
  const isDragTarget = e => {
    if (e.target.closest('button, input, .topbar-search, .tb-btn')) return false;
    return zones.some(z => {
      const el = z();
      if (!el) return false;
      // 播放页只在顶部 90px 空白处可拖（按钮已在上面排除），
      // 避免拖动封面、歌词和进度条区域
      if (el.id === 'playerPage') return e.clientY - el.getBoundingClientRect().top < 90;
      return el === e.target || el.contains(e.target);
    });
  };
  document.addEventListener('mousedown', e => {
    if (e.button !== 0 || !isDragTarget(e)) return;
    dragging = true; lastX = e.screenX; lastY = e.screenY;
    e.preventDefault();
  });
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.screenX - lastX, dy = e.screenY - lastY;
    lastX = e.screenX; lastY = e.screenY;
    if (dx || dy) api.winDrag(dx, dy);
  });
  const stop = () => { dragging = false; };
  document.addEventListener('mouseup', stop);
  document.addEventListener('mouseleave', stop);
}

function bindTitlebar() {
  bindWindowDrag();
  const maxBtn = $('winMax');
  const syncMax = async () => {
    const m = await api.isMaximized();
    maxBtn.classList.toggle('maximized', m);
    maxBtn.title = m ? '还原' : '最大化';
  };
  $('winMin').onclick = () => api.winMinimize();
  maxBtn.onclick = () => { api.winMaximize(); setTimeout(syncMax, 120); };
  $('winClose').onclick = () => api.winClose();
  api.on('win:maximized', () => syncMax());
  syncMax();
}

// ============ 登录 ============
// 修复：用户可能在 init() 的异步 IPC 返回前就开始输入，
// 旧代码在这些 await 之后无条件写回保存值，覆盖用户输入，表现为"无法输入"。
let loginTouched = false;
['serverInput', 'userInput', 'passInput'].forEach(id => {
  const el = $(id);
  el.addEventListener('input', () => { loginTouched = true; });
  el.addEventListener('keydown', () => { loginTouched = true; });
});

/* 恢复登录表单：启动时和每次退出登录后都调用。
   注意 autocomplete=off，避免浏览器自动填充提前触发 input 事件把 loginTouched 置真，
   否则保存的用户名会被跳过恢复。 */
async function restoreLoginForm() {
  const saved = await api.configGet('server', null);
  const savedPass = await api.configGet('password', '');
  const remember = await api.configGet('remember', true);
  if (!loginTouched) {
    if (saved?.url) $('serverInput').value = saved.url;
    if (saved?.username) $('userInput').value = saved.username;
    $('passInput').value = remember ? (savedPass || '') : '';
  }
  $('rememberCheck').checked = remember;
  loginTouched = false; // 清除自动填充等遗留标记
}

/* 把桌面歌词开关 UI 同步到指定状态（托盘菜单/播放页/设置/快捷键统一走这里） */
function applyLyricUI(visible) {
  $('pbLyric')?.classList.toggle('on', visible);
  const ppToggle = $('ppLyricToggle');
  if (ppToggle) { ppToggle.classList.toggle('on', visible); ppToggle.textContent = visible ? '词' : '词'; }
  const sw = $('settingLyricSwitch');
  if (sw) { sw.setAttribute('aria-checked', visible ? 'true' : 'false'); }
}

async function init() {
  bindTitlebar();
  $('pbCover').src = DEFAULT_COVER; // 未播放时显示默认封面，避免破损图标
  state.proxyPort = await api.proxyPort();
  await restoreLoginForm();

  // 应用持久化的播放页歌词样式（先载入 localStorage 的值）
  try {
    $('ppLyricSize').value = Number(localStorage.getItem('fnmusic_player_lyric_fs') || 20);
    $('ppLyricColor').value = localStorage.getItem('fnmusic_player_lyric_color') || '#ffffff';
    applyPlayerLyricStyle();
  } catch {}
  api.on('media:playpause', () => togglePlay());
  api.on('media:next', () => next());
  api.on('media:prev', () => prev());
  // 托盘菜单切换歌词后，主进程推送状态，渲染层据此同步按钮（不再各自维护）
  api.on('lyric:state', visible => applyLyricUI(!!visible));
  api.on('lyric:hidden', () => applyLyricUI(false));

  // 主动拉取会话：勾选"记住登录"且 token 有效时自动进入主页
  let s = null;
  try { s = await api.sessionGet(); } catch {}
  if (s?.token) {
    state.server = s.url; state.token = s.token; state.user = s.user;
    state.accountKey = s.accountKey || s.user?.id || s.user?.name || '';
    await enterApp();
  }
}

$('loginBtn').onclick = async () => {
  const server = $('serverInput').value.trim();
  const user = $('userInput').value.trim();
  const pass = $('passInput').value;
  if (!server || !user || !pass) { showLoginError('请填写服务器地址、用户名和密码'); return; }
  const btn = $('loginBtn'); btn.disabled = true; btn.textContent = '登录中...';
  $('loginError').textContent = '';
  try {
    const data = await api.login(server, user, pass);
    const remember = $('rememberCheck').checked;
    state.server = server.replace(/\/+$/, ''); state.token = data.userToken; state.user = data.user;
    state.accountKey = data.user?.id || data.user?.name || user;
    // 只有勾选"记住登录"才保存 token → 下次启动自动登录；否则清空 token 停在登录页
    await api.configSet('server', { url: state.server, token: remember ? state.token : '', user: remember ? data.user : null, accountKey: state.accountKey });
    await api.configSet('username', user);
    await api.configSet('password', remember ? pass : '');
    await api.configSet('remember', remember);
    enterApp();
  } catch (e) { showLoginError(e.message || '登录失败，请检查地址和账号'); }
  finally { btn.disabled = false; btn.textContent = '登录'; }
};
function showLoginError(msg) { $('loginError').textContent = msg; }
$('passInput').onkeydown = e => { if (e.key === 'Enter') $('loginBtn').click(); };

/* ===== 播放状态按账号持久化 =====
   每个账号保存自己的播放队列/当前曲目/进度，换账号各记各的：
   - 退出登录时保存快照；再次登录同一账号时恢复显示并可续播
   - 换账号登录时读取该账号自己的快照（没有则留空） */
function playbackKey(key) { return 'playback:' + (key || state.accountKey || 'anonymous'); }

async function savePlaybackState() {
  if (!state.accountKey) return;
  const t = state.queue[state.index];
  if (!t) { await api.configSet(playbackKey(), null); return; }
  await api.configSet(playbackKey(), {
    queue: state.queue,
    index: state.index,
    currentGuid: state.currentGuid,
    currentTime: audio.currentTime || 0,
    volume: state.volume,
    mode: state.mode,
    title: t.title,
    artist: artists(t),
    coverId: t.coverId
  });
}

async function restorePlaybackState() {
  if (!state.accountKey) { resetPlayer(); return; }
  const saved = await api.configGet(playbackKey(), null);
  if (!saved || !Array.isArray(saved.queue) || !saved.queue.length ||
      saved.index < 0 || saved.index >= saved.queue.length) { resetPlayer(); return; }

  state.queue = saved.queue;
  state.index = saved.index;
  state.currentGuid = saved.currentGuid || saved.queue[saved.index]?.guid || '';
  state.playing = false;
  state.lyrics = []; state.lyricIndex = -1;
  if (typeof saved.volume === 'number') state.volume = saved.volume;
  if (saved.mode) state.mode = saved.mode;

  const t = state.queue[state.index];
  $('pbTitle').textContent = saved.title || t.title || '';
  $('pbArtist').textContent = saved.artist || artists(t);
  $('ppTitle').textContent = saved.title || t.title || '';
  $('ppArtist').textContent = saved.artist || artists(t);
  $('pbCover').onerror = () => { $('pbCover').onerror = null; $('pbCover').src = DEFAULT_COVER; };
  $('pbCover').src = coverUrl(t.coverId ?? saved.coverId, 120);
  setCover($('ppCover'), t.coverId ?? saved.coverId, 600, DEFAULT_COVER);
  updatePlayerBg(t);
  const pos = saved.currentTime || 0;
  ['pbCur', 'ppCur'].forEach(id => { $(id).textContent = fmtTime(pos); });
  ['pbDur', 'ppDur'].forEach(id => { $(id).textContent = '0:00'; });
  ['pbSeek', 'ppSeek'].forEach(id => setSeek(id, 0));
  setVolume(state.volume);
  syncPlayIcons();
  syncRowHighlight();
  syncFavButtons();
  pushPlayerState();
  updateMediaMetadata(t);
  // 设置音源但不自动播放；用户点播放即从保存进度续播
  audio.removeAttribute('src'); audio.load();
  audio.src = streamUrl(t.guid);
  audio.addEventListener('loadedmetadata', function seekOnce() {
    audio.removeEventListener('loadedmetadata', seekOnce);
    try { if (pos > 1 && isFinite(audio.duration)) audio.currentTime = Math.min(pos, audio.duration - 1); } catch {}
  });
  loadLyrics(t);
}

/* 账号切换/退出时彻底复位播放栏，避免上一账号歌曲残留却无法播放 */
function resetPlayer() {
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  playFailCount = 0;
  Object.assign(state, { queue: [], index: -1, playing: false, currentGuid: '', lyrics: [], lyricIndex: -1 });
  $('pbTitle').textContent = '未播放';
  $('pbArtist').textContent = '';
  $('pbLyricLine').textContent = '';
  $('pbLyricLine').classList.add('hidden');
  $('pbCover').src = DEFAULT_COVER;
  $('ppTitle').textContent = '未播放';
  $('ppArtist').textContent = '';
  $('ppCover').src = DEFAULT_COVER;
  ['pbCur', 'pbDur', 'ppCur', 'ppDur'].forEach(id => { $(id).textContent = '0:00'; });
  ['pbSeek', 'ppSeek'].forEach(id => setSeek(id, 0));
  $('pbLyric').classList.remove('on');
  syncPlayIcons();
  syncRowHighlight();
  syncFavButtons();
  pushPlayerState();
  if (state.playerOpen) closePlayerPage();
}

async function logout() {
  await savePlaybackState(); // 先保存当前账号的播放状态，再清空
  resetPlayer(); state.token = '';
  // 复位所有临时 UI 状态：残留的遮罩 / 全屏 / 搜索页闭包会吞掉登录页输入
  await closePlayerPage();
  hideCtxMenu();
  ['songInfoModal', 'newPlaylistModal', 'playlistModal', 'playerSettingsModal', 'queuePanel'].forEach(id => $(id)?.classList.add('hidden'));
  bindGlobalSearch();
  await api.configSet('server', { url: state.server, token: '', user: null });
  $('app').classList.add('hidden'); $('loginPage').classList.remove('hidden');
  await restoreLoginForm();
  setTimeout(() => $('serverInput').focus(), 60);
}

async function enterApp() {
  // 按账号恢复播放状态（无快照则复位为空）；不再无条件重置
  savePlaybackState._last = 0;
  await restorePlaybackState();
  $('loginPage').classList.add('hidden'); $('app').classList.remove('hidden');
  $('userLabel').textContent = state.user?.name || '';
  $('serverInput').value = state.server;
  // 以主进程歌词窗口真实状态为准，避免托盘/按钮/窗口三者不符
  try { applyLyricUI(!!(await api.lyricVisible())); } catch {}
  renderSidebarPlaylists();
  loadView('home');
}

// ============ 导航 ============
function activateNav(el) {
  document.querySelectorAll('.sidebar .nav-item').forEach(n => n.classList.remove('active'));
  el.classList.add('active');
}
document.querySelectorAll('.sidebar .nav-item').forEach(el => {
  el.onclick = () => { activateNav(el); loadView(el.dataset.view); };
});

/* 侧栏歌单：统一汇聚到「我的歌单」单一入口（歌单列表在歌单页内展示），
   一级菜单不再逐个列出自建歌单。静态入口的点击由导航统一绑定处理。 */
async function renderSidebarPlaylists() {
  // 无操作：歌单页会自行拉取并展示全部歌单；新建/删除后歌单页刷新即可。
  // 保留此函数供既有调用点使用，未来可在此更新入口角标。
}

$('collapseBtn').onclick = () => {
  const collapsed = $('sidebar').classList.toggle('collapsed');
  const ico = $('collapseBtn').querySelector('.nav-ico');
  const txt = $('collapseBtn').querySelector('.nav-text');
  ico.textContent = collapsed ? '›' : '‹';
  txt.textContent = collapsed ? '展开' : '收起';
};
if ($('addPlaylistNav')) $('addPlaylistNav').onclick = e => {
  e.stopPropagation();
  pendingAddGuid = null;
  $('newPlaylistName').value = '';
  $('newPlaylistModal').classList.remove('hidden');
  setTimeout(() => $('newPlaylistName').focus(), 50);
};

/* 顶部全局搜索：任何页面均可搜索，结果在搜索页展示 */
function doGlobalSearch() {
  const q = $('globalSearch').value.trim();
  if (!q) return;
  state.searchQuery = q;
  loadView('search');
  document.querySelectorAll('.sidebar .nav-item').forEach(n => n.classList.remove('active'));
  const nav = document.querySelector('.sidebar .nav-item[data-view="search"]');
  if (nav) nav.classList.add('active');
}
/* 搜索框事件统一入口：默认跳搜索页；搜索页内改为 doSearch。
   loadView/logout 必须恢复默认绑定，否则残留闭包会导致输入框异常。 */
function bindGlobalSearch(handler = doGlobalSearch) {
  if ($('globalSearchBtn')) $('globalSearchBtn').onclick = handler;
  if ($('globalSearch')) $('globalSearch').onkeydown = e => { if (e.key === 'Enter') handler(); };
}
bindGlobalSearch();

const TITLES = { home: '首页', library: '音乐库', search: '搜索', favorite: '收藏', recent: '最近', album: '专辑', artist: '歌手', genre: '风格', folder: '文件夹', playlist: '歌单', detail: '详情' };

async function loadView(view, detail) {
  state.view = view; state.detail = detail || null;
  $('viewTitle').textContent = detail?.title || TITLES[view] || '';
  $('backBtn').classList.toggle('hidden', !detail);
  // 搜索页：全局搜索框伸长并高亮，作为页面唯一搜索入口
  const isSearch = view === 'search';
  document.querySelector('.topbar-search')?.classList.toggle('expanded', isSearch);
  document.querySelector('.topbar')?.classList.toggle('search-mode', isSearch);
  if (!isSearch) bindGlobalSearch();
  const c = $('content'); c.innerHTML = '<div class="empty">加载中...</div>';
  try {
    if (view === 'home') await renderHome(c);
    else if (view === 'library') await renderLibrary(c);
    else if (view === 'favorite') await renderFavorite(c);
    else if (view === 'recent') await renderRecent(c);
    else if (view === 'album') await renderGrid(c, 'albumList', '专辑');
    else if (view === 'artist') await renderGrid(c, 'artistList', '歌手');
    else if (view === 'genre') await renderGenres(c);
    else if (view === 'folder') await renderFolder(c);
    else if (view === 'playlist') await renderGrid(c, 'playlistList', '歌单');
    else if (view === 'search') renderSearch(c);
    else if (view === 'detail') await renderDetail(c, detail);
  } catch (e) { c.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
}

$('backBtn').onclick = () => loadView('home');

function fmtSize(bytes) { if (!bytes) return '-'; return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : (bytes / 1024).toFixed(0) + ' KB'; }
function fmtCodec(t) { return (t.audioSpec?.format || t.audioSpec?.codec || '').toUpperCase() || '-'; }

/* 首页：四张入口卡片 + 最近播放 + 最近添加 */
async function renderHome(c) {
  const [history, tracks, albums, fav] = await Promise.all([
    call('playHistory', [1, 12]).catch(() => ({ data: { list: [] } })),
    call('trackList', [1, 30]).catch(() => ({ data: { list: [] } })),
    call('albumList', [1, 12]).catch(() => ({ data: { list: [] } })),
    call('favoriteList', [1, -1]).catch(() => ({ data: { list: [] } }))
  ]);
  const recent = history.data?.list || [], all = tracks.data?.list || [], alb = albums.data?.list || [];
  const recentHtml = recent.length ? recent.slice(0, 12).map(t => `
    <div class="recent-item" data-guid="${t.guid}">
      <img src="${coverUrl(t.coverId, 120)}" onerror="this.style.opacity=0">
      <div class="ri-meta"><div class="ri-title">${esc(t.title)}</div><div class="ri-sub">${esc(artists(t))}</div></div>
    </div>`).join('') : '<div class="empty">暂无播放记录</div>';
  c.innerHTML = `
    <div class="home-cards">
      <div class="home-card hc-roam" data-go="library"><div class="hc-covers">${alb.slice(0,4).map(a=>`<img src="${coverUrl(a.coverId,120)}" onerror="this.style.opacity=0">`).join('')}</div><span class="hc-label">♫ 漫游</span></div>
      <div class="home-card hc-fav" data-go="favorite"><span class="hc-emoji">♥</span><span class="hc-label">收藏 <small>${fav.data?.list?.length || 0} 首</small></span></div>
      <div class="home-card hc-recent" data-go="recent"><span class="hc-emoji">◷</span><span class="hc-label">最近播放</span></div>
      <div class="home-card hc-added" data-go="library"><span class="hc-emoji">＋</span><span class="hc-label">最近添加</span></div>
    </div>
    <div class="section-title">最近播放</div>
    <div class="recent-grid">${recentHtml}</div>
    <div class="section-title">最近添加专辑</div>
    <div class="card-grid" id="homeAlbumCards"></div>
    <div class="section-title">最近添加歌曲</div>
    ${trackTableHTML(all)}
  `;
  renderCards($('homeAlbumCards'), alb, 'album');
  c.querySelectorAll('.home-card').forEach(el => { el.onclick = () => loadView(el.dataset.go); });
  c.querySelectorAll('.recent-item').forEach(el => { el.onclick = () => { state.queue = recent; playIndex(recent.findIndex(t => t.guid === el.dataset.guid)); }; });
  bindTrackRows(c, all);
}

async function renderLibrary(c) {
  const [tracks, albums] = await Promise.all([call('trackList', [1, 50]), call('albumList', [1, 12])]);
  const list = tracks.data?.list || [];
  c.innerHTML = `
    <div class="page-hero"><div><h3>音乐库</h3><p>共 ${tracks.data?.total || 0} 首歌曲</p></div>
      <div class="hero-actions"><button class="play-all" id="playAll">▶ 播放全部</button><button class="play-shuffle" id="playShuffle">⤨ 随机</button></div></div>
    <div class="section-title">推荐专辑</div>
    <div class="card-grid" id="albumCards"></div>
    <div class="section-title">全部歌曲 <span class="more">${tracks.data?.total || 0} 首</span></div>
    ${trackTableHTML(list)}
  `;
  renderCards($('albumCards'), albums.data?.list || [], 'album');
  $('playAll').onclick = () => { state.queue = list; playIndex(0); };
  $('playShuffle').onclick = () => { state.queue = [...list].sort(() => Math.random() - .5); playIndex(0); };
  bindTrackRows(c, list);
}

async function renderFavorite(c) {
  const r = await call('favoriteList', [1, -1]);
  const list = r.data?.list || [];
  c.innerHTML = `<div class="page-hero fav-hero"><div class="fav-cover">♥</div><div><h3>收藏</h3><p>共 ${list.length} 首歌曲</p></div>
    <div class="hero-actions"><button class="play-all" id="playAll">▶ 播放全部</button><button class="play-shuffle" id="playShuffle">⤨ 随机</button></div></div>
    ${list.length ? trackTableHTML(list) : '<div class="empty">还没有收藏的歌曲</div>'}`;
  if (list.length) {
    $('playAll').onclick = () => { state.queue = list; playIndex(0); };
    $('playShuffle').onclick = () => { state.queue = [...list].sort(() => Math.random() - .5); playIndex(0); };
    bindTrackRows(c, list);
  }
}

/* 最近播放 */
async function renderRecent(c) {
  const r = await call('playHistory', [1, 100]);
  const list = r.data?.list || [];
  c.innerHTML = `<div class="section-title">最近播放 <span class="more">共 ${r.data?.total || list.length} 首</span></div>` + (list.length ? trackTableHTML(list) : '<div class="empty">暂无播放记录</div>');
  if (list.length) bindTrackRows(c, list);
}

/* 风格：卡片网格，点击进入风格详情 */
async function renderGenres(c) {
  const r = await call('genreList', [1, 200]);
  const list = (r.data?.list || []).filter(g => g.trackCount > 0);
  c.innerHTML = `<div class="section-title">风格 <span class="more">${list.length} 个</span></div><div class="card-grid" id="genreGrid"></div>`;
  const box = $('genreGrid');
  box.innerHTML = list.map((g, i) => `<div class="card" data-i="${i}"><div class="genre-art" style="--gi:${i % 6}">♫</div><div class="name">${esc(g.name)}</div><div class="sub">${g.trackCount} 首歌</div></div>`).join('');
  box.querySelectorAll('.card').forEach(el => { el.onclick = () => loadView('detail', { kind: 'genre', guid: list[+el.dataset.i].guid, title: list[+el.dataset.i].name }); });
}

/* 文件夹：面包屑 + 子文件夹 + 歌曲 */
async function renderFolder(c, path) {
  const r = await call('folderView', [path || state.folderPath || '/vol1/1000/资源/音乐']);
  const f = r.data?.folder || {};
  const folders = f.folders || [], tracks = f.tracks || [];
  c.innerHTML = `
    <div class="folder-nav"><button class="folder-up" id="folderUp">↑ 上级</button><span class="folder-path">${esc(f.path || '')}</span><span class="more">${f.itemCount || 0} 项</span></div>
    ${folders.length ? `<div class="folder-grid">${folders.map(d => `<div class="folder-item" data-path="${esc(d.path)}"><span class="folder-ico">▤</span><div><div class="fi-name">${esc(d.name)}</div><div class="fi-sub">${d.itemCount} 项</div></div></div>`).join('')}</div>` : ''}
    ${tracks.length ? `<div class="section-title">歌曲 <span class="more">${tracks.length} 首</span></div>${trackTableHTML(tracks)}` : ''}
  `;
  $('folderUp').onclick = () => { const p = (f.path || '').split('/'); p.pop(); renderFolder(c, p.join('/') || '/'); };
  c.querySelectorAll('.folder-item').forEach(el => { el.ondblclick = () => renderFolder(c, el.dataset.path); el.onclick = () => renderFolder(c, el.dataset.path); });
  if (tracks.length) bindTrackRows(c, tracks);
}

async function renderGrid(c, method, title) {
  const r = await call(method, [1, 100]);
  c.innerHTML = `<div class="section-title">${title} <span class="more">${r.data?.total || 0}</span></div><div class="card-grid" id="grid"></div>`;
  renderCards($('grid'), r.data?.list || [], method === 'albumList' ? 'album' : method === 'artistList' ? 'artist' : 'playlist');
}

function renderCards(container, list, type) {
  if (!container) return;
  container.innerHTML = list.map((it, i) => `
    <div class="card" data-i="${i}">
      <img src="${coverUrl(it.coverId, 300)}" onerror="this.style.opacity=0">
      ${type === 'playlist' ? `<span class="card-more" data-i="${i}" title="歌单管理">···</span>` : ''}
      <div class="name">${esc(it.name)}</div>
      <div class="sub">${esc((it.artists || []).map(a => a.name).join(' / ') || (it.trackCount != null ? it.trackCount + ' 首' : ''))}</div>
    </div>`).join('');
  container.querySelectorAll('.card').forEach(el => {
    el.onclick = e => {
      const more = e.target.closest('.card-more');
      if (more) { e.stopPropagation(); openPlaylistMenu(list[+more.dataset.i], more); return; }
      loadView('detail', { kind: type, guid: list[+el.dataset.i].guid, title: list[+el.dataset.i].name });
    };
  });
}

function trackTableHTML(list) {
  return `<div class="track-list"><div class="list-head"><span>#</span><span>歌曲</span><span>专辑</span><span>时长</span><span>大小</span><span>格式</span><span>收藏</span></div>
    ${list.map((t, i) => `<div class="track-row" data-i="${i}" data-guid="${esc(t.guid || '')}">
      <span class="idx">${String(i + 1).padStart(2, '0')}</span>
      <div class="t-main"><img src="${coverUrl(t.coverId, 80)}" onerror="this.style.opacity=0">
        <div style="min-width:0"><div class="t-title">${esc(t.title)}</div><div class="t-sub">${esc(artists(t))}</div></div></div>
      <span class="t-cell">${esc(t.album?.name || '')}</span>
      <span class="t-cell">${fmtTime((t.audioSpec?.duration || t.duration || 0) / 1000)}</span>
      <span class="t-cell">${fmtSize(t.audioSpec?.size)}</span>
      <span class="t-cell">${fmtCodec(t)}</span>
      <span class="t-row-actions"><span class="t-fav ${t.isFavorite ? 'on' : ''}">${t.isFavorite ? '♥' : '♡'}</span><span class="t-more" title="更多操作">···</span></span>
    </div>`).join('')}</div>`;
}

function bindTrackRows(container, list, playlistGuid) {
  container.querySelectorAll('.track-row').forEach(row => {
    const track = list[+row.dataset.i];
    // 高亮当前播放曲目（按 guid，随机/列表顺序无关）
    row.classList.toggle('playing', !!state.currentGuid && track?.guid === state.currentGuid);
    // 单击即播放（收藏按钮除外）
    row.onclick = e => {
      if (e.target.classList.contains('t-fav')) { e.stopPropagation(); toggleFavorite(track, e.target); return; }
      if (e.target.closest('.t-more')) { e.stopPropagation(); openTrackMenu(track, e.target, list, playlistGuid); return; }
      state.queue = list; playIndex(+row.dataset.i);
    };
  });
}

function renderSearch(c) {
  const initial = state.searchQuery || '';
  // 只保留顶部全局搜索框一处入口，页面内不再渲染第二个搜索框
  c.innerHTML = `<div class="search-subtitle">${initial ? `搜索 “${esc(initial)}” 的结果` : '在上方输入关键词开始搜索'}</div>
    <div class="tabs">${[['track', '歌曲'], ['album', '专辑'], ['artist', '艺术家'], ['playlist', '歌单']].map(([k, v]) => `<div class="tab ${state.searchTab === k ? 'active' : ''}" data-tab="${k}">${v}</div>`).join('')}</div>
    <div id="searchResults"><div class="empty">${initial ? '搜索中...' : '输入关键词开始搜索'}</div></div>`;
  const doSearch = async () => {
    const q = ($('globalSearch')?.value || '').trim(); if (!q) return;
    state.searchQuery = q;
    const subtitle = c.querySelector('.search-subtitle');
    if (subtitle) subtitle.textContent = `搜索 “${q}” 的结果`;
    const method = { track: 'searchTracks', album: 'searchAlbums', artist: 'searchArtists', playlist: 'searchPlaylists' }[state.searchTab];
    const r = await call(method, [q, 1, 50]);
    const list = r.data?.list || [];
    const box = $('searchResults'); if (!box) return;
    if (state.searchTab === 'track') { box.innerHTML = list.length ? trackTableHTML(list) : '<div class="empty">没有找到结果</div>'; bindTrackRows(box, list); }
    else { box.innerHTML = `<div class="card-grid" id="srGrid"></div>`; renderCards($('srGrid'), list, state.searchTab); }
  };
  c.querySelectorAll('.tab').forEach(t => t.onclick = () => { state.searchTab = t.dataset.tab; renderSearch(c); });
  if (initial) doSearch();
  // 全局搜索框在搜索页回车/点击时直接刷新结果，不再重复 loadView
  bindGlobalSearch(doSearch);
}

async function renderDetail(c, detail) {
  const { kind, guid } = detail;
  const isPlaylist = kind === 'playlist';
  const methodMap = {
    album: ['albumDetail', 'tracksOfAlbum', [guid, 1, 100]],
    artist: ['artistDetail', 'tracksOfArtist', [guid, 1, 100]],
    playlist: ['playlistDetail', 'tracksOfPlaylist', [guid, 1, 100]],
    genre: ['genreDetail', 'tracksOfGenre', [guid, 1, 300]]
  };
  const m = methodMap[kind];
  if (!m) { c.innerHTML = '<div class="empty">未知详情类型</div>'; return; }
  const [info, tracks] = await Promise.all([call(m[0], [guid]), call(m[1], m[2])]);
  const d = info.data || {}, list = tracks.data?.list || [];
  const coverId = d.coverId || list[0]?.coverId;
  const sub = (d.artists || []).map(a => a.name).join(' / ') || d.description || (d.trackCount != null ? d.trackCount + ' 首歌曲' : '');
  c.innerHTML = `<div class="hero"><div style="display:flex;gap:20px;align-items:center">
      ${coverId ? `<img src="${coverUrl(coverId, 180)}" style="width:180px;height:180px;border-radius:12px;object-fit:cover;background:#2c2838">` : `<div class="genre-art big" style="width:180px;height:180px;border-radius:12px">♫</div>`}
      <div><h3>${esc(d.name || detail.title)}</h3><p>${esc(sub)}</p><p>${list.length} 首歌曲</p></div></div>
      <div class="hero-actions"><button class="play-all" id="playAll">▶ 播放全部</button><button class="play-shuffle" id="playShuffle">⤨ 随机</button>${isPlaylist ? '<button class="play-shuffle" id="deletePlaylistBtn">🗑 删除歌单</button>' : ''}</div></div>
      ${list.length ? trackTableHTML(list) : '<div class="empty">暂无歌曲</div>'}`;
  $('playAll').onclick = () => { state.queue = list; playIndex(0); };
  $('playShuffle').onclick = () => { state.queue = [...list].sort(() => Math.random() - .5); playIndex(0); };
  if (isPlaylist) $('deletePlaylistBtn').onclick = () => askConfirm('删除歌单', `确定删除「${d.name || detail.title}」吗？此操作不可恢复。`, () => deletePlaylist({ guid, name: d.name || detail.title }), '删除');
  if (list.length) bindTrackRows(c, list, isPlaylist ? guid : null);
}

// ============ 播放 ============
function setCover(img, coverId, size, fallback) {
  img.onerror = () => { img.onerror = null; img.src = fallback; };
  img.src = coverUrl(coverId, size);
}
function syncFavButtons() {
  const t = state.queue[state.index];
  const on = !!(t && t.isFavorite);
  ['pbFav', 'ppFav'].forEach(id => {
    const el = $(id);
    el.classList.toggle('on', on);
    el.textContent = on ? '♥' : '♡';
  });
}
function updatePlayerBg(t) {
  // 用封面主色给播放页做氛围背景：直接用封面放大 + 暗化遮罩
  const bg = $('playerBg');
  bg.style.background = 'none';
  bg.style.backgroundImage = `url("${coverUrl(t.coverId, 300)}")`;
  bg.style.backgroundSize = 'cover';
  bg.style.backgroundPosition = 'center';
  bg.style.filter = 'blur(60px) saturate(1.1) brightness(.42)';
  bg.style.transform = 'scale(1.3)';
}

async function playIndex(i) {
  if (i < 0 || i >= state.queue.length) return;
  state.index = i;
  const t = state.queue[i];
  state.currentGuid = t.guid;
  $('pbTitle').textContent = t.title || '';
  $('pbArtist').textContent = artists(t);
  $('ppTitle').textContent = t.title || '';
  $('ppArtist').textContent = artists(t);
  const small = coverUrl(t.coverId, 120), big = coverUrl(t.coverId, 600);
  $('pbCover').onerror = () => { $('pbCover').onerror = null; $('pbCover').src = DEFAULT_COVER; };
  $('pbCover').src = small;
  setCover($('ppCover'), t.coverId, 600, DEFAULT_COVER);
  updatePlayerBg(t);
  syncFavButtons();
  audio.src = streamUrl(t.guid);
  audio.volume = state.volume / 100;
  try { await audio.play(); } catch (e) { toast('播放失败：' + e.message); }
  syncRowHighlight();
  loadLyrics(t);
  pushPlayerState();
  updateMediaMetadata(t);
  if (!$('queuePanel').classList.contains('hidden')) renderQueuePanel();
}

/* 播放栏当前歌词：只显示当前一行，随播放进度更新 */
function renderPlaybarLyric() {
  const el = $('pbLyricLine');
  if (!el) return;
  const line = state.lyricIndex >= 0 ? state.lyrics[state.lyricIndex] : null;
  const text = line?.text || '';
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

async function loadLyrics(track) {
  state.lyrics = []; state.lyricIndex = -1;
  try {
    const list = await call('lyrics', [track.guid]);
    const raw = list[0]?.content || '';
    state.lyrics = parseLRC(raw);
  } catch {}
  renderPlayerLyrics(true);
  renderPlaybarLyric();
  pushPlayerState();
}

/* 播放页歌词：逐行显示，当前行高亮并滚动到视图中间 */
function renderPlayerLyrics(force) {
  const box = $('ppLyrics');
  if (!box) return;
  if (!state.lyrics.length) { box.innerHTML = '<div class="pp-empty">暂无歌词</div>'; return; }
  const cur = state.lyricIndex;
  box.innerHTML = state.lyrics.map((l, i) => {
    const active = i === cur;
    return `<div class="pp-lyric-line ${active ? 'active' : ''}" data-i="${i}">${esc(l.text)}</div>`;
  }).join('');
  scrollLyricToCenter();
}
function scrollLyricToCenter() {
  const box = $('ppLyrics');
  const active = box?.querySelector('.pp-lyric-line.active');
  if (!active || !box) return;
  const target = active.offsetTop - box.clientHeight / 2 + active.offsetHeight / 2;
  box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

function parseLRC(text) {
  const lines = [];
  const offM = text.match(/\[offset:([+-]?\d+)\]/i);
  const offset = offM ? parseInt(offM[1]) : 0;
  const toSec = (m, s) => parseInt(m) * 60 + parseFloat(s) + offset / 1000;
  const TS = /\[(\d{1,2}):(\d{2}(?:\.\d+)?)\]/g;
  for (const raw of text.split(/\r?\n/)) {
    TS.lastIndex = 0;
    const marks = []; let m;
    while ((m = TS.exec(raw))) marks.push({ t: toSec(m[1], m[2]), start: m.index, end: m.index + m[0].length });
    if (!marks.length) continue;
    // 按时间戳切分文本片段：每段 = 本时间戳结束 → 下一时间戳开始
    const segs = [];
    for (let i = 0; i < marks.length; i++) {
      const end = i + 1 < marks.length ? marks[i + 1].start : raw.length;
      const c = raw.slice(marks[i].end, end).trim();
      if (c) segs.push({ t: marks[i].t, c });
    }
    if (!segs.length) continue;
    const plain = segs.map(s => s.c).join('');
    // 一行含多个时间戳片段 = 逐字歌词，保留每字时间；否则普通逐行歌词
    lines.push(segs.length > 1 ? { time: segs[0].t, text: plain, chars: segs } : { time: segs[0].t, text: plain });
  }
  return lines.sort((a, b) => a.time - b.time);
}

/* 列表高亮统一同步：currentGuid 是唯一真相源，音源失效自动 next() 后也会同步 */
function syncRowHighlight() {
  const guid = state.currentGuid;
  document.querySelectorAll('.track-row').forEach(r => r.classList.toggle('playing', !!guid && r.dataset.guid === guid));
}

function togglePlay() {
  if (!state.queue.length) { toast('请先选择歌曲'); return; }
  if (audio.paused) audio.play(); else audio.pause();
}
function next() {
  if (!state.queue.length) return;
  let i = state.index + 1;
  if (state.mode === 'shuffle') i = Math.floor(Math.random() * state.queue.length);
  else if (i >= state.queue.length) i = 0;
  playIndex(i);
}
function prev() {
  if (!state.queue.length) return;
  let i = state.index - 1; if (i < 0) i = state.queue.length - 1;
  playIndex(i);
}

// 播放/上一首/下一首：播放栏与播放页共用
['pbPlay', 'ppPlay'].forEach(id => { $(id).onclick = togglePlay; });
['pbNext', 'ppNext'].forEach(id => { $(id).onclick = next; });
['pbPrev', 'ppPrev'].forEach(id => { $(id).onclick = prev; });

function changeMode() {
  state.mode = { loop: 'single', single: 'shuffle', shuffle: 'loop' }[state.mode];
  const label = { loop: '↻', single: '①', shuffle: '⤨' }[state.mode];
  ['pbMode', 'ppMode'].forEach(id => { const el = $(id); el.querySelector('span')?.remove(); el.innerHTML = `<span class="ic-loop">${label}</span>`; });
  toast({ loop: '列表循环', single: '单曲循环', shuffle: '随机播放' }[state.mode]);
}
['pbMode', 'ppMode'].forEach(id => { $(id).onclick = changeMode; });

['pbSeek', 'ppSeek'].forEach(id => {
  $(id).oninput = e => {
    const v = +e.target.value;
    // 拖动时 activeElement 是当前滑块，ontimeupdate 不会覆盖它，这里手动同步填充色
    e.target.style.setProperty('--pct', (v / 10) + '%');
    if (audio.duration) audio.currentTime = (v / 1000) * audio.duration;
  };
});
function setVolume(v) {
  state.volume = Math.max(0, Math.min(100, v));
  audio.volume = state.volume / 100;
  $('pbVol').value = state.volume;
  syncVolIcon();
}
function syncVolIcon() {
  const icon = state.volume === 0 ? '♪̸' : '♪';
  $('pbVolBtn').innerHTML = `<span class="ic-vol">${icon}</span>`;
  $('ppVolBtn').innerHTML = `<span class="ic-vol">${icon}</span>`;
}
$('pbVol').oninput = e => setVolume(+e.target.value);
['pbVolBtn', 'ppVolBtn'].forEach(id => { $(id).onclick = () => setVolume(state.volume > 0 ? 0 : 80); });

// 收藏：播放栏与播放页同步
async function doToggleFavorite() {
  const t = state.queue[state.index]; if (!t) return;
  try {
    if (t.isFavorite) await call('removeFavorite', [t.guid]); else await call('addFavorite', [t.guid]);
    t.isFavorite = !t.isFavorite;
    syncFavButtons();
    toast(t.isFavorite ? '已收藏' : '已取消收藏');
  } catch (e) { toast('操作失败'); }
}
['pbFav', 'ppFav'].forEach(id => { $(id).onclick = doToggleFavorite; });

// ===== 播放页打开/关闭 =====
function openPlayerPage() {
  if (!state.queue.length) { toast('请先选择歌曲'); return; }
  state.playerOpen = true;
  $('playerPage').classList.remove('hidden');
  const t = state.queue[state.index];
  if (t) { $('ppTitle').textContent = t.title || ''; $('ppArtist').textContent = artists(t); setCover($('ppCover'), t.coverId, 600, DEFAULT_COVER); updatePlayerBg(t); }
  renderPlayerLyrics(true);
  syncPlayIcons(); syncFavButtons();
  // 同步当前进度
  const d = audio.duration || 0;
  $('ppCur').textContent = fmtTime(audio.currentTime); $('ppDur').textContent = fmtTime(d);
  setSeek('ppSeek', d ? Math.round(audio.currentTime / d * 1000) : 0);
  scrollLyricToCenter();
}
async function closePlayerPage() {
  state.playerOpen = false;
  // 若播放页处于浏览器全屏，必须先退出全屏再隐藏，否则会卡在全屏空白状态
  if (document.fullscreenElement) {
    try { await document.exitFullscreen(); } catch (e) { /* 已退出则忽略 */ }
  }
  $('playerPage').classList.add('hidden');
}
['pbOpenPlayer', 'pbOpenPlayer2'].forEach(id => { $(id).onclick = openPlayerPage; });
$('playerClose').onclick = closePlayerPage;
$('playerFull').onclick = () => {
  const page = $('playerPage');
  if (!document.fullscreenElement) page.requestFullscreen?.(); else document.exitFullscreen?.();
};
// ===== 播放列表面板 =====
function renderQueuePanel() {
  const box = $('qpList');
  $('qpCount').textContent = state.queue.length;
  $('qpMode').textContent = { loop: '列表循环 ↻', single: '单曲循环 ①', shuffle: '随机播放 ⤨' }[state.mode];
  if (!state.queue.length) { box.innerHTML = '<div class="qp-empty">播放列表为空</div>'; return; }
  box.innerHTML = state.queue.map((t, i) => `<div class="qp-item ${i === state.index ? 'playing' : ''}" data-i="${i}">
    <img src="${coverUrl(t.coverId, 80)}" onerror="this.style.opacity=0">
    <div class="qp-meta"><div class="qp-name">${esc(t.title)}</div><div class="qp-sub">${esc(artists(t))}</div></div>
    <button class="qp-del" data-del="${i}" title="移除">✕</button>
  </div>`).join('');
  box.querySelectorAll('.qp-item').forEach(el => {
    el.onclick = e => {
      if (e.target.classList.contains('qp-del')) {
        e.stopPropagation();
        const i = +el.dataset.del;
        state.queue.splice(i, 1);
        if (i === state.index) { state.index = -1; audio.pause(); }
        else if (i < state.index) state.index--;
        renderQueuePanel();
        return;
      }
      playIndex(+el.dataset.i);
    };
  });
}
function toggleQueuePanel() {
  const p = $('queuePanel');
  const willShow = p.classList.contains('hidden');
  p.classList.toggle('hidden', !willShow);
  if (willShow) renderQueuePanel();
}
['pbQueue', 'ppQueueBtn'].forEach(id => { $(id).onclick = toggleQueuePanel; });
$('qpClose').onclick = () => $('queuePanel').classList.add('hidden');
$('qpClear').onclick = () => { state.queue = []; state.index = -1; audio.pause(); renderQueuePanel(); toast('已清空播放列表'); };
// ===== 通用「更多操作」菜单（对照 web 端菜单项） =====
function showCtxMenu(items, x, y) {
  const m = $('ctxMenu');
  m.innerHTML = items.map((it, i) => it.sep ? '<div class="ctx-sep"></div>'
    : `<div class="ctx-item" data-i="${i}"><span class="ci-ico">${it.icon || '·'}</span><span>${esc(it.label)}</span></div>`).join('');
  m.classList.remove('hidden');
  // 边界处理
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 8)) + 'px';
  m.style.top = Math.max(6, Math.min(y, window.innerHeight - h - 8)) + 'px';
  m.querySelectorAll('.ctx-item').forEach(el => {
    el.onclick = e => { e.stopPropagation(); const it = items[+el.dataset.i]; m.classList.add('hidden'); it?.run?.(); };
  });
}
function hideCtxMenu() { $('ctxMenu').classList.add('hidden'); }

/* 通用确认弹窗：不使用原生 confirm（Electron 中会破坏输入框焦点） */
let confirmCallback = null;
function askConfirm(title, text, onOk, okLabel = '确定') {
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmOk').textContent = okLabel;
  confirmCallback = onOk;
  $('confirmModal').classList.remove('hidden');
  setTimeout(() => $('confirmOk').focus(), 30);
}
function closeConfirm() { $('confirmModal').classList.add('hidden'); confirmCallback = null; }
$('confirmModalClose').onclick = $('confirmCancel').onclick = closeConfirm;
$('confirmOk').onclick = async () => {
  const cb = confirmCallback; closeConfirm();
  if (cb) await cb();
};

/* 歌单管理：按飞牛 API 实际能力提供删除歌单（Web 端无重命名接口） */
async function deletePlaylist(p) {
  try {
    await call('deletePlaylist', [p.guid]);
    toast('已删除歌单「' + p.name + '」');
    await renderSidebarPlaylists();
    if (state.view === 'detail' && state.detail?.guid === p.guid) loadView('playlist');
    else loadView(state.view, state.detail);
  } catch (e) { toast('删除失败：' + (e.message || '')); }
}
function openPlaylistMenu(p, anchor) {
  const r = anchor.getBoundingClientRect();
  showCtxMenu([
    { label: '删除歌单', icon: '🗑', run: () => askConfirm('删除歌单', `确定删除「${p.name}」吗？此操作不可恢复。`, () => deletePlaylist(p), '删除') }
  ], r.left, r.bottom + 6);
}
async function removeTrackFromPlaylist(guid, track) {
  try {
    await call('removeTracksFromPlaylist', [guid, [track.guid]]);
    toast('已从歌单移除「' + (track.title || '') + '」');
    await renderSidebarPlaylists();
    loadView('detail', { kind: 'playlist', guid, title: state.detail?.title || '歌单' });
  } catch (e) { toast('移除失败：' + (e.message || '')); }
}

document.addEventListener('click', e => {
  // 菜单触发按钮自身不触发关闭（否则打开瞬间被冒泡的全局监听器关掉）
  if (e.target.closest('#ctxMenu, #pbMore, #ppMore, .t-more, .card-more')) return;
  hideCtxMenu();
});
document.addEventListener('wheel', hideCtxMenu, { passive: true });

// 当前播放曲目或指定曲目
function menuTrack(t) { return t || state.queue[state.index] || null; }

function openTrackMenu(track, anchor, rowList, playlistGuid) {
  const t = menuTrack(track); if (!t) return;
  const list = rowList || (state.queue.length ? state.queue : [t]);
  const atList = list.findIndex(x => x.guid === t.guid);
  const r = anchor.getBoundingClientRect();
  showCtxMenu([
    { label: '播放', icon: '▶', run: () => { state.queue = list; playIndex(Math.max(0, atList)); } },
    { label: '下一首播放', icon: '⏭', run: () => { const i = state.index + 1; list.splice(i, 0, t); state.queue = list; toast('已插入下一首播放'); } },
    { label: '加入播放列表', icon: '☰', run: () => { state.queue.push(t); toast('已加入播放列表'); } },
    { sep: true },
    { label: t.isFavorite ? '取消收藏' : '收藏', icon: '♥', run: () => toggleFavorite(t, null) },
    { label: '添加到歌单', icon: '⊞', run: () => showAddToPlaylist(t) },
    ...(playlistGuid ? [{ sep: true }, { label: '从此歌单移除', icon: '⊖', run: () => removeTrackFromPlaylist(playlistGuid, t) }] : []),
    { sep: true },
    { label: '查看专辑', icon: '▦', run: () => t.album?.guid ? loadView('detail', { kind: 'album', guid: t.album.guid, title: t.album.name || '专辑' }) : toast('无专辑信息') },
    { label: '查看歌手', icon: '♙', run: () => t.artists?.[0]?.guid ? loadView('detail', { kind: 'artist', guid: t.artists[0].guid, title: t.artists[0].name }) : toast('无歌手信息') },
    { label: '在文件夹中查看', icon: '▤', run: () => showInFolder(t) },
    { label: '歌曲信息', icon: 'ⓘ', run: () => showSongInfo(t) }
  ], r.left, r.bottom + 6);
}

function openPlayerMoreMenu(anchor, withSettings) {
  const t = menuTrack(); if (!t) { toast('请先选择歌曲'); return; }
  const r = anchor.getBoundingClientRect();
  const items = [
    { label: '查看专辑', icon: '▦', run: () => t.album?.guid ? loadView('detail', { kind: 'album', guid: t.album.guid, title: t.album.name || '专辑' }) : toast('无专辑信息') },
    { label: '查看歌手', icon: '♙', run: () => t.artists?.[0]?.guid ? loadView('detail', { kind: 'artist', guid: t.artists[0].guid, title: t.artists[0].name }) : toast('无歌手信息') },
    { label: '添加到歌单', icon: '⊞', run: () => showAddToPlaylist(t) },
    { label: '在文件夹中查看', icon: '▤', run: () => showInFolder(t) },
    { label: '歌曲信息', icon: 'ⓘ', run: () => showSongInfo(t) }
  ];
  if (withSettings) items.push({ sep: true }, { label: '播放器样式设置', icon: '⚙', run: showPlayerSettings });
  showCtxMenu(items, r.right - 180, r.bottom + 6);
}
['pbMore', 'ppMore'].forEach(id => { $(id).onclick = e => openPlayerMoreMenu(e.currentTarget, id === 'ppMore'); });

/* 在文件夹中查看：用 metadata 的 path 定位到父目录 */
async function showInFolder(t) {
  try {
    const r = await call('trackMetadata', [t.guid]);
    const path = r.data?.audioSpec?.path || r.data?.track?.audioSpec?.path;
    if (!path) { toast('无文件路径信息'); return; }
    const parent = path.substring(0, path.lastIndexOf('/'));
    state.folderPath = parent;
    loadView('folder');
  } catch (e) { toast('获取路径失败'); }
}

/* 歌曲信息弹窗 */
async function showSongInfo(t) {
  $('songInfoBody').innerHTML = '<div class="empty">加载中...</div>';
  $('songInfoModal').classList.remove('hidden');
  try {
    const r = await call('trackMetadata', [t.guid]);
    const d = r.data || {}, spec = d.audioSpec || d.track?.audioSpec || {}, tr = d.track || t;
    const kb = spec.bitrate ? Math.round(spec.bitrate / 1000) : 0;
    const mhz = spec.sampleRate ? (spec.sampleRate / 1000).toFixed(0) : '';
    const rows = [
      ['码率', kb ? `${kb} kbps` : '-'],
      ['采样率', mhz ? `${mhz} kHz` : '-'],
      ['声道数', spec.channel || '-'],
      ['文件大小', spec.size ? fmtSize(spec.size) : '-'],
      ['格式', (spec.format || '').toUpperCase() || '-'],
      ['添加日期', tr.createdAt ? new Date(tr.createdAt * 1000).toLocaleString('zh-CN', { hour12: false }) : '-'],
      ['名称', tr.title || ''],
      ['专辑', tr.album?.name || '-'],
      ['歌手', artists(tr) || '-'],
      ['年份', tr.year || '-'],
      ['歌曲序号', tr.trackNo ?? '-'],
      ['光盘序号', tr.discNo ?? '-'],
      ['风格', (tr.genres || []).map(g => g.name).join(' / ') || '-'],
      ['路径', spec.path || '-']
    ];
    $('songInfoBody').innerHTML = '<div class="info-grid">' + rows.map(([k, v]) => `<div class="ik">${esc(k)}</div><div class="iv">${esc(v)}</div>`).join('') + '</div>';
    // 上报播放（与 web 端一致）
    call('reportPlay', [t.guid]).catch(() => {});
  } catch (e) { $('songInfoBody').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
}
$('songInfoClose').onclick = () => $('songInfoModal').classList.add('hidden');

/* 添加到歌单弹窗：列出已有歌单 + 新建 */
let pendingAddGuid = null;
async function showAddToPlaylist(t) {
  pendingAddGuid = t.guid;
  $('playlistModal').classList.remove('hidden');
  const box = $('playlistOptions');
  box.innerHTML = '<div class="empty">加载中...</div>';
  try {
    const r = await call('playlistList', [1, 200]);
    const list = r.data?.list || [];
    box.innerHTML = list.length ? list.map(p => `<div class="playlist-opt" data-guid="${esc(p.guid)}">
        <img src="${p.coverId ? coverUrl(p.coverId, 80) : DEFAULT_COVER}" onerror="this.style.opacity=0">
        <span>${esc(p.name)}</span></div>`).join('') : '<div class="empty">还没有歌单，点上方新建</div>';
    box.querySelectorAll('.playlist-opt').forEach(el => {
      el.onclick = async () => {
        try {
          await call('addTracksToPlaylist', [el.dataset.guid, [pendingAddGuid]]);
          $('playlistModal').classList.add('hidden');
          toast('已添加到歌单');
        } catch (e) { toast('添加失败：' + e.message); }
      };
    });
  } catch (e) { box.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
}
$('playlistModalClose').onclick = () => $('playlistModal').classList.add('hidden');
$('createPlaylistBtn').onclick = () => {
  $('playlistModal').classList.add('hidden');
  $('newPlaylistName').value = '';
  $('newPlaylistModal').classList.remove('hidden');
  setTimeout(() => $('newPlaylistName').focus(), 50);
};
$('newPlaylistClose').onclick = $('newPlaylistCancel').onclick = () => $('newPlaylistModal').classList.add('hidden');
async function confirmCreatePlaylist() {
  const name = $('newPlaylistName').value.trim();
  if (!name) { toast('请输入歌单名称'); return; }
  try {
    const r = await call('createPlaylist', [name, '']);
    const guid = r.data?.guid || r.data?.id;
    if (guid && pendingAddGuid) await call('addTracksToPlaylist', [guid, [pendingAddGuid]]);
    $('newPlaylistModal').classList.add('hidden');
    toast('歌单已创建' + (pendingAddGuid ? '并添加歌曲' : ''));
    pendingAddGuid = null;
    renderSidebarPlaylists();
  } catch (e) { toast('创建失败：' + e.message); }
}
$('newPlaylistConfirm').onclick = confirmCreatePlaylist;
$('newPlaylistName').onkeydown = e => { if (e.key === 'Enter') confirmCreatePlaylist(); };

/* ===== 设置弹窗：仅桌面歌词开关（字体设置已移至歌词悬浮窗/播放页样式入口） ===== */
async function showPlayerSettings() {
  // 同步桌面歌词开关状态
  try { applyLyricUI(!!(await api.lyricVisible())); } catch {}
  $('playerSettingsModal').classList.remove('hidden');
}
$('playerSettingsClose').onclick = () => $('playerSettingsModal').classList.add('hidden');
$('settingsBtn').onclick = () => showPlayerSettings();
// 桌面歌词圆角滑动开关
$('settingLyricSwitch').onclick = async () => {
  await toggleDesktopLyric();
};

/* ===== 播放页歌词样式：字号 + 高亮颜色 ===== */
function applyPlayerLyricStyle() {
  const fs = Number($('ppLyricSize').value);
  const color = $('ppLyricColor').value;
  const box = $('ppLyrics');
  box.style.setProperty('--pp-lyric-fs', fs + 'px');
  box.style.setProperty('--pp-lyric-color', color);
  $('ppLyricSizeVal').textContent = fs;
}
function showPlayerLyricStyle() {
  const pfs = Number(localStorage.getItem('fnmusic_player_lyric_fs') || 20);
  const pcolor = localStorage.getItem('fnmusic_player_lyric_color') || '#ffffff';
  $('ppLyricSize').value = pfs;
  $('ppLyricColor').value = pcolor;
  applyPlayerLyricStyle();
  $('playerLyricStyleModal').classList.remove('hidden');
}
$('ppLyricStyle').onclick = showPlayerLyricStyle;
$('playerLyricStyleClose').onclick = () => $('playerLyricStyleModal').classList.add('hidden');
$('ppLyricSize').oninput = e => {
  localStorage.setItem('fnmusic_player_lyric_fs', e.target.value);
  applyPlayerLyricStyle();
};
$('ppLyricColor').oninput = e => {
  localStorage.setItem('fnmusic_player_lyric_color', e.target.value);
  applyPlayerLyricStyle();
};

// Esc 关闭弹窗 / 播放页 / 列表面板
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!$('ctxMenu').classList.contains('hidden')) { hideCtxMenu(); return; }
    if (!$('songInfoModal').classList.contains('hidden')) { $('songInfoModal').classList.add('hidden'); return; }
    if (!$('newPlaylistModal').classList.contains('hidden')) { $('newPlaylistModal').classList.add('hidden'); return; }
    if (!$('playlistModal').classList.contains('hidden')) { $('playlistModal').classList.add('hidden'); return; }
    if (!$('playerSettingsModal').classList.contains('hidden')) { $('playerSettingsModal').classList.add('hidden'); return; }
    if (!$('logoutModal').classList.contains('hidden')) { $('logoutModal').classList.add('hidden'); return; }
    if (!$('confirmModal').classList.contains('hidden')) { closeConfirm(); return; }
    if (!$('queuePanel').classList.contains('hidden')) $('queuePanel').classList.add('hidden');
    else if (state.playerOpen) closePlayerPage();
  }
});

async function toggleFavorite(track, el) {
  try {
    if (track.isFavorite) await call('removeFavorite', [track.guid]); else await call('addFavorite', [track.guid]);
    track.isFavorite = !track.isFavorite;
    if (el && el.classList) { el.classList.toggle('on', track.isFavorite); el.textContent = track.isFavorite ? '♥' : '♡'; }
    // 同步所有列表中的同一首歌
    document.querySelectorAll(`.track-row[data-guid="${CSS.escape(track.guid || '')}"] .t-fav`).forEach(f => { f.classList.toggle('on', track.isFavorite); f.textContent = track.isFavorite ? '♥' : '♡'; });
    syncFavButtons();
  } catch {}
}

audio.ontimeupdate = () => {
  // 兜底：任何竞态（音源失效自动跳歌等）下，1 秒内校正列表高亮与当前曲目一致
  if (!audio.paused) syncRowHighlight();
  const d = audio.duration || 0;
  const cur = fmtTime(audio.currentTime), dur = fmtTime(d);
  const pct = d ? Math.round(audio.currentTime / d * 1000) : 0;
  ['pbCur', 'ppCur'].forEach(id => { $(id).textContent = cur; });
  ['pbDur', 'ppDur'].forEach(id => { $(id).textContent = dur; });
  ['pbSeek', 'ppSeek'].forEach(id => { const el = $(id); if (document.activeElement !== el) setSeek(id, pct); });
  // 歌词焦点行
  let idx = -1;
  for (let i = 0; i < state.lyrics.length; i++) {
    if (audio.currentTime >= state.lyrics[i].time) idx = i; else break;
  }
  if (idx !== state.lyricIndex) {
    state.lyricIndex = idx;
    if (state.playerOpen) renderPlayerLyrics();
    renderPlaybarLyric();
    pushPlayerState();
  }
  api.sendLyricPosition({ time: audio.currentTime, index: idx });
  // 节流保存进度（每 5 秒），覆盖直接关窗等非正常退出；正常退出由 logout 保存最新值
  if (state.queue.length && state.index >= 0 && audio.currentTime - (savePlaybackState._last || 0) >= 5) {
    savePlaybackState._last = audio.currentTime;
    savePlaybackState();
  }
};
function syncPlayIcons() {
  ['pbPlay', 'ppPlay'].forEach(id => {
    const btn = $(id);
    btn.innerHTML = state.playing ? '<span class="ic-pause"></span>' : '<span class="ic-play"></span>';
    btn.setAttribute('aria-label', state.playing ? '暂停' : '播放');
  });
}
audio.onplay = () => { state.playing = true; syncPlayIcons(); syncRowHighlight(); pushPlayerState(); };
audio.onpause = () => { state.playing = false; syncPlayIcons(); pushPlayerState(); };
audio.onended = () => { if (state.mode === 'single') { audio.currentTime = 0; audio.play(); } else next(); };
audio.onerror = () => {
  // 账号切换时清空 src 会触发 error，此时队列已空，直接忽略
  if (!state.queue.length) return;
  // 服务端部分曲目源文件失效，自动跳到下一首；全队列失败则停止
  playFailCount++;
  if (playFailCount >= state.queue.length) {
    toast('当前歌单的音频文件均无法播放（NAS 上源文件可能已丢失）');
    playFailCount = 0;
    return;
  }
  toast('该曲目源文件不可用，自动播放下一首');
  next();
};

function pushPlayerState() {
  const t = state.queue[state.index];
  api.sendPlayerState({
    title: t?.title || '', artist: artists(t || {}),
    cover: t ? coverUrl(t.coverId, 200) : '',
    playing: state.playing,
    lyrics: state.lyrics, index: state.lyricIndex
  });
}

function updateMediaMetadata(t) {
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title || '', artist: artists(t), album: t.album?.name || '',
      artwork: t.coverId ? [{ src: coverUrl(t.coverId, 512), sizes: '512x512', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.setActionHandler('play', togglePlay);
    navigator.mediaSession.setActionHandler('pause', togglePlay);
    navigator.mediaSession.setActionHandler('nexttrack', next);
    navigator.mediaSession.setActionHandler('previoustrack', prev);
  }
}

// ============ 桌面歌词 ============
async function toggleDesktopLyric() {
  const visible = await api.lyricVisible();
  const next = await api.toggleLyric(!visible); // 主进程会同步托盘并回推 lyric:state
  applyLyricUI(!!next);
  if (next) setTimeout(pushPlayerState, 300);
}
$('pbLyric').onclick = toggleDesktopLyric;
$('ppLyricToggle').onclick = toggleDesktopLyric;

// 不用原生 confirm：Electron 中原生模态对话框会导致后续输入框无法聚焦
$('logoutBtn').onclick = () => $('logoutModal').classList.remove('hidden');
$('logoutModalClose').onclick = $('logoutCancel').onclick = () => $('logoutModal').classList.add('hidden');
$('logoutConfirm').onclick = async () => {
  $('logoutModal').classList.add('hidden');
  await logout();
};

init();
