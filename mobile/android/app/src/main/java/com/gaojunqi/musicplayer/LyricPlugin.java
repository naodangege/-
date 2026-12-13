package com.gaojunqi.musicplayer;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 歌词插件：联网从网易云公开接口搜索歌曲并抓取 原文LRC + 中文翻译LRC。
 * 放在原生层是因为网易云接口不支持 CORS，WebView 直接 fetch 会被拦截。
 */
@CapacitorPlugin(name = "Lyric")
public class LyricPlugin extends Plugin {

    private static final String TAG = "LyricPlugin";
    private static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    /** 搜索关键词 → 返回 { ok, lyric, tlyric, name, artist }。keywords 可传多个候选，逐个尝试。 */
    @PluginMethod
    public void fetchLyric(PluginCall call) {
        final String keyword = call.getString("keyword", "");
        // 前端可传多个候选关键词
        java.util.List<String> keywords = new java.util.ArrayList<>();
        JSONArray kwArr = call.getArray("keywords");
        if (kwArr != null) {
            for (int i = 0; i < kwArr.length(); i++) {
                String k = kwArr.optString(i, "");
                if (k != null && !k.trim().isEmpty()) keywords.add(k.trim());
            }
        } else if (keyword != null && !keyword.trim().isEmpty()) {
            keywords.add(keyword.trim());
        }
        if (keywords.isEmpty()) {
            JSObject r = new JSObject();
            r.put("ok", false);
            r.put("error", "关键词为空");
            call.resolve(r);
            return;
        }
        executor.execute(new Runnable() {
            @Override
            public void run() {
                JSObject ret = new JSObject();
                String searchedName = "";
                try {
                    for (String kw : keywords) {
                        // 1) 搜索歌曲
                        String sUrl = "https://music.163.com/api/search/get/web?s="
                                + URLEncoder.encode(kw, "UTF-8")
                                + "&type=1&offset=0&limit=6";
                        String sResp = httpGet(sUrl);
                        JSONObject sj = new JSONObject(sResp);
                        JSONObject result = sj.optJSONObject("result");
                        JSONArray songs = result != null ? result.optJSONArray("songs") : null;
                        if (songs == null || songs.length() == 0) continue;

                        // 2) 遍历前几首，找第一首真正有 LRC 歌词的
                        for (int si = 0; si < songs.length(); si++) {
                            JSONObject song = songs.getJSONObject(si);
                            long id = song.optLong("id");
                            String name = song.optString("name", "");
                            String artist = "";
                            JSONArray artists = song.optJSONArray("artists");
                            if (artists == null) artists = song.optJSONArray("ar");
                            if (artists != null && artists.length() > 0) {
                                artist = artists.getJSONObject(0).optString("name", "");
                            }

                            String lUrl = "https://music.163.com/api/song/lyric?id=" + id + "&lv=1&kv=1&tv=-1";
                            String lResp = httpGet(lUrl);
                            JSONObject lj = new JSONObject(lResp);
                            String lyric = "";
                            String tlyric = "";
                            JSONObject lrcObj = lj.optJSONObject("lrc");
                            if (lrcObj != null) lyric = lrcObj.optString("lyric", "");
                            JSONObject tlrcObj = lj.optJSONObject("tlyric");
                            if (tlrcObj != null) tlyric = tlrcObj.optString("lyric", "");

                            // 有效歌词必须含时间轴标记 [mm:ss]
                            if (lyric.contains("[") && lyric.matches("(?s).*\\[\\d{1,3}:\\d{2}.*")) {
                                ret.put("ok", true);
                                ret.put("lyric", lyric);
                                ret.put("tlyric", tlyric);
                                ret.put("name", name);
                                ret.put("artist", artist);
                                ret.put("id", id);
                                call.resolve(ret);
                                return;
                            }
                        }
                    }
                    // 所有关键词、所有候选都没歌词（可能是纯音乐）
                    ret.put("ok", false);
                    ret.put("error", "未找到带歌词的版本（可能是纯音乐）");
                } catch (Exception e) {
                    ret.put("ok", false);
                    ret.put("error", e.getMessage() != null ? e.getMessage() : "歌词抓取失败");
                }
                call.resolve(ret);
            }
        });
    }

    private String httpGet(String url) throws Exception {
        HttpURLConnection conn = null;
        for (int attempt = 1; attempt <= 2; attempt++) {
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setRequestProperty("User-Agent", UA);
                conn.setRequestProperty("Referer", "https://music.163.com");
                int code = conn.getResponseCode();
                BufferedReader br = new BufferedReader(new InputStreamReader(
                        (code >= 200 && code < 300) ? conn.getInputStream() : conn.getErrorStream(), "UTF-8"));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
                br.close();
                return sb.toString();
            } catch (Exception e) {
                if (attempt == 2) throw e;
                try { Thread.sleep(800); } catch (InterruptedException ignore) {}
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        return "";
    }
}
