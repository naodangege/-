package com.gaojunqi.musicplayer;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 彻底删除插件。
 *
 * 下载的歌会写进系统媒体库（Music/音乐播放器 目录），只删 App 里的副本是不够的 ——
 * 手机文件管理器和系统音乐 App 里还会留着一份。这个插件负责把媒体库里的那条记录真正删掉，
 * 删完后文件管理器和相册/音乐列表里都不会再出现。
 */
@CapacitorPlugin(name = "MediaCleaner")
public class MediaCleanerPlugin extends Plugin {

    private static final String TAG = "MediaCleaner";

    /**
     * 删除一条媒体记录。
     * 参数：uri（content:// 或 file://，可空）、name（文件名，作为兜底查找依据）
     */
    @PluginMethod
    public void deleteAudio(PluginCall call) {
        String uriStr = call.getString("uri");
        String name = call.getString("name");
        String err = "";
        boolean ok = false;

        // 路径一：有 URI 就直接删（App 自己建的文件，同一包名下允许直接删）
        if (uriStr != null && !uriStr.isEmpty()) {
            try {
                int n = getContext().getContentResolver().delete(Uri.parse(uriStr), null, null);
                if (n > 0) ok = true;
                else err = "uri_deleted_0";
            } catch (Exception e) {
                err = e.getClass().getSimpleName();
                Log.w(TAG, "delete by uri failed: " + uriStr, e);
            }
        }

        // 路径二：老版本下载的歌没存 URI，按文件名在公共目录里翻出来删
        if (!ok && name != null && !name.isEmpty()) {
            boolean found = deleteByName(name);
            if (found) ok = true;
            else if (err.isEmpty()) err = "not_in_media_store";
        }

        JSObject ret = new JSObject();
        ret.put("ok", ok);
        if (!ok) ret.put("error", err);
        call.resolve(ret);
    }

    /** 在 Music/音乐播放器（或 Movies/音乐播放器）里按文件名查并删除 */
    private boolean deleteByName(String name) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false;

        ContentResolver resolver = getContext().getContentResolver();
        boolean isVideo = name.toLowerCase().matches(".*\\.(mp4|mkv|webm|mov)$");
        Uri collection = isVideo
                ? MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                : MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        String rel = (isVideo ? "Movies" : "Music") + "/音乐播放器";

        // 同名文件系统会自动改名成「歌名 (1).flac」，所以带上这个前缀兜底
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String sel = "(" + MediaStore.MediaColumns.DISPLAY_NAME + "=? OR "
                + MediaStore.MediaColumns.DISPLAY_NAME + " LIKE ?) AND "
                + MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ?";
        String[] args = new String[]{name, base + " (%", rel + "%"};

        Cursor c = null;
        boolean ok = false;
        try {
            c = resolver.query(collection, new String[]{MediaStore.MediaColumns._ID}, sel, args, null);
            while (c != null && c.moveToNext()) {
                Uri u = ContentUris.withAppendedId(collection, c.getLong(0));
                try {
                    if (resolver.delete(u, null, null) > 0) ok = true;
                } catch (Exception e) {
                    Log.w(TAG, "delete row failed: " + u, e);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "query media store failed", e);
        } finally {
            if (c != null) c.close();
        }
        return ok;
    }
}
