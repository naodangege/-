package com.gaojunqi.musicplayer;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * App 内的「用户建议」页：打开公开的建议墙网页。
 * 用原生 WebView 承载，读者提交完可以点左上角返回，不会跳出 App。
 */
public class SuggestionActivity extends Activity {

    public static final String SUGGEST_URL = "https://w-rtx1gfnk.24hw.cn/URtqMKLnUrZa#feedback";

    private WebView web;

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().setBackgroundDrawableResource(R.color.splash_bg);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#f5fafc"));

        // 顶部返回栏
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#2fa9c9"));
        bar.setPadding(dp(14), dp(30), dp(14), dp(10));

        TextView back = new TextView(this);
        back.setText("← 返回");
        back.setTextColor(Color.WHITE);
        back.setTextSize(15);
        back.setPadding(dp(4), dp(6), dp(12), dp(6));
        back.setOnClickListener(v -> finish());

        TextView title = new TextView(this);
        title.setText("用户建议");
        title.setTextColor(Color.WHITE);
        title.setTextSize(16);
        title.setPadding(dp(6), 0, 0, 0);

        bar.addView(back);
        bar.addView(title);
        root.addView(bar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        web.setBackgroundColor(Color.parseColor("#f5fafc"));
        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient());

        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        web.loadUrl(SUGGEST_URL);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        try {
            if (web != null) {
                web.loadUrl("about:blank");
                web.destroy();
            }
        } catch (Exception ignore) {}
        super.onDestroy();
    }
}
