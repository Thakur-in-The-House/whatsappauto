package com.wabotmobileapp

import android.app.Notification
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Parcelable
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.concurrent.ConcurrentHashMap

class WABotNotificationListener : NotificationListenerService() {

    companion object {
        private val WHATSAPP_PACKAGES = setOf("com.whatsapp", "com.whatsapp.w4b")
        // Keyed by unique chatId (pkg + "|" + sbn.key) so different users never overwrite each other
        private val pendingReplies = ConcurrentHashMap<String, ReplyTarget>()
        private val recentMessages = ConcurrentHashMap<String, Long>()

        @Volatile
        var reactContext: ReactApplicationContext? = null

        data class ReplyTarget(
            val action: Notification.Action,
            val remoteInput: RemoteInput,
            val updatedAt: Long = System.currentTimeMillis()
        )

        fun sendReply(context: Context, chatId: String, replyText: String): Boolean {
            val target = pendingReplies[chatId] ?: return false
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

    private fun extractLatestMessage(notification: Notification): Pair<String, String>? {
        val extras = notification.extras ?: return null

        // 1. Prefer Android MessagingStyle EXTRA_MESSAGES (API 24+, accurate when multiple messages arrive)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            @Suppress("DEPRECATION")
            val rawMessages: Array<Parcelable>? = extras.getParcelableArray(Notification.EXTRA_MESSAGES)
            if (rawMessages != null && rawMessages.isNotEmpty()) {
                val lastBundle = rawMessages.last() as? Bundle
                if (lastBundle != null) {
                    val msgText = lastBundle.getCharSequence("text")?.toString()?.trim() ?: ""
                    val msgSender = (
                        lastBundle.getCharSequence("sender")?.toString()
                            ?: extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
                            ?: ""
                        ).trim()

                    if (msgSender.equals("You", ignoreCase = true)) return null
                    if (msgSender.isNotEmpty() && msgText.isNotEmpty()) {
                        return Pair(msgSender, msgText)
                    }
                }
            }
        }

        // 2. Fallback to standard EXTRA_TITLE / EXTRA_TEXT
        val sender = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim() ?: return null
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim() ?: return null
        if (sender.isEmpty() || text.isEmpty()) return null
        if (sender.equals("You", ignoreCase = true)) return null
        if (sender.equals("WhatsApp", ignoreCase = true) || sender.equals("WhatsApp Business", ignoreCase = true)) {
            return null
        }
        return Pair(sender, text)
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
        // Skip group chats so the bot only talks 1-on-1 with individual customers
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            if (extras.getBoolean(Notification.EXTRA_IS_GROUP_CONVERSATION, false)) return
        }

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

        val extracted = extractLatestMessage(notification) ?: return
        val sender = extracted.first
        val text = extracted.second

        // Ignore summary texts like "2 new messages"
        if (Regex("^\\d+\\s+new\\s+messages?$", RegexOption.IGNORE_CASE).matches(text)) return

        // Unique per-chat thread ID from Android StatusBarNotification key
        val rawKey = sbn.key ?: "$pkg|$sender"
        val chatId = "$pkg|$rawKey"

        // Deduplicate per chat + text within 3 seconds
        val now = System.currentTimeMillis()
        val dedupKey = "$chatId|$text"
        val lastSeen = recentMessages[dedupKey]
        if (lastSeen != null && (now - lastSeen) < 3000L) return
        recentMessages[dedupKey] = now

        if (recentMessages.size > 200) {
            val it = recentMessages.entries.iterator()
            while (it.hasNext()) {
                if (now - it.next().value > 60_000L) it.remove()
            }
        }
        if (pendingReplies.size > 200) {
            val it = pendingReplies.entries.iterator()
            while (it.hasNext()) {
                if (now - it.next().value.updatedAt > 1_800_000L) it.remove()
            }
        }

        // Store/refresh the reply target for this specific chatId
        pendingReplies[chatId] = ReplyTarget(replyAction, replyInput, now)

        val ctx = reactContext ?: return
        if (!ctx.hasActiveReactInstance()) return

        val params = Arguments.createMap().apply {
            putString("chatId", chatId)
            putString("replyId", chatId)
            putString("sender", sender)
            putString("text", text)
            putString("packageName", pkg)
            putDouble("timestamp", now.toDouble())
        }

        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onWhatsAppMessage", params)
    }
}
