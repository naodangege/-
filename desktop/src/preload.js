const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('MP', {
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch (e) { return file.path || ''; } },
  pathsToTracks: (paths) => ipcRenderer.invoke('paths-to-tracks', paths),
  selectFiles: () => ipcRenderer.invoke('select-files'),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  selectVideo: () => ipcRenderer.invoke('select-video'),
  loadPlaylist: () => ipcRenderer.invoke('load-playlist'),
  savePlaylist: (list) => ipcRenderer.invoke('save-playlist', list),
  loadSettings: () => ipcRenderer.invoke('load-settings'),
  saveSettings: (s) => ipcRenderer.invoke('save-settings', s),
  checkFiles: (paths) => ipcRenderer.invoke('check-files', paths),
  revealFile: (p) => ipcRenderer.invoke('reveal-file', p),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  loadLyrics: (p) => ipcRenderer.invoke('load-lyrics', p),
  fetchLyrics: (artist, title) => ipcRenderer.invoke('fetch-lyrics', artist, title),
  fetchTranslation: (artist, title) => ipcRenderer.invoke('fetch-translation', artist, title),
  fetchCover: (artist, title) => ipcRenderer.invoke('fetch-cover', artist, title),
  extractAudio: (videoPath) => ipcRenderer.invoke('extract-audio', videoPath),
  probeUrl: (url) => ipcRenderer.invoke('probe-url', url),
  downloadUrl: (url, mode, audioFormat) => ipcRenderer.invoke('download-url', url, mode, audioFormat),

  toggleLyric: (v) => ipcRenderer.send('toggle-lyric', v),
  closeLyric: () => ipcRenderer.send('close-lyric'),
  setOnTop: (v) => ipcRenderer.send('set-on-top', v),
  resizeLyric: (open) => ipcRenderer.send('resize-lyric', open),
  loadLyricSettings: () => ipcRenderer.invoke('load-lyric-settings'),
  saveLyricSettings: (s) => ipcRenderer.invoke('save-lyric-settings', s),
  lyricLoad: (lrc) => ipcRenderer.send('lyric-load', lrc),
  lyricProgress: (d) => ipcRenderer.send('lyric-progress', d),
  lyricState: (d) => ipcRenderer.send('lyric-state', d),

  onLyricVisibility: (cb) => ipcRenderer.on('lyric-visibility', (e, v) => cb(v)),
  onLyricLoad: (cb) => ipcRenderer.on('lyric-load', (e, d) => cb(d)),
  onLyricProgress: (cb) => ipcRenderer.on('lyric-progress', (e, d) => cb(d)),
  onLyricState: (cb) => ipcRenderer.on('lyric-state', (e, d) => cb(d)),
  onMediaKey: (cb) => ipcRenderer.on('media-key', (e, k) => cb(k)),

  win: (action) => ipcRenderer.send('win-action', action)
});
