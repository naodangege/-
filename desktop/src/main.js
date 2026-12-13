const { app, BrowserWindow, ipcMain, dialog, globalShortcut, screen } = require('electron');

// 兼容游戏/低显卡占用场景：强制软件渲染，避免 GPU 进程崩溃
// 这些参数写进主程序，安装版/免安装版无需外部启动脚本即可生效
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-dev-shm-usage');

const path = require('path');
const fs = require('fs');

// 固定数据目录：确保开发版与安装版共用同一份歌单/设置，打包后歌单不丢失
app.setPath('userData', path.join(app.getPath('appData'), 'my-music-player'));

let mm = null;
try { mm = require('music-metadata'); } catch (e) { console.error('music-metadata 加载失败', e); }

const AUDIO_EXT = ['.mp3', '.flac', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wma'];

function dataPath(name) { return path.join(app.getPath('userData'), name); }

// 安全地向窗口发消息：窗口可能为 null 或已销毁（关闭/多实例切换时会遇到）
function sendTo(win, channel, ...args) {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args);
    }
  } catch (e) {}
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJSON(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data)); } catch (e) {}
}

function createMainWindow() {
  const b = readJSON(dataPath('win-bounds.json'), null);
  const display = screen.getPrimaryDisplay().workArea;
  const inScreen = b && b.x >= display.x - 50 && b.y >= display.y - 50 &&
                   b.x < display.x + display.width && b.y < display.y + display.height;
  const win = new BrowserWindow({
    width: inScreen ? b.width : 1240, height: inScreen ? b.height : 800,
    x: inScreen ? b.x : undefined, y: inScreen ? b.y : undefined,
    minWidth: 940, minHeight: 620,
    frame: false, backgroundColor: '#f5f7fa', show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false
    }
  });
  win.loadFile('index.html');
  win.show(); // 直接显示，不依赖 ready-to-show（软件渲染下该事件可能不触发）
  win.focus();
  // 记住窗口位置和大小
  const saveBounds = () => { if (!win.isDestroyed() && !win.isMinimized()) writeJSON(dataPath('win-bounds.json'), win.getBounds()); };
  win.on('close', saveBounds);
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  return win;
}

function createLyricWindow(main) {
  if (lyricWindow && !lyricWindow.isDestroyed()) return lyricWindow;
  const pos = readJSON(dataPath('lyric-pos.json'), null);
  const display = screen.getPrimaryDisplay().workArea;
  const width = 760, height = 220;
  const x = pos ? pos.x : Math.round(display.x + (display.width - width) / 2);
  const y = pos ? pos.y : Math.round(display.y + display.height - height - 90);

  lyricWindow = new BrowserWindow({
    width, height, x, y,
    transparent: true, frame: false, resizable: true,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false
    }
  });
  lyricWindow.loadFile('lyric.html');
  lyricWindow.setIgnoreMouseEvents(false);
  // 窗口首次加载完成后，回放最新歌词状态，避免"先播放后开歌词"时显示空白
  lyricWindow.webContents.once('did-finish-load', () => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    if (lyricCache.lrc !== undefined) sendTo(lyricWindow, 'lyric-load', lyricCache.lrc);
    if (lyricCache.progress !== undefined) sendTo(lyricWindow, 'lyric-progress', lyricCache.progress);
    if (lyricCache.state !== undefined) sendTo(lyricWindow, 'lyric-state', lyricCache.state);
  });
  lyricWindow.on('closed', () => { lyricWindow = null; });
  lyricWindow.on('move', () => {
    if (!lyricWindow) return;
    const b = lyricWindow.getBounds();
    writeJSON(dataPath('lyric-pos.json'), { x: b.x, y: b.y });
  });
  return lyricWindow;
}

let mainWindow = null;
let lyricWindow = null;
const lyricCache = {}; // 缓存最新歌词数据，供新建歌词窗口回放

// 单实例锁：重复双击只激活已有窗口，不开第二个
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  mainWindow = createMainWindow();

  // 媒体键（用 isDestroyed 保护，避免窗口关闭后按键触发 "Object has been destroyed"）
  const sendMedia = (key) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('media-key', key); };
  globalShortcut.register('MediaPlayPause', () => sendMedia('toggle'));
  globalShortcut.register('MediaNextTrack', () => sendMedia('next'));
  globalShortcut.register('MediaPreviousTrack', () => sendMedia('prev'));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// ---------- 工具 ----------
async function fileToTrack(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath, path.extname(filePath));
  const t = {
    path: filePath, title: base, artist: '未知艺术家', album: '未知专辑',
    duration: 0, cover: null, lyrics: '', ext: ext.slice(1), size: 0
  };
  try { t.size = fs.statSync(filePath).size; } catch (e) {}
  if (!mm) return t;
  try {
    const md = await mm.parseFile(filePath, { duration: true });
    const c = md.common || {};
    t.title = c.title || base;
    t.artist = (c.artists && c.artists[0]) || c.artist || '未知艺术家';
    t.album = c.album || '未知专辑';
    t.duration = md.format && md.format.duration ? md.format.duration : 0;
    if (c.picture && c.picture[0] && c.picture[0].data) {
      const pic = c.picture[0];
      const mime = pic.format || 'image/jpeg';
      t.cover = `data:${mime};base64,${pic.data.toString('base64')}`;
    }
    if (c.lyrics && c.lyrics[0] && c.lyrics[0].text) t.lyrics = c.lyrics[0].text;
  } catch (e) {}
  return t;
}

function decodeText(buf) {
  if (!buf) return '';
  let s = new TextDecoder('utf-8').decode(buf);
  if ((s.match(/\ufffd/g) || []).length > 2) {
    try { s = new TextDecoder('gbk').decode(buf); } catch (e) {}
  }
  return s.replace(/^\uFEFF/, '');
}

function findLrc(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath, path.extname(filePath));
  const candidates = [
    path.join(dir, base + '.lrc'), path.join(dir, base + '.LRC'),
    path.join(dir, base + '.lrc.txt'), path.join(dir, base + '.txt')
  ];
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile() && fs.readFileSync(c).length < 300000) return decodeText(fs.readFileSync(c)); } catch (e) {}
  }
  return '';
}

function walk(dir, out, depth) {
  if (depth > 6 || out.length > 2000) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out, depth + 1);
    else if (AUDIO_EXT.includes(path.extname(ent.name).toLowerCase())) out.push(full);
  }
}

// ---------- IPC ----------
function safeParent() { return (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : null; }

ipcMain.handle('select-files', async () => {
  const r = await dialog.showOpenDialog(safeParent(), {
    title: '导入音乐文件', filters: [{ name: '音频文件', extensions: ['mp3','flac','wav','m4a','aac','ogg','oga','opus','wma'] }],
    properties: ['openFile', 'multiSelections']
  });
  if (r.canceled) return [];
  const tracks = [];
  for (const f of r.filePaths) tracks.push(await fileToTrack(f));
  return tracks;
});

ipcMain.handle('select-folder', async () => {
  const r = await dialog.showOpenDialog(safeParent(), { title: '选择音乐文件夹', properties: ['openDirectory'] });
  if (r.canceled) return [];
  const files = [];
  walk(r.filePaths[0], files, 0);
  const tracks = [];
  for (const f of files) tracks.push(await fileToTrack(f));
  return tracks;
});

// 选择视频文件（用于提取音频）
ipcMain.handle('select-video', async () => {
  const r = await dialog.showOpenDialog(safeParent(), {
    title: '选择视频（将无损提取其中音频）',
    filters: [{ name: '视频文件', extensions: ['mp4','mkv','avi','mov','flv','wmv','webm','ts','m4v','mpeg','mpg','3gp'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});

ipcMain.handle('paths-to-tracks', async (e, paths) => {
  const tracks = [];
  for (const f of paths) {
    if (AUDIO_EXT.includes(path.extname(f).toLowerCase())) tracks.push(await fileToTrack(f));
  }
  return tracks;
});

ipcMain.handle('load-playlist', () => readJSON(dataPath('playlist.json'), []));
ipcMain.handle('save-playlist', (e, list) => writeJSON(dataPath('playlist.json'), list));

// 设置持久化：音量、播放模式、上次播放
ipcMain.handle('load-settings', () => readJSON(dataPath('settings.json'), {}));
ipcMain.handle('save-settings', (e, s) => writeJSON(dataPath('settings.json'), s));

// 批量检查文件是否还存在（拔了U盘/移动硬盘后标记失效）
ipcMain.handle('check-files', (e, paths) => {
  const result = {};
  for (const p of paths) { try { result[p] = fs.existsSync(p); } catch (err) { result[p] = false; } }
  return result;
});

// 在系统文件管理器里显示文件（右键菜单用）
ipcMain.handle('reveal-file', (e, p) => {
  if (fs.existsSync(p)) { require('electron').shell.showItemInFolder(p); return true; }
  return false;
});

// 用系统默认浏览器打开外链（意见反馈 / 官网）
ipcMain.handle('open-external', (e, url) => {
  try {
    if (!/^https?:\/\//i.test(String(url || ''))) return false;
    require('electron').shell.openExternal(url);
    return true;
  } catch (err) { return false; }
});

ipcMain.handle('load-lyrics', (e, filePath) => {
  return findLrc(filePath);
});

// ---------- 联网歌词匹配（网易云公开接口，按 歌手+歌名 精确匹配）----------
function normText(s) { return String(s || '').toLowerCase().replace(/[\s\-_()（）\[\]·&、,，.]/g, ''); }
const lrcCacheDir = path.join(app.getPath('userData'), 'lyrics');
try { fs.mkdirSync(lrcCacheDir, { recursive: true }); } catch (e) {}

function lrcCachePath(artist, title) {
  const key = normText(artist) + '__' + normText(title);
  // 用安全文件名，避免路径非法字符
  const safe = key.replace(/[^\w\u4e00-\u9fa5]/g, '_').slice(0, 120);
  return path.join(lrcCacheDir, safe + '.lrc');
}

async function fetchLyricsOnline(artist, title) {
  const query = [artist, title].filter(x => x && x !== '未知艺术家' && x !== '未知专辑').join(' ');
  if (!query.trim()) return '';
  // 1) 搜索候选（接口偶发限流返回空，短暂重试一次）
  let songs = [];
  const searchUrl = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(query) + '&type=1&limit=8&offset=0';
  for (let attempt = 0; attempt < 2 && !songs.length; attempt++) {
    try {
      const r = await fetch(searchUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
      const d = await r.json();
      songs = (d.result && d.result.songs) || [];
    } catch (e) { songs = []; }
    if (!songs.length) await new Promise(res => setTimeout(res, 1200));
  }
  if (!songs.length) return '';
  // 2) 精确匹配：歌名完全相等 + 歌手名互相包含
  const nt = normText(title), na = normText(artist);
  let best = null, bestScore = 0;
  for (const s of songs) {
    const st = normText(s.name), sa = normText((s.artists && s.artists[0] && s.artists[0].name) || '');
    let score = 0;
    if (st === nt) score += 100;
    else if ((st && nt.includes(st)) || (nt && st.includes(nt))) score += 40;
    if (sa && na && (sa.includes(na) || na.includes(sa))) score += 50;
    else if (sa && na && sa[0] === na[0]) score += 10;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  if (!best || bestScore < 40) return '';
  // 3) 取歌词文本（原文 + 翻译，合并成双语 LRC）
  try {
    const lyricUrl = 'https://music.163.com/api/song/lyric?id=' + best.id + '&lv=1&kv=1&tv=-1';
    const r2 = await fetch(lyricUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    const d2 = await r2.json();
    const lrc = (d2.lrc && d2.lrc.lyric) || '';
    const tlrc = (d2.tlyric && d2.tlyric.lyric) || '';
    if (lrc && /\[\d{1,3}:\d{2}/.test(lrc)) return mergeBilingualLrc(lrc, tlrc);
  } catch (e) {}
  return '';
}

// 合并原文与翻译为双语 LRC：同一时间戳两行（原文在上、译文在下）
function mergeBilingualLrc(lrc, tlrc) {
  if (!tlrc) return lrc;
  const parse = (text) => {
    const map = {};
    const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    String(text || '').split(/\r?\n/).forEach(line => {
      const times = [];
      let m; re.lastIndex = 0;
      while ((m = re.exec(line)) !== null) {
        times.push(String(m[1]).padStart(2, '0') + ':' + m[2] + (m[3] ? '.' + m[3] : ''));
      }
      const content = line.replace(re, '').trim();
      if (!content) return;
      times.forEach(t => { if (!map[t]) map[t] = content; });
    });
    return map;
  };
  const orig = parse(lrc);
  const trans = parse(tlrc);
  const out = [];
  const timestamps = [...new Set([...Object.keys(orig), ...Object.keys(trans)])].sort();
  timestamps.forEach(ts => {
    out.push(`[${ts}]${orig[ts] || ''}`);
    if (trans[ts] && trans[ts] !== orig[ts]) out.push(`[${ts}]${trans[ts]}`);
  });
  return out.join('\n');
}

ipcMain.handle('fetch-lyrics', async (e, artist, title) => {
  // 优先本地缓存
  const cacheFile = lrcCachePath(artist, title);
  try { if (fs.existsSync(cacheFile)) return decodeText(fs.readFileSync(cacheFile)); } catch (e) {}
  const lrc = await fetchLyricsOnline(artist, title);
  if (lrc) { try { fs.writeFileSync(cacheFile, lrc, 'utf8'); } catch (e) {} }
  return lrc;
});

// 单独抓取中文翻译（tlyric），用于给本地/内嵌英文歌词补中文
async function fetchTranslationOnline(artist, title) {
  const query = [artist, title].filter(x => x && x !== '未知艺术家' && x !== '未知专辑').join(' ');
  if (!query.trim()) return '';
  let songs = [];
  try {
    const r = await fetch('https://music.163.com/api/search/get/web?s=' + encodeURIComponent(query) + '&type=1&limit=8&offset=0', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    songs = (d.result && d.result.songs) || [];
  } catch (e) { return ''; }
  if (!songs.length) return '';
  const nt = normText(title), na = normText(artist);
  let best = null, bestScore = 0;
  for (const s of songs) {
    const st = normText(s.name), sa = normText((s.artists && s.artists[0] && s.artists[0].name) || '');
    let score = 0;
    if (st === nt) score += 100;
    else if ((st && nt.includes(st)) || (nt && st.includes(nt))) score += 40;
    if (sa && na && (sa.includes(na) || na.includes(sa))) score += 50;
    else if (sa && na && sa[0] === na[0]) score += 10;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  if (!best || bestScore < 40) return '';
  try {
    const lyricUrl = 'https://music.163.com/api/song/lyric?id=' + best.id + '&lv=1&kv=1&tv=-1';
    const r2 = await fetch(lyricUrl, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    const d2 = await r2.json();
    const tlrc = (d2.tlyric && d2.tlyric.lyric) || '';
    if (tlrc && /\[\d{1,3}:\d{2}/.test(tlrc)) return tlrc;
  } catch (e) {}
  return '';
}
ipcMain.handle('fetch-translation', async (e, artist, title) => {
  const cacheFile = path.join(lrcCacheDir, 'trans__' + normText(artist) + '__' + normText(title).replace(/[^\w\u4e00-\u9fa5]/g, '_').slice(0, 100) + '.lrc');
  try { if (fs.existsSync(cacheFile)) return decodeText(fs.readFileSync(cacheFile)); } catch (e) {}
  const tlrc = await fetchTranslationOnline(artist, title);
  if (tlrc) { try { fs.writeFileSync(cacheFile, tlrc, 'utf8'); } catch (e) {} }
  return tlrc;
});

// ---------- 视频无损提取音频（ffmpeg -acodec copy 直接抽流，零重编码）----------
const { execFile } = require('child_process');

// 定位 ffmpeg 可执行文件：开发环境在项目 ffmpeg/ 下，打包后在 resources 目录
function ffmpegPath() {
  const candidates = [
    path.join(__dirname, 'ffmpeg', 'ffmpeg.exe'),                 // 开发/asar 内
    path.join(process.resourcesPath || '', 'ffmpeg', 'ffmpeg.exe'), // 打包后 resources
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'ffmpeg', 'ffmpeg.exe')
  ];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return 'ffmpeg'; // 兜底：依赖系统 PATH
}

// 根据视频内音频编码决定无损输出格式（全部 copy，不重编码）
function audioExtForCodec(codec) {
  const c = String(codec || '').toLowerCase();
  if (c.includes('aac')) return 'm4a';
  if (c.includes('mp3')) return 'mp3';
  if (c.includes('flac')) return 'flac';
  if (c.includes('opus')) return 'opus';
  if (c.includes('vorbis')) return 'ogg';
  if (c.includes('wmav') || c.includes('wma')) return 'wma';
  if (c.includes('pcm') || c.includes('alac')) return 'm4a';
  return 'm4a'; // 默认
}

// 探测视频里的音频流编码，用于选无损容器
function probeAudioCodec(filePath) {
  return new Promise((resolve) => {
    execFile(ffmpegPath(), ['-i', filePath], { timeout: 15000 }, (err, stdout, stderr) => {
      // ffprobe 更规范，但这里用 ffmpeg -i 的 stderr 输出即可（含 Stream #0:1 Audio: codec）
      const out = stderr || '';
      const m = out.match(/Audio:\s*([a-zA-Z0-9_]+)/);
      resolve(m ? m[1] : '');
    });
  });
}

ipcMain.handle('extract-audio', async (e, videoPath) => {
  try {
    if (!fs.existsSync(videoPath)) return { ok: false, error: '视频文件不存在' };
    const codec = await probeAudioCodec(videoPath);
    const ext = audioExtForCodec(codec);
    const dir = path.dirname(videoPath);
    const base = path.basename(videoPath, path.extname(videoPath));
    let outPath = path.join(dir, base + '.' + ext);
    // 避免覆盖已有同名文件
    let n = 1;
    while (fs.existsSync(outPath)) { outPath = path.join(dir, base + `(${n}).` + ext); n++; }

    const args = ['-i', videoPath, '-vn', '-acodec', 'copy', '-y', outPath];
    await new Promise((resolve, reject) => {
      execFile(ffmpegPath(), args, { timeout: 600000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message)); else resolve();
      });
    });
    if (!fs.existsSync(outPath)) return { ok: false, error: '提取失败：未生成音频文件' };
    return { ok: true, path: outPath, codec, ext };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// ---------- 链接下载视频/音频（yt-dlp 下载 + ffmpeg 无损抽流）----------
// 定位 yt-dlp 可执行文件：开发环境在项目 tools/ 下，打包后在 resources 目录
function ytdlpPath() {
  const candidates = [
    path.join(__dirname, 'tools', 'yt-dlp.exe'),                 // 开发/asar 内
    path.join(process.resourcesPath || '', 'tools', 'yt-dlp.exe'), // 打包后 resources
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'tools', 'yt-dlp.exe')
  ];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return 'yt-dlp'; // 兜底：依赖系统 PATH
}

// 下载目录：用户音乐的 Downloads 目录
function downloadDir() {
  const dir = path.join(app.getPath('downloads'), '音乐下载');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return dir;
}

// 从 URL 提取视频/音频信息（标题、时长、缩略图、可用格式）
function probeUrl(url) {
  return new Promise((resolve) => {
    execFile(ytdlpPath(), ['--dump-single-json', '--no-warnings', '--no-playlist', url],
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) { resolve({ ok: false, error: String(stderr || err.message).slice(0, 300) }); return; }
        try {
          const info = JSON.parse(stdout);
          resolve({
            ok: true,
            title: info.title || '',
            uploader: (info.uploader || info.channel || ''),
            duration: info.duration || 0,
            thumbnail: info.thumbnail || '',
            ext: info.ext || '',
            webpageUrl: info.webpage_url || ''
          });
        } catch (e) { resolve({ ok: false, error: '解析失败：' + e.message }); }
      });
  });
}

// 下载视频（保留视频+音频）
function downloadVideo(url, onProgress) {
  return new Promise((resolve, reject) => {
    const dir = downloadDir();
    // 输出模板：标题.扩展名，合并音视频最佳质量
    const args = [
      '--no-warnings', '--no-playlist', '--no-part',
      '-f', 'bv*+ba/b', '--merge-output-format', 'mp4',
      '--ffmpeg-location', path.dirname(ffmpegPath()),
      '-o', path.join(dir, '%(title)s.%(ext)s'),
      '--newline', '--no-progress', url
    ];
    const child = execFile(ytdlpPath(), args, { timeout: 3600000, maxBuffer: 10 * 1024 * 1024 });
    let lastLine = '';
    child.stdout.on('data', d => {
      lastLine = String(d).trim();
      if (onProgress) onProgress({ type: 'log', text: lastLine });
    });
    child.stderr.on('data', d => {
      lastLine = String(d).trim();
      if (onProgress) onProgress({ type: 'log', text: lastLine });
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({ ok: true }); else reject(new Error('下载失败(退出码' + code + '): ' + lastLine));
    });
  });
}

// 下载并抽取音频：FLAC 无损 / MP3 通用（用户选什么就出什么）
function downloadAudio(url, audioFormat, onProgress) {
  return new Promise((resolve, reject) => {
    const dir = downloadDir();
    const fmt = (audioFormat === 'mp3') ? 'mp3' : 'flac';
    const args = [
      '--no-warnings', '--no-playlist', '--no-part',
      '-x', '--audio-format', fmt,
      '--ffmpeg-location', path.dirname(ffmpegPath()),
      '-o', path.join(dir, '%(title)s.%(ext)s'),
      '--newline', '--no-progress'
    ];
    // MP3 固定 320k，保证手表 / 车机都能放
    if (fmt === 'mp3') args.push('--postprocessor-args', 'ffmpeg:-b:a 320k');
    args.push(url);
    const child = execFile(ytdlpPath(), args, { timeout: 3600000, maxBuffer: 10 * 1024 * 1024 });
    let lastLine = '';
    child.stdout.on('data', d => { lastLine = String(d).trim(); if (onProgress) onProgress({ type: 'log', text: lastLine }); });
    child.stderr.on('data', d => { lastLine = String(d).trim(); if (onProgress) onProgress({ type: 'log', text: lastLine }); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({ ok: true }); else reject(new Error('提取失败(退出码' + code + '): ' + lastLine));
    });
  });
}

// 用 ffmpeg 无损抽取已下载视频的音频（备选：已下载视频 → 音频）
function extractAudioFromVideo(videoPath) {
  return new Promise((resolve, reject) => {
    const codecProbe = probeAudioCodec(videoPath);
    codecProbe.then(codec => {
      const ext = audioExtForCodec(codec);
      const dir = path.dirname(videoPath);
      const base = path.basename(videoPath, path.extname(videoPath));
      let outPath = path.join(dir, base + '.' + ext);
      let n = 1;
      while (fs.existsSync(outPath)) { outPath = path.join(dir, base + `(${n}).` + ext); n++; }
      execFile(ffmpegPath(), ['-i', videoPath, '-vn', '-acodec', 'copy', '-y', outPath],
        { timeout: 600000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) reject(new Error(stderr || err.message));
          else if (!fs.existsSync(outPath)) reject(new Error('未生成音频文件'));
          else resolve({ ok: true, path: outPath, ext });
        });
    });
  });
}

// 探测 URL → 返回标题/时长/缩略图
ipcMain.handle('probe-url', async (e, url) => {
  try { return await probeUrl(url); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

// 下载视频（mode=video）或音频（mode=audio）
ipcMain.handle('download-url', async (e, url, mode, audioFormat) => {
  try {
    if (!url || !/^https?:\/\//i.test(url)) return { ok: false, error: '请输入有效的 http/https 链接' };
    const isAudio = mode === 'audio';
    const fmt = (audioFormat === 'mp3') ? 'mp3' : 'flac';
    const dir = downloadDir();
    // 先拿标题，确定输出文件名
    const info = await probeUrl(url);
    const title = (info.ok && info.title) ? info.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) : '下载_' + Date.now();
    const ext = isAudio ? fmt : 'mp4';
    let outPath = path.join(dir, title + '.' + ext);

    if (isAudio) {
      // 按用户选择抽取 FLAC / MP3
      await downloadAudio(url, fmt);
    } else {
      await downloadVideo(url);
    }
    // 找到刚下载的文件
    const files = fs.readdirSync(dir).sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
    const found = files.find(f => {
      const p = path.join(dir, f);
      return fs.statSync(p).isFile() && (f.endsWith('.' + ext) || f.endsWith('.flac') || f.endsWith('.mp3') || f.endsWith('.m4a') || f.endsWith('.mp4') || f.endsWith('.mkv') || f.endsWith('.webm') || f.endsWith('.opus'));
    });
    if (!found) return { ok: false, error: '下载完成但未找到输出文件' };
    const finalPath = path.join(dir, found);
    return { ok: true, path: finalPath, title, dir };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// ---------- 联网抓取专辑封面（本地曲库无内嵌封面时用）----------
function coverCachePath(artist, title) {
  const key = normText(artist) + '__' + normText(title);
  const safe = key.replace(/[^\w\u4e00-\u9fa5]/g, '_').slice(0, 120);
  return path.join(app.getPath('userData'), 'covers', safe + '.jpg');
}
async function fetchCoverOnline(artist, title) {
  const query = [artist, title].filter(x => x && x !== '未知艺术家' && x !== '未知专辑').join(' ');
  if (!query.trim()) return '';
  let songs = [];
  try {
    const r = await fetch('https://music.163.com/api/search/get/web?s=' + encodeURIComponent(query) + '&type=1&limit=8&offset=0', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    const d = await r.json();
    songs = (d.result && d.result.songs) || [];
  } catch (e) { return ''; }
  if (!songs.length) return '';
  const nt = normText(String(title||'').replace(/\s*\(.*?\)\s*/g, '')), na = normText(artist);
  let best = null, bs = 0;
  for (const s of songs) {
    const st = normText(String(s.name||'').replace(/\s*\(.*?\)\s*/g, ''));
    const sa = normText((s.artists && s.artists[0] && s.artists[0].name) || '');
    let sc = 0;
    if (st === nt) sc += 100; else if ((st && nt.includes(st)) || (nt && st.includes(nt))) sc += 40;
    if (sa && na && (sa.includes(na) || na.includes(sa))) sc += 50; else if (sa && na && sa[0] === na[0]) sc += 10;
    if (sc > bs) { bs = sc; best = s; }
  }
  if (!best || bs < 40) return '';
  try {
    const dr = await fetch('https://music.163.com/api/song/detail?ids=[' + best.id + ']', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    const dd = await dr.json();
    const detail = dd.songs && dd.songs[0];
    let picUrl = (detail && detail.album && detail.album.picUrl) || '';
    if (!picUrl) return '';
    picUrl += (picUrl.includes('?') ? '&' : '?') + 'param=300y300'; // 直接拿缩略图，避免大图
    const ir = await fetch(picUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com' }, signal: AbortSignal.timeout(15000) });
    const buf = Buffer.from(await ir.arrayBuffer());
    if (buf.length < 1000) return '';
    const mime = ir.headers.get('content-type') || 'image/jpeg';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch (e) { return ''; }
}
ipcMain.handle('fetch-cover', async (e, artist, title) => {
  const cacheFile = coverCachePath(artist, title);
  try { if (fs.existsSync(cacheFile)) return 'data:image/jpeg;base64,' + fs.readFileSync(cacheFile).toString('base64'); } catch (e) {}
  const dataUrl = await fetchCoverOnline(artist, title);
  if (dataUrl) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, Buffer.from(dataUrl.split(',')[1], 'base64'));
    } catch (e) {}
  }
  return dataUrl;
});

ipcMain.on('toggle-lyric', (e, show) => {
  const w = createLyricWindow();
  if (!w || w.isDestroyed()) return;
  if (show === false) w.hide();
  else if (show === true) w.show();
  else (w.isVisible() ? w.hide() : w.show());
  sendTo(mainWindow, 'lyric-visibility', w.isVisible());
});
ipcMain.on('close-lyric', () => {
  if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.hide();
  sendTo(mainWindow, 'lyric-visibility', false);
});
ipcMain.on('set-on-top', (e, v) => { if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.setAlwaysOnTop(v); });
// 桌面歌词外观设置：读取/保存（持久化到 lyric-settings.json）
ipcMain.handle('load-lyric-settings', () => readJSON(dataPath('lyric-settings.json'), {}));
ipcMain.handle('save-lyric-settings', (e, s) => writeJSON(dataPath('lyric-settings.json'), s));
// 设置面板展开/收起时调整歌词窗口高度
ipcMain.on('resize-lyric', (e, open) => {
  if (!lyricWindow || lyricWindow.isDestroyed()) return;
  const b = lyricWindow.getBounds();
  const panelH = open ? 470 : 220;
  lyricWindow.setBounds({ x: b.x, y: Math.max(0, b.y - (panelH - b.height)), width: b.width, height: panelH });
});
ipcMain.on('lyric-load', (e, lrc) => {
  lyricCache.lrc = lrc;
  sendTo(lyricWindow, 'lyric-load', lrc);
});
ipcMain.on('lyric-progress', (e, d) => {
  lyricCache.progress = d;
  sendTo(lyricWindow, 'lyric-progress', d);
});
ipcMain.on('lyric-state', (e, d) => {
  lyricCache.state = d;
  sendTo(lyricWindow, 'lyric-state', d);
});

ipcMain.on('win-action', (e, action) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return;
  if (action === 'min') w.minimize();
  else if (action === 'max') w.isMaximized() ? w.unmaximize() : w.maximize();
  else if (action === 'close') w.close();
});
