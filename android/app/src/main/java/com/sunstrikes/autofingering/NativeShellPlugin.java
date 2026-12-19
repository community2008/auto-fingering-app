package com.sunstrikes.autofingering;

import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.sunstrikes.autofingering.shell.ShellRenderActivity;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;

/**
 * JS bridge that opens a non-core WebUI page refactored into a native Kuikly
 * page (e.g. "OfflineLibrary") from the core studio WebView. The call resolves
 * when that native page finishes, carrying the action chosen there.
 */
@CapacitorPlugin(name = "NativeShell")
public class NativeShellPlugin extends Plugin {

    @PluginMethod
    public void openPage(PluginCall call) {
        String page = call.getString("page", "OfflineLibrary");
        JSObject data = call.getObject("data");
        Intent intent = new Intent(getContext(), ShellRenderActivity.class);
        intent.putExtra("pageName", page);
        intent.putExtra("pageData", data != null ? data.toString() : "{}");
        startActivityForResult(call, intent, "handlePageResult");
    }

    @ActivityCallback
    private void handlePageResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        try {
            Intent data = result != null ? result.getData() : null;
            String raw = data != null ? data.getStringExtra("shellResult") : null;
            if (raw != null && !raw.isEmpty()) {
                ret = new JSObject(raw);
            }
        } catch (Exception ignored) {
            // Fall back to an empty result; the WebView simply refreshes its shelf.
        }
        call.resolve(ret);
    }

    /**
     * Native score file picker used when the user taps "导入乐谱" on a native
     * Kuikly page (Home / OfflineLibrary). A programmatic `<input type=file>`
     * click from a Capacitor callback has no transient user activation, so the
     * picker is opened natively and the chosen bytes are handed back to the
     * WebView, which builds a File and runs the regular upload/parse flow.
     */
    @PluginMethod
    public void pickFile(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                "application/vnd.recordare.musicxml+xml",
                "application/vnd.recordare.musicxml",
                "application/xml",
                "text/xml",
                "application/octet-stream",
                "audio/midi",
                "audio/x-midi",
                "application/x-midi"
        });
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(call, intent, "handlePickedFile");
        } catch (Exception e) {
            call.reject("无法打开文件选择器：" + e.getMessage(), e);
        }
    }

    @ActivityCallback
    private void handlePickedFile(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result != null ? result.getData() : null;
        Uri uri = data != null ? data.getData() : null;
        if (uri == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }
        final Context ctx = getContext();
        final android.app.Activity activity = getActivity();
        new Thread(() -> {
            try {
                String name = queryDisplayName(ctx, uri);
                String mime = ctx.getContentResolver().getType(uri);
                byte[] bytes = readAllBytes(ctx, uri);
                JSObject ret = new JSObject();
                ret.put("cancelled", false);
                ret.put("name", name);
                ret.put("mime", mime == null ? "" : mime);
                ret.put("size", bytes.length);
                ret.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                if (activity != null) {
                    activity.runOnUiThread(() -> call.resolve(ret));
                } else {
                    call.resolve(ret);
                }
            } catch (Throwable t) {
                if (activity != null) {
                    activity.runOnUiThread(() -> call.reject("读取文件失败：" + t.getMessage()));
                } else {
                    call.reject("读取文件失败：" + t.getMessage());
                }
            }
        }).start();
    }

    private static String queryDisplayName(Context ctx, Uri uri) {
        String name = null;
        try (Cursor cursor = ctx.getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) name = cursor.getString(idx);
            }
        } catch (Throwable ignored) {
            // fall through to the URI-based fallback
        }
        if (name == null || name.isEmpty()) {
            String seg = uri.getLastPathSegment();
            name = seg != null && !seg.isEmpty() ? seg.substring(seg.lastIndexOf('/') + 1) : "score.musicxml";
        }
        return name;
    }

    private static byte[] readAllBytes(Context ctx, Uri uri) throws Exception {
        try (InputStream in = ctx.getContentResolver().openInputStream(uri)) {
            if (in == null) throw new IllegalStateException("无法读取所选文件");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[1 << 16];
            int n;
            while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
            return out.toByteArray();
        }
    }
}
