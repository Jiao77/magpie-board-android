package com.magpie.monitor;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Collections;

public class MainActivity extends Activity {
    static final String ASSET_ORIGIN = "https://appassets.androidplatform.net";
    private static final String INDEX_URL = ASSET_ORIGIN + "/index.html";
    private WebView webView;
    private WebAppInterface bridge;

    private final class AssetsClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return true;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String path = uri.getEncodedPath();
            if (!"GET".equals(request.getMethod()) || !"https".equals(uri.getScheme())
                    || !"appassets.androidplatform.net".equals(uri.getEncodedAuthority()) || path == null) {
                return notFound();
            }
            String mime;
            switch (path) {
                case "/index.html": mime = "text/html"; break;
                case "/css/app.css":
                case "/css/routing.css": mime = "text/css"; break;
                case "/js/core.js":
                case "/js/app.js": mime = "application/javascript"; break;
                default: return notFound();
            }
            if (request.isForMainFrame() != "/index.html".equals(path)) return notFound();
            try {
                return new WebResourceResponse(mime, "UTF-8", 200, "OK", Collections.singletonMap(
                        "Content-Security-Policy", "default-src 'none'; script-src 'self'; "
                                + "style-src 'self' 'unsafe-inline'; img-src 'self'; "
                                + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
                        getAssets().open(path.substring(1)));
            } catch (IOException ignored) {
                return notFound();
            }
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        int background = Color.parseColor("#0E0F12");
        getWindow().setStatusBarColor(background);
        getWindow().setNavigationBarColor(background);

        webView = new WebView(this);
        setContentView(webView);
        clearLegacyWebStorage();
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportZoom(false);
        settings.setTextZoom(100);
        webView.setBackgroundColor(background);

        bridge = new WebAppInterface(this, webView);
        webView.addJavascriptInterface(bridge, "AndroidBridge");
        webView.setWebViewClient(new AssetsClient());
        webView.loadUrl(INDEX_URL);
    }

    private void clearLegacyWebStorage() {
        // 1.x mirrored credentials into the WebView's file-origin storage. The native
        // preferences remain the source of truth and are not touched by this migration.
        SharedPreferences migration = getSharedPreferences("magpie_migrations", MODE_PRIVATE);
        if (!migration.getBoolean("cleared_web_storage_v2", false)) {
            WebStorage.getInstance().deleteAllData();
            migration.edit().putBoolean("cleared_web_storage_v2", true).apply();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.evaluateJavascript("window.setAndroidForeground && window.setAndroidForeground(true)", null);
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.evaluateJavascript("window.setAndroidForeground && window.setAndroidForeground(false)", null);
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript("Boolean(window.handleAndroidBack && window.handleAndroidBack())", handled -> {
            if (!"true".equals(handled) && !isFinishing()) super.onBackPressed();
        });
    }

    @Override
    protected void onDestroy() {
        if (bridge != null) bridge.close();
        if (webView != null) {
            webView.removeJavascriptInterface("AndroidBridge");
            setContentView(new android.widget.FrameLayout(this));
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
