package com.gaojunqi.musicplayer;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

@CapacitorPlugin(name = "BiliDownload")
public class BiliDownloadPlugin extends Plugin {

    private BiliDownloader downloader;

    @Override
    public void load() {
        if (downloader == null) {
            downloader = new BiliDownloader(getContext());
        }
        // 阶段进度推给前端，界面能显示「正在下载 / 正在转码」，不至于一直转圈不知在干嘛
        downloader.setStageCallback(new BiliDownloader.StageCallback() {
            @Override
            public void onStage(final String stage) {
                if (getActivity() != null) {
                    getActivity().runOnUiThread(new Runnable() {
                        @Override public void run() {
                            JSObject o = new JSObject();
                            o.put("stage", stage);
                            notifyListeners("stage", o);
                        }
                    });
                }
            }
        });
    }

    @PluginMethod
    public void download(PluginCall call) {
        final String url = call.getString("url", "");
        final String mode = call.getString("mode", "audio");
        final String audioFormat = call.getString("audioFormat", "flac");
        final String bitrate = call.getString("bitrate", "128k");

        if (downloader == null) {
            downloader = new BiliDownloader(getContext());
        }

        downloader.start(url, mode, audioFormat, bitrate, new BiliDownloader.ResultCallback() {
            @Override
            public void onResult(JSONObject result) {
                JSObject ret = new JSObject();
                try {
                    ret.put("ok", result.optBoolean("ok", false));
                    if (result.has("error")) ret.put("error", result.optString("error"));
                    if (result.has("type")) ret.put("type", result.optString("type"));
                    if (result.has("path")) ret.put("path", result.optString("path"));
                    if (result.has("title")) ret.put("title", result.optString("title"));
                    if (result.has("owner")) ret.put("owner", result.optString("owner"));
                    if (result.has("pic")) ret.put("pic", result.optString("pic"));
                    if (result.has("audioUrl")) ret.put("audioUrl", result.optString("audioUrl"));
                    if (result.has("note")) ret.put("note", result.optString("note"));
                    if (result.has("base64")) ret.put("base64", result.optString("base64"));
                    if (result.has("mime")) ret.put("mime", result.optString("mime"));
                    if (result.has("ext")) ret.put("ext", result.optString("ext"));
                    if (result.has("mediaUri")) ret.put("mediaUri", result.optString("mediaUri"));
                    if (result.has("privatePath")) ret.put("privatePath", result.optString("privatePath"));
                    if (result.has("ffmpegAvailable")) ret.put("ffmpegAvailable", result.optBoolean("ffmpegAvailable"));
                    if (result.has("ffmpegError")) ret.put("ffmpegError", result.optString("ffmpegError"));
                    if (result.has("usedEncoder")) ret.put("usedEncoder", result.optString("usedEncoder"));
                    if (result.has("bitrate")) ret.put("bitrate", result.optString("bitrate"));
                } catch (Exception e) {}
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        if (downloader != null) {
            downloader.cancel();
        }
        call.resolve();
    }
}
