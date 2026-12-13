# -*- coding: utf-8 -*-
"""网页版音频/视频提取服务：yt-dlp + 内置 ffmpeg，单端口 HTTP。"""
import os, re, time, uuid, threading, traceback, json, ssl
from urllib.request import Request, urlopen
from urllib.error import URLError
from flask import Flask, request, jsonify, send_file, abort

import yt_dlp
import imageio_ffmpeg

app = Flask(__name__, static_folder='static', static_url_path='/static')

# ffmpeg 可执行文件：imageio-ffmpeg 自带二进制，但文件名带版本后缀，
# yt-dlp 只认标准名（ffmpeg / ffmpeg.exe），因此复制成标准名放到专用 bin 目录。
_FFMPEG_SRC = imageio_ffmpeg.get_ffmpeg_exe()
FFMPEG_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_ffmpeg_bin')
os.makedirs(FFMPEG_DIR, exist_ok=True)
_FFMPEG_NAME = 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg'
FFMPEG_EXE = os.path.join(FFMPEG_DIR, _FFMPEG_NAME)
try:
    if not os.path.exists(FFMPEG_EXE) or os.path.getsize(FFMPEG_EXE) != os.path.getsize(_FFMPEG_SRC):
        import shutil
        shutil.copy2(_FFMPEG_SRC, FFMPEG_EXE)
    if os.name != 'nt':
        os.chmod(FFMPEG_EXE, 0o755)
except Exception:
    FFMPEG_EXE = _FFMPEG_SRC
    FFMPEG_DIR = os.path.dirname(_FFMPEG_SRC)

JOBS = {}            # job_id -> state dict
JOBS_LOCK = threading.Lock()
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_downloads')
os.makedirs(OUT_DIR, exist_ok=True)

USER_AGENT = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
              '(KHTML, like Gecko) Chrome/124.0 Safari/537.36')

# B 站对数据中心 IP 有网页级 412 风控；用伪装 buvid3 + tv/android 客户端参数走 API 规避。
BILI_HEADERS = {
    'User-Agent': USER_AGENT,
    'Referer': 'https://www.bilibili.com/',
    'Origin': 'https://www.bilibili.com',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Cookie': 'buvid3=%sinfoc' % uuid.uuid4().hex.upper(),
}
# 只用 tv/android 客户端走纯 API，避免抓取被 412 拦截的网页
BILI_EXTRACT_ARGS = {'bilibili': {'player_client': ['tv', 'android']}}
BILI_DIAG = ''


def safe_name(name, maxlen=100):
    name = re.sub(r'[\\/:*?"<>|\r\n\t]', '_', name or '').strip(' .')
    return (name or 'download')[:maxlen]


def new_job():
    jid = uuid.uuid4().hex
    with JOBS_LOCK:
        JOBS[jid] = {
            'state': 'queued', 'stage': '等待处理', 'progress': 0,
            'file': None, 'title': '', 'error': None, 'created': time.time(),
        }
    return jid


def update(jid, **kw):
    with JOBS_LOCK:
        if jid in JOBS:
            JOBS[jid].update(kw)


def make_ydl_opts(jid, mode, fmt, outtmpl):
    opts = {
        # 视频优先 H.264（avc1）以兼容手机/手表等设备，其次 mp4 容器，最后兜底 best
        'format': ('bestaudio/best' if mode == 'audio' else
                   'bestvideo[vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/'
                   'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best'),
        'outtmpl': outtmpl,
        'ffmpeg_location': FFMPEG_DIR,
        'noplaylist': True,
        'noprogress': True,
        'quiet': True,
        'no_warnings': True,
        'retries': 3,
        'fragment_retries': 5,
        'socket_timeout': 60,
        # 沙箱环境可能缺少完整 CA 证书链，关闭校验以避免 CERTIFICATE_VERIFY_FAILED
        'nocheckcertificate': True,
        'http_headers': dict(BILI_HEADERS),
        'extractor_args': BILI_EXTRACT_ARGS,
        'progress_hooks': [],
    }

    def hook(d):
        st = d.get('status')
        if st == 'downloading':
            total = d.get('total_bytes') or d.get('total_bytes_estimate') or 0
            done = d.get('downloaded_bytes') or 0
            pct = int(done * 100 / total) if total else 0
            speed = d.get('speed') or 0
            stage = '下载中 %d%%' % pct
            if speed:
                stage += ' · %.1f MB/s' % (speed / 1024 / 1024)
            update(jid, state='running', stage=stage, progress=min(pct, 99))
        elif st == 'finished':
            update(jid, stage='处理中（转码/合并）…', progress=99)

    opts['progress_hooks'].append(hook)

    if mode == 'audio':
        # m4a 直接取 bestaudio 容器，不重编码；mp3/flac 用 ffmpeg 转码
        codec = fmt if fmt in ('mp3', 'flac', 'm4a', 'opus', 'wav') else 'mp3'
        pp = {
            'key': 'FFmpegExtractAudio',
            'preferredcodec': codec,
            'preferredquality': '320' if codec == 'mp3' else None,
        }
        if codec == 'm4a':
            # bestaudio 通常本身就是 m4a，不做重编码，保持原样
            opts['format'] = 'bestaudio[ext=m4a]/bestaudio/best'
            pp = None
        opts['postprocessors'] = [pp] if pp else []
    return opts


_SSL_CTX = ssl.create_default_context()
_SSL_CTX.check_hostname = False
_SSL_CTX.verify_mode = ssl.CERT_NONE


def _http_json(url):
    """标准库 GET JSON（沙箱缺 CA，关闭校验）。"""
    req = Request(url, headers={
        'User-Agent': USER_AGENT,
        'Referer': 'https://www.bilibili.com/',
    })
    try:
        with urlopen(req, timeout=30, context=_SSL_CTX) as r:
            return json.loads(r.read().decode('utf-8', 'replace'))
    except Exception as ex:
        globals()['BILI_DIAG'] = 'http err: %s: %s' % (type(ex).__name__, str(ex)[:80])
        raise


def _extract_bvid(url):
    m = re.search(r'(BV[0-9A-Za-z]{10})', url)
    if m:
        return m.group(1)
    m = re.search(r'/av(\d+)', url, re.I)
    return m.group(1) if m else None


def bili_resolve(url):
    """B站专用：走官方 API 绕过网页 412 风控，返回 meta+音频/视频直链候选。

    返回 dict 或 None（非 B站/解析失败）。
    """
    global BILI_DIAG
    BILI_DIAG = ''
    bvid = _extract_bvid(url)
    if not bvid:
        BILI_DIAG = 'no bvid'
        return None
    try:
        info = _http_json('https://api.bilibili.com/x/web-interface/view?bvid=' + bvid)
        data = info.get('data') or {}
        BILI_DIAG = 'view code=%s msg=%s' % (info.get('code'), info.get('message'))
        if info.get('code') != 0 or not data.get('cid'):
            return None
        cid = data['cid']
        title = safe_name(data.get('title') or bvid)
        play = _http_json('https://api.bilibili.com/x/player/playurl?bvid=%s&cid=%s&qn=80&fnval=16&fourk=1'
                          % (bvid, cid))
        pdata = play.get('data') or {}
        BILI_DIAG += ' | play code=%s msg=%s dash=%s' % (
            play.get('code'), play.get('message'), bool(pdata.get('dash')))
        dash = pdata.get('dash')
        if not dash:
            # 部分视频只有 durl（低清 mp4），兜底
            durl = (pdata.get('durl') or [])
            if durl and durl[0].get('url'):
                return {'title': title, 'audio': [durl[0]['url']], 'video': [durl[0]['url']],
                        'durl': True}
            return None

        def collect(streams):
            out = []
            for s in streams or []:
                # backupUrl 指向源站更稳，优先
                for u in (s.get('backupUrl') or s.get('backup_url') or []):
                    if u:
                        out.append(u)
                base = s.get('baseUrl') or s.get('base_url')
                if base:
                    out.append(base)
            return out

        # 音频取码率最高的那条；视频取 avc 优先
        audios = sorted((dash.get('audio') or []),
                        key=lambda x: x.get('bandwidth', 0), reverse=True)
        videos = dash.get('video') or []
        avc = [v for v in videos if str(v.get('codecs', '')).lower().startswith('avc')]
        vpick = (avc or videos)
        return {
            'title': title,
            'audio': collect(audios[:1]),
            'video': collect(vpick[:1]),
            'headers': {'Referer': 'https://www.bilibili.com/', 'User-Agent': USER_AGENT},
        }
    except Exception:
        return None


def _ffmpeg_download(urls, out_path, headers, jid, mode, fmt):
    """用 ffmpeg 从直链下载（逐个 URL 尝试），音频按需转码。返回是否成功。"""
    hdr_line = ''.join('%s: %s\r\n' % (k, v) for k, v in (headers or {}).items())
    common = [FFMPEG_EXE, '-y', '-loglevel', 'error', '-headers', hdr_line,
              '-tls_verify', '0']
    if mode == 'audio':
        if fmt == 'm4a':
            tail = ['-vn', '-c:a', 'copy']
        elif fmt == 'flac':
            tail = ['-vn', '-c:a', 'flac']
        else:  # mp3 / opus / wav 以 mp3 兜底
            if fmt == 'mp3':
                tail = ['-vn', '-c:a', 'libmp3lame', '-b:a', '320k']
            elif fmt == 'opus':
                tail = ['-vn', '-c:a', 'libopus', '-b:a', '192k']
            else:
                tail = ['-vn', '-c:a', 'pcm_s16le']
    else:
        tail = ['-c', 'copy']

    last_err = ''
    for u in urls:
        try:
            cmd = common + ['-i', u] + tail + [out_path]
            p = __import__('subprocess').run(cmd, capture_output=True, text=True,
                                             timeout=600)
            if p.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 0:
                return True
            last_err = (p.stderr or '')[-300:]
        except Exception as e:
            last_err = str(e)[:300]
    if last_err:
        raise RuntimeError('下载失败：' + last_err)
    raise RuntimeError('所有下载源均不可用')


def do_extract(jid, url, mode, fmt):
    try:
        update(jid, state='running', stage='正在解析链接…', progress=2)
        # 先取标题用于文件名
        base = 'download_%s' % jid[:8]
        try:
            with yt_dlp.YoutubeDL({'quiet': True, 'no_warnings': True,
                                   'skip_download': True,
                                   'nocheckcertificate': True,
                                   'http_headers': dict(BILI_HEADERS),
                                   'extractor_args': BILI_EXTRACT_ARGS}) as probe:
                info = probe.extract_info(url, download=False)
                title = safe_name(info.get('title') or base)
        except Exception:
            title = base

        ext = ('mp4' if mode == 'video' else
               ('m4a' if fmt == 'm4a' else fmt))

        # B站：官方 API 拿 DASH 直链，绕开网页 412 风控
        bili = bili_resolve(url)
        if bili:
            title = bili['title']
            out_path = os.path.join(OUT_DIR, title + '.' + ext)
            if mode == 'audio':
                update(jid, stage='下载音频流…', progress=10)
                _ffmpeg_download(bili['audio'], out_path, bili.get('headers'), jid, mode, fmt)
            else:
                # DASH 视频轨无声，需分别下载视频/音频再合并
                update(jid, stage='下载视频流…', progress=10)
                vtmp = os.path.join(OUT_DIR, '_v_%s.m4s' % jid[:8])
                atmp = os.path.join(OUT_DIR, '_a_%s.m4s' % jid[:8])
                if bili.get('durl'):
                    # 低清 durl 本身含音视频
                    _ffmpeg_download(bili['video'], out_path, bili.get('headers'), jid, 'video', fmt)
                else:
                    _ffmpeg_download(bili['video'][:1], vtmp, bili.get('headers'), jid, 'video', fmt)
                    update(jid, stage='下载音频流…', progress=60)
                    _ffmpeg_download(bili['audio'][:1], atmp, bili.get('headers'), jid, 'video', fmt)
                    hdr_line = ''.join('%s: %s\r\n' % (k, v) for k, v in (bili.get('headers') or {}).items())
                    cmd = [FFMPEG_EXE, '-y', '-loglevel', 'error',
                           '-i', vtmp, '-i', atmp, '-c', 'copy', '-movflags', 'faststart', out_path]
                    r = __import__('subprocess').run(cmd, capture_output=True, text=True, timeout=300)
                    if r.returncode != 0 or not os.path.exists(out_path):
                        raise RuntimeError('合并音视频失败：' + (r.stderr or '')[-200:])
                    for t in (vtmp, atmp):
                        try:
                            os.remove(t)
                        except Exception:
                            pass
            update(jid, progress=100)
        else:
            outtmpl = os.path.join(OUT_DIR, title + '.%(ext)s')
            opts = make_ydl_opts(jid, mode, fmt, outtmpl)
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([url])

        # 找到生成的文件（按标题前缀 + 目标扩展名）
        candidates = []
        for f in os.listdir(OUT_DIR):
            if f.startswith(title) and f.lower().endswith('.' + ext.lower()):
                candidates.append(os.path.join(OUT_DIR, f))
        if not candidates:
            # 兜底：取目录里最近生成的文件
            files = [os.path.join(OUT_DIR, f) for f in os.listdir(OUT_DIR)]
            files = [f for f in files if os.path.isfile(f)]
            files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
            candidates = files[:1]
        if not candidates:
            raise RuntimeError('未生成输出文件，请检查链接是否可下载')

        final = candidates[0]
        fname = os.path.basename(final)
        # 统一成干净的文件名
        clean = os.path.join(OUT_DIR, title + '.' + ext)
        if final != clean:
            try:
                if os.path.exists(clean):
                    os.remove(clean)
                os.rename(final, clean)
                final = clean
                fname = os.path.basename(final)
            except Exception:
                pass

        update(jid, state='done', stage='完成', progress=100,
               file=final, title=title, filename=fname)
    except Exception as e:
        msg = str(e) or e.__class__.__name__
        if '412' in msg or 'bilibili' in url.lower():
            msg = '该视频网站限制了云端服务器访问，请改用手机版 App 提取，或用其他视频网站链接。'
        elif len(msg) > 180:
            msg = msg[:180] + '…'
        update(jid, state='error', stage='失败', error=msg, progress=0)
        traceback.print_exc()


@app.route('/')
def index():
    return app.send_static_file('index.html')


@app.route('/api/extract', methods=['POST'])
def api_extract():
    data = request.get_json(silent=True) or {}
    url = (data.get('url') or '').strip()
    mode = data.get('mode', 'audio')
    fmt = data.get('format', 'mp3')
    if not re.match(r'^https?://', url, re.I):
        return jsonify({'ok': False, 'error': '请输入有效的 http/https 链接'}), 400
    if mode not in ('audio', 'video'):
        mode = 'audio'
    if fmt not in ('mp3', 'flac', 'm4a', 'opus', 'wav'):
        fmt = 'mp3'
    jid = new_job()
    t = threading.Thread(target=do_extract, args=(jid, url, mode, fmt), daemon=True)
    t.start()
    return jsonify({'ok': True, 'job': jid})


@app.route('/api/status/<jid>')
def api_status(jid):
    with JOBS_LOCK:
        j = JOBS.get(jid)
        if not j:
            return jsonify({'state': 'notfound'}), 404
        snap = dict(j)
    snap.pop('file', None)  # 不暴露服务器路径
    return jsonify(snap)


@app.route('/api/download/<jid>')
def api_download(jid):
    with JOBS_LOCK:
        j = JOBS.get(jid)
        if not j or j.get('state') != 'done' or not j.get('file'):
            abort(404)
        path = j['file']
        fname = j.get('filename') or os.path.basename(path)
    if not os.path.exists(path):
        abort(404)
    return send_file(path, as_attachment=True, download_name=fname)


@app.route('/api/health')
def health():
    return jsonify({'ok': True, 'ffmpeg': os.path.basename(FFMPEG_EXE)})


def cleanup_loop():
    """清理超过 2 小时的任务和文件，避免磁盘堆积。"""
    while True:
        time.sleep(600)
        now = time.time()
        with JOBS_LOCK:
            stale = [k for k, v in JOBS.items() if now - v.get('created', 0) > 7200]
            for k in stale:
                v = JOBS.pop(k, {})
                f = v.get('file')
                if f and os.path.exists(f):
                    try:
                        os.remove(f)
                    except Exception:
                        pass


threading.Thread(target=cleanup_loop, daemon=True).start()

if __name__ == '__main__':
    port = int(os.environ.get('PORT', '3000'))
    app.run(host='0.0.0.0', port=port, threaded=True)
