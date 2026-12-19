package com.sunstrikes.autofingering.shell.adapter

import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Typeface
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.net.Uri
import android.util.Base64
import android.util.Log
import androidx.core.content.ContextCompat
import com.tencent.kuikly.core.render.android.KuiklyContextParams
import com.tencent.kuikly.core.render.android.KuiklyRenderViewContext
import com.tencent.kuikly.core.render.android.adapter.*
import org.json.JSONObject

/** Minimal adapters for the Kuikly native pages (offline-first, no remote image loading). */
object ShellFontAdapter : IKRFontAdapter {
    /**
     * Source: welcome.css `.import-copy h2 { font-family: "Songti SC", "STSong",
     * "Noto Serif CJK SC", "SimSun", serif; }` — map the serif family to the
     * Android system serif Typeface (Noto Serif CJK on Chinese devices) so the
     * native home title matches the Web serif heading.
     */
    private fun resolve(fontFamily: String): Typeface? {
        if (fontFamily.isBlank()) return null
        val name = fontFamily.lowercase()
        return if (name.contains("serif") || name.contains("song") || name.contains("simsun") || name.contains("宋")) {
            Typeface.create("serif", Typeface.NORMAL)
        } else null
    }

    override fun getTypeface(fontFamily: String, result: (Typeface?) -> Unit) = result(resolve(fontFamily))
    override fun getTypeface(fontFamily: String, params: KuiklyContextParams?, result: (Typeface?) -> Unit) =
        result(resolve(fontFamily))
    override fun scaleFontSize(size: Float): Float = size
    override fun getDisplayMetrics(isDark: Boolean?): android.util.DisplayMetrics {
        // Return real metrics: an empty DisplayMetrics has density=0 which makes
        // Kuikly compute Infinity and crash org.json during context init.
        return android.util.DisplayMetrics().apply {
            setTo(android.content.res.Resources.getSystem().displayMetrics)
            if (density == 0f) density = 1f
            if (scaledDensity == 0f) scaledDensity = 1f
            if (xdpi == 0f) xdpi = 160f
            if (ydpi == 0f) ydpi = 160f
        }
    }
}

object ShellLogAdapter : IKRLogAdapter {
    override val asyncLogEnable: Boolean get() = true
    override fun i(tag: String, msg: String) { Log.i(tag, msg) }
    override fun d(tag: String, msg: String) { Log.d(tag, msg) }
    override fun e(tag: String, msg: String) { Log.e(tag, msg) }
}

object ShellExceptionAdapter : IKRUncaughtExceptionHandlerAdapter {
    override fun uncaughtException(throwable: Throwable) {
        Log.e("KuiklyShell", "KR error: ${throwable.stackTraceToString()}")
    }
}

class ShellThreadAdapter : IKRThreadAdapter {
    override fun executeOnSubThread(task: () -> Unit) { executor.execute(task) }
    override fun stackSize(): Long = 0L
    companion object {
        private val executor = java.util.concurrent.Executors.newFixedThreadPool(2)
    }
}

/**
 * Resolves images for the Kuikly pages from original app assets:
 *  - `res://ic_af_*`  -> Android vector drawables generated from StudioIcon.tsx
 *  - `assets://...`   -> files bundled in the APK assets (webp/png)
 *  - `file://...` / base64 data URIs (when needed)
 *  - anything else (http/https) is intentionally not fetched: pages stay offline-first.
 */
class ShellImageAdapter(private val context: Context) : IKRImageAdapter {
    override fun fetchDrawable(imageLoadOption: HRImageLoadOption, callback: (drawable: Drawable?) -> Unit) {
        deliver(imageLoadOption.src, callback)
    }

    override fun fetchDrawable(imageLoadOption: HRImageLoadOption, options: JSONObject?, callback: (drawable: Drawable?) -> Unit) {
        deliver(imageLoadOption.src, callback)
    }

    private fun deliver(src: String?, callback: (Drawable?) -> Unit) {
        val drawable = try { resolve(src) } catch (t: Throwable) {
            Log.w("KuiklyShell", "image resolve failed for $src: ${t.message}")
            null
        }
        callback(drawable)
    }

    private fun resolve(src: String?): Drawable? {
        if (src.isNullOrEmpty()) return null
        return when {
            src.startsWith("res://") -> {
                val name = src.removePrefix("res://").substringBefore("?").substringBefore(".")
                val id = context.resources.getIdentifier(name, "drawable", context.packageName)
                if (id == 0) null else ContextCompat.getDrawable(context, id)
            }
            src.startsWith("assets://") -> {
                val path = src.removePrefix("assets://").substringBefore("?")
                val candidates = listOf(path, "common/$path", "kuikly/$path")
                val stream = candidates.asSequence()
                    .mapNotNull { p -> runCatching { context.assets.open(p) }.getOrNull() }
                    .firstOrNull() ?: return null
                stream.use { input ->
                    val bitmap = BitmapFactory.decodeStream(input) ?: return null
                    BitmapDrawable(context.resources, bitmap)
                }
            }
            src.startsWith("file://") -> Drawable.createFromPath(Uri.parse(src).path)
            src.startsWith("data:image") -> {
                val base64 = src.substringAfter(',', "")
                val bytes = Base64.decode(base64, Base64.DEFAULT)
                BitmapDrawable(context.resources, BitmapFactory.decodeByteArray(bytes, 0, bytes.size))
            }
            else -> null
        }
    }

    override fun getDrawableWidth(kuiklyRenderViewContext: KuiklyRenderViewContext, drawable: Drawable): Float =
        drawable.intrinsicWidth.toFloat()
    override fun getDrawableHeight(kuiklyRenderViewContext: KuiklyRenderViewContext, drawable: Drawable): Float =
        drawable.intrinsicHeight.toFloat()
}
