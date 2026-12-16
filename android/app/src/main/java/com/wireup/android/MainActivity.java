package com.wireup.android;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Message;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends Activity {
    private static final String TAG = "WireUp";
    private static final int REQUEST_FILE = 41;
    private static final int REQUEST_STORAGE = 42;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private LinuxRuntime runtime;
    private TerminalWebView web;
    private LinearLayout overlay;
    private TextView statusText;
    private TextView detailText;
    private ProgressBar progressBar;
    private Button retryButton;
    private LinearLayout keysBar;
    private Button ctrlButton;
    private Button altButton;
    private boolean loaded;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        runtime = LinuxRuntime.get(this);
        WebView.setWebContentsDebuggingEnabled(true);
        buildUi();
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 7);
        }
        RuntimeService.start(this);
        handler.post(poll);
    }

    // ── Layout ───────────────────────────────────────────────────────────

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#0b0d12"));

        FrameLayout stage = new FrameLayout(this);
        web = new TerminalWebView(this);
        web.setBackgroundColor(Color.parseColor("#0b0d12"));
        configureWebView(web);
        stage.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setGravity(Gravity.CENTER);
        overlay.setPadding(dp(28), dp(28), dp(28), dp(28));
        overlay.setBackgroundColor(Color.parseColor("#0b0d12"));
        TextView title = new TextView(this);
        title.setText("WireUp");
        title.setTextColor(Color.WHITE);
        title.setTextSize(28);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        overlay.addView(title);
        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(10));
        barLp.topMargin = dp(24);
        overlay.addView(progressBar, barLp);
        statusText = new TextView(this);
        statusText.setTextColor(Color.parseColor("#e6e8ee"));
        statusText.setTextSize(15);
        statusText.setGravity(Gravity.CENTER);
        statusText.setPadding(0, dp(16), 0, 0);
        overlay.addView(statusText);
        detailText = new TextView(this);
        detailText.setTextColor(Color.parseColor("#8a93a6"));
        detailText.setTextSize(12);
        detailText.setGravity(Gravity.CENTER);
        detailText.setPadding(0, dp(10), 0, 0);
        detailText.setText("Everything runs on this phone: a built-in Linux environment with the WireUp backend, the local agent and opencode.");
        overlay.addView(detailText);
        LinearLayout buttons = new LinearLayout(this);
        buttons.setGravity(Gravity.CENTER);
        buttons.setPadding(0, dp(20), 0, 0);
        retryButton = new Button(this);
        retryButton.setText("Retry");
        retryButton.setVisibility(View.GONE);
        retryButton.setOnClickListener(v -> { runtime.restartAsync(); RuntimeService.start(this); });
        buttons.addView(retryButton);
        Button logs = new Button(this);
        logs.setText("Show log");
        logs.setOnClickListener(v -> showLog());
        buttons.addView(logs);
        overlay.addView(buttons);
        stage.addView(overlay, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        root.addView(stage, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        root.addView(buildKeysBar(), new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        setContentView(root);
    }

    /** Termux-style extra keys for the Terminal and OpenCode tabs. */
    private View buildKeysBar() {
        HorizontalScrollView scroll = new HorizontalScrollView(this);
        scroll.setHorizontalScrollBarEnabled(false);
        scroll.setBackgroundColor(Color.parseColor("#151924"));
        keysBar = new LinearLayout(this);
        keysBar.setOrientation(LinearLayout.HORIZONTAL);
        scroll.addView(keysBar);

        addKey("☰", v -> showMenu(v));
        addKey("ESC", v -> web.sendKey(KeyEvent.KEYCODE_ESCAPE));
        addKey("TAB", v -> web.sendKey(KeyEvent.KEYCODE_TAB));
        ctrlButton = addKey("CTRL", v -> web.toggleCtrl());
        altButton = addKey("ALT", v -> web.toggleAlt());
        addKey("←", v -> web.sendKey(KeyEvent.KEYCODE_DPAD_LEFT));
        addKey("↓", v -> web.sendKey(KeyEvent.KEYCODE_DPAD_DOWN));
        addKey("↑", v -> web.sendKey(KeyEvent.KEYCODE_DPAD_UP));
        addKey("→", v -> web.sendKey(KeyEvent.KEYCODE_DPAD_RIGHT));
        addKey("HOME", v -> web.sendKey(KeyEvent.KEYCODE_MOVE_HOME));
        addKey("END", v -> web.sendKey(KeyEvent.KEYCODE_MOVE_END));
        addKey("PGUP", v -> web.sendKey(KeyEvent.KEYCODE_PAGE_UP));
        addKey("PGDN", v -> web.sendKey(KeyEvent.KEYCODE_PAGE_DOWN));
        for (String s : new String[]{"/", "-", "|", "~", "_", ":"}) {
            addKey(s, v -> web.sendText(s));
        }
        web.setModifierListener((ctrl, alt) -> {
            ctrlButton.setTextColor(ctrl ? Color.parseColor("#8ab4ff") : Color.parseColor("#e6e8ee"));
            altButton.setTextColor(alt ? Color.parseColor("#8ab4ff") : Color.parseColor("#e6e8ee"));
        });
        return scroll;
    }

    private Button addKey(String label, View.OnClickListener click) {
        Button b = new Button(this, null, android.R.attr.borderlessButtonStyle);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(Color.parseColor("#e6e8ee"));
        b.setTextSize(13);
        b.setMinWidth(dp(44));
        b.setMinimumWidth(dp(44));
        b.setPadding(dp(8), 0, dp(8), 0);
        b.setFocusable(false);
        b.setOnClickListener(click);
        keysBar.addView(b, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(40)));
        return b;
    }

    private void showMenu(View anchor) {
        PopupMenu menu = new PopupMenu(this, anchor);
        menu.getMenu().add(0, 1, 0, "Reload");
        menu.getMenu().add(0, 2, 1, "Show log");
        menu.getMenu().add(0, 3, 2, "Restart Linux environment");
        menu.getMenu().add(0, 4, 3, "Open in browser");
        menu.getMenu().add(0, 5, 4, "Stop and exit");
        menu.setOnMenuItemClickListener(item -> {
            switch (item.getItemId()) {
                case 1: web.reload(); return true;
                case 2: showLog(); return true;
                case 3:
                    loaded = false;
                    overlay.setVisibility(View.VISIBLE);
                    runtime.restartAsync();
                    RuntimeService.start(this);
                    return true;
                case 4: openExternal(LinuxRuntime.UI_ORIGIN + "/"); return true;
                case 5:
                    startService(new Intent(this, RuntimeService.class).setAction(RuntimeService.ACTION_STOP));
                    finishAndRemoveTask();
                    return true;
            }
            return false;
        });
        menu.show();
    }

    private void showLog() {
        TextView text = new TextView(this);
        text.setTypeface(Typeface.MONOSPACE);
        text.setTextSize(10);
        text.setTextIsSelectable(true);
        text.setPadding(dp(12), dp(12), dp(12), dp(12));
        String health = runtime.lastHealth();
        text.setText((health.isEmpty() ? "" : "health: " + health + "\n\n") + runtime.tailLog(12000));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(text);
        scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
        new AlertDialog.Builder(this)
                .setTitle("WireUp log")
                .setView(scroll)
                .setPositiveButton("Close", null)
                .show();
    }

    // ── Runtime state ────────────────────────────────────────────────────

    private final Runnable poll = new Runnable() {
        @Override
        public void run() {
            LinuxRuntime.State state = runtime.state();
            statusText.setText(runtime.message().isEmpty() ? "Preparing…" : runtime.message());
            int p = runtime.progress();
            progressBar.setIndeterminate(p < 0);
            if (p >= 0) progressBar.setProgress(p);
            retryButton.setVisibility(state == LinuxRuntime.State.FAILED ? View.VISIBLE : View.GONE);
            if (state == LinuxRuntime.State.RUNNING && !loaded) {
                loaded = true;
                web.loadUrl(LinuxRuntime.UI_ORIGIN + "/");
                overlay.setVisibility(View.GONE);
            } else if (state == LinuxRuntime.State.FAILED || state == LinuxRuntime.State.INSTALLING) {
                if (loaded) {
                    loaded = false;
                    overlay.setVisibility(View.VISIBLE);
                }
            }
            handler.postDelayed(this, 700);
        }
    };

    // ── WebView ──────────────────────────────────────────────────────────

    private static boolean isLocal(Uri uri) {
        String host = uri.getHost();
        return host != null && (host.equals("127.0.0.1") || host.equals("localhost"));
    }

    private void configureWebView(WebView view) {
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportMultipleWindows(true);
        s.setAllowFileAccess(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true);
        view.addJavascriptInterface(new DownloadBridge(), "WireUpAndroid");

        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isLocal(uri) || "blob".equals(uri.getScheme()) || "data".equals(uri.getScheme())) return false;
                openExternal(uri.toString());
                return true;
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Log.d(TAG, m.sourceId() + ":" + m.lineNumber() + " " + m.message());
                return true;
            }

            @Override
            public boolean onCreateWindow(WebView v, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                // window.open / target=_blank: sign-in pages of the local agent
                // open in a dialog (like the desktop's sign-in window); other
                // links open in the phone's browser.
                WebView probe = new WebView(MainActivity.this);
                probe.setWebViewClient(new WebViewClient() {
                    private boolean handled;

                    private void take(WebView pv, Uri uri) {
                        if (handled || uri == null || "about".equals(uri.getScheme())) return;
                        handled = true;
                        handleNewWindow(uri);
                        pv.stopLoading();
                        handler.post(pv::destroy);
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(WebView pv, WebResourceRequest request) {
                        take(pv, request.getUrl());
                        return true;
                    }

                    @Override
                    public void onPageStarted(WebView pv, String url, android.graphics.Bitmap favicon) {
                        take(pv, Uri.parse(url));
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(probe);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent intent = params.createIntent();
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(intent, "Choose a file"), REQUEST_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        view.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                String js = "(async()=>{try{const r=await fetch(" + org.json.JSONObject.quote(url) + ");const b=await r.blob();"
                        + "const fr=new FileReader();fr.onload=()=>WireUpAndroid.save(" + org.json.JSONObject.quote(name)
                        + ",b.type||" + org.json.JSONObject.quote(mimeType == null ? "" : mimeType)
                        + ",String(fr.result).split(',')[1]||'');fr.readAsDataURL(b);}catch(e){WireUpAndroid.fail(String(e));}})()";
                web.evaluateJavascript(js, null);
            } else if (isLocal(Uri.parse(url))) {
                String cookie = CookieManager.getInstance().getCookie(url);
                new Thread(() -> downloadLocal(url, cookie, name, mimeType)).start();
            } else {
                openExternal(url);
            }
        });
    }

    private void handleNewWindow(Uri uri) {
        if (isLocal(uri) && "/login".equals(uri.getPath())) {
            showSignIn(uri.toString());
        } else if (isLocal(uri)) {
            web.loadUrl(uri.toString());
        } else {
            openExternal(uri.toString());
        }
    }

    private void showSignIn(String url) {
        Dialog dialog = new Dialog(this, android.R.style.Theme_Material_NoActionBar);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        WebView signIn = new WebView(this);
        configureSignIn(signIn, dialog);
        dialog.setContentView(signIn);
        dialog.setOnDismissListener(d -> { signIn.destroy(); web.reload(); });
        dialog.show();
        signIn.loadUrl(url);
    }

    private void configureSignIn(WebView view, Dialog dialog) {
        WebSettings s = view.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                Uri uri = request.getUrl();
                // After sign-in the agent sends the browser back to the UI.
                if (isLocal(uri) && uri.getPort() == LinuxRuntime.UI_PORT) {
                    dialog.dismiss();
                    return true;
                }
                if (isLocal(uri)) return false;
                openExternal(uri.toString());
                return true;
            }
        });
    }

    private void openExternal(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "No app can open " + url, Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQUEST_FILE) {
            if (fileCallback != null) {
                fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data) != null
                        ? WebChromeClient.FileChooserParams.parseResult(resultCode, data)
                        : multiResult(resultCode, data));
                fileCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private static Uri[] multiResult(int resultCode, Intent data) {
        if (resultCode != RESULT_OK || data == null || data.getClipData() == null) return null;
        Uri[] uris = new Uri[data.getClipData().getItemCount()];
        for (int i = 0; i < uris.length; i++) uris[i] = data.getClipData().getItemAt(i).getUri();
        return uris;
    }

    // ── Downloads ────────────────────────────────────────────────────────

    private final class DownloadBridge {
        @JavascriptInterface
        public void save(String name, String mime, String base64) {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            saveBytes(name, mime, bytes);
        }

        @JavascriptInterface
        public void fail(String error) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, "Download failed: " + error, Toast.LENGTH_LONG).show());
        }
    }

    private void downloadLocal(String url, String cookie, String name, String mime) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            if (cookie != null) conn.setRequestProperty("Cookie", cookie);
            try (InputStream in = conn.getInputStream()) {
                java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                byte[] chunk = new byte[1 << 16];
                int n;
                while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
                saveBytes(name, mime, buf.toByteArray());
            }
        } catch (IOException e) {
            runOnUiThread(() -> Toast.makeText(this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Saves an export into Downloads/WireUp. */
    private void saveBytes(String name, String mime, byte[] bytes) {
        String safe = (name == null || name.isEmpty()) ? "wireup-download" : name.replaceAll("[\\\\/:*?\"<>|]", "_");
        String where;
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, safe);
                if (mime != null && !mime.isEmpty()) values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/WireUp");
                Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IOException("Downloads is not available");
                try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                    out.write(bytes);
                }
                where = "Downloads/WireUp/" + safe;
            } else {
                File dir;
                if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED) {
                    dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "WireUp");
                } else {
                    runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, REQUEST_STORAGE));
                    dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                }
                dir.mkdirs();
                File out = new File(dir, safe);
                try (OutputStream os = new FileOutputStream(out)) {
                    os.write(bytes);
                }
                where = out.getAbsolutePath();
            }
            String msg = "Saved " + where;
            runOnUiThread(() -> Toast.makeText(this, msg, Toast.LENGTH_LONG).show());
        } catch (IOException | RuntimeException e) {
            runOnUiThread(() -> Toast.makeText(this, "Could not save " + safe + ": " + e.getMessage(), Toast.LENGTH_LONG).show());
        }
    }

    // ── Lifecycle ────────────────────────────────────────────────────────

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(poll);
        super.onDestroy();
    }
}
