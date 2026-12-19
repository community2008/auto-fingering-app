package com.sunstrikes.autofingering.shell

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowCompat
import com.sunstrikes.autofingering.MainActivity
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
 * Launcher container for the Kotlin Home plus the non-core Kuikly pages
 * ("OfflineLibrary"). The launcher intent opens Home directly. Home actions
 * start MainActivity (Capacitor studio) with `afHomeAction`; the WebView
 * consumes that action and finishes MainActivity when it returns to Home.
 */
class ShellRenderActivity : AppCompatActivity(), KuiklyRenderViewBaseDelegatorDelegate {

    private val delegator = KuiklyRenderViewBaseDelegator(this)
    private val deletedIds = linkedSetOf<String>()
    private var resultDelivered = false
    private var lastWidthDp = 0
    private var lastHeightDp = 0
    private var lastDensityDpi = 0

    private val isLauncherIntent: Boolean
        get() = intent.getBooleanExtra(KEY_STANDALONE_HOME, false) ||
            (intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER))

    private val pageName: String
        get() = intent.getStringExtra(KEY_PAGE_NAME)?.takeIf { it.isNotEmpty() }
            ?: if (isLauncherIntent) "Home" else "OfflineLibrary"

    private val standaloneHome: Boolean
        get() = pageName == "Home"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        initAdapters()
        setContentView(R.layout.activity_shell_hr)
        lastWidthDp = resources.configuration.screenWidthDp
        lastHeightDp = resources.configuration.screenHeightDp
        lastDensityDpi = resources.configuration.densityDpi
        setupSystemBars()
        applySystemBarInsets()
        val data = pageData()
        android.util.Log.i("KuiklyShell", "onCreate page=$pageName keys=${data.keys} payloadLen=${(data["payload"] as? String)?.length}")
        delegator.onAttach(findViewById(R.id.shell_hr_container), "", pageName, data)
    }

    override fun onDestroy() { super.onDestroy(); delegator.onDetach() }
    override fun onPause() { super.onPause(); delegator.onPause() }
    override fun onResume() { super.onResume(); delegator.onResume() }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // The activity declares configChanges (so Home is not torn down by the
        // platform), but Kuikly keeps the pageData viewport captured at page
        // creation. Recreate the shell when the usable window/density changes
        // so the modular Home re-measures for the new UI ratio instead of
        // rendering the old landscape grid clipped in portrait.
        val widthChanged = newConfig.screenWidthDp != lastWidthDp
        val heightChanged = newConfig.screenHeightDp != lastHeightDp
        val densityChanged = newConfig.densityDpi != lastDensityDpi
        if (widthChanged || heightChanged || densityChanged) {
            lastWidthDp = newConfig.screenWidthDp
            lastHeightDp = newConfig.screenHeightDp
            lastDensityDpi = newConfig.densityDpi
            recreate()
        }
    }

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
        if (standaloneHome) {
            resultDelivered = true
            val workspace = Intent(this, MainActivity::class.java).apply {
                putExtra(KEY_HOME_ACTION, payload.toString())
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            }
            startActivity(workspace)
            finish()
            return
        }
        setResult(RESULT_OK, Intent().putExtra(EXTRA_RESULT, payload.toString()))
        resultDelivered = true
        finish()
    }

    override fun finish() {
        if (!resultDelivered && !standaloneHome) {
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
        return params.toMutableMap().apply {
            if (standaloneHome) {
                val prefs = getSharedPreferences(HOME_SUMMARY_PREFS, MODE_PRIVATE)
                put("localScoreCount", prefs.getInt("localScoreCount", 0))
                // Older 1.5.0 builds were accidentally built without .env.local and
                // cached onlineEnabled=false. Only trust the flag when it was written
                // by a summary that carries the current schema version.
                val freshSummary = prefs.getInt("summaryVersion", 0) >= 1
                put("onlineEnabled", if (freshSummary) prefs.getBoolean("onlineEnabled", true) else true)
                put("hasPersistenceStorage", prefs.getBoolean("hasPersistenceStorage", true))
                put("midiLabel", prefs.getString("midiLabel", "MIDI: 支持") ?: "MIDI: 支持")
                put("status", prefs.getString("status", "") ?: "")
                put("error", prefs.getString("error", "") ?: "")
            }
            put("appId", 1)
        }
    }

    /** Normal (non-immersive) bars matching the page background: the native page is
     *  laid out below the status bar so headers are never hidden under it. */
    private fun setupSystemBars() {
        val barColor = Color.parseColor(if (pageName == "Home") "#FFFDF9" else "#F6F8F7")
        window.statusBarColor = barColor
        window.navigationBarColor = barColor
        // targetSdk 35 enforces edge-to-edge on Android 15; opt out of the
        // platform's automatic decor padding and apply the real system-bar
        // insets to the shell root below instead. Otherwise the Kotlin Home
        // top bar is drawn underneath the status bar clock.
        WindowCompat.setDecorFitsSystemWindows(window, false)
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

    private fun applySystemBarInsets() {
        val root = findViewById<View>(R.id.shell_hr_root)
        val baseLeft = root.paddingLeft
        val baseTop = root.paddingTop
        val baseRight = root.paddingRight
        val baseBottom = root.paddingBottom
        root.setBackgroundColor(Color.parseColor(if (pageName == "Home") "#FFFDF9" else "#F6F8F7"))
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(
                baseLeft + bars.left,
                baseTop + bars.top,
                baseRight + bars.right,
                baseBottom + bars.bottom,
            )
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    companion object {
        private const val KEY_PAGE_NAME = "pageName"
        private const val KEY_PAGE_DATA = "pageData"
        private const val KEY_STANDALONE_HOME = "standaloneHome"
        private const val KEY_HOME_ACTION = "afHomeAction"
        private const val HOME_SUMMARY_PREFS = "autofingering_home_summary"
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

        /** Open a fresh standalone Kotlin Home (launcher page) and clear the workspace task. */
        @JvmStatic
        fun startStandaloneHome(context: Context) {
            val intent = Intent(context, ShellRenderActivity::class.java).apply {
                action = Intent.ACTION_MAIN
                addCategory(Intent.CATEGORY_LAUNCHER)
                putExtra(KEY_PAGE_NAME, "Home")
                putExtra(KEY_STANDALONE_HOME, true)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            }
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
