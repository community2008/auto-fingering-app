package com.sunstrikes.autofingering.shell

import android.app.Application

/** Holds a reference to the app context for Kuikly shell adapters. */
class ShellApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        app = this
    }

    companion object {
        @JvmStatic lateinit var app: Application
    }
}
