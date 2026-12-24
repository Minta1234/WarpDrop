package com.minta1234.WarpDrop;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "ApkUpdater")
public class ApkUpdaterPlugin extends Plugin {
    private static final int MAX_REDIRECTS = 5;
    private static final String APK_FILENAME = "warpdrop-update.apk";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile String lastDownloadedUrl = null;

    @PluginMethod
    public void checkForUpdate(PluginCall call) {
        Context context = getContext();
        executor.execute(() -> {
            try {
                String currentVersion = "0.0.0";
                try {
                    PackageInfo pInfo = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
                    if (pInfo.versionName != null && !pInfo.versionName.trim().isEmpty()) {
                        currentVersion = pInfo.versionName.replaceFirst("^[vV]", "").trim();
                    }
                } catch (Exception ignored) {}

                String[] endpoints = new String[] {
                        "https://api.github.com/repos/Minta1234/WarpDrop/releases/latest",
                        "https://warpdrop.minta1234.com/api/latest-release?t=" + System.currentTimeMillis()
                };

                String bestVersion = "";
                String bestDownloadUrl = "";
                String bestReleaseUrl = "";

                for (String endpoint : endpoints) {
                    JSONObject json = fetchJsonNoCache(endpoint);
                    if (json == null) continue;
                    String tagName = json.optString("tag_name", "").replaceFirst("^[vV]", "").trim();
                    if (tagName.isEmpty()) continue;

                    String apkUrl = "";
                    JSONArray assets = json.optJSONArray("assets");
                    if (assets != null) {
                        for (int i = 0; i < assets.length(); i++) {
                            JSONObject asset = assets.optJSONObject(i);
                            if (asset == null) continue;
                            String name = asset.optString("name", "");
                            String url = asset.optString("browser_download_url", "");
                            if (name.toLowerCase().endsWith(".apk") && url.startsWith("https://")) {
                                apkUrl = url;
                                break;
                            }
                        }
                    }

                    if (apkUrl.isEmpty()) continue;
                    if (bestVersion.isEmpty() || compareSemver(tagName, bestVersion) > 0) {
                        bestVersion = tagName;
                        bestDownloadUrl = apkUrl;
                        bestReleaseUrl = json.optString("html_url", "https://github.com/Minta1234/WarpDrop/releases/latest");
                    }
                }

                JSObject res = new JSObject();
                if (bestVersion.isEmpty()) {
                    res.put("ok", false);
                    res.put("currentVersion", currentVersion);
                    res.put("error", "Unable to fetch latest release with APK asset");
                    call.resolve(res);
                    return;
                }

                res.put("ok", true);
                res.put("currentVersion", currentVersion);
                res.put("latestVersion", bestVersion);
                res.put("hasUpdate", compareSemver(bestVersion, currentVersion) > 0);
                res.put("downloadUrl", bestDownloadUrl);
                res.put("releaseUrl", bestReleaseUrl);
                call.resolve(res);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("error", e.getMessage() != null ? e.getMessage() : "Update check failed");
                call.resolve(res);
            }
        });
    }

    private JSONObject fetchJsonNoCache(String endpoint) {
        HttpURLConnection conn = null;
        BufferedReader reader = null;
        try {
            URL url = new URL(endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setUseCaches(false);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("User-Agent", "WarpDrop-Android-Updater");
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("Cache-Control", "no-cache, no-store");
            conn.setRequestProperty("Pragma", "no-cache");
            conn.connect();
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) return null;
            reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line);
            }
            return new JSONObject(sb.toString());
        } catch (Exception ignored) {
            return null;
        } finally {
            if (reader != null) {
                try { reader.close(); } catch (Exception ignored) {}
            }
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private int compareSemver(String a, String b) {
        String[] pa = (a == null ? "" : a.replaceFirst("^[vV]", "")).split("\\.");
        String[] pb = (b == null ? "" : b.replaceFirst("^[vV]", "")).split("\\.");
        int len = Math.max(pa.length, pb.length);
        for (int i = 0; i < len; i++) {
            int va = 0;
            int vb = 0;
            if (i < pa.length) {
                try { va = Integer.parseInt(pa[i].replaceAll("[^0-9].*$", "")); } catch (Exception ignored) {}
            }
            if (i < pb.length) {
                try { vb = Integer.parseInt(pb[i].replaceAll("[^0-9].*$", "")); } catch (Exception ignored) {}
            }
            if (va != vb) return Integer.compare(va, vb);
        }
        return 0;
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String downloadUrl = call.getString("url", "");
        if (downloadUrl == null || !downloadUrl.startsWith("https://")) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("error", "Invalid HTTPS download URL");
            call.resolve(res);
            return;
        }

        Context context = getContext();
        File outFile = new File(context.getCacheDir(), APK_FILENAME);

        // If this exact APK is already downloaded (e.g., user returned from Unknown Sources settings),
        // jump straight to the permission check & installer launch without re-downloading.
        if (downloadUrl.equals(lastDownloadedUrl) && outFile.exists() && outFile.length() > 0) {
            emitProgress("installing", 100);
            launchInstallerOrSettings(context, outFile, call);
            return;
        }

        executor.execute(() -> {
            HttpURLConnection conn = null;
            InputStream in = null;
            FileOutputStream out = null;
            try {
                emitProgress("downloading", 0);
                conn = openFollowingRedirects(downloadUrl);
                int statusCode = conn.getResponseCode();
                if (statusCode < 200 || statusCode >= 300) {
                    throw new IllegalStateException("HTTP " + statusCode);
                }

                long total = conn.getContentLengthLong();
                in = new BufferedInputStream(conn.getInputStream());
                out = new FileOutputStream(outFile);

                byte[] buffer = new byte[16 * 1024];
                long downloaded = 0;
                int read;
                int lastPercent = 0;
                long lastEmitMs = 0L;

                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    downloaded += read;
                    if (total > 0) {
                        int percent = (int) Math.min(100, (downloaded * 100) / total);
                        long now = System.currentTimeMillis();
                        if (percent - lastPercent >= 2 || now - lastEmitMs >= 250 || percent == 100) {
                            lastPercent = percent;
                            lastEmitMs = now;
                            emitProgress("downloading", percent);
                        }
                    }
                }
                out.flush();
                out.close();
                out = null;
                in.close();
                in = null;

                if (outFile.length() <= 0) {
                    throw new IllegalStateException("Downloaded APK is empty");
                }

                lastDownloadedUrl = downloadUrl;
                emitProgress("installing", 100);
                launchInstallerOrSettings(context, outFile, call);
            } catch (Exception e) {
                lastDownloadedUrl = null;
                if (out != null) {
                    try { out.close(); } catch (Exception ignored) {}
                }
                if (outFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    outFile.delete();
                }
                String msg = e.getMessage() != null ? e.getMessage() : "Download failed";
                JSObject errEvt = new JSObject();
                errEvt.put("state", "error");
                errEvt.put("message", msg);
                notifyListeners("downloadProgress", errEvt);

                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("error", msg);
                call.resolve(res);
            } finally {
                if (in != null) {
                    try { in.close(); } catch (Exception ignored) {}
                }
                if (out != null) {
                    try { out.close(); } catch (Exception ignored) {}
                }
                if (conn != null) {
                    conn.disconnect();
                }
            }
        });
    }

    private HttpURLConnection openFollowingRedirects(String initialUrl) throws Exception {
        String currentUrl = initialUrl;
        for (int i = 0; i <= MAX_REDIRECTS; i++) {
            URL url = new URL(currentUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("User-Agent", "WarpDrop-Android-Updater");
            conn.connect();

            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) {
                    throw new IllegalStateException("Redirect missing Location header");
                }
                URL next = new URL(url, location);
                if (!"https".equalsIgnoreCase(next.getProtocol())) {
                    throw new IllegalStateException("Blocked non-HTTPS redirect");
                }
                currentUrl = next.toString();
                continue;
            }
            return conn;
        }
        throw new IllegalStateException("Too many redirects");
    }

    private void emitProgress(String state, int percent) {
        JSObject payload = new JSObject();
        payload.put("state", state);
        payload.put("percent", percent);
        notifyListeners("downloadProgress", payload);
    }

    private void launchInstallerOrSettings(Context context, File apkFile, PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !context.getPackageManager().canRequestPackageInstalls()) {
            Intent settingsIntent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + context.getPackageName())
            );
            settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(settingsIntent);

            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("needsPermission", true);
            call.resolve(res);
            return;
        }

        Uri apkUri = FileProvider.getUriForFile(
                context,
                context.getPackageName() + ".fileprovider",
                apkFile
        );
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        context.startActivity(installIntent);

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("installed", true);
        call.resolve(res);
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }
}
