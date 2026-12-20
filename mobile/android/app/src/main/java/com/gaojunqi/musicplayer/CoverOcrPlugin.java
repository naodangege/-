package com.gaojunqi.musicplayer;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONArray;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 封面文字识别插件：从封面图里读出真实歌名/歌手。
 *
 * 背景：B站下载来的音频，标题常被 UP 主写成噱头（如"俄语区爆火小曲|阿塞拜疆高富帅"），
 * 真实歌名（Kamin / EMIN / JONY）只印在封面图片上。从标题搜歌词必然 0 结果。
 * 本插件在播放时把封面图交给 ML Kit 离线 OCR，抽出拉丁/西里尔字母词，交给歌词搜索兜底。
 *
 * 用 com.google.mlkit:text-recognition 的 bundled 模型，离线可用、不依赖 Google Play 服务。
 */
@CapacitorPlugin(name = "CoverOcr")
public class CoverOcrPlugin extends Plugin {

    private static final String UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile TextRecognizer recognizer = null;

    /** 识别封面上的文字。入参 { url: 封面图片URL } 或 { base64: 图片dataURL }。
     *  返回 { ok, words:[...], raw }。words 是按出现顺序去重的拉丁/西里尔/中文短词。 */
    @PluginMethod
    public void recognizeCover(PluginCall call) {
        final String url = call.getString("url");
        final String base64 = call.getString("base64");
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Bitmap bmp = null;
                    if (base64 != null && base64.length() > 0) {
                        String data = base64.contains(",") ? base64.substring(base64.indexOf(',') + 1) : base64;
                        byte[] bytes = android.util.Base64.decode(data, android.util.Base64.DEFAULT);
                        bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    } else if (url != null && url.startsWith("http")) {
                        bmp = downloadBitmap(url);
                    }
                    if (bmp == null) {
                        JSObject r = new JSObject();
                        r.put("ok", false);
                        r.put("error", "封面图片不可用");
                        call.resolve(r);
                        return;
                    }
                    final Bitmap bitmap = bmp;
                    // ML Kit 识别必须回到主线程初始化/调用回调
                    getActivity().runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                if (recognizer == null) {
                                    recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
                                }
                                InputImage image = InputImage.fromBitmap(bitmap, 0);
                                recognizer.process(image)
                                    .addOnSuccessListener(visionText -> {
                                        String raw = visionText.getText();
                                        JSObject r = new JSObject();
                                        r.put("ok", true);
                                        r.put("raw", raw == null ? "" : raw);
                                        r.put("words", new JSONArray(extractWords(raw)));
                                        call.resolve(r);
                                    })
                                    .addOnFailureListener(e -> {
                                        JSObject r = new JSObject();
                                        r.put("ok", false);
                                        r.put("error", e.getMessage() != null ? e.getMessage() : "识别失败");
                                        call.resolve(r);
                                    });
                            } catch (Exception e) {
                                JSObject r = new JSObject();
                                r.put("ok", false);
                                r.put("error", e.getMessage() != null ? e.getMessage() : "识别初始化失败");
                                call.resolve(r);
                            }
                        }
                    });
                } catch (Exception e) {
                    JSObject r = new JSObject();
                    r.put("ok", false);
                    r.put("error", e.getMessage() != null ? e.getMessage() : "封面下载失败");
                    call.resolve(r);
                }
            }
        });
    }

    /** 从 OCR 文本里抽候选词：拉丁串、西里尔串、中文译名短词，去重保序，过滤噪音。
     *  封面常是 "K A M I N" / "E M I N · J O N Y" 这种分散艺术字，需按行重新拼成词。 */
    private static List<String> extractWords(String raw) {
        Set<String> out = new LinkedHashSet<>();
        if (raw == null || raw.isEmpty()) return new ArrayList<>(out);
        java.util.regex.Pattern noise = java.util.regex.Pattern.compile(
                "(?i)from|the|and|music|official|video|hd|hq|live|cover|remix|prod|www|com|http|版权|所有|演唱|作词|作曲|专辑|出品|发行");
        String[] lines = raw.split("[\\r\\n]+");
        for (String line : lines) {
            String s = line.trim();
            if (s.isEmpty()) continue;
            // 1) 连续字母串（正常排版）
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("[A-Za-z\\u0400-\\u04FF][A-Za-z0-9'\\u0400-\\u04FF]{1,29}")
                    .matcher(s);
            while (m.find()) {
                String w = m.group();
                if (w.length() >= 2 && !noise.matcher(w).find()) out.add(w);
            }
            // 2) 分散艺术字：把该行所有单字母按序拼起来（K A M I N -> KAMIN）
            StringBuilder sb = new StringBuilder();
            java.util.regex.Matcher single = java.util.regex.Pattern
                    .compile("[A-Za-z\\u0400-\\u04FF]").matcher(s);
            int letterCount = 0;
            while (single.find()) { sb.append(single.group()); letterCount++; }
            String compact = sb.toString();
            if (letterCount >= 3 && compact.length() <= 30 && !noise.matcher(compact).find()) {
                out.add(compact);
            }
            // 3) 中文 2-4 字（如"壁炉"）
            java.util.regex.Matcher zh = java.util.regex.Pattern.compile("[\\u4e00-\\u9fa5]{2,4}").matcher(s);
            while (zh.find()) {
                String w = zh.group();
                if (!noise.matcher(w).find()) out.add(w);
            }
        }
        // 4) 整张图兜底：西里尔混排（KAMИH 的 И 是西里尔字母）也拼一次
        String all = raw.replaceAll("[^A-Za-z\\u0400-\\u04FF]", "");
        if (all.length() >= 3 && all.length() <= 30 && !noise.matcher(all).find()) out.add(all);
        return new ArrayList<>(out);
    }

    private static Bitmap downloadBitmap(String url) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("User-Agent", UA);
            conn.setRequestProperty("Referer", "https://www.bilibili.com");
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return null;
            InputStream in = conn.getInputStream();
            try {
                return BitmapFactory.decodeStream(in);
            } finally {
                in.close();
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
