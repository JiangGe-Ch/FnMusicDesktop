/* 桌面歌词窗口逻辑 —— 左上当前句 + 右下下一句交替 + 逐字高亮 */
const api = window.fnmusic;
const $ = id => document.getElementById(id);
let lyrics = [], focusIndex = -1, locked = false;
let fontSize = 34, opacity = 1, curTime = 0;
let lastKey = '', lastTrackTitle = null;

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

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
  $('stage').style.opacity = opacity;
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

/* 锁定切换 */
$('lockBtn').onclick = e => {
  e.stopPropagation();
  locked = !locked;
  api.setLyricLock(locked);
  $('lockBtn').textContent = locked ? '🔒 已锁定' : '🔓 锁定';
  $('stage').style.opacity = locked ? opacity : Math.min(1, opacity + 0.15);
};
$('closeBtn').onclick = e => { e.stopPropagation(); api.hideLyric(); };

/* 拖动窗口 */
let dragging = false, lastX = 0, lastY = 0;
$('bar').onmousedown = e => {
  if (locked || e.target.tagName === 'BUTTON') return;
  dragging = true; lastX = e.screenX; lastY = e.screenY;
};
document.onmousemove = e => {
  if (!dragging) return;
  api.moveLyric(e.screenX - lastX, e.screenY - lastY);
  lastX = e.screenX; lastY = e.screenY;
};
document.onmouseup = () => { dragging = false; };

/* 滚轮调整字号 / Ctrl+滚轮调整透明度 */
$('stage').onwheel = e => {
  e.preventDefault();
  if (e.ctrlKey || e.altKey) {
    opacity = Math.max(0.25, Math.min(1, opacity + (e.deltaY > 0 ? -0.05 : 0.05)));
    $('stage').style.opacity = opacity;
  } else {
    fontSize = Math.max(14, Math.min(52, fontSize + (e.deltaY > 0 ? -1 : 1)));
    $('stage').style.setProperty('--fs', fontSize + 'px');
    render(true);
  }
};

/* 初始化字号 */
$('stage').style.setProperty('--fs', fontSize + 'px');
