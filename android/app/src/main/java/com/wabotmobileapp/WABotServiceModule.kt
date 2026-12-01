package com.wabotmobileapp

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class WABotServiceModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    init {
        WABotNotificationListener.reactContext = reactContext
    }

    override fun getName(): String = "WABotService"

    @ReactMethod
    fun startAlwaysOnService() {
        WABotNotificationListener.reactContext = reactContext
        val intent = Intent(reactContext, WABotForegroundService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            reactContext.startForegroundService(intent)
        } else {
            reactContext.startService(intent)
        }
    }

    @ReactMethod
    fun stopAlwaysOnService() {
        val intent = Intent(reactContext, WABotForegroundService::class.java)
        reactContext.stopService(intent)
    }

    @ReactMethod
    fun requestBatteryOptimizationExemption() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val pm = reactContext.getSystemService(Context.POWER_SERVICE) as PowerManager
            val pkg = reactContext.packageName
            if (!pm.isIgnoringBatteryOptimizations(pkg)) {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:$pkg")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                reactContext.startActivity(intent)
            }
        }
    }

    @ReactMethod
    fun isNotificationListenerEnabled(promise: Promise) {
        val enabledPackages = NotificationManagerCompat.getEnabledListenerPackages(reactContext)
        promise.resolve(enabledPackages.contains(reactContext.packageName))
    }

    @ReactMethod
    fun openNotificationListenerSettings() {
        val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        reactContext.startActivity(intent)
    }

    @ReactMethod
    fun sendWhatsAppReply(replyId: String, replyText: String, promise: Promise) {
        val ok = WABotNotificationListener.sendReply(reactContext, replyId, replyText)
        promise.resolve(ok)
    }

    @ReactMethod
    fun setAutoReplyEnabled(enabled: Boolean) {
        val prefs = reactContext.getSharedPreferences("wabot_prefs", Context.MODE_PRIVATE)
        prefs.edit().putBoolean("auto_reply_enabled", enabled).apply()
    }
}
