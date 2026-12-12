/* 桌面歌词窗口逻辑 —— 左上当前句 + 右下下一句交替 + 逐字高亮
   交互约定：
   - 悬浮选项（设置/锁定/关闭）仅鼠标移入歌词时显示
   - 解锁状态下可直接按住歌词任意位置拖动窗口
   - 锁定状态下窗口鼠标穿透，禁止拖动/字号颜色调整，仅悬浮后可点「锁定」解锁 */
const api = window.fnmusic;
const $ = id => document.getElementById(id);
let lyrics = [], focusIndex = -1, locked = false;
let fontSize = 34, lyricColor = '#ffffff', opacity = 1, curTime = 0;
let glowEnabled = true, glowColor = '#ff5b6e'; // 彩晕默认开启，保持原有视觉效果
let lastKey = '', lastTrackTitle = null;
let dragging = false, lastX = 0, lastY = 0, lastHover = null, controlsTimer = null;

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* 彩晕颜色：#rrggbb -> rgba(...)，避免 color-mix，保证透明窗 GPU 稳定 */
function hexToRgba(hex, alpha) {
  const raw = String(hex || '').replace('#', '');
  const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return `rgba(255,91,110,${alpha})`;
  const n = parseInt(full, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/* 歌名条：切歌时重新显示（歌曲开头），歌词正文开始后向下滑出不再显示 */
function updateTrack(title, artist, index) {
  const el = $('track');
  if (title !== lastTrackTitle) {
    lastTrackTitle = title;
    el.textContent = title ? `${title} — ${artist || ''}` : '';
    el.classList.remove('slide-out');
  }
  // 进入歌词正文（第二行起）后滑出；开头（前奏 + 第一行）保持显示歌名
  if (index >= 1) el.classList.add('slide-out');
  else el.classList.remove('slide-out');
}

/* 两句交替：当前句在左上/右下之间轮流，下一句占据相反角落
   行号偶数 -> 当前句左上、下一句右下；行号奇数 -> 当前句右下、下一句左上
   当前句若歌词带逐字时间戳(chars)则逐字高亮；普通逐行LRC则整行高亮 */
function render(force) {
  const curSlot = $('curLine'), nextSlot = $('nextLine'), empty = $('empty');
  if (!lyrics.length || focusIndex < 0) {
    empty.textContent = lyrics.length ? '准备播放...' : '等待播放...';
    empty.classList.remove('hide');
    curSlot.classList.add('hide');
    nextSlot.classList.add('hide');
    lastKey = '';
    return;
  }

  empty.classList.add('hide');
  curSlot.classList.remove('hide');

  const key = focusIndex + '|' + lyrics.length;
  const changed = force || key !== lastKey;
  lastKey = key;

  const cur = lyrics[focusIndex];
  const next = focusIndex + 1 < lyrics.length ? lyrics[focusIndex + 1] : null;
  const hasKaraoke = !!(cur.chars && cur.chars.length > 1);
  const curPos = focusIndex % 2 === 0 ? 'pos-left' : 'pos-right';
  const nextPos = focusIndex % 2 === 0 ? 'pos-right' : 'pos-left';

  // 当前句：位置随行号奇偶交替
  curSlot.className = 'slot current ' + curPos + (hasKaraoke ? ' karaoke' : '');
  if (hasKaraoke) {
    // 逐字歌词：双层文字，按 chars 时间戳裁剪
    curSlot.innerHTML = `<span class="base">${escapeHtml(cur.text)}</span><span class="fill" id="curFill">${escapeHtml(cur.text)}</span>`;
  } else {
    // 普通逐行歌词：整行高亮，无强行插值
    curSlot.textContent = cur.text;
  }
  if (changed) {
    void curSlot.offsetWidth; // 触发重排，重新播放切换动画
    curSlot.classList.add('pop');
  }

  // 下一句：占据相反角落
  if (next) {
    nextSlot.className = 'slot next ' + nextPos;
    nextSlot.textContent = next.text;
    nextSlot.classList.remove('hide');
  } else {
    nextSlot.classList.add('hide');
  }

  updateProgress();
}

/* 仅当歌词含逐字时间戳时才计算裁剪进度；普通歌词不做任何插值 */
function updateProgress() {
  const fill = $('curFill');
  if (!fill || focusIndex < 0 || !lyrics[focusIndex]) return;
  const cur = lyrics[focusIndex];
  if (!cur.chars || cur.chars.length < 2) return;
  const chars = cur.chars;
  let pct = 0;
  for (let i = 0; i < chars.length; i++) {
    if (curTime >= chars[i].t) pct = ((i + 1) / chars.length) * 100;
    else break;
  }
  fill.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
}

api.on('player:state', state => {
  const changed = JSON.stringify(state.lyrics) !== JSON.stringify(lyrics);
  lyrics = state.lyrics || [];
  focusIndex = state.index ?? -1;
  updateTrack(state.title, state.artist, focusIndex);
  $('stage').style.opacity = locked ? opacity : Math.min(1, opacity + 0.15);
  render(changed);
});

/* 播放进度：高频更新逐字填充 */
api.on('lyric:position', pos => {
  curTime = pos?.time || 0;
  if (pos?.index !== undefined && pos.index !== focusIndex) {
    focusIndex = pos.index;
    updateTrack(lastTrackTitle, null, focusIndex);
    render(true);
  } else {
    updateProgress();
  }
});

/* 应用字号/颜色/彩晕到 CSS 变量。锁定时不覆盖当前视觉效果（force 仅用于启动恢复配置） */
function applyStyle(force) {
  const stage = $('stage');
  if (!locked || force) {
    stage.style.setProperty('--fs', fontSize + 'px');
    stage.style.setProperty('--lyric-color', lyricColor);
    stage.style.setProperty('--glow-1', hexToRgba(glowColor, 0.9));
    stage.style.setProperty('--glow-2', hexToRgba(glowColor, 0.55));
    stage.classList.toggle('no-glow', !glowEnabled);
  }
  const fsr = $('fontSizeRange'); if (fsr) fsr.value = fontSize;
  const fsv = $('fontSizeVal'); if (fsv) fsv.textContent = fontSize;
  const fci = $('fontColorInput'); if (fci) fci.value = lyricColor;
  const fcv = $('fontColorVal'); if (fcv) fcv.textContent = lyricColor;
  const gs = $('glowSwitch'); if (gs) gs.setAttribute('aria-checked', String(glowEnabled));
  const gcr = $('glowColorRow'); if (gcr) gcr.classList.toggle('hide', !glowEnabled);
  const gci = $('glowColorInput'); if (gci) gci.value = glowColor;
  const gcv = $('glowColorVal'); if (gcv) gcv.textContent = glowColor;
  stage.style.opacity = locked ? opacity : Math.min(1, opacity + 0.15);
  render(true);
}

/* 字号/颜色/彩晕改动：即时生效 + 持久化；锁定时一律拒绝 */
function saveFontSize(v) {
  if (locked) return;
  fontSize = Math.max(14, Math.min(64, v));
  api.configSet('lyricFontSize', fontSize);
  applyStyle();
}
function saveFontColor(c) {
  if (locked || !c) return;
  lyricColor = c;
  api.configSet('lyricColor', c);
  applyStyle();
}
function saveGlowEnabled(v) {
  if (locked) return;
  glowEnabled = !!v;
  api.configSet('lyricGlowEnabled', glowEnabled);
  applyStyle();
}
function saveGlowColor(c) {
  if (locked || !c) return;
  glowColor = c;
  api.configSet('lyricGlowColor', c);
  applyStyle();
}

/* 接收主进程推送的配置；锁定状态下忽略一切样式变更 */
api.on('lyric:config', cfg => {
  if (!cfg || locked) return;
  if (typeof cfg.fontSize === 'number') fontSize = cfg.fontSize;
  if (cfg.color) lyricColor = cfg.color;
  if (typeof cfg.opacity === 'number') opacity = cfg.opacity;
  if (typeof cfg.glowEnabled === 'boolean') glowEnabled = cfg.glowEnabled;
  if (cfg.glowColor) glowColor = cfg.glowColor;
  applyStyle(true);
});

/* 锁定：窗口鼠标穿透、禁止拖动与样式调整；悬浮时仍可点「锁定」解锁 */
function reflectLock() {
  const stage = $('stage');
  stage.classList.toggle('locked', locked);
  const btn = $('lockBtn');
  btn.textContent = locked ? '🔒 解锁' : '🔓 锁定';
  btn.classList.toggle('on', locked);
  const settings = $('settingsBtn');
  settings.disabled = locked; // 锁定后禁用字体/颜色设置
  if (locked) {
    $('fontPanel').classList.remove('open');
    settings.classList.remove('on');
    dragging = false;
  }
  stage.style.opacity = locked ? opacity : Math.min(1, opacity + 0.15);
  api.setLyricLock(locked);
  lastHover = null;
}

/* 悬浮选项显隐：鼠标移入歌词区域才出现，停止移动 2.5s 或移出后收起 */
function showControls() {
  $('controls').classList.add('show');
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => {
    if ($('fontPanel').classList.contains('open')) { showControls(); return; }
    hideControls();
  }, 2500);
}
function hideControls() {
  clearTimeout(controlsTimer);
  $('controls').classList.remove('show');
  $('fontPanel').classList.remove('open');
  $('settingsBtn').classList.remove('on');
  if (locked) { api.hoverLyric(false); lastHover = null; }
}

/* 判断鼠标是否位于悬浮选项或设置面板区域内（含隐藏时的占位区域） */
function isOverControls(x, y) {
  for (const id of ['controls', 'fontPanel']) {
    const el = $(id);
    if (!el || el.classList.contains('hide')) continue;
    if (id === 'fontPanel' && !el.classList.contains('open')) continue;
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  }
  return false;
}

/* 鼠标移动：显示选项；锁定时按是否在选项上切换穿透；解锁时直接拖动歌词 */
document.addEventListener('mousemove', e => {
  showControls();
  const over = isOverControls(e.clientX, e.clientY);
  if (locked) {
    if (over !== lastHover) { api.hoverLyric(over); lastHover = over; }
  } else if (lastHover !== null) {
    api.hoverLyric(false); lastHover = null;
  }
  if (!dragging) return;
  api.moveLyric(e.screenX - lastX, e.screenY - lastY);
  lastX = e.screenX; lastY = e.screenY;
});
document.addEventListener('mouseleave', () => { if (!dragging) hideControls(); });
document.addEventListener('mouseup', () => { dragging = false; });

/* 直接拖动歌词正文移动窗口；选项/面板区域不触发拖动；锁定后完全禁止 */
$('stage').addEventListener('mousedown', e => {
  if (locked || e.button !== 0) return;
  if (e.target.closest && (e.target.closest('#controls') || e.target.closest('#fontPanel'))) return;
  dragging = true; lastX = e.screenX; lastY = e.screenY;
  e.preventDefault();
});

/* 滚轮：解锁时可调整字号 / Ctrl+滚轮调透明度；锁定时完全不响应 */
$('stage').addEventListener('wheel', e => {
  if (locked) return;
  e.preventDefault();
  if (e.ctrlKey || e.altKey) {
    opacity = Math.max(0.25, Math.min(1, opacity + (e.deltaY > 0 ? -0.05 : 0.05)));
    $('stage').style.opacity = Math.min(1, opacity + 0.15);
  } else {
    saveFontSize(fontSize + (e.deltaY > 0 ? -1 : 1));
  }
}, { passive: false });

/* 悬浮选项按钮 */
$('settingsBtn').onclick = e => {
  e.stopPropagation();
  if (locked) return;
  const panel = $('fontPanel');
  panel.classList.toggle('open');
  $('settingsBtn').classList.toggle('on', panel.classList.contains('open'));
  if (panel.classList.contains('open')) showControls();
};
$('lockBtn').onclick = e => { e.stopPropagation(); locked = !locked; reflectLock(); showControls(); };
$('closeBtn').onclick = e => { e.stopPropagation(); api.hideLyric(); };

/* 设置面板控件 */
$('fontSizeRange').oninput = e => { e.stopPropagation(); saveFontSize(Number(e.target.value)); };
$('fontColorInput').oninput = e => { e.stopPropagation(); saveFontColor(e.target.value); };
$('glowSwitch').onclick = e => { e.stopPropagation(); saveGlowEnabled(e.currentTarget.getAttribute('aria-checked') !== 'true'); };
$('glowColorInput').oninput = e => { e.stopPropagation(); saveGlowColor(e.target.value); };

/* 启动：读取持久化配置（force 恢复已保存样式，即使当前是锁定状态） */
(async () => {
  try {
    fontSize = await api.configGet('lyricFontSize', 34);
    lyricColor = await api.configGet('lyricColor', '#ffffff') || '#ffffff';
    locked = !!(await api.configGet('lyricLocked', false));
    const savedGlow = await api.configGet('lyricGlowEnabled', true);
    glowEnabled = savedGlow === undefined ? true : !!savedGlow;
    glowColor = await api.configGet('lyricGlowColor', '#ff5b6e') || '#ff5b6e';
  } catch {}
  applyStyle(true);
  reflectLock();
})();
