package com.sunstrikes.autofingering.shell.adapter

import android.app.Activity
import android.content.Context
import com.sunstrikes.autofingering.shell.ShellRenderActivity
import com.tencent.kuikly.core.render.android.adapter.IKRRouterAdapter
import org.json.JSONObject

/**
 * Kuikly page router: every Kuikly @Page name (currently "OfflineLibrary") is
 * hosted by ShellRenderActivity, which was launched from the core WebView.
 */
object ShellRouterAdapter : IKRRouterAdapter {
    override fun openPage(context: Context, pageName: String, pageData: JSONObject) {
        ShellRenderActivity.start(context, pageName.ifEmpty { "OfflineLibrary" }, pageData)
    }

    override fun closePage(context: Context) {
        (context as? Activity)?.finish()
    }
}
