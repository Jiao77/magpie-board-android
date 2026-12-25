package com.magpie.monitor;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebMessage;
import android.webkit.WebView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

final class WebAppInterface {
    private static final Uri ASSET_ORIGIN = Uri.parse(MainActivity.ASSET_ORIGIN);
    private static final int MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
    private final Context context;
    private final SharedPreferences prefs;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(
            4, 4, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(16));
    private final WebView webView;
    private volatile boolean closed;

    WebAppInterface(Context context, WebView webView) {
        this.context = context.getApplicationContext();
        this.prefs = context.getSharedPreferences("magpie_monitor_prefs", Context.MODE_PRIVATE);
        this.webView = webView;
        executor.allowCoreThreadTimeOut(true);
    }

    private static boolean isConfigKey(String key) {
        return "magpie_profiles".equals(key) || "magpie_active_profile_id".equals(key)
                || "magpie_autorefresh".equals(key) || "magpie_redact_email".equals(key);
    }

    @JavascriptInterface
    public String loadConfig(String key, String defValue) {
        return isConfigKey(key) ? prefs.getString(key, defValue) : defValue;
    }

    @JavascriptInterface
    public void saveConfig(String key, String value) {
        if (isConfigKey(key) && value != null) prefs.edit().putString(key, value).apply();
    }

    @JavascriptInterface
    public void showToast(String message) {
        if (message != null && !closed) mainHandler.post(() -> {
            if (!closed) Toast.makeText(context, message, Toast.LENGTH_SHORT).show();
        });
    }

    @JavascriptInterface
    public void request(String id, String baseUrl, String path, String authorization) {
        if (closed || id == null || !id.matches("[0-9]{1,15}")) return;
        try {
            executor.execute(() -> executeRequest(id, baseUrl, path, authorization));
        } catch (RejectedExecutionException ignored) {
            reply(id, 0, "", "请求过多，请稍后重试");
        }
    }

    private static URI endpoint(String baseUrl, String path) {
        switch (path == null ? "" : path) {
            case "/":
            case "/v1/models":
            case "/v1/magpie/quotas":
            case "/v1/magpie/usage/requests?limit=50":
            case "/v1/magpie/usage?period=today":
            case "/v1/magpie/usage?period=7d":
            case "/v1/magpie/usage?period=30d": break;
            default: throw new IllegalArgumentException();
        }
        URI uri = URI.create(baseUrl == null ? "" : baseUrl);
        if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                || uri.getHost() == null || uri.getPort() == 0 || uri.getPort() > 65535 || uri.getRawUserInfo() != null
                || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException();
        }
        return URI.create(uri.toASCIIString() + path);
    }

    private void executeRequest(String id, String baseUrl, String path, String authorization) {
        HttpURLConnection connection = null;
        try {
            URI target = endpoint(baseUrl, path);
            connection = (HttpURLConnection) target.toURL().openConnection();
            connection.setRequestMethod("GET");
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(15000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            if (authorization != null && !authorization.isEmpty()) {
                connection.setRequestProperty("Authorization", authorization);
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                reply(id, status, "", null);
                return;
            }
            try (InputStream stream = connection.getInputStream()) {
                reply(id, status, readBody(stream), null);
            }
        } catch (SocketTimeoutException ignored) {
            reply(id, 0, "", "网关请求超时");
        } catch (BodyTooLargeException ignored) {
            reply(id, 0, "", "网关响应超过 4 MiB");
        } catch (IllegalArgumentException ignored) {
            reply(id, 0, "", "网关地址或请求参数无效");
        } catch (IOException ignored) {
            reply(id, 0, "", "无法连接网关，请检查网络、地址及 HTTPS 证书");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String readBody(InputStream stream) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] bytes = new byte[8192];
        int length;
        while ((length = stream.read(bytes)) != -1) {
            if (buffer.size() + length > MAX_RESPONSE_BYTES) throw new BodyTooLargeException();
            buffer.write(bytes, 0, length);
        }
        return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
    }

    private void reply(String id, int status, String data, String error) {
        if (closed) return;
        mainHandler.post(() -> {
            if (closed) return;
            try {
                JSONObject result = new JSONObject();
                result.put("type", "magpie-http-result");
                result.put("id", id);
                result.put("status", status);
                result.put("data", data);
                result.put("error", error == null ? JSONObject.NULL : error);
                webView.postWebMessage(new WebMessage(result.toString()), ASSET_ORIGIN);
            } catch (Exception ignored) {
                // The page may have been destroyed; pending JS calls also have a deadline.
            }
        });
    }

    void close() {
        closed = true;
        executor.shutdownNow();
        mainHandler.removeCallbacksAndMessages(null);
    }

    private static final class BodyTooLargeException extends IOException {}
}
