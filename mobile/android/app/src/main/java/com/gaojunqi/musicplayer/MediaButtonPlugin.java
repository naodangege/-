package com.gaojunqi.musicplayer;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 让网页播放器把"正在播放 / 暂停 / 歌曲信息"同步给原生媒体会话。
 * 只有原生 MediaSession 处于激活状态，耳机线控、蓝牙耳机、锁屏媒体键才会把按键发给我们。
 */
@CapacitorPlugin(name = "MediaButton")
public class MediaButtonPlugin extends Plugin {

    @PluginMethod
    public void sync(PluginCall call) {
        Boolean playingObj = call.getBoolean("playing");
        boolean playing = playingObj != null && playingObj;
        String title = call.getString("title", "");
        String artist = call.getString("artist", "");
        if (getActivity() instanceof MainActivity) {
            ((MainActivity) getActivity()).syncMediaSession(playing, title, artist);
        }
        call.resolve();
    }
}
