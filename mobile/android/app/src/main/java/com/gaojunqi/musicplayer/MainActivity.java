package com.gaojunqi.musicplayer;

import android.Manifest;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.webkit.WebSettings;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

/**
 * 播放器主界面。
 *
 * 媒体键的两层保险：
 * 1) dispatchKeyEvent 抢在 WebView 之前处理 Activity 能收到的媒体键（老方案）。
 * 2) 原生 MediaSession 抢在系统层面处理耳机 / 蓝牙 / 锁屏媒体键（新方案）。
 *    配合网页通过 MediaButton 插件调用 syncMediaSession()，把原生会话激活。
 *
 * 耳机线控常见行为：单击播放/暂停，双击下一首，三击上一首。
 * 以前只把 HEADSETHOOK 当成"播放/暂停"，所以双击/三击永远切不了歌。
 */
public class MainActivity extends BridgeActivity {

    private static volatile MainActivity sInstance;

    private MediaSession mediaSession;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    // 线控连击统计
    private int hookClicks = 0;
    private long hookLastDown = 0;
    private final Runnable hookCommit = new Runnable() {
        @Override
        public void run() {
            int n = hookClicks;
            hookClicks = 0;
            if (n <= 0) return;
            if (n == 1) {
                runJs("window.__mpToggle&&window.__mpToggle()");
            } else if (n == 2) {
                runJs("window.__mpNext&&window.__mpNext()");
            } else {
                runJs("window.__mpPrev&&window.__mpPrev()");
            }
        }
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BiliDownloadPlugin.class);
        registerPlugin(LyricPlugin.class);
        registerPlugin(CoverOcrPlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(MediaCleanerPlugin.class);
        registerPlugin(MediaButtonPlugin.class);
        super.onCreate(savedInstanceState);
        sInstance = this;

        // 允许 WebView 播放本地媒体（base64 data URL / 本地文件），保证音频能正常播放
        WebView webView = getBridge().getWebView();
        // WebView 默认白底，页面加载前会闪一下白 → 设成首屏背景色
        webView.setBackgroundColor(0xFFDFF0F6);
        WebSettings settings = webView.getSettings();
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);

        initMediaSession();

        // 冷启动时收到的媒体键（应用没起来时由 MediaButtonReceiver 拉起并带来命令）
        String pending = getIntent() != null ? getIntent().getStringExtra(MediaButtonReceiver.EXTRA_CMD) : null;
        if (pending != null) runCommandLater(pending);

        requestStoragePermissionIfNeeded();
    }

    private void requestStoragePermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return; // 10+ 用 MediaStore，无需权限
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return; // 6 以下安装时已授权
        if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, 1001);
        }
    }

    // ===== 原生媒体会话：耳机 / 蓝牙 / 锁屏媒体键 =====
    private void initMediaSession() {
        try {
            mediaSession = new MediaSession(this, "com.gaojunqi.musicplayer.MediaSession");
            mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS
                    | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
            mediaSession.setCallback(new MediaSession.Callback() {
                @Override
                public boolean onMediaButtonEvent(Intent mediaButtonIntent) {
                    KeyEvent key = mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                    if (key != null) return processMediaKey(key);
                    return super.onMediaButtonEvent(mediaButtonIntent);
                }

                @Override public void onPlay() { runJs("window.__mpPlay&&window.__mpPlay()"); }
                @Override public void onPause() { runJs("window.__mpPause&&window.__mpPause()"); }
                @Override public void onSkipToNext() { runJs("window.__mpNext&&window.__mpNext()"); }
                @Override public void onSkipToPrevious() { runJs("window.__mpPrev&&window.__mpPrev()"); }
                @Override public void onStop() { runJs("window.__mpPause&&window.__mpPause()"); }
            });

            Intent mb = new Intent(this, MediaButtonReceiver.class);
            mb.setAction(Intent.ACTION_MEDIA_BUTTON);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            mediaSession.setMediaButtonReceiver(PendingIntent.getBroadcast(this, 0, mb, flags));
            setPlaybackState(false);
        } catch (Exception ignored) {
            mediaSession = null;
        }
    }

    /** 网页播放状态变化时调用：把原生会话激活并同步歌曲信息 */
    public void syncMediaSession(boolean playing, String title, String artist) {
        if (mediaSession == null) return;
        try {
            MediaMetadata.Builder meta = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title == null ? "" : title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artist == null ? "" : artist);
            mediaSession.setMetadata(meta.build());
            setPlaybackState(playing);
            // 一直保持激活，暂停时耳机按键也还会发给我们
            mediaSession.setActive(true);
        } catch (Exception ignored) {
        }
    }

    private void setPlaybackState(boolean playing) {
        if (mediaSession == null) return;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                | PlaybackState.ACTION_STOP;
        mediaSession.setPlaybackState(new PlaybackState.Builder()
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                        0, 1f, SystemClock.elapsedRealtime())
                .setActions(actions)
                .build());
    }

    // ===== 媒体键处理：Activity 收到的键 + 原生会话收到的键，都走这里 =====
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (isMediaKey(event.getKeyCode())) {
            processMediaKey(event);
            return true;   // 按下、抬起都吞掉，别让 WebView 再处理一次
        }
        return super.dispatchKeyEvent(event);
    }

    /** 供 MediaButtonReceiver 在进程还活着时直接转发 */
    public static boolean handleExternalKey(KeyEvent key) {
        MainActivity a = sInstance;
        if (a == null) return false;
        return a.processMediaKey(key);
    }

    private boolean processMediaKey(KeyEvent event) {
        if (event == null) return false;
        int code = event.getKeyCode();
        if (!isMediaKey(code)) return false;
        // 只处理按下；抬起也返回 true（已在上层吞掉）
        if (event.getAction() != KeyEvent.ACTION_DOWN || event.getRepeatCount() != 0) return true;

        switch (code) {
            case KeyEvent.KEYCODE_MEDIA_NEXT:
                cancelPendingHook();          // 系统已把连击解释成"下一首"，别再重复执行
                runJs("window.__mpNext&&window.__mpNext()");
                break;
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                cancelPendingHook();
                runJs("window.__mpPrev&&window.__mpPrev()");
                break;
            case KeyEvent.KEYCODE_MEDIA_PLAY:
                cancelPendingHook();
                runJs("window.__mpPlay&&window.__mpPlay()");
                break;
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
                cancelPendingHook();
                runJs("window.__mpPause&&window.__mpPause()");
                break;
            case KeyEvent.KEYCODE_HEADSETHOOK:
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                onHookClick();
                break;
            default:
                return false;
        }
        return true;
    }

    private void onHookClick() {
        long now = SystemClock.elapsedRealtime();
        if (hookClicks == 0 || now - hookLastDown > 700) hookClicks = 0;
        hookLastDown = now;
        hookClicks++;
        mainHandler.removeCallbacks(hookCommit);
        // 等 550ms 看是否还有第二下/第三下，再决定是播放暂停还是切歌
        mainHandler.postDelayed(hookCommit, 550);
    }

    private void cancelPendingHook() {
        if (hookClicks > 0) {
            hookClicks = 0;
            mainHandler.removeCallbacks(hookCommit);
        }
    }

    private boolean isMediaKey(int keyCode) {
        return keyCode == KeyEvent.KEYCODE_MEDIA_NEXT
                || keyCode == KeyEvent.KEYCODE_MEDIA_PREVIOUS
                || keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                || keyCode == KeyEvent.KEYCODE_MEDIA_PLAY
                || keyCode == KeyEvent.KEYCODE_MEDIA_PAUSE
                || keyCode == KeyEvent.KEYCODE_HEADSETHOOK;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent == null) return;
        String cmd = intent.getStringExtra(MediaButtonReceiver.EXTRA_CMD);
        if (cmd != null) runCommandLater(cmd);
    }

    private void runCommandLater(final String cmd) {
        mainHandler.postDelayed(new Runnable() {
            @Override public void run() { runCommand(cmd); }
        }, 900); // 等 WebView 把播放器 JS 加载完
    }

    private void runCommand(String cmd) {
        if ("next".equals(cmd)) runJs("window.__mpNext&&window.__mpNext()");
        else if ("prev".equals(cmd)) runJs("window.__mpPrev&&window.__mpPrev()");
        else if ("play".equals(cmd)) runJs("window.__mpPlay&&window.__mpPlay()");
        else if ("pause".equals(cmd)) runJs("window.__mpPause&&window.__mpPause()");
        else if ("toggle".equals(cmd)) runJs("window.__mpToggle&&window.__mpToggle()");
    }

    private void runJs(String code) {
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().evaluateJavascript(code, null);
            }
        } catch (Exception ignored) {
        }
    }

    // ===== 划掉窗口后不要继续响 =====
    // 从最近任务里划掉（或按返回键退出）时，WebView 里的 audio 默认还会接着播。
    // 在 onStop(isFinishing) 和 onDestroy 各停一次，确保真的停住。
    private void pauseAudio() {
        runJs("(function(){try{var a=document.getElementById('audio');if(a&&!a.paused){a.pause();}}catch(e){}})()");
    }

    @Override
    public void onStop() {
        super.onStop();
        if (isFinishing()) pauseAudio();
    }

    @Override
    public void onDestroy() {
        try {
            pauseAudio();
            // 最后一道保险：确认是要退出了，直接把 WebView 指到空白页，媒体一定停
            if (isFinishing() && getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().loadUrl("about:blank");
            }
            cancelPendingHook();
            if (mediaSession != null) {
                mediaSession.setActive(false);
                mediaSession.release();
                mediaSession = null;
            }
            if (sInstance == this) sInstance = null;
        } catch (Exception ignored) {
        }
        super.onDestroy();
    }
}
