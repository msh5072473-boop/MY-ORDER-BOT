package com.bsorderautomation.app;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.appcompat.app.AppCompatActivity;

import org.json.JSONObject;

import java.io.OutputStreamWriter;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Owner control app.
 *
 * Responsibilities stay small and native: connect to the owner's server,
 * run first-time setup (setup code + a new strong password), log in with the
 * owner password, and then show the server's dashboard (Dashboard, Orders,
 * Automation, Test Mode, Settings, Website API, Logs) inside the app.
 *
 * All purchasing happens on the server, so orders keep processing even when
 * this phone is switched off.
 */
public class MainActivity extends AppCompatActivity {

    private EditText serverUrlInput;
    private TextView statusText;
    private TextView errorText;
    private LinearLayout setupBox;
    private LinearLayout loginBox;
    private ProgressBar progressBar;
    private ScrollView loginScroll;
    private LinearLayout dashboardBox;
    private WebView webView;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        serverUrlInput = findViewById(R.id.serverUrlInput);
        statusText = findViewById(R.id.statusText);
        errorText = findViewById(R.id.authErrorText);
        setupBox = findViewById(R.id.setupBox);
        loginBox = findViewById(R.id.loginBox);
        progressBar = findViewById(R.id.progressBar);
        loginScroll = findViewById(R.id.loginScroll);
        dashboardBox = findViewById(R.id.dashboardBox);
        webView = findViewById(R.id.dashboardWebView);

        String savedUrl = getSharedPreferences("bs_app", Context.MODE_PRIVATE)
                .getString("server_url", "");
        if (savedUrl != null && !savedUrl.isEmpty()) {
            serverUrlInput.setText(savedUrl);
        }

        findViewById(R.id.checkServerBtn).setOnClickListener(v -> checkServer());
        findViewById(R.id.setupBtn).setOnClickListener(v -> doSetup());
        findViewById(R.id.loginBtn).setOnClickListener(v -> doLogin());
        findViewById(R.id.unlockBtn).setOnClickListener(v -> doUnlock());
        findViewById(R.id.refreshBtn).setOnClickListener(v -> webView.reload());
        findViewById(R.id.logoutBtn).setOnClickListener(v -> logout());

        configureWebView();

        // If we already have a server saved, probe it once so returning
        // owners land straight on the login form.
        if (savedUrl != null && !savedUrl.isEmpty()) {
            checkServer();
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setSupportZoom(true);
        webView.getSettings().setBuiltInZoomControls(true);
        webView.getSettings().setDisplayZoomControls(false);
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient());
    }

    // ------------------------------------------------------------------
    // Server communication (plain HttpURLConnection, no extra dependency)
    // ------------------------------------------------------------------

    private String normalizedServerUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        while (value.endsWith("/")) {
            value = value.substring(0, value.length() - 1);
        }
        if (value.isEmpty()) return null;
        if (!value.startsWith("http://") && !value.startsWith("https://")) {
            value = "https://" + value;
        }
        try {
            URL u = new URL(value);
            if (u.getHost() == null || u.getHost().isEmpty()) return null;
            String out = u.toString();
            while (out.endsWith("/")) {
                out = out.substring(0, out.length() - 1);
            }
            return out;
        } catch (Exception e) {
            return null;
        }
    }

    private static class HttpResult {
        final int code;
        final String body;

        HttpResult(int code, String body) {
            this.code = code;
            this.body = body;
        }
    }

    private HttpResult http(String method, String path, JSONObject jsonBody, String baseUrl)
            throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(baseUrl + path).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(20000);
        conn.setRequestProperty("Accept", "application/json");
        if (jsonBody != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
        }
        conn.setInstanceFollowRedirects(true);
        if (jsonBody != null) {
            try (OutputStreamWriter writer = new OutputStreamWriter(
                    conn.getOutputStream(), StandardCharsets.UTF_8)) {
                writer.write(jsonBody.toString());
            }
        }
        int code = conn.getResponseCode();
        java.io.InputStream stream = code >= 200 && code < 400
                ? conn.getInputStream() : conn.getErrorStream();
        String text = stream == null ? "" : new String(stream.readAllBytes(), StandardCharsets.UTF_8);
        conn.disconnect();
        return new HttpResult(code, text);
    }

    private String errorMessage(String body, String fallback) {
        try {
            return new JSONObject(body).optString("error", fallback);
        } catch (Exception e) {
            return fallback;
        }
    }

    private void setBusy(boolean busy) {
        progressBar.setVisibility(busy ? View.VISIBLE : View.GONE);
    }

    private void showError(String message) {
        errorText.setText(message);
    }

    private void showNetworkError() {
        setBusy(false);
        statusText.setText("");
        showError("Could not reach the server. Check the address and your internet connection.");
    }

    // ------------------------------------------------------------------
    // Flow: check server -> setup OR login -> dashboard
    // ------------------------------------------------------------------

    private void checkServer() {
        final String base = normalizedServerUrl(serverUrlInput.getText().toString());
        if (base == null) {
            showError("Please enter a valid server address, for example https://your-server.example.com");
            return;
        }
        showError("");
        setBusy(true);
        statusText.setText("Connecting…");
        executor.execute(() -> {
            try {
                HttpResult res = http("GET", "/api/auth/status", null, base);
                boolean setupRequired = false;
                try {
                    setupRequired = new JSONObject(res.body).optBoolean("setupRequired", false);
                } catch (Exception ignored) {
                    // keep false
                }
                final boolean setup = setupRequired;
                runOnUiThread(() -> {
                    setBusy(false);
                    if (res.code != 200) {
                        statusText.setText("");
                        showError("Could not reach the server. Check the address and your internet connection.");
                        return;
                    }
                    getSharedPreferences("bs_app", Context.MODE_PRIVATE).edit()
                            .putString("server_url", base).apply();
                    serverUrlInput.setText(base);
                    if (setup) {
                        statusText.setText("Server found. First-time setup is needed.");
                        setupBox.setVisibility(View.VISIBLE);
                        loginBox.setVisibility(View.GONE);
                    } else {
                        statusText.setText("Server found.");
                        setupBox.setVisibility(View.GONE);
                        loginBox.setVisibility(View.VISIBLE);
                    }
                });
            } catch (Exception e) {
                runOnUiThread(this::showNetworkError);
            }
        });
    }

    private void doSetup() {
        final String base = normalizedServerUrl(serverUrlInput.getText().toString());
        if (base == null) return;
        final String code = ((EditText) findViewById(R.id.setupCodeInput)).getText().toString().trim();
        final String pass = ((EditText) findViewById(R.id.setupPasswordInput)).getText().toString();
        String pass2 = ((EditText) findViewById(R.id.setupPasswordRepeatInput)).getText().toString();
        showError("");
        if (code.isEmpty()) { showError("Please enter the setup code."); return; }
        if (pass.length() < 10) { showError("Password must be at least 10 characters."); return; }
        if (!pass.equals(pass2)) { showError("The two passwords do not match."); return; }
        setBusy(true);
        executor.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("setupCode", code);
                body.put("password", pass);
                HttpResult res = http("POST", "/api/auth/setup", body, base);
                runOnUiThread(() -> {
                    setBusy(false);
                    if (res.code == 200) {
                        String token = "";
                        try { token = new JSONObject(res.body).optString("token", ""); }
                        catch (Exception ignored) { /* handled below */ }
                        if (!token.isEmpty()) {
                            saveAndOpenDashboard(base, token);
                        } else {
                            showError("Setup succeeded but no session was returned. Please log in.");
                            setupBox.setVisibility(View.GONE);
                            loginBox.setVisibility(View.VISIBLE);
                        }
                    } else {
                        showError(errorMessage(res.body, "Setup failed. Check the setup code and try again."));
                    }
                });
            } catch (Exception e) {
                runOnUiThread(this::showNetworkError);
            }
        });
    }

    private void doLogin() {
        final String base = normalizedServerUrl(serverUrlInput.getText().toString());
        if (base == null) return;
        final String pass = ((EditText) findViewById(R.id.loginPasswordInput)).getText().toString();
        showError("");
        if (pass.isEmpty()) { showError("Please enter your owner password."); return; }
        setBusy(true);
        executor.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("password", pass);
                HttpResult res = http("POST", "/api/auth/login", body, base);
                runOnUiThread(() -> {
                    setBusy(false);
                    if (res.code == 200) {
                        String token = "";
                        try { token = new JSONObject(res.body).optString("token", ""); }
                        catch (Exception ignored) { /* handled below */ }
                        if (!token.isEmpty()) {
                            saveAndOpenDashboard(base, token);
                        } else {
                            showError("Login succeeded but no session was returned. Please try again.");
                        }
                    } else {
                        showError(errorMessage(res.body, "Incorrect password."));
                    }
                });
            } catch (Exception e) {
                runOnUiThread(this::showNetworkError);
            }
        });
    }

    private void doUnlock() {
        final String base = normalizedServerUrl(serverUrlInput.getText().toString());
        if (base == null) return;
        final String code = ((EditText) findViewById(R.id.unlockCodeInput)).getText().toString().trim();
        showError("");
        if (code.isEmpty()) { showError("Please enter the setup code."); return; }
        setBusy(true);
        executor.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("setupCode", code);
                HttpResult res = http("POST", "/api/auth/unlock", body, base);
                runOnUiThread(() -> {
                    setBusy(false);
                    if (res.code == 200) {
                        Toast.makeText(MainActivity.this, "Unlocked. You can log in now.", Toast.LENGTH_LONG).show();
                    } else {
                        showError(errorMessage(res.body, "That setup code is not correct."));
                    }
                });
            } catch (Exception e) {
                runOnUiThread(this::showNetworkError);
            }
        });
    }

    private void saveAndOpenDashboard(String base, String token) {
        getSharedPreferences("bs_app", Context.MODE_PRIVATE).edit()
                .putString("server_url", base)
                .putString("token", token)
                .apply();
        loginScroll.setVisibility(View.GONE);
        dashboardBox.setVisibility(View.VISIBLE);
        // The dashboard page picks the token up from the URL, stores it, and
        // removes it from the address bar immediately.
        webView.loadUrl(base + "/?token=" + token + "#dashboard");
    }

    private void logout() {
        getSharedPreferences("bs_app", Context.MODE_PRIVATE).edit()
                .remove("token").apply();
        webView.stopLoading();
        webView.loadUrl("about:blank");
        dashboardBox.setVisibility(View.GONE);
        loginScroll.setVisibility(View.VISIBLE);
        loginBox.setVisibility(View.VISIBLE);
        setupBox.setVisibility(View.GONE);
        showError("");
        checkServer();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (dashboardBox.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }
}
