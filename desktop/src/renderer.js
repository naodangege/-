// ===== 状态 =====
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
let tracks = [];        // 所有歌曲
let current = -1;       // 当前索引
let view = 'all';       // all / liked / recent
let activeTab = 'recommend'; // recommend / artists / albums / songs
let cardFilter = null;  // { type:'artist'|'album'|'rank', value } 分类卡片/榜单筛选
let heroIndex = 0;      // 轮播当前帧
let heroTimer = null;   // 轮播定时器
let query = '';
let mode = 0;           // 0列表循环 1单曲循环 2随机
let lyricVisible = false;
let autoLyric = true;   // 自动歌词：播放时自动弹出并显示匹配歌词
let onTop = true;
let lrcLines = [];      // [{t, text}]
let lastLrcIdx = -2;
let settings = {};      // 音量/模式/上次播放
let checkTimer = null;

const MODES = ['列表循环', '单曲循环', '随机播放'];

function persistSettings() {
  MP.saveSettings({
    volume: audio.volume, muted: audio.muted, mode: mode,
    eqEnabled, eqGains, autoLyric,
    lastPath: current >= 0 && tracks[current] ? tracks[current].path : '',
    lastTime: audio.currentTime || 0
  });
}

// ===== EQ 面板 =====
let eqPanelBuilt = false;
function buildEqPanel() {
  if (eqPanelBuilt) return;
  eqPanelBuilt = true;
  // 预设按钮
  const presetBox = $('#eqPresets');
  presetBox.innerHTML = Object.keys(EQ_PRESETS).map(name =>
    `<button class="eq-preset" data-preset="${name}">${name.trim()}</button>`
  ).join('');
  presetBox.addEventListener('click', e => {
    const b = e.target.closest('.eq-preset'); if (!b) return;
    applyEqPreset(b.dataset.preset);
    presetBox.querySelectorAll('.eq-preset').forEach(x => x.classList.toggle('active', x === b));
  });
  // 5 个频段滑块（垂直）
  const bands = $('#eqBands');
  bands.innerHTML = EQ_FREQS.map((f, i) => `
    <div class="eq-band">
      <span class="eq-val" id="eqVal${i}">0</span>
      <input type="range" class="eq-slider" id="eqBand${i}" min="-12" max="12" value="0" step="1" orient="vertical">
      <span class="eq-freq">${f >= 1000 ? (f/1000)+'k' : f}</span>
      <span class="eq-label">${EQ_LABELS[i]}</span>
    </div>`).join('');
  bands.querySelectorAll('.eq-slider').forEach((s, i) => {
    s.addEventListener('input', () => {
      const v = +s.value;
      $('#eqVal' + i).textContent = (v > 0 ? '+' : '') + v;
      setEqBand(i, v);
      presetBox.querySelectorAll('.eq-preset').forEach(x => x.classList.remove('active'));
    });
  });
  $('#eqToggle').onclick = toggleEq;
  $('#eqClose').onclick = () => $('#eqPanel').classList.remove('show');
  syncEqSliders();
  updateEqToggleUI();
}
// 音效按钮在顶层立即绑定，绝不依赖异步初始化，避免初始化出错时"点了没反应"
$('#btnEq').onclick = () => {
  const p = $('#eqPanel');
  p.classList.toggle('show');
};
function syncEqSliders() {
  EQ_FREQS.forEach((f, i) => {
    const s = $('#eqBand' + i); if (!s) return;
    s.value = eqGains[i];
    $('#eqVal' + i).textContent = (eqGains[i] > 0 ? '+' : '') + eqGains[i];
  });
}
function updateEqToggleUI() {
  const t = $('#eqToggle'); if (!t) return;
  t.classList.toggle('on', eqEnabled);
  t.textContent = eqEnabled ? '● EQ 开启' : '○ EQ 关闭';
  const btn = $('#btnEq'); if (btn) btn.classList.toggle('active', eqEnabled);
}

// ===== 频谱条（科技感装饰）=====
const BAR_COUNT = 48;
const spectrumEl = $('#spectrum');
for (let i = 0; i < BAR_COUNT; i++) {
  const b = document.createElement('div'); b.className = 'bar'; spectrumEl.appendChild(b);
}
const bars = [...spectrumEl.children];
// 用 Web Audio 真实 FFT 驱动频谱 + 5 段均衡器
// 音频链: 音源 → EQ滤波器1..5 → 分析器 → 输出
let audioCtx = null, analyser = null, freqData = null, rafId = null;
let eqFilters = [], eqEnabled = false, eqGains = [0, 0, 0, 0, 0];
const EQ_FREQS = [60, 230, 910, 3600, 12000];       // 低音 / 中低 / 中音 / 中高 / 高音
const EQ_LABELS = ['超低音', '低音', '中音', '中高音', '高音'];
const EQ_PRESETS = {
  ' flat 平坦':      [0, 0, 0, 0, 0],
  ' pop 流行':       [3, 2, 0, 1, 3],
  ' rock 摇滚':      [5, 1, -1, 2, 4],
  ' jazz 爵士':      [3, 1, 1, 2, 3],
  ' classical 古典': [4, 2, 0, 2, 4],
  ' bass 重低音':    [8, 5, 0, -1, 0],
  ' vocal 人声':     [-1, 1, 4, 3, 1],
  ' electronic 电子':[5, 2, 0, 2, 5]
};

function initAnalyser() {
  if (audioCtx) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    const src = audioCtx.createMediaElementSource(audio);
    // 5 段滤波器
    eqFilters = EQ_FREQS.map((f, i) => {
      const flt = audioCtx.createBiquadFilter();
      flt.type = i === 0 ? 'lowshelf' : i === 4 ? 'highshelf' : 'peaking';
      flt.frequency.value = f;
      flt.Q.value = 1;
      flt.gain.value = 0;
      return flt;
    });
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 128;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    // 串联: src → filter0 → ... → filter4 → analyser → destination
    let node = src;
    eqFilters.forEach(f => { node.connect(f); node = f; });
    node.connect(analyser); analyser.connect(audioCtx.destination);
    // 应用当前 EQ 值
    applyEqGains();
  } catch (e) { analyser = null; }
}

// 把 eqGains 写到滤波器（关闭时全部归零 = 直通）
function applyEqGains() {
  if (!eqFilters.length) return;
  eqFilters.forEach((f, i) => {
    const g = (eqEnabled ? eqGains[i] : 0);
    try { f.gain.setTargetAtTime(g, audioCtx.currentTime, 0.02); } catch (e) { f.gain.value = g; }
  });
}
function setEqBand(i, val) {
  eqGains[i] = val;
  if (!eqEnabled) { eqEnabled = true; updateEqToggleUI(); }
  applyEqGains();
  persistSettings();
}
function applyEqPreset(name) {
  const p = EQ_PRESETS[name];
  if (!p) return;
  eqGains = [...p];
  eqEnabled = true;
  applyEqGains();
  syncEqSliders();
  updateEqToggleUI();
  persistSettings();
  toast('音效：' + name.trim());
}
function toggleEq() {
  eqEnabled = !eqEnabled;
  applyEqGains();
  updateEqToggleUI();
  persistSettings();
}
function drawSpectrum() {
  if (analyser && !audio.paused) {
    analyser.getByteFrequencyData(freqData);
    bars.forEach((bar, i) => {
      const v = freqData[Math.floor(i / BAR_COUNT * freqData.length)] || 0;
      bar.style.height = Math.max(4, v / 255 * 46) + 'px';
    });
  } else {
    bars.forEach((bar, i) => { bar.style.height = '4px'; });
  }
  rafId = requestAnimationFrame(drawSpectrum);
}
drawSpectrum();
// 同步构建音效面板（只依赖上方常量，不依赖异步数据），保证音效功能始终可用
buildEqPanel();

// 从封面主色驱动背景光晕（科技感取色）
function applyAccentFromCover(cover) {
  if (!cover) return;
  const img = new Image();
  img.onload = () => {
    try {
      const c = document.createElement('canvas'); c.width = c.height = 16;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 16, 16);
      const d = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < d.length; i += 16) { r += d[i]; g += d[i+1]; b += d[i+2]; n++; }
      r = Math.floor(r/n); g = Math.floor(g/n); b = Math.floor(b/n);
      const glow = $('#heroGlow');
      if (glow) glow.style.background = `radial-gradient(circle, rgba(${r},${g},${b},.22), rgba(168,71,216,.08) 45%, transparent 70%)`;
    } catch (e) {}
  };
  img.src = cover;
}

// ===== 工具 =====
function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}
function fileUrl(p) {
  if (/^file:\/\//i.test(p)) return p;
  return 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20').replace(/#/g, '%23').replace(/\?/g, '%3F');
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200);
}
function save() {
  MP.savePlaylist(tracks.map(t => ({
    path: t.path, title: t.title, artist: t.artist, album: t.album,
    duration: t.duration, cover: t.cover, ext: t.ext, size: t.size,
    liked: !!t.liked, lastPlayed: t.lastPlayed || 0, lyrics: t.lyrics || ''
  })));
  persistSettings();
}

// ===== 列表渲染 =====
function visibleTracks() {
  let list = tracks;
  if (view === 'liked') list = tracks.filter(t => t.liked);
  else if (view === 'recent') list = tracks.filter(t => t.lastPlayed).sort((a,b) => b.lastPlayed - a.lastPlayed);
  if (cardFilter && cardFilter.type === 'rank') {
    list = rankList(cardFilter.value);
  } else if (cardFilter) {
    const key = cardFilter.type;
    list = list.filter(t => (t[key] || '') === cardFilter.value);
  }
  if (query) {
    const q = query.toLowerCase();
    list = list.filter(t => (t.title + t.artist + t.album).toLowerCase().includes(q));
  }
  return list;
}
function renderList() {
  const list = visibleTracks();
  const box = $('#songList');
  $('#cntAll').textContent = tracks.length;
  $('#cntLiked').textContent = tracks.filter(t => t.liked).length;
  $('#cntRecent').textContent = tracks.filter(t => t.lastPlayed).length;
  $('#plSub').textContent = tracks.length + ' 首歌曲';
  const hud = $('#hudTracks'); if (hud) hud.textContent = String(tracks.length).padStart(3, '0');
  const titles = { all:'本地音乐', liked:'我喜欢的', recent:'最近播放' };
  const rankNames = { hot:'热播榜', liked:'红心榜', long:'经典榜' };
  $('#viewTitle').textContent = cardFilter
    ? (cardFilter.type === 'rank' ? rankNames[cardFilter.value] : cardFilter.value)
    : titles[view];
  $('#viewSub').textContent = cardFilter
    ? (cardFilter.type === 'rank' ? '巅峰榜 · 共 ' + list.length + ' 首' : cardFilter.type === 'artist' ? '歌手 · 共 ' + list.length + ' 首' : '专辑 · 共 ' + list.length + ' 首')
    : view === 'all' ? '所有导入的歌曲' : view === 'liked' ? '你标记为喜欢的歌曲' : '按播放时间排序';

  if (!list.length) {
    box.innerHTML = `<div class="empty"><div class="empty-icon">♫</div><div class="empty-title">${query ? 'NO SIGNAL FOUND' : view === 'liked' ? 'NO FAVORITES' : view === 'recent' ? 'NO HISTORY' : '等待音频信号'}</div><div class="empty-sub">${query ? '换个关键词试试' : '点击左下角导入歌曲，或直接把文件拖进来'}</div></div>`;
    return;
  }
  box.innerHTML = list.map((t, i) => {
    const realIdx = tracks.indexOf(t);
    const cover = t.cover ? `<img class="s-cover" src="${t.cover}">` : `<div class="s-cover">♫</div>`;
    const missing = t.missing ? ' missing' : '';
    const sub = t.missing ? '<span style="color:var(--danger)">文件失效 · 重新导入</span>' : esc(t.artist);
    return `<div class="song-row ${realIdx === current ? 'playing' : ''}${missing}" data-idx="${realIdx}">
      <div class="col-idx">${t.missing ? '!' : (realIdx === current && !audio.paused ? '♪' : i + 1)}</div>
      <div class="col-title">${cover}<div style="min-width:0"><div class="s-title">${esc(t.title)}</div><div class="s-sub">${sub}</div></div></div>
      <div class="col-artist">${esc(t.artist)}</div>
      <div class="col-album">${esc(t.album)}</div>
      <div class="col-time">${fmt(t.duration)}</div>
      <div class="col-like ${t.liked ? 'liked' : ''}" data-like="${realIdx}">${t.liked ? '♥' : '♡'}</div>
    </div>`;
  }).join('');
}
function esc(s) { return String(s||'').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// ===== 分类卡片（酷狗式：按歌手/专辑聚合）=====
function renderCatCards() {
  const grid = $('#catGrid'); if (!grid) return;
  const byArtist = groupBy('artist'), byAlbum = groupBy('album');
  const cards = [];
  // 优先展示歌手（最多 8 个），再补专辑（最多 8 个）
  byArtist.slice(0, 8).forEach(g => cards.push({ type:'artist', value:g.name, count:g.count, cover:g.cover }));
  byAlbum.slice(0, 8).forEach(g => cards.push({ type:'album', value:g.name, count:g.count, cover:g.cover }));
  if (!cards.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="empty-icon">♫</div><div class="empty-title">曲库还是空的</div><div class="empty-sub">导入歌曲后，这里会按歌手和专辑自动分类</div></div>`;
    return;
  }
  grid.innerHTML = cards.map(c => {
    const cover = c.cover ? `<img src="${c.cover}">` : (c.type === 'artist' ? '♬' : '▣');
    return `<div class="cat-card" data-type="${c.type}" data-value="${esc(c.value)}">
      <div class="cat-cover">${cover}</div>
      <div class="cat-name">${esc(c.value)}</div>
      <div class="cat-desc">${c.count} 首 · ${c.type === 'artist' ? '歌手' : '专辑'}</div>
      <div class="cat-play">▶</div>
    </div>`;
  }).join('');
}
function groupBy(key) {
  const map = new Map();
  tracks.forEach(t => {
    const name = t[key];
    if (!name || name === '未知艺术家' || name === '未知专辑') return;
    if (!map.has(name)) map.set(name, { name, count:0, cover:null });
    const g = map.get(name); g.count++;
    if (!g.cover && t.cover) g.cover = t.cover;
  });
  return [...map.values()].sort((a,b) => b.count - a.count);
}
// ===== 酷狗首页：轮播 / 榜单 / 金刚区 =====
const HERO_GRADS = [
  'linear-gradient(120deg,#eaf4ff 0%,#dcecff 45%,#cfe4ff 100%)',
  'linear-gradient(120deg,#f3eaff 0%,#e4d9ff 50%,#d5c7ff 100%)',
  'linear-gradient(120deg,#fff0e6 0%,#ffe0cf 50%,#ffd3bb 100%)',
  'linear-gradient(120deg,#e6fbf3 0%,#d2f5e8 50%,#bdf0dd 100%)'
];
function renderHero() {
  const track = $('#heroTrack'); const dots = $('#heroDots');
  if (!track || !dots) return;
  // 第 0 帧是正在播放（保留在 DOM），其余帧按歌手/专辑/收藏/最近生成
  const groups = groupBy('artist');
  const promos = [];
  if (groups.length) promos.push({ tag:'歌手精选', title:groups[0].name, sub:groups[0].count + ' 首歌曲 · 点击进入', cover:groups[0].cover, nav:'artist', value:groups[0].name, grad:HERO_GRADS[1] });
  const albums = groupBy('album');
  if (albums.length) promos.push({ tag:'热门专辑', title:albums[0].name, sub:albums[0].count + ' 首歌曲 · 点击进入', cover:albums[0].cover, nav:'album', value:albums[0].name, grad:HERO_GRADS[2] });
  if (tracks.filter(t=>t.liked).length) promos.push({ tag:'我的收藏', title:'我喜欢的音乐', sub:tracks.filter(t=>t.liked).length + ' 首 · 点击进入', cover:null, nav:'liked', value:'', grad:HERO_GRADS[3] });
  if (!promos.length) promos.push({ tag:'开始使用', title:'导入你的音乐', sub:'支持 MP3 / FLAC / WAV / M4A', cover:null, nav:'import', value:'', grad:HERO_GRADS[0] });

  // 清掉旧帧（保留第 0 帧）
  [...track.children].forEach((el, i) => { if (i > 0) el.remove(); });
  promos.forEach((p, i) => {
    const slide = document.createElement('div');
    slide.className = 'hero-slide promo-slide';
    slide.dataset.nav = p.nav; slide.dataset.value = esc(p.value);
    slide.style.background = p.grad;
    const cover = p.cover ? `<img src="${p.cover}">` : `<span>${p.nav==='import'?'＋':'♫'}</span>`;
    slide.innerHTML = `
      <div class="promo-cover">${cover}</div>
      <div class="promo-body">
        <div class="promo-tag">${p.tag}</div>
        <div class="promo-title">${esc(p.title)}</div>
        <div class="promo-sub">${esc(p.sub)}</div>
        <button class="promo-btn">▶ 立即进入</button>
      </div>`;
    track.appendChild(slide);
  });
  // 指示点
  const total = track.children.length;
  dots.innerHTML = Array.from({length:total}, (_,i) => `<span class="hero-dot ${i===0?'active':''}" data-i="${i}"></span>`).join('');
  heroIndex = 0; showHero(0); startHeroTimer();
}
function showHero(i) {
  const track = $('#heroTrack'); const dots = $('#heroDots');
  if (!track || !track.children.length) return;
  heroIndex = (i + track.children.length) % track.children.length;
  [...track.children].forEach((el, idx) => el.classList.toggle('active', idx === heroIndex));
  if (dots) [...dots.children].forEach((d, idx) => d.classList.toggle('active', idx === heroIndex));
}
function startHeroTimer() {
  if (heroTimer) clearInterval(heroTimer);
  heroTimer = setInterval(() => {
    const track = $('#heroTrack');
    if (!track || track.children.length < 2 || activeTab !== 'recommend' || document.hidden) return;
    showHero(heroIndex + 1);
  }, 5000);
}
function rankList(kind) {
  if (kind === 'hot') return tracks.filter(t=>t.lastPlayed).sort((a,b)=>b.lastPlayed-a.lastPlayed);
  if (kind === 'liked') return tracks.filter(t=>t.liked);
  if (kind === 'long') return [...tracks].sort((a,b)=>(b.duration||0)-(a.duration||0));
  return tracks;
}
function renderRank() {
  const grid = $('#rankGrid'); if (!grid) return;
  const boards = [
    { kind:'hot',   name:'热播榜', icon:'🔥', color:'#ff6a4d' },
    { kind:'liked', name:'红心榜', icon:'♥', color:'#ff4d7d' },
    { kind:'long',  name:'经典榜', icon:'★', color:'#ffb23d' }
  ];
  if (!tracks.length) {
    grid.innerHTML = `<div class="rank-empty">导入歌曲后自动生成排行榜</div>`;
    return;
  }
  grid.innerHTML = boards.map(b => {
    const list = rankList(b.kind).slice(0, 5);
    const rows = list.length
      ? list.map((t, i) => {
          const realIdx = tracks.indexOf(t);
          return `<div class="rank-row" data-idx="${realIdx}" data-kind="${b.kind}">
            <span class="rk-num ${i<3?'top':''}">${String(i+1).padStart(2,'0')}</span>
            <span class="rk-title">${esc(t.title)}</span>
            <span class="rk-artist">${esc(t.artist)}</span>
          </div>`;
        }).join('')
      : `<div class="rank-row rank-none">暂无数据</div>`;
    return `<div class="rank-board">
      <div class="rb-head" style="--rb-color:${b.color}">
        <span class="rb-icon">${b.icon}</span><span class="rb-name">${b.name}</span>
        <span class="rb-more" data-board="${b.kind}">更多 ›</span>
      </div>
      <div class="rb-list">${rows}</div>
    </div>`;
  }).join('');
}
function showTab(tab, keepFilter) {
  activeTab = tab;
  if (!keepFilter) cardFilter = null;
  query = '';
  const si = $('#searchInput'); if (si) si.value = '';
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  // 五个视图互斥显示
  const views = { recommend:'#recommendView', songs:'#songsView', artists:'#artistsView', albums:'#albumsView', rank:'#rankView' };
  Object.entries(views).forEach(([k, sel]) => { const el = $(sel); if (el) el.style.display = k === tab ? '' : 'none'; });

  if (tab === 'recommend') { refreshHome(); return; }
  if (tab === 'artists') { renderArtistWall(); return; }
  if (tab === 'albums') { renderAlbumWall(); return; }
  if (tab === 'rank') { renderRankPage(); return; }
  // songs 列表页
  const titles = { songs:'全部歌曲' };
  $('#viewTitle').textContent = cardFilter ? $('#viewTitle').textContent : (titles[tab] || '本地音乐');
  $('#viewSub').textContent = cardFilter ? $('#viewSub').textContent : '所有导入的歌曲 · 共 ' + tracks.length + ' 首';
  renderList();
}
// 刷新首页全部区块（轮播 / 歌单 / 榜单）
function refreshHome() {
  renderHero(); renderCatCards(); renderRank();
}

// 歌手墙（酷狗式圆形头像网格）
function renderArtistWall() {
  const wall = $('#artistWall'); if (!wall) return;
  const groups = groupBy('artist');
  $('#artistsSub').textContent = groups.length + ' 位歌手 · 按你的曲库自动整理';
  if (!groups.length) { wall.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="empty-icon">♙</div><div class="empty-title">还没有歌手</div><div class="empty-sub">导入歌曲后自动整理</div></div>`; return; }
  wall.innerHTML = groups.map(g => `
    <div class="artist-cell" data-artist="${esc(g.name)}">
      <div class="artist-avatar">${g.cover ? `<img src="${g.cover}">` : `<span>${esc(g.name.slice(0,1))}</span>`}</div>
      <div class="artist-name">${esc(g.name)}</div>
      <div class="artist-count">${g.count} 首</div>
    </div>`).join('');
}
// 专辑墙（酷狗式封面网格）
function renderAlbumWall() {
  const wall = $('#albumWall'); if (!wall) return;
  const groups = groupBy('album');
  $('#albumsSub').textContent = groups.length + ' 张专辑 · 按你的曲库自动整理';
  if (!groups.length) { wall.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="empty-icon">▣</div><div class="empty-title">还没有专辑</div><div class="empty-sub">导入歌曲后自动整理</div></div>`; return; }
  wall.innerHTML = groups.map(g => `
    <div class="album-cell" data-album="${esc(g.name)}">
      <div class="album-cover">${g.cover ? `<img src="${g.cover}">` : `<span>▣</span>`}<div class="album-play">▶</div></div>
      <div class="album-name">${esc(g.name)}</div>
      <div class="album-count">${g.count} 首</div>
    </div>`).join('');
}
// 排行榜完整页（4 个榜单，每个 10 首）
function renderRankPage() {
  const grid = $('#rankPageGrid'); if (!grid) return;
  const boards = [
    { kind:'hot', name:'热播榜', icon:'🔥', desc:'按播放次数排序', color:'#ff6a4d' },
    { kind:'liked', name:'红心榜', icon:'♥', desc:'你标记的喜欢', color:'#ff4d7d' },
    { kind:'long', name:'经典榜', icon:'★', desc:'按时长排序', color:'#ffb23d' }
  ];
  if (!tracks.length) { grid.innerHTML = `<div class="rank-empty">导入歌曲后自动生成排行榜</div>`; return; }
  grid.innerHTML = boards.map(b => {
    const list = rankList(b.kind).slice(0, 10);
    const rows = list.length ? list.map((t, i) => {
      const realIdx = tracks.indexOf(t);
      return `<div class="rank-page-row" data-idx="${realIdx}">
        <span class="rpr-num ${i<3?'top':''}">${String(i+1).padStart(2,'0')}</span>
        <span class="rpr-cover">${t.cover?`<img src="${t.cover}">`:`<span>♫</span>`}</span>
        <span class="rpr-info"><span class="rpr-title">${esc(t.title)}</span><span class="rpr-artist">${esc(t.artist)}</span></span>
        <span class="rpr-time">${fmt(t.duration)}</span>
      </div>`;
    }).join('') : `<div class="rank-row rank-none">暂无数据</div>`;
    return `<div class="rank-page-board">
      <div class="rpb-head" style="--rb-color:${b.color}">
        <span class="rpb-icon">${b.icon}</span>
        <span class="rpb-title"><b>${b.name}</b><small>${b.desc}</small></span>
        <button class="rpb-play" data-board="${b.kind}">▶ 播放全部</button>
      </div>
      <div class="rpb-list">${rows}</div>
    </div>`;
  }).join('');
}

// ===== 播放控制 =====
function playIndex(i) {
  if (i < 0 || i >= tracks.length) return;
  const t = tracks[i];
  if (t.missing) { toast('文件已失效，请重新导入：' + t.title); return; }
  current = i;
  audio.src = fileUrl(t.path);
  audio.play().then(() => {}).catch(e => toast('无法播放：' + t.title));
  t.lastPlayed = Date.now();
  updateBar();
  renderList();
  save();
  loadLyricsFor(t);
  // 自动歌词：切到这首歌就弹出歌词窗（数据由 loadLyricsFor 异步灌入）
  if (autoLyric && !lyricVisible) MP.toggleLyric(true);
}
function updateBar() {
  const t = tracks[current];
  if (!t) return;
  $('#pbTitle').textContent = t.title;
  $('#pbArtist').textContent = t.artist + (t.album && t.album !== '未知专辑' ? ' · ' + t.album : '');
  $('#pbCover').innerHTML = t.cover ? `<img class="pb-cover" src="${t.cover}">` : '<span>♫</span>';
  $('#pbLike').textContent = t.liked ? '♥' : '♡';
  $('#pbLike').classList.toggle('liked', !!t.liked);

  // Hero 区信息
  $('#heroTitle').textContent = t.title;
  $('#heroArtist').textContent = [t.artist, t.album].filter(x => x && x !== '未知专辑').join(' · ');
  $('#vinylLabel').innerHTML = t.cover ? `<img src="${t.cover}">` : '<span>♪</span>';
  $('#badgeFmt').textContent = (t.ext || 'AUDIO').toUpperCase();
  $('#badgeHz').textContent = t.duration ? fmt(t.duration) : '--:--';
  $('#badgeBitrate').textContent = t.size ? (t.size / 1024 / 1024).toFixed(1) + ' MB' : 'LOCAL';
  applyAccentFromCover(t.cover);
  MP.lyricState({ title: t.title, artist: t.artist, cover: t.cover });
}
function togglePlay() {
  if (!tracks.length) { toast('请先导入歌曲'); return; }
  if (current < 0) { playIndex(0); return; }
  audio.paused ? audio.play() : audio.pause();
}
function next(auto) {
  if (!tracks.length) return;
  if (mode === 2) {
    let n;
    do { n = Math.floor(Math.random() * tracks.length); } while (n === current && tracks.length > 1);
    playIndex(n);
  } else if (mode === 1 && auto) {
    audio.currentTime = 0; audio.play();
  } else {
    playIndex((current + 1) % tracks.length);
  }
}
function prev() {
  if (!tracks.length) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  playIndex((current - 1 + tracks.length) % tracks.length);
}
function cycleMode() {
  mode = (mode + 1) % 3;
  $('#modeLabel').textContent = MODES[mode];
  toast('播放模式：' + MODES[mode]);
}

// ===== 歌词 =====
function isEnglishText(s) {
  // 含中文字符视为中文/双语；否则主要含英文字母即视为英文歌词
  if (/[\u4e00-\u9fa5]/.test(s)) return false;
  const letters = (s.match(/[a-zA-Z]/g) || []).length;
  return letters >= 3;
}
function parseLRC(text) {
  if (!text) return [];
  const out = [];
  const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  text.split(/\r?\n/).forEach(line => {
    const times = [];
    let m; re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      const min = parseInt(m[1]), sec = parseInt(m[2]);
      let frac = m[3] ? parseFloat('0.' + m[3]) : 0;
      times.push(min * 60 + sec + frac);
    }
    const content = line.replace(re, '').trim();
    if (!content) return;
    const lang = isEnglishText(content) ? 'en' : (/[\u4e00-\u9fa5]/.test(content) ? 'zh' : 'other');
    times.forEach(t => out.push({ t, text: content, lang }));
  });
  return out.sort((a,b) => a.t - b.t);
}

// 判断整首歌是否以英文为主（用于决定是否需要联网补中文翻译）
function isEnglishSong(lines) {
  const en = lines.filter(l => l.lang === 'en').length;
  const zh = lines.filter(l => l.lang === 'zh').length;
  return en > zh && en > 0;
}

// 把纯原文歌词与中文翻译按时间戳合并成双语（英文歌：原文+中文；中文歌：原文+英文）
function mergeTranslationLines(origLines, transText) {
  if (!transText || !origLines.length) return origLines;
  const trans = parseLRC(transText);
  if (!trans.length) return origLines;
  const map = new Map();
  trans.forEach(l => {
    if (!map.has(l.t)) map.set(l.t, l);
  });
  const out = [];
  origLines.forEach(l => {
    out.push(l);
    const tl = map.get(l.t);
    if (tl && tl.text !== l.text) out.push({ t: l.t, text: tl.text, lang: tl.lang, isTrans: true });
  });
  return out.sort((a,b) => a.t - b.t);
}
async function loadLyricsFor(t) {
  // 1) 已缓存的内嵌歌词 2) 同目录 .lrc 3) 联网匹配（按歌手+歌名）
  let text = t.lyrics || '';
  if (!text) text = await MP.loadLyrics(t.path);
  if (!text && t.title && t.title !== '未知歌曲') {
    text = await MP.fetchLyrics(t.artist || '', t.title || '');
    if (text) { t.lyrics = text; save(); } // 缓存到歌单，下次离线也能用
  }
  let lines = parseLRC(text);
  // 双语：英文歌且本地/内嵌歌词无中文 → 联网补中文翻译
  if (isEnglishSong(lines) && t.title && t.title !== '未知歌曲') {
    const trans = await MP.fetchTranslation(t.artist || '', t.title || '');
    if (trans) {
      lines = mergeTranslationLines(lines, trans);
      // 缓存合并后的双语歌词，避免每次重新抓翻译
      const mergedText = lines.map(l => `[${fmtLrcTime(l.t)}]${l.text}`).join('\n');
      t.lyrics = mergedText; save();
    }
  }
  lrcLines = lines;
  lastLrcIdx = -2;
  // 发送结构化歌词（含 isTrans 标记）给桌面歌词窗；同时保留 LRC 文本兼容
  MP.lyricLoad({ lines: lrcLines, text: linesToLrc(lrcLines) || '' });
}
function fmtLrcTime(t) {
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  const ms = Math.round((t - Math.floor(t)) * 100);
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + (ms ? '.' + String(ms).padStart(2, '0') : '');
}
function linesToLrc(lines) {
  return (lines || []).map(l => `[${fmtLrcTime(l.t)}]${l.text}`).join('\n');
}
function updateLyric(cur) {
  if (!lrcLines.length) return;
  let idx = -1;
  for (let i = 0; i < lrcLines.length; i++) {
    if (lrcLines[i].t <= cur + 0.15) idx = i; else break;
  }
  if (idx !== lastLrcIdx) {
    lastLrcIdx = idx;
    MP.lyricProgress({ index: idx, total: lrcLines.length, text: idx >= 0 ? lrcLines[idx].text : '' });
  }
}

// ===== 导入 =====
// 从视频无损提取音频并导入歌单
async function extractFromVideo() {
  const videoPath = await MP.selectVideo();
  if (!videoPath) return;
  toast('正在无损提取音频…（不重新编码，速度取决于文件大小）');
  const r = await MP.extractAudio(videoPath);
  if (r && r.ok) {
    // 把提取出的音频文件转成 track 并导入
    const tracks = await MP.pathsToTracks([r.path]);
    if (tracks && tracks.length) {
      await importTracks(tracks);
      toast(`已提取并导入：${tracks[0].title}`);
    } else {
      toast('提取成功，但读取音频信息失败：' + r.path);
    }
  } else {
    toast('提取失败：' + (r && r.error ? r.error : '未知错误'));
  }
}
// ===== 链接下载视频/音频 =====
let dlAudioFormat = 'flac'; // 默认无损；用户可在面板里切到 MP3
async function downloadFromUrl() {
  const input = $('#urlInput');
  const url = (input && input.value || '').trim();
  if (!url) { toast('请先粘贴视频链接'); return; }
  if (!/^https?:\/\//i.test(url)) { toast('请输入有效的 http/https 链接'); return; }

  const mode = ($('#dlMode').classList.contains('audio')) ? 'audio' : 'video';
  const modeText = mode === 'audio' ? '音频' : '视频';

  // 先探测标题
  let title = '';
  try {
    const info = await MP.probeUrl(url);
    if (info && info.ok && info.title) title = info.title;
  } catch (e) {}

  const box = $('#urlResult');
  if (box) {
    box.innerHTML = `<div class="dl-status">⏳ 正在解析${title ? '：' + esc(title) : '链接'}…</div>`;
    box.style.display = 'block';
  }
  toast(`开始下载${modeText}…`);

  const r = await MP.downloadUrl(url, mode, dlAudioFormat);
  if (r && r.ok) {
    if (box) box.innerHTML = `<div class="dl-status ok">✅ 下载完成：${esc(r.title || '')}<br><span class="dl-path">${esc(r.path)}</span></div>`;
    toast(`下载完成：${r.title || '文件'}`);
    // 音频模式：自动导入歌单
    if (mode === 'audio') {
      try {
        const list = await MP.pathsToTracks([r.path]);
        if (list && list.length) await importTracks(list);
      } catch (e) {}
    }
    // 视频模式：提示可进一步提取音频
    else if (r.path && /\.(mp4|mkv|webm|flv|ts)$/i.test(r.path)) {
      if (box) box.innerHTML += `<div class="dl-status"><button class="dl-extract-btn" onclick="window.__extractDownloaded('${r.path.replace(/'/g, '')}')">▶ 提取为音频并导入</button></div>`;
    }
  } else {
    if (box) box.innerHTML = `<div class="dl-status err">❌ ${esc((r && r.error) || '下载失败')}</div>`;
    toast('下载失败：' + (r && r.error ? r.error : '未知错误'));
  }
}
// 对已下载的视频进一步抽音频（挂到 window 供按钮调用）
window.__extractDownloaded = async function (videoPath) {
  toast('正在无损提取音频…');
  const r = await MP.extractAudio(videoPath);
  if (r && r.ok) {
    const list = await MP.pathsToTracks([r.path]);
    if (list && list.length) { await importTracks(list); toast('已提取并导入：' + list[0].title); }
  } else {
    toast('提取失败：' + (r && r.error || '未知错误'));
  }
};

async function importTracks(list) {
  if (!list || !list.length) { toast('没有可导入的文件'); return; }
  const existing = new Set(tracks.map(t => t.path));
  let added = 0;
  list.forEach(t => { if (!existing.has(t.path)) { tracks.push(t); added++; } });
  save(); renderList(); refreshHome();
  toast(`已导入 ${added} 首歌曲`);
  if (current < 0 && tracks.length) { /* 不自动播放 */ }
  // 后台补齐缺失封面（不阻塞导入）
  const noCover = list.filter(t => !t.cover && t.title && t.title !== '未知歌曲');
  if (noCover.length) enrichCovers(noCover);
}
// 异步批量补封面，抓到就即时刷新界面
async function enrichCovers(list) {
  for (const t of list) {
    if (t.cover) continue;
    try {
      const dataUrl = await MP.fetchCover(t.artist || '', t.title || '');
      if (dataUrl) {
        t.cover = dataUrl;
        save(); renderList(); refreshHome();
      }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 400));
  }
}

// ===== 事件绑定 =====
$('#btnImportFiles').onclick = async () => importTracks(await MP.selectFiles());
$('#btnImportFolder').onclick = async () => importTracks(await MP.selectFolder());
$('#btnExtractVideo').onclick = extractFromVideo;
$('#btnDownloadUrl').onclick = () => {
  const panel = $('#urlPanel');
  if (panel) panel.classList.toggle('show');
  if (panel && panel.classList.contains('show')) $('#urlInput').focus();
};
// 链接下载面板：模式切换 + 音频格式选择
const _dlMode = $('#dlMode');
const _urlFormats = $('#urlFormats');
function syncDownloadMode() {
  const audio = !!(_dlMode && _dlMode.classList.contains('audio'));
  if (_dlMode) {
    _dlMode.textContent = audio ? '🎵 音频' : '📹 视频';
    _dlMode.title = audio ? '提取音频（FLAC / MP3 可选）' : '下载视频';
  }
  if (_urlFormats) _urlFormats.style.display = audio ? 'flex' : 'none';
}
if (_dlMode) {
  _dlMode.onclick = () => { _dlMode.classList.toggle('audio'); syncDownloadMode(); };
}
document.querySelectorAll('.url-format').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.url-format').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    dlAudioFormat = btn.dataset.format || 'flac';
  };
});
syncDownloadMode();

const _btnFeedback = $('#btnFeedback');
if (_btnFeedback) _btnFeedback.onclick = () => {
  const url = 'https://w-rtx1gfnk.24hw.cn/URtqMKLnUrZa#feedback';
  if (MP.openExternal) MP.openExternal(url);
  else window.open(url);
};
const _btnGo = $('#btnDownloadGo');
if (_btnGo) _btnGo.onclick = downloadFromUrl;
// 回车触发下载
const _urlInput = $('#urlInput');
if (_urlInput) _urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') downloadFromUrl(); });$('#btnPlay').onclick = togglePlay;
$('#btnNext').onclick = () => next(false);
$('#btnPrev').onclick = prev;
$('#btnMode').onclick = cycleMode;
$('#btnShuffleAll').onclick = () => {
  if (!tracks.length) return;
  mode = 2; $('#modeLabel').textContent = MODES[2];
  playIndex(Math.floor(Math.random() * tracks.length));
};

$('#btnLyric').onclick = () => {
  // "词"按钮 = 自动歌词开关：开则播放时自动弹歌词，关则隐藏并停止自动弹出
  autoLyric = !autoLyric;
  persistSettings();
  MP.toggleLyric(autoLyric);
  updateLyricBtnUI();
  toast(autoLyric
    ? (lrcLines.length ? '自动歌词已开启 · 播放即显示' : '自动歌词已开启 · 正在自动匹配歌词…')
    : '自动歌词已关闭');
};
function updateLyricBtnUI() {
  const b = $('#btnLyric');
  b.classList.toggle('active', autoLyric);
  b.style.color = autoLyric ? 'var(--blue)' : '';
  b.title = autoLyric ? '自动歌词：开（点击关闭）' : '自动歌词：关（点击开启）';
}
$('#btnLyricTop').onclick = () => {
  onTop = !onTop; MP.setOnTop(onTop);
  $('#btnLyricTop').style.color = onTop ? 'var(--blue)' : '';
  toast(onTop ? '歌词已置顶' : '已取消置顶');
};
$('#btnLyricTop').style.color = 'var(--blue)';

$('#songList').addEventListener('click', (e) => {
  const like = e.target.closest('[data-like]');
  if (like) {
    e.stopPropagation();
    const idx = +like.dataset.like, t = tracks[idx];
    t.liked = !t.liked;
    renderList(); updateBar(); save();
    return;
  }
  const row = e.target.closest('.song-row');
  if (row) playIndex(+row.dataset.idx);
});
$('#pbLike').onclick = () => {
  if (current < 0) return;
  const t = tracks[current]; t.liked = !t.liked;
  renderList(); updateBar(); save();
};
document.querySelectorAll('.nav-item').forEach(el => {
  el.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    el.classList.add('active');
    view = el.dataset.view === 'all-folder' ? 'all' : el.dataset.view;
    cardFilter = null;
    showTab('songs'); // 点导航时进列表页
    $('#viewTitle').textContent = { all:'本地与下载', liked:'我喜欢的', recent:'最近播放' }[view] || '音乐';
  });
});
// 顶部标签切换
document.querySelectorAll('.tab').forEach(el => el.addEventListener('click', () => showTab(el.dataset.tab)));
// 分类卡片点击 → 筛选列表
$('#catGrid').addEventListener('click', e => {
  const card = e.target.closest('.cat-card'); if (!card) return;
  cardFilter = { type: card.dataset.type, value: card.dataset.value };
  showTab('songs', true);
  $('#viewTitle').textContent = cardFilter.value;
  $('#viewSub').textContent = (cardFilter.type === 'artist' ? '歌手' : '专辑') + ' · 共 ' + visibleTracks().length + ' 首';
  renderList();
});
// 轮播：箭头 / 指示点
$('#heroPrev').addEventListener('click', e => { e.stopPropagation(); showHero(heroIndex - 1); });
$('#heroNext').addEventListener('click', e => { e.stopPropagation(); showHero(heroIndex + 1); });
$('#heroDots').addEventListener('click', e => {
  const d = e.target.closest('.hero-dot'); if (!d) return;
  showHero(Number(d.dataset.i));
});
// 轮播推广帧 / 第0帧按钮点击
$('#heroTrack').addEventListener('click', e => {
  const slide = e.target.closest('.hero-slide'); if (!slide) return;
  const nav = slide.dataset.nav;
  if (!nav) { // 第0帧（正在播放）→ 直接播放/暂停
    togglePlay(); return;
  }
  if (nav === 'artist' || nav === 'album') {
    cardFilter = { type: nav, value: slide.dataset.value };
    showTab('songs', true);
    $('#viewTitle').textContent = slide.dataset.value;
    $('#viewSub').textContent = (nav==='artist'?'歌手':'专辑')+' · 共 '+visibleTracks().length+' 首';
    renderList();
  } else if (nav === 'liked') {
    view = 'liked'; cardFilter = null; showTab('songs');
  } else if (nav === 'import') {
    if (typeof importFiles === 'function') importFiles(); else $('#btnImportFiles').click();
  }
});
// 金刚区：跳转对应视图 / 滚动到区块
$('#quickNav').addEventListener('click', e => {
  const item = e.target.closest('.qn-item'); if (!item) return;
  const nav = item.dataset.nav;
  if (nav === 'playlist') { $('#catSection').scrollIntoView({behavior:'smooth', block:'start'}); }
  else if (nav === 'rank') { $('#rankSection').scrollIntoView({behavior:'smooth', block:'start'}); }
  else if (nav === 'artists' || nav === 'albums') { showTab(nav); }
  else if (nav === 'liked' || nav === 'recent') { view = nav; cardFilter = null; showTab('songs'); }
});
$('.cat-more').addEventListener('click', e => {
  const nav = e.target.dataset.nav;
  if (nav === 'artists') showTab('artists');
});
// 榜单：点行播放 / 点"更多"进入榜单列表
$('#rankGrid').addEventListener('click', e => {
  const more = e.target.closest('.rb-more');
  if (more) {
    cardFilter = { type:'rank', value: more.dataset.board };
    showTab('songs', true); renderList(); return;
  }
  const row = e.target.closest('.rank-row');
  if (row && row.dataset.idx !== undefined) {
    cardFilter = { type:'rank', value: row.dataset.kind };
    showTab('songs', true);
    playIndex(Number(row.dataset.idx));
  }
});
// 歌手墙 / 专辑墙：点进去看该歌手/专辑的歌
$('#artistWall').addEventListener('click', e => {
  const cell = e.target.closest('.artist-cell'); if (!cell) return;
  cardFilter = { type:'artist', value: cell.dataset.artist };
  showTab('songs', true);
  $('#viewTitle').textContent = cell.dataset.artist;
  $('#viewSub').textContent = '歌手 · 共 ' + visibleTracks().length + ' 首';
  renderList();
});
$('#albumWall').addEventListener('click', e => {
  const cell = e.target.closest('.album-cell'); if (!cell) return;
  cardFilter = { type:'album', value: cell.dataset.album };
  showTab('songs', true);
  $('#viewTitle').textContent = cell.dataset.album;
  $('#viewSub').textContent = '专辑 · 共 ' + visibleTracks().length + ' 首';
  renderList();
});
// 排行榜页：点行播放 / 播放全部
$('#rankPageGrid').addEventListener('click', e => {
  const playAll = e.target.closest('.rpb-play');
  if (playAll) {
    const list = rankList(playAll.dataset.board);
    if (!list.length) { toast('该榜单暂无歌曲'); return; }
    cardFilter = { type:'rank', value: playAll.dataset.board };
    showTab('songs', true);
    const firstIdx = tracks.indexOf(list[0]);
    playIndex(firstIdx);
    return;
  }
  const row = e.target.closest('.rank-page-row');
  if (row && row.dataset.idx !== undefined) playIndex(Number(row.dataset.idx));
});
$('#searchInput').addEventListener('input', e => {
  query = e.target.value.trim();
  if (query && activeTab !== 'songs') showTab('songs'); // 搜索时进列表页
  renderList();
});

audio.addEventListener('timeupdate', () => {
  const cur = audio.currentTime, dur = audio.duration || 0;
  $('#timeCur').textContent = fmt(cur);
  $('#timeDur').textContent = fmt(dur);
  if (!seeking) $('#seek').value = dur ? (cur / dur * 100) : 0;
  updateLyric(cur);
  MP.lyricProgress({ time: cur, duration: dur, playing: !audio.paused });
  // 每 5 秒存一次进度
  if (!audio.paused && Math.floor(cur) % 5 === 0 && Math.floor(cur) !== lastSavedSec) {
    lastSavedSec = Math.floor(cur); persistSettings();
  }
});
let lastSavedSec = -1;
audio.addEventListener('play', () => {
  initAnalyser();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  $('#btnPlay').textContent = '⏸'; renderList();
  const vinylEl = $('#vinyl'); if (vinylEl) vinylEl.classList.add('playing');
  const tonearmEl = $('#tonearm'); if (tonearmEl) tonearmEl.classList.add('on');
  MP.lyricState({ playing: true });
  // 自动歌词：开始播放时自动弹出桌面歌词窗口
  if (autoLyric && !lyricVisible) {
    MP.toggleLyric(true);
  }
});
audio.addEventListener('pause', () => {
  $('#btnPlay').textContent = '▶'; renderList();
  const vinylEl2 = $('#vinyl'); if (vinylEl2) vinylEl2.classList.remove('playing');
  const tonearmEl2 = $('#tonearm'); if (tonearmEl2) tonearmEl2.classList.remove('on');
  MP.lyricState({ playing: false });
});
audio.addEventListener('ended', () => next(true));
audio.addEventListener('error', () => { if (current >= 0) toast('播放失败，文件可能不受支持：' + tracks[current].title); });

let seeking = false;
$('#seek').addEventListener('input', () => { seeking = true; $('#timeCur').textContent = fmt((+ $('#seek').value / 100) * (audio.duration || 0)); });
$('#seek').addEventListener('change', () => { if (audio.duration) audio.currentTime = (+$('#seek').value / 100) * audio.duration; seeking = false; });

const vol = $('#volume');
vol.addEventListener('input', () => { audio.volume = +vol.value / 100; $('#volNum').textContent = vol.value; });
audio.volume = 0.8;
$('#btnMute').onclick = () => { audio.muted = !audio.muted; $('#btnMute').textContent = audio.muted ? '🔇' : '🔊'; };

document.querySelectorAll('[data-win]').forEach(b => b.onclick = () => MP.win(b.dataset.win));
MP.onMediaKey(k => { if (k === 'toggle') togglePlay(); else if (k === 'next') next(false); else if (k === 'prev') prev(); });
MP.onLyricVisibility(v => {
  lyricVisible = v;
  // 用户在歌词窗点 ✕ 关闭 → 一并关掉自动开关，避免下次播放又弹出
  if (!v && autoLyric) { autoLyric = false; persistSettings(); }
  updateLyricBtnUI();
});

// ===== 文件有效性检测（U盘/手机拔掉后标记）=====
async function checkFiles() {
  if (!tracks.length) return;
  const result = await MP.checkFiles(tracks.map(t => t.path));
  let changed = false;
  tracks.forEach(t => {
    const missing = result[t.path] === false;
    if (t.missing !== missing) { t.missing = missing; changed = true; }
  });
  if (changed) renderList();
}
checkTimer = setInterval(checkFiles, 5000); // 每 5 秒检查一次，应对热插拔

// ===== 键盘快捷键 =====
document.addEventListener('keydown', (e) => {
  // 输入框里不拦截
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); if (audio.duration) audio.currentTime = Math.min(audio.duration, audio.currentTime + 5); }
  else if (e.code === 'ArrowLeft') { e.preventDefault(); audio.currentTime = Math.max(0, audio.currentTime - 5); }
  else if (e.code === 'ArrowUp') { e.preventDefault(); vol.value = Math.min(100, +vol.value + 5); vol.dispatchEvent(new Event('input')); }
  else if (e.code === 'ArrowDown') { e.preventDefault(); vol.value = Math.max(0, +vol.value - 5); vol.dispatchEvent(new Event('input')); }
  else if (e.ctrlKey && e.code === 'ArrowRight') next(false);
  else if (e.ctrlKey && e.code === 'ArrowLeft') prev();
});

// ===== 右键菜单（列表）=====
$('#songList').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.song-row');
  if (!row) return;
  e.preventDefault();
  const idx = +row.dataset.idx;
  const t = tracks[idx];
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.style.left = e.clientX + 'px';
  menu.style.top = e.clientY + 'px';
  menu.innerHTML = `<div class="ctx-item" data-act="play">▶ 播放</div>
    <div class="ctx-item" data-act="locate">⊞ 打开文件所在位置</div>
    <div class="ctx-item danger" data-act="remove">✕ 从列表移除</div>`;
  document.body.appendChild(menu);
  const close = () => { menu.remove(); document.removeEventListener('click', close); };
  menu.addEventListener('click', async (ev) => {
    const it = ev.target.closest('.ctx-item'); if (!it) return;
    const act = it.dataset.act;
    if (act === 'play') playIndex(idx);
    else if (act === 'locate') {
      const ok = await MP.revealFile(t.path);
      if (!ok) toast('文件不存在，可能已移动或U盘已拔出');
    }
    else if (act === 'remove') {
      tracks.splice(idx, 1);
      if (current === idx) { audio.pause(); current = -1; }
      else if (current > idx) current--;
      save(); renderList(); refreshHome(); toast('已从列表移除');
    }
    close();
  });
  setTimeout(() => document.addEventListener('click', close), 0);
});

// ===== 拖拽导入 =====
let dragDepth = 0;
document.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
document.addEventListener('dragleave', e => { dragDepth--; if (dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
document.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  const paths = files.map(f => MP.pathForFile(f)).filter(Boolean);
  if (!paths.length) { toast('无法读取拖入的文件'); return; }
  const tracks = await MP.pathsToTracks(paths);
  if (!tracks.length) { toast('没有支持的音频格式（支持 MP3/FLAC/WAV/M4A/OGG/WMA）'); return; }
  await importTracks(tracks);
});

// ===== 初始化 =====
(async () => {
  const saved = await MP.loadPlaylist();
  tracks = saved.map(t => ({ ...t, cover: t.cover || null }));
  renderList(); refreshHome();

  // 恢复设置
  settings = await MP.loadSettings();
  if (typeof settings.volume === 'number') {
    audio.volume = settings.volume; vol.value = Math.round(settings.volume * 100); $('#volNum').textContent = vol.value;
  }
  if (typeof settings.muted === 'boolean') { audio.muted = settings.muted; $('#btnMute').textContent = audio.muted ? '🔇' : '🔊'; }
  if (typeof settings.mode === 'number') { mode = settings.mode; $('#modeLabel').textContent = MODES[mode]; }
  if (typeof settings.autoLyric === 'boolean') autoLyric = settings.autoLyric;
  updateLyricBtnUI();

  // 恢复 EQ 设置（滤波器要等 audioCtx 建好才生效，这里先存值）
  if (Array.isArray(settings.eqGains) && settings.eqGains.length === 5) eqGains = [...settings.eqGains];
  if (typeof settings.eqEnabled === 'boolean') eqEnabled = settings.eqEnabled;
  syncEqSliders(); updateEqToggleUI();

  // 立即检查一次文件有效性（应对 U 盘/手机已拔掉）
  await checkFiles();

  // 恢复上次播放位置（不自动播放，只定位）
  if (settings.lastPath) {
    const idx = tracks.findIndex(t => t.path === settings.lastPath && !t.missing);
    if (idx >= 0) {
      current = idx;
      updateBar(); renderList(); loadLyricsFor(tracks[idx]);
      audio.src = fileUrl(tracks[idx].path);
      audio.addEventListener('loadedmetadata', () => {
        if (settings.lastTime > 0 && settings.lastTime < (audio.duration || 0) - 5) audio.currentTime = settings.lastTime;
      }, { once: true });
    }
  }
})();
