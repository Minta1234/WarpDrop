package com.minta1234.WarpDrop;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "FileSaver")
public class FileSaverPlugin extends Plugin {
    private final ConcurrentHashMap<String, File> pendingFiles = new ConcurrentHashMap<>();
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    private static String sanitizeFileName(String raw) {
        String name = raw == null ? "" : raw.trim();
        name = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");
        if (name.isEmpty()) {
            name = "warpdrop-" + System.currentTimeMillis();
        }
        return name;
    }

    @PluginMethod
    public void saveBegin(PluginCall call) {
        try {
            String saveId = UUID.randomUUID().toString();
            File tempFile = new File(getContext().getCacheDir(), "wdsave-" + saveId + ".tmp");
            if (tempFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
            }
            // Create empty file immediately
            try (FileOutputStream fos = new FileOutputStream(tempFile)) {
                fos.flush();
            }
            pendingFiles.put(saveId, tempFile);

            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("saveId", saveId);
            call.resolve(res);
        } catch (Exception e) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("error", e.getMessage() != null ? e.getMessage() : "Failed to initialize save");
            call.resolve(res);
        }
    }

    @PluginMethod
    public void saveChunk(PluginCall call) {
        String saveId = call.getString("saveId", "");
        String chunkB64 = call.getString("chunk", "");
        File tempFile = pendingFiles.get(saveId);
        if (tempFile == null) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("error", "Save session not found");
            call.resolve(res);
            return;
        }

        executor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(chunkB64, Base64.DEFAULT);
                try (FileOutputStream fos = new FileOutputStream(tempFile, true)) {
                    fos.write(bytes);
                }
                JSObject res = new JSObject();
                res.put("ok", true);
                call.resolve(res);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("error", e.getMessage() != null ? e.getMessage() : "Failed to write chunk");
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void saveFinish(PluginCall call) {
        String saveId = call.getString("saveId", "");
        String fileName = sanitizeFileName(call.getString("name", "warpdrop-file"));
        String mimeType = call.getString("mime", "application/octet-stream");
        if (mimeType == null || mimeType.trim().isEmpty()) {
            mimeType = "application/octet-stream";
        }
        final String finalMime = mimeType.trim();

        File tempFile = pendingFiles.remove(saveId);
        if (tempFile == null || !tempFile.exists()) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("error", "Temp file missing");
            call.resolve(res);
            return;
        }

        executor.execute(() -> {
            Context context = getContext();
            boolean isImage = finalMime.startsWith("image/");
            boolean isVideo = finalMime.startsWith("video/");
            boolean isMedia = isImage || isVideo;
            String location = isMedia ? "Gallery" : "Downloads";

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = context.getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
                    values.put(MediaStore.MediaColumns.MIME_TYPE, finalMime);

                    Uri collection;
                    String relDir;
                    if (isImage) {
                        collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                        relDir = Environment.DIRECTORY_PICTURES + "/WarpDrop";
                    } else if (isVideo) {
                        collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
                        relDir = Environment.DIRECTORY_MOVIES + "/WarpDrop";
                    } else {
                        collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
                        relDir = Environment.DIRECTORY_DOWNLOADS + "/WarpDrop";
                    }
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, relDir);
                    values.put(MediaStore.MediaColumns.IS_PENDING, 1);

                    Uri targetUri = resolver.insert(collection, values);
                    if (targetUri == null) {
                        throw new IllegalStateException("MediaStore insert returned null");
                    }

                    try (InputStream in = new BufferedInputStream(new FileInputStream(tempFile));
                         OutputStream out = resolver.openOutputStream(targetUri)) {
                        if (out == null) {
                            throw new IllegalStateException("Failed to open output stream");
                        }
                        byte[] buf = new byte[32 * 1024];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            out.write(buf, 0, n);
                        }
                        out.flush();
                    } catch (Exception writeErr) {
                        resolver.delete(targetUri, null, null);
                        throw writeErr;
                    }

                    ContentValues doneValues = new ContentValues();
                    doneValues.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    resolver.update(targetUri, doneValues, null, null);
                } else {
                    String envDir = isImage
                            ? Environment.DIRECTORY_PICTURES
                            : isVideo ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_DOWNLOADS;
                    File baseDir = Environment.getExternalStoragePublicDirectory(envDir);
                    File outDir = new File(baseDir, "WarpDrop");
                    if (!outDir.exists() && !outDir.mkdirs()) {
                        outDir = context.getExternalFilesDir(envDir);
                        if (outDir == null) {
                            outDir = context.getFilesDir();
                        }
                        if (!outDir.exists()) {
                            //noinspection ResultOfMethodCallIgnored
                            outDir.mkdirs();
                        }
                    }
                    File outFile = new File(outDir, fileName);
                    try (InputStream in = new BufferedInputStream(new FileInputStream(tempFile));
                         OutputStream out = new FileOutputStream(outFile)) {
                        byte[] buf = new byte[32 * 1024];
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            out.write(buf, 0, n);
                        }
                        out.flush();
                    }
                    MediaScannerConnection.scanFile(
                            context,
                            new String[]{outFile.getAbsolutePath()},
                            new String[]{finalMime},
                            null
                    );
                }

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("location", location);
                call.resolve(res);
            } catch (Exception e) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("error", e.getMessage() != null ? e.getMessage() : "Failed to save file");
                call.resolve(res);
            } finally {
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
            }
        });
    }

    @PluginMethod
    public void saveCancel(PluginCall call) {
        String saveId = call.getString("saveId", "");
        File tempFile = pendingFiles.remove(saveId);
        if (tempFile != null && tempFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            tempFile.delete();
        }
        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    @Override
    protected void handleOnDestroy() {
        for (File f : pendingFiles.values()) {
            if (f != null && f.exists()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
        pendingFiles.clear();
        executor.shutdownNow();
        super.handleOnDestroy();
    }
}
