package com.gaojunqi.musicplayer;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * B 站视频/音频下载器。
 * 通过 B 站官方接口解析 DASH 流直链，然后下载音/视频流。
 * 纯音频：直接下载 m4s（AAC）流，改扩展名为 .m4a 即可播放（无损，无需转码）。
 */
public class BiliDownloader {

    private static final String TAG = "BiliDownloader";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private static final String REFERER = "https://www.bilibili.com";

    private final Context context;
    // 两个线程：一次卡住不会把后面的任务全堵死（单线程时一个卡死的下载会让整个 App 像死机）
    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private volatile boolean cancelled = false;

    /** 阶段回调：让界面能显示「正在解析 / 正在下载 / 正在转码」，长时间不动的任务不再是黑盒 */
    public interface StageCallback { void onStage(String stage); }
    private volatile StageCallback stageCb;
    public void setStageCallback(StageCallback cb) { this.stageCb = cb; }
    private void stage(String s) {
        try { if (stageCb != null) stageCb.onStage(s); } catch (Exception ignore) {}
    }

    public BiliDownloader(Context context) {
        this.context = context;
    }

    /** 解析链接里的 bvid。支持 BV 号和 av 号。 */
    public static String extractBvid(String input) {
        if (input == null) return null;
        // BV 号
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("BV[0-9A-Za-z]{10}").matcher(input);
        if (m.find()) return m.group();
        // av 号
        m = java.util.regex.Pattern.compile("av(\\d+)").matcher(input.toLowerCase());
        if (m.find()) return "av" + m.group(1);
        return null;
    }

    /** 判断是否是 B 站链接（含 bilibili.com / b23.tv 短链，或含 BV/av 号）。 */
    private static boolean isBilibili(String url) {
        if (url == null) return false;
        String lower = url.toLowerCase();
        if (lower.contains("bilibili.com") || lower.contains("b23.tv")) return true;
        return extractBvid(url) != null;
    }

    /** 从链接里提取第一个 http(s) URL（分享文案里可能夹带其他文字）。 */
    private static String extractHttpUrl(String input) {
        if (input == null) return null;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("https?://[^\\s\"'<>\\u4e00-\\u9fa5]+").matcher(input);
        if (m.find()) return m.group();
        return null;
    }

    /**
     * 通用解析（非 B 站平台）：调用公益聚合接口 api.bugpk.com，
     * 支持抖音 / 快手 / 小红书 / 微博 / 今日头条等，返回无水印 MP4 直链 + 元信息。
     * 返回 JSONObject：{ ok, title, cover, videoUrl, musicUrl }；失败时 ok=false。
     */
    private JSONObject parseGeneric(String input) throws Exception {
        String rawUrl = extractHttpUrl(input);
        String target = (rawUrl != null) ? rawUrl : input.trim();
        if (target.isEmpty() || !target.toLowerCase().startsWith("http")) {
            throw new Exception("无法识别的链接，请粘贴完整的网址");
        }
        // 聚合接口：自动识别平台。不带 key（公益站当前免 key）。
        String api = "https://api.bugpk.com/api/sv.php?url=" + URLEncoder.encode(target, "UTF-8");
        String resp = httpGet(api, null);
        if (resp == null || resp.trim().isEmpty()) {
            throw new Exception("解析服务无响应，请稍后重试");
        }
        JSONObject json = new JSONObject(resp);
        int code = json.optInt("code", -1);
        if (code != 200 || !json.has("data")) {
            String msg = json.optString("msg", json.optString("error", "解析失败"));
            throw new Exception("解析失败：" + msg);
        }
        JSONObject data = json.getJSONObject("data");
        String videoUrl = data.optString("url", null);
        if (videoUrl == null || videoUrl.isEmpty()) {
            // 部分返回用 video_backup 数组或 music.url
            JSONArray backup = data.optJSONArray("video_backup");
            if (backup != null && backup.length() > 0) videoUrl = backup.optString(0);
        }
        if (videoUrl == null || videoUrl.isEmpty()) {
            // 图集/纯音乐类可能只有 music.url（背景音乐 MP3）
            JSONObject music = data.optJSONObject("music");
            if (music != null) videoUrl = music.optString("url", null);
        }
        if (videoUrl == null || videoUrl.isEmpty()) {
            throw new Exception("未解析到可下载的视频地址");
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("title", data.optString("title", "下载_" + System.currentTimeMillis()));
        out.put("cover", data.optString("cover", ""));
        JSONObject author = data.optJSONObject("author");
        out.put("author", author != null ? author.optString("name", "") : "");
        out.put("videoUrl", videoUrl);
        return out;
    }

    /**
     * 把「含音频的视频/音频文件」转码成通用音频。
     * 顺序：FLAC（无损，内置编码器，一定能成功）→ MP3（需要 libmp3lame）→ m4a 兜底。
     * 当 targetFormat 为 "mp3" 时优先 MP3；否则优先 FLAC。
     * 返回 { dest, ext, mime, usedEncoder }，全部失败返回 m4a 兜底。
     */
    private JSONObject transcodeAudio(File raw, File musicDir, String safeTitle, String ffmpeg,
                                      String targetFormat, String artist, String bitrate) {
        JSONObject out = new JSONObject();
        File dest = null;
        String outExt = "m4a";
        String outMime = "audio/mp4";
        String usedEncoder = "none";
        String note = "";
        boolean wantMp3 = "mp3".equalsIgnoreCase(targetFormat);

        if (wantMp3 && ffmpeg != null && !hasEncoder(ffmpeg, "libmp3lame")) {
            // 这台设备上的 ffmpeg 没有 MP3 编码器，诚实回落 FLAC 并告知前端
            note = "mp3_unavailable";
        }

        if (ffmpeg != null) {
            // 构建候选格式列表：按目标优先
            List<String[]> candidates = new ArrayList<>();
            boolean mp3Ok = hasEncoder(ffmpeg, "libmp3lame");
            if (wantMp3 && mp3Ok) {
                // 用户选 MP3：先 MP3 再 FLAC
                candidates.add(new String[]{"mp3", "libmp3lame", "audio/mpeg"});
                candidates.add(new String[]{"flac", "flac", "audio/flac"});
            } else {
                // 默认/FLAC：先 FLAC 再 MP3
                candidates.add(new String[]{"flac", "flac", "audio/flac"});
                if (mp3Ok) candidates.add(new String[]{"mp3", "libmp3lame", "audio/mpeg"});
            }

            for (String[] c : candidates) {
                String ext = c[0];
                String encoder = c[1];
                String mime = c[2];
                File target = new File(musicDir, safeTitle + "." + ext);
                stage("正在转码为 " + ext.toUpperCase() + "（首次调用需几秒）");
                List<String> args = new ArrayList<>();
                args.add("-i"); args.add(raw.getAbsolutePath());
                args.add("-vn");
                args.add("-c:a"); args.add(encoder);
                if ("mp3".equals(ext)) {
                    // 码率由用户选择，控制文件体积（64k 省空间 → 320k 极高）；白名单校验
                    String br = safeBitrate(bitrate);
                    args.add("-b:a"); args.add(br);
                    // 老 MP3 播放器（手表/车载）兼容：ID3v2.3 + ID3v1 双写
                    args.add("-write_id3v1"); args.add("1");
                    args.add("-id3v2_version"); args.add("3");
                }
                if (safeTitle != null && safeTitle.length() > 0) {
                    args.add("-metadata"); args.add("title=" + safeTitle);
                }
                if (artist != null && artist.length() > 0) {
                    args.add("-metadata"); args.add("artist=" + artist);
                }
                args.add(target.getAbsolutePath());
                boolean ok = runFfmpeg(ffmpeg, args, 120000L);  // 单次转码最多 2 分钟
                if (ok && target.exists() && target.length() > 0) {
                    dest = target; outExt = ext; outMime = mime; usedEncoder = encoder;
                    break;
                } else {
                    target.delete();
                }
            }
        }

        if (dest == null) {
            // ffmpeg 不可用或全部失败：m4a 兜底
            dest = new File(musicDir, safeTitle + ".m4a");
            raw.renameTo(dest);
            outExt = "m4a"; outMime = "audio/mp4";
        } else {
            raw.delete();
        }
        try {
            out.put("dest", dest.getAbsolutePath());
            out.put("ext", outExt);
            out.put("mime", outMime);
            out.put("usedEncoder", usedEncoder);
            out.put("note", note);
            out.put("bitrate", "mp3".equals(outExt) ? safeBitrate(bitrate) : "");
        } catch (Exception e) {}
        return out;
    }

    /** 探测 ffmpeg 是否带某个编码器（结果缓存，只跑一次 -encoders） */
    private final Map<String, Boolean> encoderCache = new HashMap<>();
    private synchronized boolean hasEncoder(String ffmpeg, String name) {
        if (ffmpeg == null) return false;
        Boolean cached = encoderCache.get(name);
        if (cached != null) return cached;
        boolean ok = false;
        Process p = null;
        try {
            ProcessBuilder pb = new ProcessBuilder(ffmpeg, "-hide_banner", "-encoders");
            pb.redirectErrorStream(true);
            p = pb.start();
            BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream()));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
            br.close();
            p.waitFor();
            ok = sb.indexOf(name) >= 0;
            Log.i(TAG, "encoder probe " + name + " -> " + ok
                    + " (" + sb.length() + " chars) ver=" + ffmpeg);
        } catch (Exception e) {
            Log.w(TAG, "encoder probe failed: " + e.getMessage());
        } finally {
            if (p != null) try { p.destroy(); } catch (Exception ignore) {}
        }
        encoderCache.put(name, ok);
        return ok;
    }

    private String httpGet(String url, Map<String, String> headers) throws Exception {
        // 超时放宽 + 自动重试：手机网络下 B 站 API 首包常超过 15s，偶发超时很常见。
        int maxAttempts = 3;
        Exception lastEx = null;
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(30000);   // 30s 连接超时
                conn.setReadTimeout(40000);      // 40s 读超时
                conn.setRequestProperty("User-Agent", UA);
                conn.setRequestProperty("Referer", REFERER);
                conn.setRequestProperty("Accept", "*/*");
                if (headers != null) {
                    for (Map.Entry<String, String> e : headers.entrySet()) {
                        conn.setRequestProperty(e.getKey(), e.getValue());
                    }
                }
                int code = conn.getResponseCode();
                InputStream is = (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream();
                BufferedReader br = new BufferedReader(new InputStreamReader(is, "UTF-8"));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                br.close();
                conn.disconnect();
                return sb.toString();
            } catch (Exception e) {
                lastEx = e;
                Log.w(TAG, "httpGet attempt " + attempt + " failed: " + e.getMessage());
                if (attempt < maxAttempts) {
                    try { Thread.sleep(1500L * attempt); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
                }
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        // 重试后仍失败：把异常抛出去，前端会显示明确提示
        if (lastEx instanceof java.net.SocketTimeoutException) {
            throw new Exception("网络超时，请检查网络或稍后重试");
        }
        throw new Exception("请求失败：" + (lastEx != null ? lastEx.getMessage() : "未知错误"));
    }

    /** 从 view 接口拿 cid 和标题。 */
    private JSONObject getVideoInfo(String bvid) throws Exception {
        String url = "https://api.bilibili.com/x/web-interface/view?bvid=" + bvid;
        String resp = httpGet(url, null);
        JSONObject json = new JSONObject(resp);
        if (json.getInt("code") != 0) {
            throw new Exception("获取视频信息失败: code=" + json.getInt("code"));
        }
        JSONObject data = json.getJSONObject("data");
        JSONObject out = new JSONObject();
        out.put("cid", data.getLong("cid"));
        out.put("title", data.getString("title"));
        out.put("owner", data.getJSONObject("owner").getString("name"));
        out.put("pic", data.getString("pic"));
        return out;
    }

    /** 解析播放地址，返回音频流和视频流的直链。 */
    private JSONObject getPlayUrl(String bvid, long cid) throws Exception {
        String url = "https://api.bilibili.com/x/player/playurl?bvid=" + bvid
                + "&cid=" + cid + "&qn=80&fnval=16&fourk=1";
        String resp = httpGet(url, null);
        JSONObject json = new JSONObject(resp);
        if (json.getInt("code") != 0) {
            throw new Exception("获取播放地址失败: code=" + json.getInt("code"));
        }
        JSONObject data = json.getJSONObject("data");
        JSONObject dash = data.getJSONObject("dash");

        // 音频流（选最高码率），收集所有候选 URL。
        // 关键：baseUrl 常指向 mcdn.bilivideo.cn 节点，会「连上却不传数据」导致 Read timed out；
        // backupUrl 指向源站（会 302 到可用 CDN），实测稳定。所以候选列表里 backupUrl 优先。
        JSONArray audio = dash.getJSONArray("audio");
        JSONObject bestAudio = null;
        int bestAudioBr = -1;
        for (int i = 0; i < audio.length(); i++) {
            JSONObject a = audio.getJSONObject(i);
            int br = a.optInt("bandwidth", 0);
            if (br > bestAudioBr) {
                bestAudioBr = br;
                bestAudio = a;
            }
        }
        JSONArray audioUrls = collectStreamUrls(bestAudio);

        // 视频流（选最高清晰度），同样收集候选 URL
        JSONArray video = dash.getJSONArray("video");
        JSONObject bestVideo = null;
        int bestVideoBr = -1;
        for (int i = 0; i < video.length(); i++) {
            JSONObject v = video.getJSONObject(i);
            int br = v.optInt("bandwidth", 0);
            if (br > bestVideoBr) {
                bestVideoBr = br;
                bestVideo = v;
            }
        }
        JSONArray videoUrls = collectStreamUrls(bestVideo);

        JSONObject out = new JSONObject();
        // 兼容旧字段：audioUrl/videoUrl 取第一个候选
        out.put("audioUrl", audioUrls.length() > 0 ? audioUrls.optString(0) : null);
        out.put("videoUrl", videoUrls.length() > 0 ? videoUrls.optString(0) : null);
        out.put("audioUrls", audioUrls);
        out.put("videoUrls", videoUrls);
        out.put("audioBr", bestAudioBr);
        out.put("videoBr", bestVideoBr);
        return out;
    }

    /**
     * 从 dash 流对象收集所有可下载 URL，backupUrl 优先（源站更稳），baseUrl 兜底。
     * 去重后返回 JSONArray。
     */
    private JSONArray collectStreamUrls(JSONObject stream) {
        JSONArray result = new JSONArray();
        if (stream == null) return result;
        // backupUrl / backup_url 优先（源站，带 302 到可用 CDN）
        JSONArray backup = stream.optJSONArray("backupUrl");
        if (backup == null) backup = stream.optJSONArray("backup_url");
        if (backup != null) {
            for (int i = 0; i < backup.length(); i++) {
                String u = backup.optString(i, "");
                if (u != null && u.startsWith("http") && !contains(result, u)) result.put(u);
            }
        }
        // baseUrl 兜底
        String base = stream.optString("baseUrl", stream.optString("base_url", ""));
        if (base != null && base.startsWith("http") && !contains(result, base)) result.put(base);
        return result;
    }

    private boolean contains(JSONArray arr, String s) {
        for (int i = 0; i < arr.length(); i++) {
            if (s.equals(arr.optString(i))) return true;
        }
        return false;
    }

    private String sanitize(String name) {
        return name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
    }

    // MP3 码率白名单：只接受允许的档位，防止前端传任意值给 ffmpeg 造成异常；非法回落 128k
    private static final String[] ALLOWED_BITRATES = {"64k", "96k", "128k", "192k", "256k", "320k"};
    private String safeBitrate(String bitrate) {
        if (bitrate != null) {
            String b = bitrate.trim().toLowerCase();
            for (String allowed : ALLOWED_BITRATES) {
                if (allowed.equals(b)) return b;
            }
        }
        return "128k";
    }

    // 视频标题里的营销词/技术标签，提取歌名时去掉
    private static final String SONG_NOISE =
        "(?i)官方|完整版|高清|超清|4K|8K|1080P|720P|蓝光|MV|字幕版|纯享版|现场版|Live|Cover|翻唱|试听|百万级|录音棚|装备听|Hi-?Res|无损|杜比|Dolby|音源";

    /**
     * 从视频标题里提取干净的歌曲名（只留歌名，去掉营销词/技术标签/歌手前缀）。
     * 用于下载音频时的文件名和歌单显示名。
     * 例：
     *   【官方MV】周杰伦 - 青花瓷 (Live版)             -> 青花瓷
     *   百万级装备听《7 Years》- Lukas Graham [Hi-Res]  -> 7 Years
     *   《极限竞速：地平线6》开场曲「You」百万级录音棚试听 -> You
     *   Taylor Swift - Love Story (Official Video)     -> Love Story
     *   周深《起风了》                                   -> 起风了
     */
    public static String extractSongName(String title) {
        if (title == null) return null;
        String s = title.trim().replaceAll("\\.[^.]+$", ""); // 去扩展名
        if (s.isEmpty()) return s;

        // 1) 书名号里的短内容最可能是歌名：「」优先，其次《》（含冒号的常是游戏/专辑名，跳过）
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("「([^」]{1,40})」").matcher(s);
        while (m.find()) {
            String q = m.group(1).trim();
            if (q.isEmpty() || q.length() > 24) continue;
            String cleaned = cleanSongTail(q);
            if (cleaned.isEmpty()) continue;
            // 整段都是标签词（如「官方MV」）就不是歌名
            if (cleaned.replaceAll(SONG_NOISE, " ").trim().isEmpty()) continue;
            return cleaned;
        }
        m = java.util.regex.Pattern.compile("《([^》]{1,40})》").matcher(s);
        String bookCandidate = null;
        while (m.find()) {
            String q = m.group(1).trim();
            if (q.isEmpty() || q.length() > 24 || q.contains("：") || q.contains(":")) continue;
            String cleaned = cleanSongTail(q);
            if (cleaned.isEmpty() || cleaned.replaceAll(SONG_NOISE, " ").trim().isEmpty()) continue;
            if (bookCandidate == null || cleaned.length() < bookCandidate.length()) bookCandidate = cleaned;
        }
        if (bookCandidate != null) return bookCandidate;

        // 2) 去所有括号标注 + 噪音词，再按 "歌手 - 歌名" 取后段
        String work = s.replaceAll("[【\\[（(][^】\\]）)]{0,40}[】\\]）)]", " ")
                       .replaceAll("[《「][^》」]{0,40}[》」]", " ");
        work = work.replaceAll(SONG_NOISE, " ");
        String[] parts = work.split("\\s+[-—–~～]\\s+|\\s*[|｜]\\s+");
        String result = cleanSongTail(parts.length > 1 ? parts[parts.length - 1] : work);
        return result.isEmpty() ? s : result;
    }

    /** 清理歌名尾部的括号标注与首尾标点 */
    private static String cleanSongTail(String s) {
        String r = s.replaceAll("[【】\\[\\]（）()《》「」★☆]", " ")
                    .replaceAll("\\s+", " ").trim();
        return r.replaceAll("^[\\s\\-—–|｜:：.、,，]+|[\\s\\-—–|｜:：.、,，]+$", "").trim();
    }

    /** 把文件读成 base64 字符串（供 WebView 用 data URL 直接播放，绕过 file:// 访问限制）。 */
    private String fileToBase64(File f) throws Exception {
        byte[] data = new byte[(int) f.length()];
        java.io.FileInputStream fis = new java.io.FileInputStream(f);
        try {
            int off = 0;
            while (off < data.length) {
                int n = fis.read(data, off, data.length - off);
                if (n < 0) break;
                off += n;
            }
        } finally {
            fis.close();
        }
        return Base64.encodeToString(data, Base64.NO_WRAP);
    }

    /**
     * 把临时文件保存到公共媒体库（相册/文件管理器可见）。
     * audio → Music 目录；video → Movies 目录。
     * 返回保存后的公共路径（用于展示），失败则退回原私有路径。
     * 同时把 mediaUri（content:// URI，供 WebView 直接播放）写入 out。
     */
    private String saveToPublicMedia(File src, String fileName, boolean isAudio, JSONObject out) {
        try {
            String relPath = isAudio ? (Environment.DIRECTORY_MUSIC + "/音乐播放器")
                                     : (Environment.DIRECTORY_MOVIES + "/音乐播放器");
            // 根据扩展名决定 MIME 类型
            String mime;
            String lower = fileName.toLowerCase();
            if (!isAudio) {
                mime = "video/mp4";
            } else if (lower.endsWith(".mp3")) {
                mime = "audio/mpeg";
            } else if (lower.endsWith(".flac")) {
                mime = "audio/flac";
            } else if (lower.endsWith(".m4a")) {
                mime = "audio/mp4";
            } else {
                mime = "audio/mpeg";
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                // Android 10+：用 MediaStore，无需存储权限
                ContentResolver resolver = context.getContentResolver();
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
                values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, relPath);
                if (isAudio) {
                    values.put(MediaStore.Audio.Media.IS_MUSIC, 1);
                }
                Uri collection = isAudio ? MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                                         : MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                Uri uri = resolver.insert(collection, values);
                if (uri == null) return src.getAbsolutePath();
                OutputStream os = resolver.openOutputStream(uri);
                InputStream is = new java.io.FileInputStream(src);
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = is.read(buf)) != -1) os.write(buf, 0, n);
                is.close(); os.flush(); os.close();
                // content:// URI 供 WebView 直接播放
                out.put("mediaUri", uri.toString());
                return "Music/" + fileName;
            } else {
                // Android 9 及以下：直接写公共目录 + 触发媒体扫描
                File pubRoot = Environment.getExternalStoragePublicDirectory(
                        isAudio ? Environment.DIRECTORY_MUSIC : Environment.DIRECTORY_MOVIES);
                File appDir = new File(pubRoot, "音乐播放器");
                if (!appDir.exists()) appDir.mkdirs();
                File dest = new File(appDir, fileName);
                InputStream is = new java.io.FileInputStream(src);
                OutputStream os = new FileOutputStream(dest);
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = is.read(buf)) != -1) os.write(buf, 0, n);
                is.close(); os.flush(); os.close();
                MediaScannerConnection.scanFile(context, new String[]{dest.getAbsolutePath()}, null, null);
                out.put("mediaUri", "file://" + dest.getAbsolutePath());
                return dest.getAbsolutePath();
            }
        } catch (Exception e) {
            Log.e(TAG, "save to public media failed", e);
            return src.getAbsolutePath();
        }
    }

    /** 下载文件，回调进度。超时放宽 + 自动重试，返回最终文件路径。 */
    private String download(String url, File dest, ProgressCallback cb) throws Exception {
        return download(url, dest, cb, 0);
    }

    private String download(String url, File dest, ProgressCallback cb, int depth) throws Exception {
        if (depth > 5) throw new Exception("下载跳转次数过多，可能链接已失效");
        int maxAttempts = 3;
        Exception lastEx = null;
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            HttpURLConnection conn = null;
            InputStream in = null;
            OutputStream out = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(20000);
                // 关键：读超时从 180s 收到 45s。原来某个 CDN 节点「连上但不传数据」时要等 3 分钟
                // 才报错，用户体感就是「一直卡着」。45s 无数据即判失败，换下一个候选地址。
                conn.setReadTimeout(45000);
                conn.setRequestProperty("User-Agent", UA);
                conn.setRequestProperty("Referer", REFERER);
                conn.setRequestProperty("Accept", "*/*");

                int code = conn.getResponseCode();
                if (code >= 300 && code < 400) {
                    String loc = conn.getHeaderField("Location");
                    if (loc != null && !loc.equals(url)) {
                        return download(loc, dest, cb, depth + 1);
                    }
                    throw new Exception("下载重定向失败");
                }
                if (code != 200) {
                    throw new Exception("下载失败 HTTP " + code);
                }

                long total = conn.getContentLengthLong();
                in = new BufferedInputStream(conn.getInputStream());
                out = new FileOutputStream(dest);
                byte[] buf = new byte[64 * 1024];
                long downloaded = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (cancelled) {
                        throw new Exception("已取消");
                    }
                    out.write(buf, 0, n);
                    downloaded += n;
                    if (cb != null && total > 0) {
                        cb.onProgress(downloaded, total);
                    }
                }
                out.flush();
                return dest.getAbsolutePath();
            } catch (Exception e) {
                lastEx = e;
                if (dest.exists()) dest.delete(); // 删除不完整文件，下次重下
                Log.w(TAG, "download attempt " + attempt + "/" + maxAttempts + ": " + e.getMessage());
                if (cancelled) throw e; // 用户取消不再重试
                if (attempt < maxAttempts) {
                    try { Thread.sleep(1200L * attempt); } catch (InterruptedException ignore) { Thread.currentThread().interrupt(); }
                }
            } finally {
                if (in != null) try { in.close(); } catch (Exception ignore) {}
                if (out != null) try { out.close(); } catch (Exception ignore) {}
                if (conn != null) conn.disconnect();
            }
        }
        // 重试全部失败：转成中文友好提示
        if (lastEx instanceof java.net.SocketTimeoutException) {
            throw new Exception("网络超时，请切换 WiFi 或稍后重试");
        }
        throw new Exception("下载失败：" + (lastEx != null ? lastEx.getMessage() : "未知错误"));
    }

    /**
     * 遍历候选 URL 下载，第一个成功的即返回。全部失败抛最后一个异常。
     * 用于 B 站音频/视频流：baseUrl 节点可能卡死，backupUrl 源站可用。
     */
    private String downloadFirstSuccess(JSONArray urls, File dest, ProgressCallback cb) throws Exception {
        Exception lastEx = null;
        if (urls != null) {
            for (int i = 0; i < urls.length(); i++) {
                String u = urls.optString(i, "");
                if (u == null || !u.startsWith("http")) continue;
                try {
                    Log.i(TAG, "尝试下载地址 " + (i + 1) + "/" + urls.length() + ": " + u.split("/")[2]);
                    return download(u, dest, cb);
                } catch (Exception e) {
                    lastEx = e;
                    if (cancelled) throw e;
                    if (dest.exists()) dest.delete();
                    Log.w(TAG, "下载地址 " + (i + 1) + " 失败: " + e.getMessage());
                }
            }
        }
        if (lastEx != null) throw lastEx;
        throw new Exception("没有可用的下载地址");
    }

    /**
     * 解压/准备 ffmpeg 可执行文件（从 jniLibs 里复制到私有目录并赋予执行权限）。
     * 返回可执行的 ffmpeg 路径，失败返回 null。
     */
    private String prepareFfmpeg() {
        // ===== 方案1（关键修复）：从 nativeLibraryDir 取 =====
        // Android 10+ (targetSdk 29+) 有 W^X 保护，禁止执行 app 数据目录(filesDir)里的二进制，
        // 从 assets 复制到 filesDir 再执行的 ffmpeg 会失败（Permission denied）。
        // jniLibs 里的 libffmpeg.so 会被系统解压到 nativeLibraryDir（允许执行），这是可靠方式。
        try {
            String nativeDir = context.getApplicationInfo().nativeLibraryDir;
            if (nativeDir != null) {
                File lib = new File(nativeDir, "libffmpeg.so");
                if (lib.exists() && testFfmpeg(lib.getAbsolutePath())) {
                    Log.i(TAG, "ffmpeg from nativeLibraryDir: " + lib.getAbsolutePath());
                    return lib.getAbsolutePath();
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "nativeLibraryDir ffmpeg failed: " + e.getMessage());
        }

        // ===== 方案2（老设备兜底）：从 assets 复制到 filesDir =====
        try {
            File binDir = new File(context.getFilesDir(), "bin");
            if (!binDir.exists()) binDir.mkdirs();
            File ffmpeg = new File(binDir, "ffmpeg_v2");  // v2：带 libmp3lame 的新二进制，避免用到旧缓存
            if (ffmpeg.exists() && ffmpeg.canExecute()) {
                if (testFfmpeg(ffmpeg.getAbsolutePath())) {
                    return ffmpeg.getAbsolutePath();
                } else {
                    Log.w(TAG, "cached ffmpeg is broken, re-copying");
                    ffmpeg.delete();
                }
            }
            List<String> abis = new ArrayList<>();
            if (Build.SUPPORTED_ABIS != null) {
                for (String a : Build.SUPPORTED_ABIS) abis.add(a);
            }
            if (!abis.contains("arm64-v8a")) abis.add("arm64-v8a");
            if (!abis.contains("armeabi-v7a")) abis.add("armeabi-v7a");

            for (String abi : abis) {
                String assetPath = "ffmpeg/" + abi + "/ffmpeg";
                InputStream in = null;
                OutputStream out = null;
                try {
                    in = context.getAssets().open(assetPath);
                    out = new FileOutputStream(ffmpeg);
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                    out.flush();
                    in.close();
                    out.close();
                    ffmpeg.setExecutable(true, false);
                    if (testFfmpeg(ffmpeg.getAbsolutePath())) {
                        return ffmpeg.getAbsolutePath();
                    }
                } catch (Exception e) {
                    if (in != null) try { in.close(); } catch (Exception ignore) {}
                    if (out != null) try { out.close(); } catch (Exception ignore) {}
                    Log.w(TAG, "no ffmpeg for abi " + abi);
                }
            }
            Log.e(TAG, "no ffmpeg binary available for any abi");
            return null;
        } catch (Exception e) {
            Log.e(TAG, "prepare ffmpeg failed", e);
            return null;
        }
    }

    /** 测试 ffmpeg 能否运行（执行 -version，返回 exit code == 0）。带超时，避免探测本身把线程卡死。 */
    private boolean testFfmpeg(String ffmpegPath) {
        Process p = null;
        try {
            ProcessBuilder pb = new ProcessBuilder(ffmpegPath, "-version");
            pb.redirectErrorStream(true);
            p = pb.start();
            final Process fp = p;
            final StringBuilder sb = new StringBuilder();
            Thread reader = new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        BufferedReader br = new BufferedReader(new InputStreamReader(fp.getInputStream()));
                        String line;
                        while ((line = br.readLine()) != null) {
                            if (sb.length() < 500) sb.append(line).append('\n');
                        }
                    } catch (Exception ignore) {}
                }
            });
            reader.setDaemon(true);
            reader.start();
            boolean finished = p.waitFor(10, java.util.concurrent.TimeUnit.SECONDS);
            if (!finished) {
                try { p.destroyForcibly(); } catch (Exception ignore) {}
                Log.e(TAG, "ffmpeg -version 超时，判定不可用");
                return false;
            }
            int code = p.waitFor();
            if (code != 0) {
                Log.e(TAG, "ffmpeg -version failed (" + code + "): " + sb.toString());
            } else {
                Log.i(TAG, "ffmpeg ok: " + sb.toString().replace("\n", " "));
            }
            return code == 0;
        } catch (Exception e) {
            Log.e(TAG, "test ffmpeg failed", e);
            try { if (p != null) p.destroyForcibly(); } catch (Exception ignore) {}
            return false;
        }
    }

    /** 执行 ffmpeg 命令（阻塞，带硬超时）。返回是否成功。附带诊断信息（最后一次错误输出）用于定位。 */
    private String lastFfmpegError = "";
    private boolean runFfmpeg(String ffmpegPath, List<String> args) {
        return runFfmpeg(ffmpegPath, args, 180000L);
    }

    private boolean runFfmpeg(String ffmpegPath, List<String> args, long timeoutMs) {
        Process p = null;
        try {
            List<String> cmd = new ArrayList<>();
            cmd.add(ffmpegPath);
            cmd.add("-y");
            cmd.addAll(args);
            ProcessBuilder pb = new ProcessBuilder(cmd);
            pb.redirectErrorStream(true);
            p = pb.start();

            // 读输出的线程（独立跑，避免主线程阻塞在读流上）
            final Process fp = p;
            final StringBuilder sb = new StringBuilder();
            Thread reader = new Thread(new Runnable() {
                @Override public void run() {
                    try {
                        BufferedReader br = new BufferedReader(new InputStreamReader(fp.getInputStream()));
                        String line;
                        while ((line = br.readLine()) != null) {
                            if (sb.length() < 4000) sb.append(line).append('\n');
                        }
                    } catch (Exception ignore) {}
                }
            });
            reader.setDaemon(true);
            reader.start();

            // 关键：硬超时。ffmpeg 遇到异常输入会永久挂住，原来这里没有超时 → 界面一直转圈。
            boolean finished = p.waitFor(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS);
            if (!finished) {
                try { p.destroyForcibly(); } catch (Exception ignore) {}
                lastFfmpegError = "转码超时（超过 " + (timeoutMs / 1000) + " 秒），已强制结束";
                Log.e(TAG, lastFfmpegError);
                return false;
            }
            int code = p.waitFor();
            try { reader.join(1000); } catch (Exception ignore) {}
            String out = sb.toString();
            if (code != 0) {
                lastFfmpegError = out;
                Log.e(TAG, "ffmpeg exit " + code + ": " + out);
                return false;
            }
            return true;
        } catch (Exception e) {
            lastFfmpegError = e.toString();
            Log.e(TAG, "ffmpeg run failed", e);
            try { if (p != null) p.destroyForcibly(); } catch (Exception ignore) {}
            return false;
        }
    }

    public interface ProgressCallback {
        void onProgress(long downloaded, long total);
    }

    public interface ResultCallback {
        void onResult(JSONObject result);
    }

    /**
     * 下载音频。异步执行，通过 ResultCallback 回调结果。
     * mode: "audio" 只下音频；"video" 下视频+音频（视频流）。
     * audioFormat: 音频目标格式 "flac"（默认，无损）或 "mp3"。
     * bitrate: MP3 码率（64k/128k/192k/320k），仅 MP3 有效；非法值回落到 128k。
     */
    public void start(final String url, final String mode, final String audioFormat,
                      final String bitrate, final ResultCallback cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    cancelled = false;
                    stage("正在解析链接");
                    String bvid = extractBvid(url);

                    // 关键：下载到 getFilesDir() 私有目录（Capacitor convertFileSrc 能访问这里），
                    // 供 WebView 直接播放；之后再另存一份到公共媒体库供分享。
                    File dir = context.getFilesDir();
                    File musicDir = new File(dir, "downloads");
                    if (!musicDir.exists()) musicDir.mkdirs();
                    String ffmpeg = prepareFfmpeg();

                    if (bvid != null || isBilibili(url)) {
                        // ===== B 站：走官方接口（稳定）=====
                        if (bvid == null) {
                            String u = extractHttpUrl(url);
                            if (u != null) bvid = extractBvid(u);
                        }
                        if (bvid == null) {
                            cb.onResult(err("无法识别 B 站链接"));
                            return;
                        }
                        JSONObject info = getVideoInfo(bvid);
                        String title = info.getString("title");
                        long cid = info.getLong("cid");
                        stage("正在获取播放地址");
                        JSONObject urls = getPlayUrl(bvid, cid);
                        // 音频模式：文件名/歌单名只显示提取出的歌名，视频模式保留完整标题
                        String displayName = "audio".equals(mode) ? extractSongName(title) : title;
                        if (displayName == null || displayName.isEmpty()) displayName = title;
                        String safeTitle = sanitize(displayName);

                        if ("audio".equals(mode)) {
                            File raw = new File(musicDir, safeTitle + ".m4s");
                            // 用候选 URL 列表逐个尝试（backupUrl 源站优先，避开卡死的 mcdn 节点）
                            JSONArray audioUrls = urls.optJSONArray("audioUrls");
                            if (audioUrls == null || audioUrls.length() == 0) {
                                audioUrls = new JSONArray();
                                audioUrls.put(urls.getString("audioUrl"));
                            }
                            stage("正在下载音频流");
                            downloadFirstSuccess(audioUrls, raw, null);
                            stage("正在转码为 " + (audioFormat != null ? audioFormat.toUpperCase() : "FLAC"));
                            JSONObject ta = transcodeAudio(raw, musicDir, safeTitle, ffmpeg, audioFormat,
                                    info.optString("author", ""), bitrate);
                            File dest = new File(ta.getString("dest"));
                            String outExt = ta.getString("ext");
                            String outMime = ta.getString("mime");

                            JSONObject out = new JSONObject();
                            out.put("ok", true);
                            out.put("type", "audio");
                            out.put("title", displayName);
                            out.put("owner", info.optString("owner", ""));
                            out.put("pic", info.optString("pic", ""));
                            out.put("mime", outMime);
                            out.put("ext", outExt);
                            out.put("ffmpegAvailable", ffmpeg != null);
                            out.put("ffmpegPath", ffmpeg);
                            out.put("ffmpegError", lastFfmpegError);
                            out.put("usedEncoder", ta.optString("usedEncoder", ""));
                            out.put("note", ta.optString("note", ""));
                            out.put("bitrate", ta.optString("bitrate", ""));
                            out.put("privatePath", dest.getAbsolutePath());
                            String publicPath = saveToPublicMedia(dest, safeTitle + "." + outExt, true, out);
                            out.put("path", publicPath);
                            cb.onResult(out);
                        } else {
                            File vRaw = new File(musicDir, safeTitle + ".m4s.v");
                            File aRaw = new File(musicDir, safeTitle + ".m4s.a");
                            JSONArray videoUrls = urls.optJSONArray("videoUrls");
                            if (videoUrls == null || videoUrls.length() == 0) {
                                videoUrls = new JSONArray();
                                videoUrls.put(urls.getString("videoUrl"));
                            }
                            JSONArray audioUrls = urls.optJSONArray("audioUrls");
                            if (audioUrls == null || audioUrls.length() == 0) {
                                audioUrls = new JSONArray();
                                audioUrls.put(urls.getString("audioUrl"));
                            }
                            downloadFirstSuccess(videoUrls, vRaw, null);
                            downloadFirstSuccess(audioUrls, aRaw, null);
                            File vDest = new File(musicDir, safeTitle + ".mp4");
                            boolean merged = false;
                            if (ffmpeg != null) {
                                List<String> args = new ArrayList<>();
                                args.add("-i"); args.add(vRaw.getAbsolutePath());
                                args.add("-i"); args.add(aRaw.getAbsolutePath());
                                args.add("-c"); args.add("copy");
                                args.add("-movflags"); args.add("+faststart");
                                args.add(vDest.getAbsolutePath());
                                merged = runFfmpeg(ffmpeg, args);
                            }
                            if (!merged) { vRaw.renameTo(vDest); } else { vRaw.delete(); aRaw.delete(); }
                            JSONObject out = new JSONObject();
                            out.put("ok", true);
                            out.put("type", "video");
                            out.put("title", title);
                            out.put("note", merged ? "视频已保存到相册/文件管理器（含声音），可分享"
                                                  : "视频已保存（ffmpeg 不可用，可能无声音）");
                            String publicPath = saveToPublicMedia(vDest, safeTitle + ".mp4", false, out);
                            out.put("path", publicPath);
                            out.put("privatePath", vDest.getAbsolutePath());
                            cb.onResult(out);
                        }
                    } else {
                        // ===== 其他平台：公益聚合解析（尽力而为）=====
                        JSONObject gi = parseGeneric(url);
                        String title = gi.getString("title");
                        String cover = gi.optString("cover", "");
                        String author = gi.optString("author", "");
                        String videoUrl = gi.getString("videoUrl");
                        String displayName = "audio".equals(mode) ? extractSongName(title) : title;
                        if (displayName == null || displayName.isEmpty()) displayName = title;
                        String safeTitle = sanitize(displayName);

                        // 下载无水印 MP4 到私有目录
                        File raw = new File(musicDir, safeTitle + ".mp4");
                        download(videoUrl, raw, null);

                        if ("audio".equals(mode)) {
                            // 从 MP4 抽音频
                            stage("正在转码为 " + (audioFormat != null ? audioFormat.toUpperCase() : "FLAC"));
                            JSONObject ta = transcodeAudio(raw, musicDir, safeTitle, ffmpeg, audioFormat, author, bitrate);
                            File dest = new File(ta.getString("dest"));
                            String outExt = ta.getString("ext");
                            String outMime = ta.getString("mime");
                            JSONObject out = new JSONObject();
                            out.put("ok", true);
                            out.put("type", "audio");
                            out.put("title", displayName);
                            out.put("owner", author.isEmpty() ? "其他平台" : author);
                            out.put("pic", cover);
                            out.put("mime", outMime);
                            out.put("ext", outExt);
                            out.put("ffmpegAvailable", ffmpeg != null);
                            out.put("ffmpegError", lastFfmpegError);
                            out.put("usedEncoder", ta.optString("usedEncoder", ""));
                            out.put("note", ta.optString("note", ""));
                            out.put("bitrate", ta.optString("bitrate", ""));
                            out.put("privatePath", dest.getAbsolutePath());
                            String publicPath = saveToPublicMedia(dest, safeTitle + "." + outExt, true, out);
                            out.put("path", publicPath);
                            cb.onResult(out);
                        } else {
                            // 直接保存 MP4（无水印，已含声音）
                            JSONObject out = new JSONObject();
                            out.put("ok", true);
                            out.put("type", "video");
                            out.put("title", title);
                            out.put("owner", author);
                            out.put("pic", cover);
                            out.put("note", "视频已保存到相册/文件管理器（无水印），可分享");
                            String publicPath = saveToPublicMedia(raw, safeTitle + ".mp4", false, out);
                            out.put("path", publicPath);
                            out.put("privatePath", raw.getAbsolutePath());
                            cb.onResult(out);
                        }
                    }
                } catch (Exception e) {
                    Log.e(TAG, "download error", e);
                    cb.onResult(err(e.getMessage()));
                }
            }
        });
    }

    public void cancel() {
        cancelled = true;
    }

    private JSONObject err(String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", msg);
        } catch (Exception e) {}
        return o;
    }
}
