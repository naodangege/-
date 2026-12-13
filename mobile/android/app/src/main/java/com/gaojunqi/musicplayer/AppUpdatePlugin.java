package com.gaojunqi.musicplayer;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 应用内自更新插件：下载新 APK 到缓存目录，下载完成后拉起系统安装器。
 * 用户只需点「安装」确认，无需去浏览器找链接、找文件。
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    private static final String TAG = "AppUpdate";
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    /** 检测是否允许安装未知来源（Android 8+） */
    @PluginMethod
    public void canInstall(PluginCall call) {
        JSObject ret = new JSObject();
        boolean ok = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ok = getContext().getPackageManager().canRequestPackageInstalls();
        }
        ret.put("ok", ok);
        call.resolve(ret);
    }

    /** 打开 App 内的「用户建议」页（公开建议墙，所有人可见） */
    @PluginMethod
    public void openSuggest(PluginCall call) {
        try {
            Intent intent = new Intent(getContext(), SuggestionActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            Log.e(TAG, "open suggest failed", e);
            call.reject("打开建议页失败：" + e.getMessage());
        }
    }

    /** 跳转到「允许安装未知应用」设置页 */
    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName()));
                getActivity().startActivity(intent);
            }
        } catch (Exception e) {
            Log.e(TAG, "open install settings failed", e);
        }
        call.resolve();
    }

    /**
     * 下载 APK 并安装。
     * 参数 url: APK 直链；fileName: 保存文件名（可选）。
     * 通过 call.resolve 回调 {ok, message}；下载进度用 JS 回调 notifyListeners("downloadProgress")。
     */
    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        final String url = call.getString("url", "");
        if (url == null || !url.startsWith("http")) {
            JSObject r = new JSObject();
            r.put("ok", false);
            r.put("error", "下载地址无效");
            call.resolve(r);
            return;
        }
        // 保存 call 以便下载完成后 resolve
        call.setKeepAlive(true);
        final PluginCall finalCall = call;
        executor.execute(new Runnable() {
            @Override
            public void run() {
                File apk = null;
                try {
                    // 下载到 cache 目录（file_paths.xml 已映射 cache-path）
                    File cacheDir = new File(getContext().getCacheDir(), "update");
                    if (!cacheDir.exists()) cacheDir.mkdirs();
                    apk = new File(cacheDir, "app-update.apk");
                    if (apk.exists()) apk.delete();

                    download(url, apk);

                    // 下载完成，拉起安装
                    installApk(apk);

                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("message", "下载完成，正在打开安装界面");
                    finalCall.resolve(ret);
                } catch (Exception e) {
                    Log.e(TAG, "download/install failed", e);
                    JSObject ret = new JSObject();
                    ret.put("ok", false);
                    ret.put("error", e.getMessage() != null ? e.getMessage() : "更新失败");
                    finalCall.resolve(ret);
                }
            }
        });
    }

    private void download(String url, File dest) throws Exception {
        HttpURLConnection conn = null;
        InputStream in = null;
        OutputStream out = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(120000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0");
            int code = conn.getResponseCode();
            if (code != 200) throw new Exception("下载失败 HTTP " + code);

            long total = conn.getContentLengthLong();
            in = new BufferedInputStream(conn.getInputStream());
            out = new FileOutputStream(dest);
            byte[] buf = new byte[64 * 1024];
            long downloaded = 0;
            int n;
            int lastPct = -1;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
                downloaded += n;
                if (total > 0) {
                    int pct = (int) (downloaded * 100 / total);
                    if (pct != lastPct && pct % 5 == 0) {
                        lastPct = pct;
                        JSObject prog = new JSObject();
                        prog.put("percent", pct);
                        notifyListeners("downloadProgress", prog);
                    }
                }
            }
            out.flush();
            if (dest.length() < 100000) throw new Exception("下载文件过小，可能失败");
        } finally {
            if (in != null) try { in.close(); } catch (Exception ignore) {}
            if (out != null) try { out.close(); } catch (Exception ignore) {}
            if (conn != null) conn.disconnect();
        }
    }

    private void installApk(File apk) {
        Intent intent = new Intent(Intent.ACTION_VIEW);
        Uri uri;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            uri = FileProvider.getUriForFile(getContext(),
                    getContext().getPackageName() + ".fileprovider", apk);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } else {
            uri = Uri.fromFile(apk);
        }
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
    }
}
