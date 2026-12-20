// ===== 手机版音乐播放器 =====
const $ = (s) => document.querySelector(s);
const audio = $('#audio');
let tracks = [];        // [{id, name, artist, album, cover, duration, blobUrl, size, srcPath, ext}]
let current = -1;
let likedSet = new Set();
let lrcLines = [];
let lastLrcIdx = -2;
let lrcOffset = 0;      // 歌词偏移（秒）：正 = 歌词提前出现，负 = 延后
let lyricRaf = null;    // 歌词刷新用的动画帧句柄
let progressSaveAt = 0; // 播放进度节流保存时间戳

// ===== 播放进度记忆（断点续播，按歌曲 id 存）=====
function saveProgress() {
  try {
    if (current < 0 || !tracks[current]) return;
    const dur = audio.duration || 0, cur = audio.currentTime || 0;
    if (cur < 3 || (dur && cur > dur - 5)) { localStorage.removeItem('mp_pos_' + tracks[current].id); return; }
    localStorage.setItem('mp_pos_' + tracks[current].id, String(Math.round(cur * 10) / 10));
  } catch (e) {}
}
function getProgress(id) {
  try { return parseFloat(localStorage.getItem('mp_pos_' + id) || '0') || 0; } catch (e) { return 0; }
}

const AUDIO_EXT = ['mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wma'];

// ===== 歌单持久化（localStorage，App 重启不丢） =====
const STORE_KEY = 'mp_tracks_v1';
function persistTracks() {
  try {
    // 只持久化可恢复的字段；blobUrl 是临时的，需要 srcPath（私有路径/公共路径）来重建
    const data = tracks.map(t => ({
      id: t.id, name: t.name, artist: t.artist, album: t.album,
      cover: t.cover, duration: t.duration || 0, size: t.size || 0,
      srcPath: t.srcPath || null, ext: t.ext || '',
      mediaUri: t.mediaUri || null,   // 公共媒体库里的 content:// 地址，删除时用
      kind: t.kind || 'dl'   // 'import' = 本地导入(已复制到 DATA 目录) / 'dl' = B站下载(私有目录)
    }));
    localStorage.setItem(STORE_KEY, JSON.stringify(data));
    localStorage.setItem('mp_liked', JSON.stringify([...likedSet]));
  } catch (e) {}
}
function restoreTracks() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw);
    tracks = arr.map(o => {
      const t = { ...o };
      // 重建播放源：有 srcPath 用 convertFileSrc；否则 blobUrl 留空（无法恢复）
      t.blobUrl = '';
      if (t.srcPath) {
        t.blobUrl = fileToPlayableUrl(t.srcPath);
      }
      return t;
    }).filter(t => t.srcPath); // 没有 srcPath 的无法恢复，丢弃
    const liked = localStorage.getItem('mp_liked');
    if (liked) likedSet = new Set(JSON.parse(liked));
  } catch (e) {
    tracks = [];
  }
}
// 把文件路径转成可播放的 URL（APP 内用 convertFileSrc，网页版用 file:// 兜底）
function fileToPlayableUrl(path) {
  try {
    if (window.Capacitor && window.Capacitor.convertFileSrc) {
      return window.Capacitor.convertFileSrc(path);
    }
  } catch (e) {}
  return 'file://' + path;
}
// 从 Filesystem 复制文件到持久 DATA 目录，返回持久路径
function FS() {
  return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem
    ? window.Capacitor.Plugins.Filesystem : null;
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200);
}
function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}
function esc(s) { return String(s || '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// ===== 视图切换 =====
const VIEW_RENDER = {
  homeView: () => renderHome(),
  songsView: () => renderList(),
  playView: () => {}
};
function switchView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('#' + name).classList.add('active');
  document.querySelectorAll('.tabbar-item').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  if (VIEW_RENDER[name]) VIEW_RENDER[name]();
}
document.querySelectorAll('.tabbar-item').forEach(t => t.addEventListener('click', () => switchView(t.dataset.view)));
document.querySelectorAll('.cat').forEach(c => c.addEventListener('click', () => {
  const nav = c.dataset.nav;
  if (c.dataset.artist) { switchView('songsView'); openArtistPicker(); return; }
  if (nav) switchView(nav);
}));

// ===== 导入音乐 =====
function parseAudioFile(file) {
  return new Promise((resolve) => {
    const name = file.name.replace(/\.[^.]+$/, '');
    const track = {
      id: Date.now() + '_' + Math.random().toString(36).slice(2),
      name, artist: '未知艺术家', album: '未知专辑',
      cover: null, duration: 0, blobUrl: URL.createObjectURL(file), size: file.size, ext: (file.name.split('.').pop() || '').toLowerCase()
    };
    const a = new Audio();
    a.preload = 'metadata';
    a.src = track.blobUrl;
    const t1 = setTimeout(() => resolve(track), 3000);
    a.onloadedmetadata = () => { clearTimeout(t1); if (isFinite(a.duration)) track.duration = a.duration; resolve(track); };
    a.onerror = () => { clearTimeout(t1); resolve(track); };
  });
}
async function importFiles(fileList) {
  const files = [...fileList].filter(f => AUDIO_EXT.includes((f.name.split('.').pop() || '').toLowerCase()));
  if (!files.length) { toast('没有支持的音频格式（MP3/FLAC/WAV/M4A/OGG）'); return; }
  toast('正在导入 ' + files.length + ' 首…');
  let added = 0;
  for (const f of files) {
    const t = await parseAudioFile(f);
    // 关键修复：把文件复制到 App 持久 DATA 目录，重开 App 不丢
    const fs = FS();
    if (fs) {
      try {
        const ext = (f.name.split('.').pop() || '').toLowerCase();
        const safeName = Date.now() + '_' + Math.random().toString(36).slice(2) + '.' + ext;
        // 读源文件为 base64（小文件直接读；大文件可能慢，但音乐文件通常几十 MB 以内可接受）
        const buf = await f.arrayBuffer();
        let binary = '';
        const bytes = new Uint8Array(buf);
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        const b64 = btoa(binary);
        await fs.writeFile({ path: 'music/' + safeName, data: b64, directory: 'DATA' });
        const persistUri = await fs.getUri({ path: 'music/' + safeName, directory: 'DATA' });
        // getUri 返回 file:// 绝对路径，去掉前缀得到纯绝对路径供 convertFileSrc 使用
        let absPath = persistUri.uri;
        if (absPath.startsWith('file://')) absPath = absPath.slice('file://'.length);
        t.srcPath = absPath;
        t.kind = 'import';
        t.blobUrl = fileToPlayableUrl(absPath);
      } catch (e) {
        // 复制失败则退回临时 blobUrl（本次会话内仍可播放，但重开会丢）
        t.kind = 'import';
      }
    } else {
      t.kind = 'import';
    }
    tracks.push(t);
    added++;
  }
  persistTracks();
  renderAll();
  toast('已导入 ' + added + ' 首歌曲');
}
const fileInput = document.createElement('input');
fileInput.type = 'file';
fileInput.accept = 'audio/*,.mp3,.flac,.wav,.m4a,.aac,.ogg,.oga,.opus,.wma';
fileInput.multiple = true;
fileInput.style.display = 'none';
document.body.appendChild(fileInput);
fileInput.addEventListener('change', () => { if (fileInput.files.length) importFiles(fileInput.files); fileInput.value = ''; });
$('#btnImport').onclick = () => fileInput.click();

// ===== 歌曲行模板 =====
function songRowHtml(t, i) {
  const cover = t.cover ? `<img src="${t.cover}">` : '♫';
  return `<div class="song-row ${i === current ? 'playing' : ''}" data-idx="${i}">
    <div class="s-cover">${cover}</div>
    <div class="s-meta"><div class="s-title">${esc(t.name)}</div><div class="s-sub">${esc(t.artist)}${t.album && t.album !== '未知专辑' ? ' · ' + esc(t.album) : ''}</div></div>
    <div class="s-dur">${fmt(t.duration)}</div>
    <div class="s-like ${likedSet.has(i) ? 'liked' : ''}" data-like="${i}">${likedSet.has(i) ? '♥' : '♡'}</div>
    <div class="s-del" data-del="${i}" title="删除">🗑</div>
  </div>`;
}
function emptyHtml(sub) {
  return `<div class="empty"><div class="empty-icon">♫</div><div class="empty-title">还没有歌曲</div><div class="empty-sub">${sub || '点击「歌曲」页导入本地音乐'}</div></div>`;
}

// ===== 各视图渲染 =====
let artistFilter = null;

function renderList() {
  const box = $('#songList');
  if (!box) return;
  renderArtistChip();
  if (!tracks.length) { box.innerHTML = emptyHtml(); return; }
  if (artistFilter) {
    const arr = tracks.filter(t => (t.artist || '未知艺术家').trim() === artistFilter);
    if (!arr.length) { box.innerHTML = emptyHtml('这个歌手名下没有歌曲了'); return; }
    // 用原数组索引，保证播放/删除/喜欢指向正确的歌
    box.innerHTML = arr.map(t => songRowHtml(t, tracks.indexOf(t))).join('');
    return;
  }
  box.innerHTML = tracks.map((t, i) => songRowHtml(t, i)).join('');
}

// 歌曲页顶部的「歌手：xxx」筛选条
function renderArtistChip() {
  const chip = $('#artistChip');
  if (!chip) return;
  if (!artistFilter) { chip.style.display = 'none'; chip.innerHTML = ''; return; }
  chip.style.display = 'flex';
  chip.innerHTML = '歌手：<b>' + esc(artistFilter) + '</b><span class="artist-chip-x" id="artistChipClear">×</span>';
  const x = $('#artistChipClear');
  if (x) x.onclick = () => { artistFilter = null; renderList(); };
}

// 歌手选择面板
function openArtistPicker() {
  const counts = {};
  tracks.forEach(t => {
    const a = (t.artist || '未知艺术家').trim();
    counts[a] = (counts[a] || 0) + 1;
  });
  const names = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);

  const mask = document.createElement('div');
  mask.className = 'artist-mask';
  const sheet = document.createElement('div');
  sheet.className = 'artist-sheet';
  sheet.innerHTML =
    '<div class="artist-head"><span>选择歌手</span><span class="artist-close" id="artistClose">关闭</span></div>' +
    '<div class="artist-list">' +
      '<div class="artist-item ' + (artistFilter ? '' : 'active') + '" data-a="">全部<span>' + tracks.length + ' 首</span></div>' +
      names.map(n => '<div class="artist-item ' + (artistFilter === n ? 'active' : '') + '" data-a="' + esc(n) + '">' + esc(n) + '<span>' + counts[n] + ' 首</span></div>').join('') +
    '</div>';
  mask.appendChild(sheet);
  document.body.appendChild(mask);
  mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
  sheet.querySelector('#artistClose').onclick = () => mask.remove();
  sheet.querySelectorAll('.artist-item').forEach(it => {
    it.onclick = () => {
      artistFilter = it.dataset.a || null;
      mask.remove();
      renderList();
      toast(artistFilter ? '只看：' + artistFilter : '显示全部歌曲');
    };
  });
}
function renderHome() {
  renderHero();
  renderPlaylistGrid();
  const list = $('#homeSongList');
  const count = $('#homeCount');
  if (count) count.textContent = tracks.length ? `(${tracks.length})` : '';
  if (!list) return;
  if (!tracks.length) { list.innerHTML = emptyHtml(); return; }
  list.innerHTML = tracks.slice(0, 20).map((t, i) => songRowHtml(t, i)).join('');
}
function renderPlaylistGrid() {
  const box = $('#playlistGrid');
  if (!box) return;
  if (!tracks.length) {
    box.innerHTML = `<div class="pl-card" data-nav="songsView"><div class="pl-cover"><div class="pl-cover-inner">♫</div></div><div class="pl-name">默认歌单</div><div class="pl-count">0 首</div></div>`;
  } else {
    const cover = tracks[0].cover ? `<img src="${tracks[0].cover}">` : '♫';
    box.innerHTML = `
      <div class="pl-card" data-nav="songsView"><div class="pl-cover"><div class="pl-cover-inner">${cover}</div></div><div class="pl-name">默认歌单</div><div class="pl-count">${tracks.length} 首</div></div>
      <div class="pl-card" data-nav="songsView"><div class="pl-cover"><div class="pl-cover-inner">♥</div></div><div class="pl-name">我喜欢</div><div class="pl-count">${likedSet.size} 首</div></div>`;
  }
  box.querySelectorAll('.pl-card').forEach(c => c.addEventListener('click', () => { const n = c.dataset.nav; if (n) switchView(n); }));
}
function renderHero() {
  const trackEl = $('#heroTrack'), dotsEl = $('#heroDots');
  if (!trackEl) return;
  const slides = [];
  if (tracks.length) {
    slides.push({ tag: '热播', title: tracks[0].name, sub: tracks[0].artist, cover: tracks[0].cover });
    if (tracks.length > 1) slides.push({ tag: '推荐', title: tracks[1].name, sub: tracks[1].artist, cover: tracks[1].cover });
    if (tracks.length > 2) slides.push({ tag: '精选', title: tracks[2].name, sub: tracks[2].artist, cover: tracks[2].cover });
  } else {
    slides.push({ tag: '音乐播放器', title: '导入音乐，开始聆听', sub: '支持 MP3 / FLAC / WAV / M4A', cover: null });
  }
  const colors = ['linear-gradient(120deg,#5cc4e0,#2fa9c9)', 'linear-gradient(120deg,#6bd4d0,#3fd0b6)', 'linear-gradient(120deg,#7cc4ff,#5aa8e8)'];
  trackEl.innerHTML = slides.map((s, i) => {
    const cov = s.cover ? `<img src="${s.cover}">` : '♫';
    return `<div class="hero-slide ${i === 0 ? 'active' : ''}" style="background:${colors[i % colors.length]}">
      <div class="hc-cover">${cov}</div>
      <div class="hc-body"><span class="hc-tag">${s.tag}</span><div class="hc-title">${esc(s.title)}</div><div class="hc-sub">${esc(s.sub)}</div></div>
    </div>`;
  }).join('');
  if (dotsEl) dotsEl.innerHTML = slides.map((_, i) => `<div class="hero-dot ${i === 0 ? 'active' : ''}" data-d="${i}"></div>`).join('');
  let idx = 0;
  clearInterval(trackEl._t);
  trackEl._t = setInterval(() => {
    if (slides.length < 2) return;
    idx = (idx + 1) % slides.length;
    trackEl.querySelectorAll('.hero-slide').forEach((s, i) => s.classList.toggle('active', i === idx));
    if (dotsEl) dotsEl.querySelectorAll('.hero-dot').forEach((d, i) => d.classList.toggle('active', i === idx));
  }, 4000);
}
function renderAll() {
  renderList(); renderHome();
}

// 列表点击（事件委托，覆盖所有 song-list）
function bindListClick(sel) {
  const el = $(sel);
  if (!el || el._bound) return;
  el._bound = true;
  el.addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); deleteTrack(+del.dataset.del); return; }
    const like = e.target.closest('[data-like]');
    if (like) { const i = +like.dataset.like; likedSet.has(i) ? likedSet.delete(i) : likedSet.add(i); renderAll(); return; }
    const row = e.target.closest('.song-row');
    if (row) { playIndex(+row.dataset.idx); switchView('playView'); }
  });
}
// ===== 删除歌曲 =====
// 下载的歌：歌单 + App 私有副本 + 手机媒体库（Music/音乐播放器）里的那一份，全部删掉
// 导入的歌：只从 App 移除，你手机里原来的文件不动
function deleteTrack(i) {
  const t = tracks[i];
  if (!t) return;
  const isDl = (t.kind || 'dl') === 'dl';
  const msg = isDl
    ? '删除《' + t.name + '》？\n\n会从歌单移除，并彻底删掉手机里的这个文件（含「Music/音乐播放器」文件夹里的那一份），删了就不能再播放了。'
    : '删除《' + t.name + '》？\n\n只从 App 里移除并删掉 App 内的副本，你自己手机里原来的文件不受影响。';
  if (!confirm(msg)) return;

  const wasPlaying = (i === current);
  const path = t.srcPath;
  const uri = t.mediaUri;
  const fname = path ? path.split('/').pop() : (t.name + '.' + (t.ext || 'flac'));

  tracks.splice(i, 1);
  // 修正喜欢索引（删除位置之后的整体前移）
  const fixed = new Set();
  likedSet.forEach(k => { if (k < i) fixed.add(k); else if (k > i) fixed.add(k - 1); });
  likedSet.clear(); fixed.forEach(v => likedSet.add(v));
  if (wasPlaying) {
    try { audio.pause(); } catch (e) {}
    current = -1;
    if (tracks.length) { playIndex(Math.min(i, tracks.length - 1)); }
    else {
      $('#nowTitle').textContent = '音乐播放器';
      $('#nowArtist').textContent = '等待导入音乐';
      // 删空歌单时把歌词和原生媒体会话一起清干净，避免留下上一首的歌词
      lrcLines = [];
      lastLrcIdx = -2;
      const box = $('#nowLyrics');
      if (box) box.innerHTML = '<div class="lyric-hint">♪ 播放歌曲后显示歌词 ♪</div>';
      syncNativeMedia();
    }
  } else if (current > i) {
    current--;
  }
  persistTracks();
  renderAll();

  // ① 删 App 私有副本
  if (path) {
    const fs = FS();
    if (fs) fs.deleteFile({ path: 'music/' + fname, directory: 'DATA' }).catch(() => {});
  }

  // ② 下载的歌还要删手机媒体库里那一份，否则文件管理器里会一直躺着
  if (!isDl) { toast('已从 App 移除'); return; }
  const MC = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.MediaCleaner;
  if (!MC) { toast('已从歌单移除（文件请手动删除）'); return; }
  MC.deleteAudio({ uri: uri || null, name: fname })
    .then(res => {
      if (res && res.ok) toast('已彻底删除（歌单 + 手机文件）');
      else toast('已从歌单移除；手机里那份文件没找到，可能在文件管理器手动删过');
    })
    .catch(() => toast('已从歌单移除（文件删除失败）'));
}
bindListClick('#songList');
bindListClick('#homeSongList');

// ===== 播放 =====
function playIndex(i, resume) {
  if (i < 0 || i >= tracks.length) return;
  saveProgress();                       // 离开当前歌前先记住它的位置
  current = i;
  const t = tracks[i];
  try { localStorage.setItem('mp_last_playing', t.id); } catch (e) {}
  const pos = resume === false ? 0 : getProgress(t.id);
  audio.src = t.blobUrl;
  // 断点续播：元数据就绪后跳到上次位置（只跳一次）
  const onMeta = () => {
    audio.removeEventListener('loadedmetadata', onMeta);
    if (pos > 0 && isFinite(audio.duration) && pos < audio.duration - 5) {
      audio.currentTime = pos;
      toast('已从 ' + fmt(pos) + ' 继续播放');
    }
  };
  if (pos > 0) audio.addEventListener('loadedmetadata', onMeta);
  audio.play().then(() => {}).catch(e => toast('无法播放：' + t.name));
  updateNow();
  renderList(); renderHome();
  loadLyricOffset(t.name);   // 每首歌各自的偏移，换歌不串
  loadLyricsFor(t);
}
// 把播放状态和歌曲信息交给原生 MediaSession：耳机线控 / 蓝牙键 / 锁屏媒体键都要靠它激活
// ===== 封面取色：提取封面主色给播放页做氛围渐变（Apple Music / 网易云做法）=====
const _coverColorCache = {};
function applyCoverColor(t) {
  const view = $('#playView'); if (!view) return;
  if (!t || !t.cover) { view.style.setProperty('--cover-rgb', '47,169,201'); return; }
  const key = t.id || t.name;
  const apply = (rgb) => {
    view.style.setProperty('--cover-rgb', rgb);
    _coverColorCache[key] = rgb;
  };
  if (_coverColorCache[key]) { apply(_coverColorCache[key]); return; }
  try {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const c = document.createElement('canvas'); c.width = c.height = 24;
        const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0, 24, 24);
        const d = ctx.getImageData(0, 0, 24, 24).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const R = d[i], G = d[i+1], B = d[i+2];
          // 跳过接近纯白/纯黑的像素，避免取色发灰
          const mx = Math.max(R,G,B), mn = Math.min(R,G,B);
          if (mx > 245 || mn < 12) continue;
          r += R; g += G; b += B; n++;
        }
        if (n > 0) {
          r = Math.round(r/n); g = Math.round(g/n); b = Math.round(b/n);
          // 提亮保证文字可读
          r = Math.min(255, Math.round(r*0.55 + 120));
          g = Math.min(255, Math.round(g*0.55 + 120));
          b = Math.min(255, Math.round(b*0.55 + 120));
          apply(r + ',' + g + ',' + b);
        }
      } catch (e) { apply('47,169,201'); }
    };
    img.onerror = () => apply('47,169,201');
    img.src = t.cover;
  } catch (e) { apply('47,169,201'); }
}

// 把播放状态和歌曲信息交给原生 MediaSession：耳机线控 / 蓝牙键 / 锁屏媒体键都要靠它激活
function syncNativeMedia() {
  const t = tracks[current];
  const MB = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.MediaButton;
  if (!MB || !MB.sync) return;
  try {
    MB.sync({
      playing: !!(audio && !audio.paused),
      title: t ? (t.name || '') : '',
      artist: t ? (t.artist || '') : ''
    }).catch(() => {});
  } catch (e) {}
}

function updateNow() {
  const t = tracks[current]; if (!t) return;
  $('#nowTitle').textContent = t.name;
  $('#nowArtist').textContent = [t.artist, t.album].filter(x => x && x !== '未知专辑').join(' · ') || '—';
  $('#nowCover').innerHTML = t.cover ? `<img src="${t.cover}">` : '<span>♫</span>';
  $('#miniTitle').textContent = t.name;
  $('#miniArtist').textContent = t.artist;
  $('#miniCover').innerHTML = t.cover ? `<img src="${t.cover}">` : '<span>♫</span>';
  // 锁屏 / 通知栏的歌曲信息
  if ('mediaSession' in navigator && window.MediaMetadata) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.name || '',
        artist: t.artist || '',
        album: t.album || '',
        artwork: t.cover ? [{ src: t.cover, sizes: '512x512', type: 'image/jpeg' }] : []
      });
    } catch (e) {}
  }
  syncNativeMedia();
  applyCoverColor(t);
}
function togglePlay() {
  if (!tracks.length) { toast('请先导入歌曲'); return; }
  if (current < 0) { playIndex(0); return; }
  audio.paused ? audio.play() : audio.pause();
}
$('#btnPlay').onclick = togglePlay;
$('#btnNext').onclick = () => { if (tracks.length) playIndex((current + 1) % tracks.length); };
$('#btnPrev').onclick = () => {
  if (!tracks.length) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  playIndex((current - 1 + tracks.length) % tracks.length);
};
$('#miniPlayer').addEventListener('click', (e) => {
  if (e.target.closest('button')) return;
  switchView('playView');
});

// ===== 进度 =====
audio.addEventListener('timeupdate', () => {
  const cur = audio.currentTime, dur = audio.duration || 0;
  const val = dur ? (cur / dur * 100) : 0;
  $('#timeCur').textContent = fmt(cur);
  $('#timeDur').textContent = fmt(dur);
  $('#miniTimeCur').textContent = fmt(cur);
  $('#miniTimeDur').textContent = fmt(dur);
  if (!seeking) { $('#seek').value = val; $('#miniSeek').value = val; }
  // 每 5 秒节流保存一次播放位置，App 被划掉/切后台也不丢
  if (cur > 0 && Date.now() - progressSaveAt > 5000) { progressSaveAt = Date.now(); saveProgress(); }
  updateLyric(cur);
});
audio.addEventListener('play', () => {
  $('#btnPlay').textContent = '⏸';
  startLyricLoop();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  syncNativeMedia();
});
audio.addEventListener('pause', () => {
  $('#btnPlay').textContent = '▶';
  stopLyricLoop();
  saveProgress();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  syncNativeMedia();
});
audio.addEventListener('ended', () => { if (tracks.length) playIndex((current + 1) % tracks.length); });
// 拖动进度/跳转后立刻重算歌词，避免"暂停状态下歌词停在上一句"
audio.addEventListener('seeked', () => { lastLrcIdx = -2; updateLyric(audio.currentTime); });
let seeking = false;
function bindSeek(el) {
  if (!el || el._bound) return;
  el._bound = true;
  el.addEventListener('input', () => { seeking = true; });
  el.addEventListener('change', () => {
    if (audio.duration) audio.currentTime = (+el.value / 100) * audio.duration;
    seeking = false;
  });
}
bindSeek($('#seek'));
bindSeek($('#miniSeek'));

// ===== 搜索 =====
$('#searchInput').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  const box = $('#songList');
  if (!tracks.length || !box) return;
  switchView('songsView');
  if (!q) { renderList(); return; }
  const filtered = tracks.map((t, i) => ({ t, i })).filter(x => (x.t.name + x.t.artist + x.t.album).toLowerCase().includes(q));
  box.innerHTML = filtered.length ? filtered.map(({ t, i }) => songRowHtml(t, i)).join('') : `<div class="empty"><div class="empty-title">没有匹配的歌曲</div></div>`;
});

// ===== 歌词（自动识别 + 双语）=====
function isEnglishText(s) {
  if (/[\u4e00-\u9fa5]/.test(s)) return false;
  return (s.match(/[a-zA-Z]/g) || []).length >= 3;
}
function parseLRC(text) {
  if (!text) return [];
  const out = [];
  const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  text.split(/\r?\n/).forEach(line => {
    const times = [];
    let m; re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      times.push(+m[1] * 60 + +m[2] + (m[3] ? parseFloat('0.' + m[3]) : 0));
    }
    const content = line.replace(re, '').trim();
    if (!content) return;
    // 有些歌词源会混进序号、时间轴残留（如 "[00:00.55]3"），没有字母汉字的直接丢掉
    if (!/[\p{L}]/u.test(content)) return;
    // 跳过作词/作曲/制作人等元信息行
    if (/^(作词|作曲|编曲|制作人|演唱|混音|录音|监制|Lyrics|Composed|Producer|Written)/i.test(content)) return;
    const lang = isEnglishText(content) ? 'en' : (/[\u4e00-\u9fa5]/.test(content) ? 'zh' : 'other');
    times.forEach(t => out.push({ t, text: content, lang }));
  });
  return out.sort((a, b) => a.t - b.t);
}

// 从 B站下载的文件名/标题里提取搜索关键词（返回多个候选，逐个尝试提高命中率）。
// 例：《极限竞速：地平线6》开场曲「You」百万级录音棚试听 → ["You", "极限竞速 地平线6 开场曲"]
//     百万级装备听《7 Years》- Lukas Graham [Hi-Res] → ["7 Years Lukas Graham", "7 Years"]
function extractKeywords(t) {
  let name = (t.name || '').replace(/\.[^.]+$/, '');
  let artist = (t.artist || '').trim();
  // B站UP主名/占位，不当作歌手
  if (!artist || ['链接下载', '未知艺术家', '其他平台'].includes(artist) || /^[A-Za-z]{2,6}-[a-z]+$/.test(artist)) {
    artist = '';
  }
  // 去掉常见噪音词（含方括号标注如 [Hi-Res]）
  const noise = /百万级|录音棚|试听|装备听|Hi-?Res|无损|官方|完整版|高清|MV|字幕版|纯享版|现场版|Live|Cover|翻唱/gi;
  const denoised = name.replace(noise, ' ');
  // 只从书名号《》「」【】提取候选歌名
  const bracket = denoised.match(/[《「【]([^》」】]{1,40})[》」】]/g) || [];
  const bracketVals = bracket.map(x => x.replace(/[《「【》」】]/g, '').trim()).filter(Boolean);
  let cleaned = denoised.replace(/[《「【\[][^》」】\]]*[》」】\]]/g, ' ');
  cleaned = cleaned.replace(/[()（）\[\]【】]/g, ' ') // 去掉残留空括号
                   .replace(/[|｜·:—–-]\s*/g, ' ').replace(/\s+/g, ' ').trim();

  const kws = [];
  const add = (s) => { s = (s || '').trim(); if (s && !kws.includes(s)) kws.push(s); };

  // 从完整原始标题挖真实歌名：B站标题「噱头」Камин(Kamin)壁炉 - EMIN,JONY 里引擎名被噱头盖住，
  // 这里直接抓拉丁/西里尔字母串（Kamin / EMIN / JONY / Камин），多条组合提高命中。
  const origin = (t.originTitle || '').trim();
  if (origin && origin !== name) {
    const noiseRe = /百万级|录音棚|试听|装备听|Hi-?Res|无损|官方|完整版|高清|蓝光|MV|字幕版|纯享版|现场版|Live|Cover|翻唱|小曲|爆火|高富帅|神曲|循环|宿命|天花板/gi;
    const raw = origin.replace(noiseRe, ' ');
    // 拉丁字母串（≥2），去掉常见词
    const latin = (raw.match(/\d?[A-Za-z][A-Za-z0-9'.\-]{1,30}/g) || [])
      .filter(w => !/^(Live|Cover|Official|Video|MV|HD|HQ|Full|Album|Single|Remix|feat|ft|The|And)$/i.test(w));
    // 西里尔字母串（俄文歌名，如 Камин）
    const cyr = raw.match(/[\u0400-\u04FF][\u0400-\u04FF\-]{1,30}/g) || [];
    // 中文译名（如 壁炉）——书名号外、2-4字的中文片段
    const zh = (raw.match(/[\u4e00-\u9fa5]{2,4}/g) || [])
      .filter(w => !/小曲|爆火|高富帅|神曲|循环|宿命|百万|播放|视频|分享|音乐|推荐|超清|高清|完整|俄语区|英语|日语|韩语|地区|小语种/g.test(w));
    const foreign = Array.from(new Set([...latin, ...cyr]));
    if (foreign.length) {
      // 歌名 + 歌手 组合优先（实测命中率最高）
      if (foreign.length >= 2) add(foreign[0] + ' ' + foreign[1]);
      add(foreign[0]);
      foreign.slice(1, 4).forEach(w => add(w));
      // 西里尔 + 中文译名（如 Камин 壁炉）+ 拉丁（Kamin）
      if (cyr.length && zh.length) add(cyr[0] + ' ' + zh[0] + ' ' + (latin[0] || ''));
    }
  }

  // 书名号里含英文的候选（歌名）+ 歌手
  const enCandidates = bracketVals.filter(x => /[a-zA-Z]{2,}/.test(x) && !/^\d{3,4}$/.test(x));
  enCandidates.sort((a, b) => a.length - b.length);
  enCandidates.forEach(song => add(artist ? song + ' ' + artist : song));
  // 纯中文书名号候选
  bracketVals.filter(x => /[\u4e00-\u9fa5]/.test(x)).forEach(song => add(artist ? song + ' ' + artist : song));
  // 清理后的完整标题（保留书名号内容的中文部分，如"极限竞速 地平线6 开场曲"）
  if (cleaned) add(artist ? cleaned + ' ' + artist : cleaned);
  // 歌名单独再试一次
  enCandidates.forEach(song => add(song));

  return kws.length ? kws : [name];
}

// 把原文 LRC 和中文翻译 LRC 按时间轴合并成双语行。
// 英文原文行下方紧跟中文翻译行（isTrans=true），中文歌则不重复加翻译。
function mergeBilingual(orig, trans) {
  if (!orig.length) return [];
  // 原文里"非中文"行够多（英文歌 / 日文歌）就配中文译文；纯中文歌不重复翻译
  const nonZh = orig.filter(l => l.lang !== 'zh').length / orig.length;
  if (nonZh < 0.3 || !trans.length) return orig;
  // 翻译行按时间建索引（容差 0.6s）
  const tMap = trans.map(l => ({ t: l.t, text: l.text, used: false }));
  const out = [];
  orig.forEach(l => {
    out.push(l);
    // 只给非中文行配翻译
    if (l.lang !== 'zh') {
      let best = null, bestDiff = 0.6;
      for (const x of tMap) {
        if (x.used) continue;
        const d = Math.abs(x.t - l.t);
        if (d < bestDiff) { bestDiff = d; best = x; }
      }
      if (best && /[\u4e00-\u9fa5]/.test(best.text)) { // 翻译行必须是中文
        best.used = true;
        out.push({ t: l.t, text: best.text, lang: 'zh', isTrans: true });
      }
    }
  });
  return out;
}

// 从封面图识别真实歌名关键词：B站标题常是噱头（真实歌名只印在封面），标题搜不到时靠这个兜底。
// 走原生 ML Kit 离线 OCR，不联网识别，只用 cover 图片 URL 下载一次。
async function coverOcrKeywords(t) {
  if (!t || !t.cover) return [];
  const CoverOcr = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CoverOcr;
  if (!CoverOcr || !CoverOcr.recognizeCover) return [];
  let url = t.cover;
  if (!/^(https?:|data:|file:)/i.test(url)) {
    try { url = fileToPlayableUrl(url); } catch (e) {}
  }
  if (!/^(https?:|data:|file:)/i.test(url)) return [];
  try {
    const r = await CoverOcr.recognizeCover({ url: url });
    if (r && r.ok && Array.isArray(r.words) && r.words.length) {
      const kws = [];
      const add = s => { s = (s || '').trim(); if (s && !kws.includes(s)) kws.push(s); };
      const ws = r.words;
      // 封面常见 "EMIN JONY" / "KAMIN EMIN"：相邻两词组合优先（实测命中率最高）
      for (let i = 0; i < ws.length - 1; i++) add(ws[i] + ' ' + ws[i + 1]);
      ws.forEach(add);
      return kws;
    }
  } catch (e) {}
  return [];
}

async function loadLyricsFor(t, force) {
  lrcLines = [];
  lastLrcIdx = -2;
  const box = $('#nowLyrics');
  box.innerHTML = `<div class="lyric-hint">♪ 正在识别歌词… ♪</div>`;

  // 缓存：按 歌名+歌手 存，避免重复联网（键名带解析版本，规则一改就自动失效）
  // v5：新增封面 OCR 兜底；旧 v4/v3 缓存（含误判的空结果）全部作废重搜
  const cacheKey = 'mp_lrc_v5_' + ((t.name || '') + '|' + (t.artist || '')).slice(0, 120);
  if (!force) {
    try {
      const cached = localStorage.getItem(cacheKey);
      if (cached) {
        const arr = JSON.parse(cached);
        if (Array.isArray(arr)) {
          lrcLines = arr;
          if (!arr.length) {
            const isInst = /纯音乐|原声|ost|instrumental|bgm|开场曲|配乐|forza|soundtrack/i.test((t.name || '').toLowerCase());
            box.innerHTML = `<div class="lyric-hint">${isInst ? '♪ 纯音乐，无歌词 ♪' : '♪ 暂未找到匹配歌词 ♪'}</div>`;
          } else { lastLrcIdx = -2; updateLyric(audio.currentTime); }
          return;
        }
      }
    } catch (e) {}
  } else {
    try { localStorage.removeItem(cacheKey); } catch (e) {}
  }

  // 调原生插件抓取（原生层不受 CORS 限制）
  const Lyric = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Lyric;
  if (!Lyric || !Lyric.fetchLyric) {
    box.innerHTML = `<div class="lyric-hint">♪ 歌词识别需在 APP 内使用 ♪</div>`;
    return;
  }
  const keywords = extractKeywords(t);
  // 第一步：标题关键词（新视频标题带真实歌名时，这里就能命中）
  let found = null;
  try {
    const r = await Lyric.fetchLyric({ keyword: keywords[0], keywords: keywords });
    if (r && r.ok && r.lyric) found = r;
  } catch (e) {}
  // 第二步：标题是噱头搜不到 → 自动读封面真实歌名再搜（全程自动，无需用户手动搜）
  if (!found) {
    const coverKws = await coverOcrKeywords(t);
    if (coverKws.length) {
      try {
        const r2 = await Lyric.fetchLyric({ keyword: coverKws[0], keywords: coverKws });
        if (r2 && r2.ok && r2.lyric) found = r2;
      } catch (e) {}
    }
  }
  if (found) {
    const orig = parseLRC(found.lyric);
    const trans = parseLRC(found.tlyric || '');
    lrcLines = mergeBilingual(orig, trans);
    try { localStorage.setItem(cacheKey, JSON.stringify(lrcLines)); } catch (e) {}
    if (lrcLines.length) {
      lastLrcIdx = -2;
      updateLyric(audio.currentTime);
      return;
    }
  }
  // 没找到：判断是否纯音乐（游戏原声/无歌词版本）
  const nameLower = (t.name || '').toLowerCase();
  const isInstrumental = /纯音乐|原声|ost|instrumental|bgm|开场曲|配乐|forza|soundtrack/i.test(nameLower);
  const hint = isInstrumental ? '♪ 纯音乐，无歌词 ♪' : '♪ 暂未找到匹配歌词 ♪';
  try { localStorage.setItem(cacheKey, JSON.stringify([])); } catch (e) {}
  box.innerHTML = `<div class="lyric-hint">${hint}</div>`;
}
function updateLyric(cur) {
  if (!lrcLines.length) return;
  // 只按原文行（非翻译行）定位当前句，避免翻译行抢占高亮
  const t = cur + lrcOffset;
  let idx = -1;
  for (let i = 0; i < lrcLines.length; i++) {
    if (lrcLines[i].isTrans) continue;
    if (lrcLines[i].t <= t + 0.15) idx = i; else break;
  }
  if (idx !== lastLrcIdx) { lastLrcIdx = idx; renderLyric(idx); }
  // 逐字高亮：每帧根据进度点亮已唱到的字（卡拉OK逐字高亮）
  updateKaraoke(cur);
}

// ===== 歌词跟手：用动画帧刷新，比 timeupdate（约 4 次/秒）平滑得多 =====
function lyricLoop() {
  lyricRaf = null;
  if (audio.paused) return;
  updateLyric(audio.currentTime);
  lyricRaf = requestAnimationFrame(lyricLoop);
}
function startLyricLoop() {
  if (lyricRaf == null) lyricRaf = requestAnimationFrame(lyricLoop);
}
function stopLyricLoop() {
  if (lyricRaf != null) { cancelAnimationFrame(lyricRaf); lyricRaf = null; }
}

// ===== 歌词手动校准（每个视频片头长度不同，自动匹配的歌时间轴会有整体偏移）=====
function lyricOffsetKey(name) {
  return 'mp_lrcoff_' + String(name || '').slice(0, 80);
}
function loadLyricOffset(name) {
  lrcOffset = 0;
  try {
    const v = parseFloat(localStorage.getItem(lyricOffsetKey(name)) || '0');
    if (!isNaN(v)) lrcOffset = Math.max(-600, Math.min(600, v));
  } catch (e) {}
  renderLyricOffset();
}
function saveLyricOffset(name) {
  try {
    if (Math.abs(lrcOffset) < 0.01) localStorage.removeItem(lyricOffsetKey(name));
    else localStorage.setItem(lyricOffsetKey(name), String(lrcOffset));
  } catch (e) {}
}
function renderLyricOffset() {
  const el = $('#ltVal');
  if (!el) return;
  if (Math.abs(lrcOffset) < 0.01) { el.textContent = '已同步'; el.classList.remove('on'); return; }
  el.textContent = (lrcOffset > 0 ? '提前 ' : '延后 ') + Math.abs(lrcOffset).toFixed(1) + 's';
  el.classList.add('on');
}
// 手动「歌词提前/延后」按钮已移除，改为自动对准：点正在唱的歌词行即自动对齐（见 alignLyricTo）

// 播放页「中英」一键切换：与设置页歌词样式的 trans 开关双向同步
function syncBilingualBtn() {
  const b = $('#ltBilingual');
  if (b) b.classList.toggle('on', !!lyricStyle.trans);
}
const _ltBilingual = $('#ltBilingual');
if (_ltBilingual) _ltBilingual.onclick = () => {
  lyricStyle.trans = !lyricStyle.trans;
  saveLyricStyle();
  syncBilingualBtn();
  rerenderLyricNow();
  toast(lyricStyle.trans ? '已显示外语+中文双语歌词' : '已隐藏翻译行（仅原文）');
};

// ===== 手动搜歌词：从视频提取的歌名往往是UP主标题，自动匹配不到时手动输入真实歌名 =====
function openLyricSearch() {
  const t = tracks[current];
  const guess = t ? String(t.name || '').replace(/\.[^.]+$/, '') : '';
  const mask = document.createElement('div');
  mask.className = 'lrc-search-mask';
  mask.innerHTML =
    '<div class="lrc-search-card">' +
      '<h3>手动搜索歌词</h3>' +
      '<div class="lsc-tip">从视频提取的歌名常是UP主标题，自动匹配不到。<br>输入真实歌名（可带歌手），如 <b>EMIN Kamin</b>，即可显示外语原文 + 中文翻译双行字幕。</div>' +
      '<input type="text" id="lscInput" placeholder="例如：EMIN Kamin / 歌手 歌名" value="' + esc(guess) + '">' +
      '<div class="lsc-btns"><button class="lsc-cancel">取消</button><button class="lsc-go">搜索歌词</button></div>' +
    '</div>';
  document.body.appendChild(mask);
  const input = mask.querySelector('#lscInput');
  setTimeout(() => { input.focus(); input.select(); }, 50);
  const close = () => { try { document.body.removeChild(mask); } catch (e) {} };
  mask.querySelector('.lsc-cancel').onclick = close;
  mask.onclick = (e) => { if (e.target === mask) close(); };
  const go = async () => {
    const kw = (input.value || '').trim();
    if (!kw) { toast('请输入歌名'); return; }
    close();
    toast('正在搜索「' + kw + '」的歌词…');
    const Lyric = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Lyric;
    if (!Lyric || !Lyric.fetchLyric) { toast('歌词搜索需在 APP 内使用'); return; }
    try {
      const r = await Lyric.fetchLyric({ keyword: kw, keywords: [kw] });
      if (!(r && r.ok && r.lyric)) { toast('没找到「' + kw + '」的歌词，换个歌名试试'); return; }
      const orig = parseLRC(r.lyric);
      const trans = parseLRC(r.tlyric || '');
      const merged = mergeBilingual(orig, trans);
      if (!merged.length) { toast('歌词解析失败'); return; }
      lrcLines = merged;
      lastLrcIdx = -2;
      // 缓存到当前歌曲，下次直接命中（键名必须与 loadLyricsFor 一致，否则下次播放又丢）
      if (t) {
        const key = 'mp_lrc_v5_' + ((t.name || '') + '|' + (t.artist || '')).slice(0, 120);
        try { localStorage.setItem(key, JSON.stringify(merged)); } catch (e) {}
      }
      updateLyric(audio.currentTime);
      toast('已找到歌词：' + (r.name || kw) + (merged.some(l => l.isTrans) ? '（含中文翻译）' : '（无中文翻译）'));
    } catch (e) {
      toast('搜索失败：' + (e && e.message || '网络错误'));
    }
  };
  mask.querySelector('.lsc-go').onclick = go;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}
const _ltSearch = $('#ltSearch');
if (_ltSearch) _ltSearch.onclick = openLyricSearch;

// 点歌词行 = 把这一句对齐到当前播放位置（处理视频片头/前奏长度不同，比 ±0.5s 快得多）
function alignLyricTo(i) {
  const line = lrcLines[i];
  if (!line) return;
  // 点到翻译行就对齐它的原文行
  let k = i;
  while (k > 0 && lrcLines[k].isTrans) k--;
  const t = tracks[current];
  const off = Math.round((lrcLines[k].t - audio.currentTime) * 10) / 10;
  lrcOffset = Math.max(-600, Math.min(600, off));
  renderLyricOffset();
  saveLyricOffset(t ? t.name : '');
  lastLrcIdx = -2;
  updateLyric(audio.currentTime);
  toast('歌词已自动对准（点的是正在唱的那句）');
}
const _lyBox = $('#nowLyrics');
if (_lyBox) {
  _lyBox.addEventListener('click', (e) => {
    const node = e.target.closest('.lyric-line');
    if (!node || node.dataset.i == null) return;
    const i = parseInt(node.dataset.i, 10);
    if (!isNaN(i)) alignLyricTo(i);
  });
}

// ===== 歌词样式（颜色 / 大小 / 逐字高亮 / 双语开关）=====
const LYRIC_STYLE_KEY = 'mp_lyric_style';
const LYRIC_PRESETS = [
  { name: '经典蓝', color: '#2fa9c9' },
  { name: '清新绿', color: '#37c978' },
  { name: '樱花粉', color: '#ff6b9d' },
  { name: '活力橙', color: '#ff8a3d' },
  { name: '梦幻紫', color: '#9b6dff' },
  { name: '青柠色', color: '#00bfa5' },
  { name: '经典红', color: '#e8453c' },
  { name: '墨蓝色', color: '#3d5afe' }
];
let lyricStyle = { color: '#2fa9c9', scale: 1, karaoke: true, trans: true };
function loadLyricStyle() {
  try {
    const s = JSON.parse(localStorage.getItem(LYRIC_STYLE_KEY) || '{}');
    if (s.color && /^#[0-9a-f]{6}$/i.test(s.color)) lyricStyle.color = s.color;
    if (s.scale && !isNaN(+s.scale)) lyricStyle.scale = Math.max(0.8, Math.min(1.6, +s.scale));
    if (typeof s.karaoke === 'boolean') lyricStyle.karaoke = s.karaoke;
    if (typeof s.trans === 'boolean') lyricStyle.trans = s.trans;
  } catch (e) {}
  syncBilingualBtn();
}
function saveLyricStyle() {
  try { localStorage.setItem(LYRIC_STYLE_KEY, JSON.stringify(lyricStyle)); } catch (e) {}
}
function lightenHex(hex, amt) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#5cc4e0';
  const n = parseInt(m[1], 16);
  const mix = c => Math.round(c + (255 - c) * amt);
  return '#' + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map(c => c.toString(16).padStart(2, '0')).join('');
}
// 把样式写入 CSS 变量：播放页歌词 + 设置面板预览都生效
function applyLyricStyle() {
  const root = document.documentElement;
  root.style.setProperty('--lyric-color', lyricStyle.color);
  root.style.setProperty('--lyric-color2', lightenHex(lyricStyle.color, 0.28));
  root.style.setProperty('--lyric-scale', String(lyricStyle.scale));
}
function scaleLabel(s) {
  if (s <= 0.9) return '小';
  if (s <= 1.1) return '标准';
  if (s <= 1.35) return '大';
  return '超大';
}
// 重新渲染当前歌词（切换样式后立刻生效）
function rerenderLyricNow() {
  lastLrcIdx = -2;
  if (lrcLines.length) updateLyric(audio.currentTime);
}

// 逐字高亮：每帧根据播放进度给当前句已唱到的字上色
function updateKaraoke(cur) {
  if (!lyricStyle.karaoke) return;
  const box = $('#nowLyrics');
  if (!box) return;
  const t = cur + lrcOffset;
  box.querySelectorAll('.lyric-line.active').forEach(line => {
    const t0 = parseFloat(line.dataset.t || '0');
    const t1 = parseFloat(line.dataset.t1 || String(t0 + 3));
    const span = Math.max(0.3, t1 - t0);
    let p = (t - t0) / span;
    p = Math.max(0, Math.min(1, p));
    const chars = line.querySelectorAll('.lchar');
    if (!chars.length) return;
    const sung = Math.round(p * chars.length);
    for (let i = 0; i < chars.length; i++) {
      if (i < sung) chars[i].classList.add('sung');
      else chars[i].classList.remove('sung');
    }
  });
}

function renderLyric(idx) {
  const box = $('#nowLyrics');
  if (!lrcLines.length) return;
  // 只渲染 5 句原文（上 2 / 当前 / 下 2），每句后面紧跟它的译文行，整体垂直居中，底部不会被切一半
  const origIdx = [];
  for (let i = 0; i < lrcLines.length; i++) if (!lrcLines[i].isTrans) origIdx.push(i);
  let pos = 0;
  if (idx >= 0) { for (let k = 0; k < origIdx.length; k++) if (origIdx[k] <= idx) pos = k; }
  const from = Math.max(0, pos - 2), to = Math.min(origIdx.length, pos + 3);
  const wrapChars = s => lyricStyle.karaoke && s ? Array.from(s).map(c => `<span class="lchar">${esc(c)}</span>`).join('') : esc(s);
  let html = '';
  for (let k = from; k < to; k++) {
    const i = origIdx[k], l = lrcLines[i];
    const act = (i === idx) ? 'active' : '';
    // 下一句原文时间，用于逐字高亮计算本句进度
    let t1 = l.t + 3;
    if (i === idx && k + 1 < origIdx.length) {
      const ni = origIdx[k + 1];
      if (ni != null && lrcLines[ni]) t1 = lrcLines[ni].t;
    }
    const txt = (i === idx) ? wrapChars(l.text) : esc(l.text);
    html += `<div class="lyric-line ${act}" data-i="${i}" data-t="${l.t}" data-t1="${t1}">${txt}</div>`;
    if (lyricStyle.trans) {
      let j = i + 1;
      while (j < lrcLines.length && lrcLines[j].isTrans) {
        const ttxt = (i === idx) ? wrapChars(lrcLines[j].text) : esc(lrcLines[j].text);
        html += `<div class="lyric-line trans ${act}" data-i="${i}" data-t="${l.t}" data-t1="${t1}">${ttxt}</div>`;
        j++;
      }
    }
  }
  box.innerHTML = html;
}

// 歌词样式设置面板
function openLyricStylePanel() {
  const mask = document.createElement('div');
  mask.className = 'lyric-style-mask';
  const card = document.createElement('div');
  card.className = 'lyric-style-card';
  const DEMO = '星光洒满这城市';
  const dots = LYRIC_PRESETS.map(p =>
    `<div class="lyric-color-dot ${p.color.toLowerCase() === lyricStyle.color.toLowerCase() ? 'sel' : ''}" data-color="${p.color}" style="background:${p.color}" title="${p.name}"></div>`
  ).join('');
  card.innerHTML = `
    <div class="lyric-style-title">歌词样式</div>
    <div class="lyric-style-desc">实时预览 · 自动保存 · 所见即所得</div>
    <div class="lyric-style-sec">① 歌词颜色</div>
    <div class="lyric-style-colors">
      ${dots}
      <div class="lyric-color-dot custom ${/^#[0-9a-f]{6}$/i.test(lyricStyle.color) && !LYRIC_PRESETS.some(p => p.color.toLowerCase() === lyricStyle.color.toLowerCase()) ? 'sel' : ''}" title="自定义颜色">+<input type="color" value="${lyricStyle.color}"></div>
    </div>
    <div class="lyric-style-sec">② 歌词大小</div>
    <input type="range" class="lyric-style-range" min="80" max="160" step="5" value="${Math.round(lyricStyle.scale * 100)}">
    <div class="lyric-style-scale-label"><span class="lyric-scale-val">${scaleLabel(lyricStyle.scale)} · ${Math.round(lyricStyle.scale * 100)}%</span></div>
    <div class="lyric-style-sec">③ 播放效果</div>
    <div class="lyric-style-row">
      <div class="lsr-label"><span>逐字高亮</span><span class="lsr-sub">逐字点亮，跟唱更准</span></div>
      <div class="ls-switch ${lyricStyle.karaoke ? 'on' : ''}" data-k="karaoke"></div>
    </div>
    <div class="lyric-style-row">
      <div class="lsr-label"><span>双语歌词</span><span class="lsr-sub">显示翻译行</span></div>
      <div class="ls-switch ${lyricStyle.trans ? 'on' : ''}" data-k="trans"></div>
    </div>
    <div class="lyric-style-preview">
      <div class="lyric-line trans" style="display:${lyricStyle.trans ? '' : 'none'}">Like a movie scene</div>
      <div class="lyric-line active" data-demo="1"></div>
      <div class="lyric-line">下一句歌词即将唱到</div>
    </div>
    <div class="lyric-style-actions">
      <button class="lyric-style-reset">恢复默认</button>
      <button class="lyric-style-done">完成</button>
    </div>
  `;
  mask.appendChild(card);
  document.body.appendChild(mask);
  // 预览逐字高亮动画
  const demoEl = card.querySelector('[data-demo]');
  let demoTimer = null, demoP = 0;
  function refreshDemo() {
    if (!demoEl) return;
    if (lyricStyle.karaoke) demoEl.innerHTML = Array.from(DEMO).map(c => `<span class="lchar">${c}</span>`).join('');
    else demoEl.textContent = DEMO;
  }
  function startDemo() {
    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
    if (!lyricStyle.karaoke) return;
    demoP = 0;
    demoTimer = setInterval(() => {
      if (!document.body.contains(mask)) { clearInterval(demoTimer); demoTimer = null; return; }
      demoP = (demoP + 0.018) % 1.15;
      const sung = Math.round(Math.min(1, demoP) * DEMO.length);
      demoEl.querySelectorAll('.lchar').forEach((c, i) => c.classList.toggle('sung', i < sung));
    }, 55);
  }
  refreshDemo(); startDemo();
  // 颜色色卡
  card.querySelectorAll('.lyric-color-dot').forEach(dot => {
    dot.onclick = () => {
      card.querySelectorAll('.lyric-color-dot').forEach(x => x.classList.remove('sel'));
      dot.classList.add('sel');
      if (dot.dataset.color) lyricStyle.color = dot.dataset.color;
      applyLyricStyle(); saveLyricStyle(); rerenderLyricNow();
    };
  });
  const colorInput = card.querySelector('.lyric-color-dot.custom input');
  if (colorInput) colorInput.oninput = () => {
    lyricStyle.color = colorInput.value;
    card.querySelectorAll('.lyric-color-dot').forEach(x => x.classList.remove('sel'));
    card.querySelector('.lyric-color-dot.custom').classList.add('sel');
    applyLyricStyle(); saveLyricStyle(); rerenderLyricNow();
  };
  // 字号滑块
  const range = card.querySelector('.lyric-style-range');
  if (range) range.oninput = () => {
    lyricStyle.scale = Math.max(0.8, Math.min(1.6, +range.value / 100));
    const lab = card.querySelector('.lyric-scale-val');
    if (lab) lab.textContent = scaleLabel(lyricStyle.scale) + ' · ' + range.value + '%';
    applyLyricStyle(); saveLyricStyle(); rerenderLyricNow();
  };
  // 开关
  card.querySelectorAll('.ls-switch').forEach(sw => {
    sw.onclick = () => {
      const k = sw.dataset.k;
      lyricStyle[k] = !lyricStyle[k];
      sw.classList.toggle('on', lyricStyle[k]);
      if (k === 'trans') {
        const tLine = card.querySelector('.lyric-style-preview .lyric-line.trans');
        if (tLine) tLine.style.display = lyricStyle.trans ? '' : 'none';
      }
      if (k === 'karaoke') { refreshDemo(); startDemo(); }
      if (k === 'trans') syncBilingualBtn();
      saveLyricStyle(); rerenderLyricNow();
    };
  });
  // 恢复默认
  const reset = card.querySelector('.lyric-style-reset');
  if (reset) reset.onclick = () => {
    lyricStyle = { color: '#2fa9c9', scale: 1, karaoke: true, trans: true };
    applyLyricStyle(); saveLyricStyle(); rerenderLyricNow();
    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
    document.body.removeChild(mask);
    openLyricStylePanel();
  };
  const done = card.querySelector('.lyric-style-done');
  if (done) done.onclick = () => {
    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
    document.body.removeChild(mask);
  };
  mask.onclick = (e) => { if (e.target === mask) { if (demoTimer) { clearInterval(demoTimer); demoTimer = null; } document.body.removeChild(mask); } };
}
// 启动时载入并应用已保存的歌词样式
loadLyricStyle();
applyLyricStyle();

// ===== 链接下载（B站 + 抖音/快手/小红书/微博等通用平台）=====
// 检测是否在 Capacitor（APP）环境，网页版则提示
function isAppEnv() {
  return typeof window.Capacitor !== 'undefined' && window.Capacitor.isNativePlatform &&
    window.Capacitor.isNativePlatform();
}
function nativeBiliDownload() {
  if (typeof window.Capacitor === 'undefined' || !window.Capacitor.Plugins || !window.Capacitor.Plugins.BiliDownload) {
    return null;
  }
  return window.Capacitor.Plugins.BiliDownload;
}

let dlMode = 'audio';
let dlFormat = 'flac';
// MP3 码率：默认 128k（标准），记住用户上次选择
const BITRATE_HINTS = {
  '64k': '省空间 64k · 一首约 2 MB，音质偏闷，适合只想听个响 / 省流量',
  '128k': '标准 128k · 一首约 4 MB，兼顾音质与体积（推荐）',
  '192k': '高品质 192k · 一首约 6 MB，音质更通透',
  '320k': '极高 320k · 一首约 10 MB，接近 CD 音质，体积最大'
};
let dlBitrate = '128k';
try { dlBitrate = localStorage.getItem('mp_dl_bitrate') || '128k'; } catch (e) {}
$('#btnDownloadUrl').onclick = () => {
  if (!isAppEnv()) {
    toast('链接下载需在 APP 内使用（网页版不支持本地下载）');
    return;
  }
  $('#urlPanel').classList.add('show');
  $('#urlMask').classList.add('show');
};
$('#urlPanelClose').onclick = () => { $('#urlPanel').classList.remove('show'); $('#urlMask').classList.remove('show'); };
$('#urlMask').onclick = () => { $('#urlPanel').classList.remove('show'); $('#urlMask').classList.remove('show'); };
// 刷新码率选择区显隐：仅在「提取音频 + MP3」时显示
function refreshBitrateBox() {
  const brBox = $('#urlBitrates');
  if (brBox) brBox.style.display = (dlMode === 'audio' && dlFormat === 'mp3') ? 'flex' : 'none';
}
document.querySelectorAll('.url-mode').forEach(m => m.addEventListener('click', () => {
  document.querySelectorAll('.url-mode').forEach(x => x.classList.remove('active'));
  m.classList.add('active');
  dlMode = m.dataset.mode;
  // 音频格式选择只在「提取音频」模式下显示
  const fmtBox = $('#urlFormats');
  if (fmtBox) fmtBox.style.display = (dlMode === 'audio') ? 'flex' : 'none';
  refreshBitrateBox();
}));
document.querySelectorAll('.url-format').forEach(f => f.addEventListener('click', () => {
  document.querySelectorAll('.url-format').forEach(x => x.classList.remove('active'));
  f.classList.add('active');
  dlFormat = f.dataset.format;
  refreshBitrateBox();
}));
// 码率档位点击 + 恢复上次选择
(function initBitrate() {
  const btns = document.querySelectorAll('.url-bitrate');
  btns.forEach(b => {
    if (b.dataset.bitrate === dlBitrate) b.classList.add('active');
    else b.classList.remove('active');
    b.addEventListener('click', () => {
      btns.forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      dlBitrate = b.dataset.bitrate;
      try { localStorage.setItem('mp_dl_bitrate', dlBitrate); } catch (e) {}
      const hint = $('#bitrateHint');
      if (hint) hint.textContent = BITRATE_HINTS[dlBitrate] || '';
    });
  });
  const hint = $('#bitrateHint');
  if (hint) hint.textContent = BITRATE_HINTS[dlBitrate] || '';
})();

$('#btnStartDownload').onclick = async () => {
  const url = $('#urlInput').value.trim();
  if (!url) { toast('请先粘贴链接'); return; }
  const plugin = nativeBiliDownload();
  if (!plugin) { toast('仅 APP 内可用'); return; }
  const status = $('#urlStatus');
  status.innerHTML = '<div class="url-loading">正在解析并下载…</div>';
  status.classList.add('busy');
  $('#btnStartDownload').disabled = true;
  // 监听原生阶段回调：解析 → 下载音频流 → 转码 → 保存，界面同步显示
  let stageHandle = null;
  if (plugin.addListener) {
    plugin.addListener('stage', (d) => {
      if (!status.classList.contains('busy')) return;
      const s = (d && d.stage) ? d.stage : '';
      if (s) status.innerHTML = `<div class="url-loading">${esc(s)}…</div>` +
        '<div class="url-path" style="margin-top:6px">如果长时间停在这里，点下方「取消」重试</div>' +
        '<button id="urlCancel" class="url-cancel">取消</button>';
    });
  }
  document.body.addEventListener('click', function _cancelHandler(e) {
    if (e.target && e.target.id === 'urlCancel') {
      if (plugin.cancel) plugin.cancel();
      toast('已取消');
    }
  });
  try {
    const r = await plugin.download({ url, mode: dlMode, audioFormat: dlFormat, bitrate: dlBitrate });
    status.classList.remove('busy');
    $('#btnStartDownload').disabled = false;
    if (r.ok) {
      let fmtNote = '';
      if (r.type === 'audio') {
        const ext = (r.ext || '').toLowerCase();
        const bitrateNote = (ext === 'mp3' && r.bitrate) ? ' · ' + r.bitrate : '';
        fmtNote = `<div class="url-path">格式：${(r.ext || '').toUpperCase()}${bitrateNote}${r.usedEncoder ? '（编码器 ' + r.usedEncoder + '）' : ''}</div>`;
        // 选了 MP3 却拿到别的格式：明确说清原因，别让用户以为白选了一场
        if (dlFormat === 'mp3' && ext !== 'mp3') {
          fmtNote += `<div class="url-path" style="color:#ff8a3d">⚠ 已选 MP3，但这台设备的转码器不支持 MP3 编码，已自动改存 ${(r.ext || '').toUpperCase()}（音质无损，多数播放器/手表都能放）。</div>`;
        }
        // 如果落回 m4a，显示明确诊断，方便定位转码为何失败
        if (ext === 'm4a') {
          fmtNote += `<div class="url-path" style="color:#ff8a3d">⚠ 未转成 FLAC/MP3。ffmpeg 状态：${r.ffmpegAvailable ? '可用' : '不可用'}${r.ffmpegError ? ' · ' + esc(String(r.ffmpegError).slice(0, 120)) : ''}</div>`;
        }
      }
      status.innerHTML = `<div class="url-ok">✅ ${r.type === 'audio' ? '音频' : '视频'}已下载：${esc(r.title || '')}</div>
        ${fmtNote}
        <div class="url-path">已保存到相册 / 文件管理器（可分享到其他设备）</div>`;
      toast('下载完成，已保存到相册（' + (r.ext || '').toUpperCase() + '）');
      // 清空输入框，省得下次还要手动删掉上一首的链接
      try { $('#urlInput').value = ''; } catch (e) {}
      // 音频模式下，加入歌单（持久化：存 srcPath，重开 App 不丢）
      if (r.type === 'audio' && r.privatePath) {
        let src = fileToPlayableUrl(r.privatePath);
        const track = {
          id: 'dl_' + Date.now(),
          name: r.title || '下载音频',
          originTitle: r.originTitle || r.title || '', // 完整原始标题，歌词匹配兜底用
          artist: r.owner || '链接下载',
          album: '链接下载',
          cover: r.pic || null,
          duration: 0,
          blobUrl: src,
          srcPath: r.privatePath,
          mediaUri: r.mediaUri || null,
          kind: 'dl',
          size: 0, ext: r.ext || 'flac'
        };
        tracks.push(track);
        persistTracks();
        renderAll();
      }
    } else {
      status.innerHTML = explainDownloadError(r.error);
    }
  } catch (e) {
    status.classList.remove('busy');
    $('#btnStartDownload').disabled = false;
    status.innerHTML = explainDownloadError(e && e.message ? e.message : '下载出错');
  }
};

// 把原生返回的原始错误翻译成「原因 + 怎么办」，不让用户对着英文报错猜（借鉴 Cobalt 的诚实标注）
function explainDownloadError(raw) {
  const msg = String(raw || '下载失败');
  let reason = msg, advice = '';
  const m = msg.toLowerCase();
  if (/timeout|timed out|read timed|socket/.test(m)) {
    reason = '连接超时'; advice = '源站暂时不通或网络不稳，稍后重试即可；反复失败可换一个视频再试。';
  } else if (/412|403|forbidden|反爬|access denied/.test(m)) {
    reason = '网站拒绝了访问'; advice = '该网站限制了当前网络，稍后再试；B站建议复制 BV 号确认链接正确。';
  } else if (/login|cookie|会员|登录|需要 vip/.test(m)) {
    reason = '内容需要登录或会员'; advice = '这个视频可能需要登录/大会员才能下载，换一个公开视频试试。';
  } else if (/not found|404|deadlink|失效|不存在/.test(m)) {
    reason = '链接无效或视频已删除'; advice = '请复制完整的分享链接（包含 BV 号或完整地址）再试。';
  } else if (/unsupported|不支持|no extractor|unable to extract/.test(m)) {
    reason = '暂不支持这个网站'; advice = '目前支持 B站、抖音、快手、小红书、微博等主流平台，其他平台后续再加。';
  } else if (/ffmpeg|encoder|转码/.test(m)) {
    reason = '转码失败'; advice = '音频已下载但转码出错，可改用 FLAC 格式再试。';
  } else if (/cancel|取消/.test(m)) {
    reason = '已取消下载'; advice = '';
  }
  let out = `<div class="url-err">❌ 下载失败：${esc(reason)}</div>`;
  if (advice) out += `<div class="url-path" style="color:#8794a3;margin-top:6px">建议：${esc(advice)}</div>`;
  if (msg !== reason && msg.length < 120) out += `<div class="url-path" style="color:#b0bcc6;margin-top:4px">原始信息：${esc(msg)}</div>`;
  return out;
}

// ===== 交给原生媒体键 / 系统媒体面板调用 =====
window.__mpNext = () => { if (tracks.length) playIndex((current + 1) % tracks.length); };
window.__mpPrev = () => {
  if (!tracks.length) return;
  // 播了 3 秒以上按上一首 = 回到本曲开头，符合常见播放器习惯
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  playIndex((current - 1 + tracks.length) % tracks.length);
};
window.__mpPlay = () => { if (current < 0) playIndex(0); else audio.play().catch(() => {}); };
window.__mpPause = () => { try { audio.pause(); } catch (e) {} };
window.__mpToggle = () => togglePlay();

// 系统媒体会话：锁屏 / 通知栏 / 蓝牙设备上的控制
if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => window.__mpPlay());
    navigator.mediaSession.setActionHandler('pause', () => window.__mpPause());
    navigator.mediaSession.setActionHandler('nexttrack', () => window.__mpNext());
    navigator.mediaSession.setActionHandler('previoustrack', () => window.__mpPrev());
    navigator.mediaSession.setActionHandler('seekbackward', () => { audio.currentTime = Math.max(0, audio.currentTime - 10); });
    navigator.mediaSession.setActionHandler('seekforward', () => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10); });
  } catch (e) {}
}

// 切后台/关闭页面时保存进度（Capacitor 的 appStateChange 更早，双保险）
document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });
window.addEventListener('pagehide', saveProgress);
try {
  if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App && window.Capacitor.Plugins.App.addListener) {
    window.Capacitor.Plugins.App.addListener('appStateChange', (s) => { if (!s.isActive) saveProgress(); });
  }
} catch (e) {}

// 初始化：先恢复持久化的歌单，再渲染
restoreTracks();
renderAll();
// 记住上次播放的歌：重启后自动定位到那首（不自动播放，避免后台突然出声）
try {
  const lastId = localStorage.getItem('mp_last_playing');
  if (lastId) {
    const idx = tracks.findIndex(t => t.id === lastId);
    if (idx >= 0) {
      current = idx;
      const t = tracks[idx];
      audio.src = t.blobUrl;   // 预载但不 play
      updateNow(); renderList(); renderHome();
      loadLyricOffset(t.name);
    }
  }
} catch (e) {}

// ===== 用户建议（App 内打开公开建议墙，所有人提交、所有人可见）=====
function openSuggestion() {
  const AU = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AppUpdate;
  if (AU && AU.openSuggest) {
    AU.openSuggest().catch(() => toast('打开失败，请稍后重试'));
  } else {
    // 网页端/老版本：直接新窗口打开
    window.open('https://w-rtx1gfnk.24hw.cn/URtqMKLnUrZa#feedback', '_blank');
  }
}

// ===== 检查更新按钮（手动触发，走 index.html 引导脚本的更新机制）=====
function checkUpdateManually() {
  toast('正在检查更新…');
  if (typeof window.__checkUpdate === 'function') {
    window.__checkUpdate();
  } else {
    toast('更新功能不可用（非 APP 环境）');
  }
}
const _btnCheckUpdate = $('#btnCheckUpdate');
if (_btnCheckUpdate) _btnCheckUpdate.onclick = checkUpdateManually;

// ===== 设置页 =====
(function initSettings() {
  const ver = window.__APP_VER || '—';
  ['#setVer', '#setVer2'].forEach(sel => { const el = $(sel); if (el) el.textContent = ver; });

  const styleEntry = $('#setLrcStyle');
  if (styleEntry) styleEntry.onclick = openLyricStylePanel;

  const clear = $('#setLrcClear');
  if (clear) clear.onclick = () => {
    let n = 0;
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf('mp_lrc_') === 0) keys.push(k);
      }
      keys.forEach(k => { localStorage.removeItem(k); n++; });
      // 同时清掉每首歌的歌词偏移，回到"原时间轴"
      const offs = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf('mp_lrcoff_') === 0) offs.push(k);
      }
      offs.forEach(k => localStorage.removeItem(k));
    } catch (e) {}
    lrcOffset = 0; lastLrcIdx = -2; renderLyricOffset();
    const t = tracks[current];
    if (t) loadLyricsFor(t, true);
    toast(n ? '已清除 ' + n + ' 首歌词缓存，正在重新识别' : '没有歌词缓存，已重新识别');
  };

  const upd = $('#setUpdate');
  if (upd) upd.onclick = checkUpdateManually;

  const sug = $('#setSuggest');
  if (sug) sug.onclick = openSuggestion;
})();
