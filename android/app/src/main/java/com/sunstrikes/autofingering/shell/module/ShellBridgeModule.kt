package com.sunstrikes.autofingering.shell.module

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.Log
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import com.sunstrikes.autofingering.shell.ShellApplication
import com.sunstrikes.autofingering.shell.ShellRenderActivity
import com.sunstrikes.autofingering.shell.adapter.ShellRouterAdapter
import com.tencent.kuikly.core.render.android.export.KuiklyRenderBaseModule
import com.tencent.kuikly.core.render.android.export.KuiklyRenderCallback
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date

class ShellBridgeModule : KuiklyRenderBaseModule() {
    override fun call(method: String, params: String?, callback: KuiklyRenderCallback?): Any? {
        val json = runCatching { JSONObject(params ?: "{}") }.getOrElse { JSONObject() }
        return when (method) {
            "closePage" -> activity?.finish()
            "finishWithResult" -> {
                val result = json.optJSONObject("result") ?: JSONObject()
                (activity as? ShellRenderActivity)?.finishWithResult(result)
            }
            "openPage" -> {
                val pageName = json.optString("pageName", json.optString("url", ""))
                val pageData = json.optJSONObject("pageData") ?: JSONObject()
                val ctx = activity ?: ShellApplication.app
                ShellRouterAdapter.openPage(ctx, pageName, pageData)
            }
            // Source: OfflineLibraryPage -> window.confirm(`从本机移除《${title}》吗？`)
            "confirmDelete" -> {
                val title = json.optString("title")
                val act = activity
                if (act == null) {
                    callback?.invoke(mapOf("confirmed" to false))
                } else {
                    act.runOnUiThread {
                        AlertDialog.Builder(act)
                            .setMessage("从本机移除《$title》吗？")
                            .setNegativeButton("取消") { _, _ -> callback?.invoke(mapOf("confirmed" to false)) }
                            .setPositiveButton("移除") { _, _ -> callback?.invoke(mapOf("confirmed" to true)) }
                            .show()
                    }
                }
                null
            }
            // Source: src/library/localScoreStore.ts -> deleteLocalScore(id)
            // Deletes the score from the native app-internal shelf (files/scores): the
            // metadata entry in index.json plus the stored bytes file.
            "deleteLocalScore" -> deleteLocalScore(json.optString("id"))
            "toast" -> {
                Toast.makeText(ShellApplication.app, json.optString("content"), Toast.LENGTH_SHORT).show()
            }
            "log" -> {
                Log.i("KuiklyShell", json.optString("content"))
            }
            "copyToPasteboard" -> {
                val content = json.optString("content")
                val cm = ShellApplication.app.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("kuikly", content))
            }
            "currentTimestamp" -> System.currentTimeMillis().toString()
            "dateFormatter" -> {
                SimpleDateFormat(json.optString("format")).format(Date(json.optLong("timeStamp")))
            }
            else -> callback?.invoke(mapOf("code" to -1, "message" to "Method not found"))
        }
    }

    private fun deleteLocalScore(id: String): String {
        val result = JSONObject().put("ok", true).put("id", id)
        if (id.isEmpty()) return result.put("ok", false).toString()
        try {
            val scoresDir = File(ShellApplication.app.filesDir, "scores")
            val indexFile = File(scoresDir, "index.json")
            if (indexFile.exists()) {
                val root = JSONObject(indexFile.readText())
                val items = root.optJSONArray("items") ?: JSONArray()
                val kept = JSONArray()
                for (i in 0 until items.length()) {
                    val item = items.optJSONObject(i) ?: continue
                    if (item.optString("id") != id) kept.put(item)
                }
                root.put("items", kept)
                root.put("version", 1)
                root.put("migratedFromIndexedDb", true)
                indexFile.writeText(root.toString())
            }
            val safe = id.replace(Regex("[^A-Za-z0-9._-]"), "_").take(120).ifEmpty { "score" }
            File(scoresDir, "files/$safe.bin").delete()
            (activity as? ShellRenderActivity)?.markDeleted(id)
        } catch (t: Throwable) {
            Log.e("KuiklyShell", "deleteLocalScore failed: ${t.message}")
            return result.put("ok", false).put("error", t.message ?: "delete_failed").toString()
        }
        return result.toString()
    }

    companion object {
        const val MODULE_NAME = "HRBridgeModule"
    }
}
