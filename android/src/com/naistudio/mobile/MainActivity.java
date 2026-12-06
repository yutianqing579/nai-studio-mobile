package com.naistudio.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * A thin native shell around the web workbench.
 * The page is served from a private https origin so IndexedDB and other web storage behave
 * normally. The bridge only does what a page cannot: requests without CORS limits, saving
 * to the photo gallery, sharing, and picking files.
 */
public class MainActivity extends Activity {
    static final String HOST = "app.naistudio.local";
    static final String ORIGIN = "https://" + HOST;
    static final int REQ_FILES = 1001;
    static final int REQ_PERMISSION = 1002;

    WebView web;
    ValueCallback<Uri[]> fileCallback;
    final ExecutorService pool = Executors.newFixedThreadPool(4);
    File responseDir;
    final Map<String, HttpURLConnection> running = new HashMap<String, HttpURLConnection>();
    final Map<String, OutputStream> openFiles = new HashMap<String, OutputStream>();
    final Map<String, Uri> openUris = new HashMap<String, Uri>();
    String pendingShared;
    boolean pageReady;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        window.setStatusBarColor(Color.parseColor("#121214"));
        window.setNavigationBarColor(Color.parseColor("#121214"));

        responseDir = new File(getCacheDir(), "responses");
        responseDir.mkdirs();
        File[] stale = responseDir.listFiles();
        if (stale != null) for (File f : stale) f.delete();

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#121214"));
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        web.addJavascriptInterface(new Bridge(), "NativeBridge");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!HOST.equals(uri.getHost())) return null;
                return serve(uri.getPath());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (HOST.equals(uri.getHost())) return false;
                openExternal(uri.toString());
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                deliverShared();
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                String type = "*/*";
                String[] accept = params.getAcceptTypes();
                if (accept != null) {
                    boolean images = accept.length > 0;
                    for (String a : accept) {
                        if (a == null || !(a.startsWith("image/") || a.startsWith(".png") || a.startsWith(".jp") || a.startsWith(".webp"))) {
                            images = false;
                        }
                    }
                    if (images) type = "image/*";
                }
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(type);
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), REQ_FILES);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        handleIntent(getIntent());
        if (savedInstanceState == null) {
            web.loadUrl(ORIGIN + "/index.html");
        } else {
            web.restoreState(savedInstanceState);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
        deliverShared();
    }

    void handleIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (uri == null) return;
        try {
            byte[] bytes = readAll(getContentResolver().openInputStream(uri));
            pendingShared = Base64.encodeToString(bytes, Base64.NO_WRAP);
        } catch (Exception e) {
            pendingShared = null;
        }
    }

    void deliverShared() {
        if (!pageReady || pendingShared == null) return;
        final String data = pendingShared;
        pendingShared = null;
        web.postDelayed(new Runnable() {
            public void run() {
                web.evaluateJavascript("window.__onSharedImage && window.__onSharedImage(" + JSONObject.quote(data) + ")", null);
            }
        }, 600);
    }

    WebResourceResponse serve(String path) {
        try {
            if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
            if (path.contains("..")) return notFound();
            if (path.startsWith("/__resp/")) {
                String id = path.substring(8);
                if (!id.matches("[A-Za-z0-9_-]+")) return notFound();
                File f = new File(responseDir, id);
                if (!f.exists()) return notFound();
                WebResourceResponse r = new WebResourceResponse("application/octet-stream", null, new FileInputStream(f));
                r.setResponseHeaders(noCache());
                return r;
            }
            InputStream in = getAssets().open("www" + path);
            WebResourceResponse r = new WebResourceResponse(mime(path), mime(path).startsWith("text/") || path.endsWith(".js") || path.endsWith(".json") ? "utf-8" : null, in);
            r.setResponseHeaders(noCache());
            return r;
        } catch (IOException e) {
            return notFound();
        }
    }

    Map<String, String> noCache() {
        Map<String, String> h = new HashMap<String, String>();
        h.put("Cache-Control", "no-store");
        h.put("Access-Control-Allow-Origin", ORIGIN);
        return h;
    }

    WebResourceResponse notFound() {
        WebResourceResponse r = new WebResourceResponse("text/plain", "utf-8", new java.io.ByteArrayInputStream(new byte[0]));
        r.setStatusCodeAndReasonPhrase(404, "Not Found");
        return r;
    }

    static String mime(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        if (p.endsWith(".ttf")) return "font/ttf";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        return "application/octet-stream";
    }

    static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[65536];
        int n;
        try {
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        } finally {
            in.close();
        }
        return out.toByteArray();
    }

    void js(final String code) {
        web.post(new Runnable() {
            public void run() {
                web.evaluateJavascript(code, null);
            }
        });
    }

    void openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILES) {
            if (fileCallback == null) return;
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null && clip.getItemCount() > 0) {
                    result = new Uri[clip.getItemCount()];
                    for (int i = 0; i < clip.getItemCount(); i++) result[i] = clip.getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
            }
            fileCallback.onReceiveValue(result);
            fileCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("(window.__onBack && window.__onBack()) ? 'y' : 'n'", new ValueCallback<String>() {
            public void onReceiveValue(String value) {
                if (value == null || !value.contains("y")) {
                    moveTaskToBack(true);
                }
            }
        });
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (web != null && pageReady && level >= TRIM_MEMORY_RUNNING_LOW) {
            js("window.__onTrimMemory && window.__onTrimMemory(" + level + ")");
        }
    }

    @Override
    public void onLowMemory() {
        super.onLowMemory();
        if (web != null && pageReady) {
            js("window.__onTrimMemory && window.__onTrimMemory(80)");
        }
    }

    @Override
    protected void onDestroy() {
        pool.shutdownNow();
        if (web != null) web.destroy();
        super.onDestroy();
    }

    boolean needsLegacyPermission() {
        return Build.VERSION.SDK_INT < 29
                && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED;
    }

    /** Creates a file in the public Pictures or Download folder. Returns an output stream. */
    OutputStream createPublic(String name, String mime, boolean picture, Uri[] uriOut) throws IOException {
        String folder = "NAI Studio";
        if (Build.VERSION.SDK_INT >= 29) {
            ContentResolver resolver = getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH,
                    (picture ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS) + "/" + folder);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri collection = picture
                    ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                    : MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
            Uri uri = resolver.insert(collection, values);
            if (uri == null) throw new IOException("无法创建文件");
            uriOut[0] = uri;
            return resolver.openOutputStream(uri);
        }
        File dir = new File(Environment.getExternalStoragePublicDirectory(
                picture ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS), folder);
        dir.mkdirs();
        File file = new File(dir, name);
        int n = 1;
        String base = name.contains(".") ? name.substring(0, name.lastIndexOf('.')) : name;
        String ext = name.contains(".") ? name.substring(name.lastIndexOf('.')) : "";
        while (file.exists()) file = new File(dir, base + " (" + (n++) + ")" + ext);
        uriOut[0] = Uri.fromFile(file);
        return new FileOutputStream(file);
    }

    void finishPublic(Uri uri) {
        if (uri == null) return;
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            getContentResolver().update(uri, values, null, null);
        } else {
            Intent scan = new Intent(Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, uri);
            sendBroadcast(scan);
        }
    }

    class Bridge {
        @JavascriptInterface
        public String version() {
            try {
                return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }

        /** Starts a request. The result arrives through window.__nativeHttp(id, status, info, error). */
        @JavascriptInterface
        public void http(final String id, final String method, final String url,
                         final String headersJson, final String body, final int timeoutMs) {
            pool.execute(new Runnable() {
                public void run() {
                    HttpURLConnection conn = null;
                    try {
                        if (!id.matches("[A-Za-z0-9_-]+")) throw new IOException("bad id");
                        URL u = new URL(url);
                        if (!"https".equals(u.getProtocol())) throw new IOException("只支持 https 地址");
                        conn = (HttpURLConnection) u.openConnection();
                        synchronized (running) {
                            running.put(id, conn);
                        }
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(30000);
                        conn.setReadTimeout(timeoutMs > 0 ? timeoutMs : 180000);
                        conn.setRequestMethod(method);
                        JSONObject headers = new JSONObject(headersJson == null || headersJson.isEmpty() ? "{}" : headersJson);
                        Iterator<String> keys = headers.keys();
                        while (keys.hasNext()) {
                            String k = keys.next();
                            conn.setRequestProperty(k, headers.getString(k));
                        }
                        if (body != null && !body.isEmpty()) {
                            conn.setDoOutput(true);
                            conn.setFixedLengthStreamingMode(utf8Length(body));
                            OutputStreamWriter writer = new OutputStreamWriter(conn.getOutputStream(), "UTF-8");
                            int step = 16384;
                            for (int pos = 0, len = body.length(); pos < len; pos += step) {
                                writer.write(body, pos, Math.min(step, len - pos));
                            }
                            writer.flush();
                            writer.close();
                        }
                        int status = conn.getResponseCode();
                        InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                        File target = new File(responseDir, id);
                        FileOutputStream out = new FileOutputStream(target);
                        long total = 0;
                        if (in != null) {
                            byte[] buf = new byte[65536];
                            int n;
                            while ((n = in.read(buf)) > 0) {
                                out.write(buf, 0, n);
                                total += n;
                            }
                            in.close();
                        }
                        out.close();
                        JSONObject info = new JSONObject();
                        info.put("contentType", conn.getContentType() == null ? "" : conn.getContentType());
                        info.put("size", total);
                        js("window.__nativeHttp(" + JSONObject.quote(id) + "," + status + "," + info.toString() + ",null)");
                    } catch (Throwable e) {
                        String msg = e.getClass().getSimpleName() + ": " + (e.getMessage() == null ? "" : e.getMessage());
                        js("window.__nativeHttp(" + JSONObject.quote(id) + ",0,null," + JSONObject.quote(msg) + ")");
                    } finally {
                        synchronized (running) {
                            running.remove(id);
                        }
                        if (conn != null) conn.disconnect();
                    }
                }
            });
        }

        @JavascriptInterface
        public void abort(String id) {
            HttpURLConnection c;
            synchronized (running) {
                c = running.get(id);
            }
            if (c != null) c.disconnect();
        }

        @JavascriptInterface
        public void release(String id) {
            if (id != null && id.matches("[A-Za-z0-9_-]+")) new File(responseDir, id).delete();
        }

        /** Saves one image to Pictures/NAI Studio. Returns "ok", "permission" or an error. */
        @JavascriptInterface
        public String saveImage(String name, String base64, String mime) {
            if (needsLegacyPermission()) {
                requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_PERMISSION);
                return "permission";
            }
            Uri[] uri = new Uri[1];
            try {
                OutputStream out = createPublic(safeName(name), mime == null || mime.isEmpty() ? "image/png" : mime, true, uri);
                out.write(Base64.decode(base64, Base64.DEFAULT));
                out.close();
                finishPublic(uri[0]);
                return "ok";
            } catch (Throwable e) {
                return "error: " + e.getMessage();
            }
        }

        /** Chunked writing for large files such as backups (saved to Download/NAI Studio). */
        @JavascriptInterface
        public String fileOpen(String handle, String name, String mime) {
            return openPublicStream(handle, name, mime, false);
        }

        /** Chunked writing for large gallery images (saved to Pictures/NAI Studio). */
        @JavascriptInterface
        public String imageOpen(String handle, String name, String mime) {
            return openPublicStream(handle, name, mime, true);
        }

        private String openPublicStream(String handle, String name, String mime, boolean picture) {
            if (needsLegacyPermission()) {
                requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQ_PERMISSION);
                return "permission";
            }
            try {
                Uri[] uri = new Uri[1];
                OutputStream out = createPublic(safeName(name), mime == null || mime.isEmpty() ? (picture ? "image/png" : "application/octet-stream") : mime, picture, uri);
                synchronized (openFiles) {
                    openFiles.put(handle, out);
                    openUris.put(handle, uri[0]);
                }
                return "ok";
            } catch (Throwable e) {
                return "error: " + e.getMessage();
            }
        }

        @JavascriptInterface
        public String fileWrite(String handle, String base64) {
            OutputStream out;
            synchronized (openFiles) {
                out = openFiles.get(handle);
            }
            if (out == null) return "error: closed";
            try {
                out.write(Base64.decode(base64, Base64.DEFAULT));
                return "ok";
            } catch (Throwable e) {
                return "error: " + e.getMessage();
            }
        }

        @JavascriptInterface
        public String fileClose(String handle, boolean keep) {
            OutputStream out;
            Uri uri;
            synchronized (openFiles) {
                out = openFiles.remove(handle);
                uri = openUris.remove(handle);
            }
            try {
                if (out != null) out.close();
                if (keep) finishPublic(uri);
                else if (uri != null) {
                    if (Build.VERSION.SDK_INT >= 29) getContentResolver().delete(uri, null, null);
                    else if (uri.getPath() != null) new File(uri.getPath()).delete();
                }
                return "ok";
            } catch (Throwable e) {
                // A failed close/publish must not leave a partial file or IS_PENDING row behind.
                if (uri != null) {
                    try {
                        if (Build.VERSION.SDK_INT >= 29) getContentResolver().delete(uri, null, null);
                        else if (uri.getPath() != null) new File(uri.getPath()).delete();
                    } catch (Throwable ignored) { }
                }
                return "error: " + e.getMessage();
            }
        }

        @JavascriptInterface
        public String share(String name, String base64, String mime) {
            try {
                File dir = new File(getCacheDir(), "share");
                dir.mkdirs();
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) f.delete();
                String safe = safeName(name);
                File file = new File(dir, safe);
                FileOutputStream out = new FileOutputStream(file);
                out.write(Base64.decode(base64, Base64.DEFAULT));
                out.close();
                Uri uri = Uri.parse("content://com.naistudio.mobile.share/" + Uri.encode(safe));
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType(mime == null || mime.isEmpty() ? "image/png" : mime);
                send.putExtra(Intent.EXTRA_STREAM, uri);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                send.setClipData(ClipData.newRawUri(safe, uri));
                Intent chooser = Intent.createChooser(send, "分享");
                chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(chooser);
                return "ok";
            } catch (Throwable e) {
                return "error: " + e.getMessage();
            }
        }

        @JavascriptInterface
        public void copyText(String text) {
            final String t = text;
            runOnUiThread(new Runnable() {
                public void run() {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    cm.setPrimaryClip(ClipData.newPlainText("prompt", t));
                }
            });
        }

        @JavascriptInterface
        public String readClipboard() {
            final String[] result = {""};
            final Object lock = new Object();
            runOnUiThread(new Runnable() {
                public void run() {
                    try {
                        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                        if (cm.hasPrimaryClip() && cm.getPrimaryClip().getItemCount() > 0) {
                            CharSequence t = cm.getPrimaryClip().getItemAt(0).coerceToText(MainActivity.this);
                            result[0] = t == null ? "" : t.toString();
                        }
                    } catch (Throwable ignored) {
                    }
                    synchronized (lock) {
                        lock.notifyAll();
                    }
                }
            });
            synchronized (lock) {
                try {
                    lock.wait(1500);
                } catch (InterruptedException ignored) {
                }
            }
            return result[0];
        }

        @JavascriptInterface
        public void openUrl(String url) {
            if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) openExternal(url);
        }

        @JavascriptInterface
        public void keepScreenOn(final boolean on) {
            runOnUiThread(new Runnable() {
                public void run() {
                    if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        /** Short system haptic tick (long press picked up, drag started). Follows the phone's haptic setting. */
        @JavascriptInterface
        public void haptic() {
            runOnUiThread(new Runnable() {
                public void run() {
                    if (web != null) web.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
                }
            });
        }

        /** A very light tick for each step of a gesture, like a text handle moving. */
        @JavascriptInterface
        public void tick() {
            runOnUiThread(new Runnable() {
                public void run() {
                    if (web == null) return;
                    int kind = Build.VERSION.SDK_INT >= 27 ? HapticFeedbackConstants.TEXT_HANDLE_MOVE : HapticFeedbackConstants.CLOCK_TICK;
                    web.performHapticFeedback(kind);
                }
            });
        }

        @JavascriptInterface
        public void setBarColor(final String color) {
            runOnUiThread(new Runnable() {
                public void run() {
                    try {
                        int c = Color.parseColor(color);
                        getWindow().setStatusBarColor(c);
                        getWindow().setNavigationBarColor(c);
                        web.setBackgroundColor(c);
                        boolean light = Color.red(c) + Color.green(c) + Color.blue(c) > 384;
                        int flags = web.getSystemUiVisibility();
                        if (light) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        else flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        if (Build.VERSION.SDK_INT >= 26) {
                            if (light) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            else flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                        }
                        web.setSystemUiVisibility(flags);
                    } catch (Throwable ignored) {
                    }
                }
            });
        }
    }

    static long utf8Length(CharSequence s) {
        long bytes = 0;
        for (int i = 0, len = s.length(); i < len; i++) {
            char c = s.charAt(i);
            if (c < 0x80) bytes += 1;
            else if (c < 0x800) bytes += 2;
            else if (Character.isHighSurrogate(c) && i + 1 < len && Character.isLowSurrogate(s.charAt(i + 1))) {
                bytes += 4;
                i++;
            } else bytes += 3;
        }
        return bytes;
    }

    static String safeName(String name) {
        String n = name == null ? "image.png" : name.replaceAll("[\\\\/:*?\"<>|\\n\\r]", "_");
        if (n.length() > 120) n = n.substring(n.length() - 120);
        return n.isEmpty() ? "file" : n;
    }
}
