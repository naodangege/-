package com.gaojunqi.musicplayer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.view.KeyEvent;

/**
 * 系统媒体键的兜底入口。
 * 原生 MediaSession 激活时按键直接进 MainActivity 的 Callback；
 * 没激活（比如应用刚冷启动）时系统会广播到这里，我们再转给播放器。
 */
public class MediaButtonReceiver extends BroadcastReceiver {

    public static final String EXTRA_CMD = "mp_media_cmd";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_MEDIA_BUTTON.equals(intent.getAction())) return;
        KeyEvent key = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
        if (key == null) return;

        if (MainActivity.handleExternalKey(key)) return;

        // 应用还没起来：把这一下记住，拉起 MainActivity 后再执行
        String cmd = commandOf(key.getKeyCode());
        if (cmd == null) return;
        try {
            Intent it = new Intent(context, MainActivity.class);
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            it.putExtra(EXTRA_CMD, cmd);
            context.startActivity(it);
        } catch (Exception ignored) {
        }
    }

    public static String commandOf(int code) {
        switch (code) {
            case KeyEvent.KEYCODE_MEDIA_NEXT:
                return "next";
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                return "prev";
            case KeyEvent.KEYCODE_MEDIA_PLAY:
                return "play";
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
                return "pause";
            case KeyEvent.KEYCODE_HEADSETHOOK:
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                return "toggle";
            default:
                return null;
        }
    }
}
