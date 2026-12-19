package com.sunstrikes.autofingering.shell

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import com.sunstrikes.autofingering.R
import com.sunstrikes.autofingering.shell.adapter.*
import com.sunstrikes.autofingering.shell.module.ShellBridgeModule
import com.tencent.kuikly.core.render.android.IKuiklyRenderExport
import com.tencent.kuikly.core.render.android.adapter.KuiklyRenderAdapterManager
import com.tencent.kuikly.core.render.android.css.ktx.toMap
import com.tencent.kuikly.core.render.android.expand.KuiklyRenderViewBaseDelegator
import com.tencent.kuikly.core.render.android.expand.KuiklyRenderViewBaseDelegatorDelegate
import org.json.JSONArray
import org.json.JSONObject

/**
 * Kuikly native container for the non-core pages refactored out of the WebUI
 * (currently "OfflineLibrary"). It is NOT the launcher: the Capacitor studio
 * (MainActivity) stays the app home and opens this Activity on demand through
 * the NativeShell plugin, receiving the chosen action when it finishes.
 */
class ShellRenderActivity : AppCompatActivity(), KuiklyRenderViewBaseDelegatorDelegate {

    private val delegator = KuiklyRenderViewBaseDelegator(this)
    private val deletedIds = linkedSetOf<String>()
    private var resultDelivered = false

    private val pageName: String
        get() = intent.getStringExtra(KEY_PAGE_NAME)?.takeIf { it.isNotEmpty() } ?: "OfflineLibrary"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        initAdapters()
        setContentView(R.layout.activity_shell_hr)
        setupSystemBars()
        val data = pageData()
        android.util.Log.i("KuiklyShell", "onCreate page=$pageName keys=${data.keys} payloadLen=${(data["payload"] as? String)?.length}")
        delegator.onAttach(findViewById(R.id.shell_hr_container), "", pageName, data)
    }

    override fun onDestroy() { super.onDestroy(); delegator.onDetach() }
    override fun onPause() { super.onPause(); delegator.onPause() }
    override fun onResume() { super.onResume(); delegator.onResume() }

    /**
     * Home is the app's landing page: system back should send the task to the
     * background instead of closing it and revealing the WebView underneath.
     * Library pages close normally and return their result to the caller.
     */
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (pageName == "Home") {
            moveTaskToBack(true)
            return
        }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    override fun registerExternalModule(kuiklyRenderExport: IKuiklyRenderExport) {
        super.registerExternalModule(kuiklyRenderExport)
        kuiklyRenderExport.moduleExport(ShellBridgeModule.MODULE_NAME) { ShellBridgeModule() }
    }

    /** Record a local score removed on this page so the WebView can sync its shelf. */
    fun markDeleted(id: String) {
        if (id.isNotEmpty()) deletedIds.add(id)
    }

    /** Finish with a structured result for the NativeShell plugin (open/export/browse/online). */
    fun finishWithResult(result: JSONObject) {
        val payload = JSONObject(result.toString())
        if (deletedIds.isNotEmpty() && !payload.has("deletedIds")) {
            val arr = JSONArray()
            deletedIds.forEach { arr.put(it) }
            payload.put("deletedIds", arr)
        }
        setResult(RESULT_OK, Intent().putExtra(EXTRA_RESULT, payload.toString()))
        resultDelivered = true
        finish()
    }

    override fun finish() {
        if (!resultDelivered) {
            resultDelivered = true
            val payload = JSONObject().put("action", "back")
            if (deletedIds.isNotEmpty()) {
                val arr = JSONArray()
                deletedIds.forEach { arr.put(it) }
                payload.put("deletedIds", arr)
            }
            setResult(RESULT_OK, Intent().putExtra(EXTRA_RESULT, payload.toString()))
        }
        super.finish()
    }

    private fun pageData(): Map<String, Any> {
        val params = intent.getStringExtra(KEY_PAGE_DATA)?.let {
            runCatching { JSONObject(it).toMap() }.getOrNull()
        } ?: mutableMapOf()
        return params.toMutableMap().apply { put("appId", 1) }
    }

    /** Normal (non-immersive) bars matching the page background: the native page is
     *  laid out below the status bar so headers are never hidden under it. */
    private fun setupSystemBars() {
        val barColor = Color.parseColor(if (pageName == "Home") "#FFFDF9" else "#F6F8F7")
        window.statusBarColor = barColor
        window.navigationBarColor = barColor
        WindowCompat.setDecorFitsSystemWindows(window, true)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }
        @Suppress("DEPRECATION")
        run {
            val flags = android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            window.decorView.systemUiVisibility = window.decorView.systemUiVisibility or flags
        }
    }

    companion object {
        private const val KEY_PAGE_NAME = "pageName"
        private const val KEY_PAGE_DATA = "pageData"
        const val EXTRA_RESULT = "shellResult"
        private var adaptersReady = false

        @JvmStatic
        fun start(context: Context, pageName: String, pageData: JSONObject = JSONObject()) {
            val intent = Intent(context, ShellRenderActivity::class.java)
            intent.putExtra(KEY_PAGE_NAME, pageName)
            intent.putExtra(KEY_PAGE_DATA, pageData.toString())
            if (context !is android.app.Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }

        private fun initAdapters() {
            if (adaptersReady) return
            adaptersReady = true
            KuiklyRenderAdapterManager.apply {
                krImageAdapter = ShellImageAdapter(ShellApplication.app)
                krLogAdapter = ShellLogAdapter
                krUncaughtExceptionHandlerAdapter = ShellExceptionAdapter
                krFontAdapter = ShellFontAdapter
                krRouterAdapter = ShellRouterAdapter
                krThreadAdapter = ShellThreadAdapter()
            }
        }
    }
}
