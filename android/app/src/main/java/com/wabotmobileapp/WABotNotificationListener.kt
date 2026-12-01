package com.wabotmobileapp

import android.app.Notification
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class WABotNotificationListener : NotificationListenerService() {

    companion object {
        private val WHATSAPP_PACKAGES = setOf("com.whatsapp", "com.whatsapp.w4b")
        private val pendingReplies = ConcurrentHashMap<String, ReplyTarget>()
        private val recentMessages = ConcurrentHashMap<String, Long>()

        @Volatile
        var reactContext: ReactApplicationContext? = null

        data class ReplyTarget(
            val action: Notification.Action,
            val remoteInput: RemoteInput,
            val createdAt: Long = System.currentTimeMillis()
        )

        fun sendReply(context: Context, replyId: String, replyText: String): Boolean {
            val target = pendingReplies[replyId] ?: return false
            return try {
                val intent = Intent()
                val bundle = Bundle()
                bundle.putCharSequence(target.remoteInput.resultKey, replyText)
                RemoteInput.addResultsToIntent(arrayOf(target.remoteInput), intent, bundle)
                target.action.actionIntent.send(context, 0, intent)
                true
            } catch (e: Exception) {
                false
            }
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        val pkg = sbn.packageName ?: return
        if (!WHATSAPP_PACKAGES.contains(pkg)) return

        val prefs = getSharedPreferences("wabot_prefs", Context.MODE_PRIVATE)
        if (!prefs.getBoolean("auto_reply_enabled", true)) return

        val notification = sbn.notification ?: return
        if ((notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val extras = notification.extras ?: return
        // Skip group conversations so the bot doesn't spam group chats
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            if (extras.getBoolean(Notification.EXTRA_IS_GROUP_CONVERSATION, false)) return
        }

        val sender = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim() ?: return
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim() ?: return
        if (sender.isEmpty() || text.isEmpty()) return

        // Find the inline Reply action with RemoteInput
        val actions = notification.actions ?: return
        var replyAction: Notification.Action? = null
        var replyInput: RemoteInput? = null
        for (action in actions) {
            val inputs = action.remoteInputs ?: continue
            if (inputs.isNotEmpty()) {
                replyAction = action
                replyInput = inputs[0]
                break
            }
        }
        if (replyAction == null || replyInput == null) return

        // Deduplicate rapid notification updates for the same message
        val now = System.currentTimeMillis()
        val dedupKey = "$pkg|$sender|$text"
        val lastSeen = recentMessages[dedupKey]
        if (lastSeen != null && (now - lastSeen) < 4000L) return
        recentMessages[dedupKey] = now

        // Prune stale entries
        if (recentMessages.size > 100) {
            recentMessages.entries.removeIf { now - it.value > 60_000L }
        }
        if (pendingReplies.size > 100) {
            pendingReplies.entries.removeIf { now - it.value.createdAt > 600_000L }
        }

        val replyId = UUID.randomUUID().toString()
        pendingReplies[replyId] = ReplyTarget(replyAction, replyInput, now)

        val ctx = reactContext ?: return
        if (!ctx.hasActiveReactInstance()) return

        val params = Arguments.createMap().apply {
            putString("replyId", replyId)
            putString("sender", sender)
            putString("text", text)
            putString("packageName", pkg)
            putDouble("timestamp", now.toDouble())
        }

        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onWhatsAppMessage", params)
    }
}
