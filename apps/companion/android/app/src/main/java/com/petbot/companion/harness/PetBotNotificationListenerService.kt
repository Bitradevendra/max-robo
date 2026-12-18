package com.petbot.companion.harness

import android.app.Notification
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import java.util.LinkedHashMap

data class CapturedNotificationRecord(
    val id: String,
    val key: String,
    val packageName: String,
    val appName: String,
    val sender: String,
    val message: String,
    val postTime: Long,
    val canReply: Boolean,
    val replyIntent: PendingIntent?,
    val remoteInputs: Array<RemoteInput>?
)

class PetBotNotificationListenerService : NotificationListenerService() {

    companion object {
        private const val TAG = "PetBotNotifListener"
        private const val MAX_RECORDS = 30

        @Volatile
        var isServiceConnected: Boolean = false
            private set

        @Volatile
        var onNotificationPostedCallback: ((CapturedNotificationRecord) -> Unit)? = null

        private val registryLock = Any()
        private val byKey = LinkedHashMap<String, CapturedNotificationRecord>()

        fun getRecentNotifications(): List<CapturedNotificationRecord> {
            synchronized(registryLock) {
                return byKey.values.toList().reversed()
            }
        }

        fun sendReply(
            ctx: Context,
            notificationKey: String,
            replyText: String
        ): Pair<Boolean, String> {
            val cleanText = replyText.trim()
            if (cleanText.isEmpty()) {
                return Pair(false, "Reply text cannot be empty")
            }

            val target = synchronized(registryLock) {
                if (notificationKey.isNotEmpty()) {
                    byKey[notificationKey] ?: byKey.values.lastOrNull {
                        it.canReply && (it.id == notificationKey || it.sender.contains(notificationKey, ignoreCase = true))
                    }
                } else {
                    byKey.values.lastOrNull { it.canReply }
                }
            }

            if (target == null) {
                return Pair(false, "No matching active notification found")
            }
            if (!target.canReply || target.replyIntent == null || target.remoteInputs.isNullOrEmpty()) {
                return Pair(false, "Notification from ${target.sender} does not support inline reply")
            }

            return try {
                val fillInIntent = Intent()
                val bundle = Bundle()
                for (ri in target.remoteInputs) {
                    bundle.putCharSequence(ri.resultKey, cleanText)
                }
                RemoteInput.addResultsToIntent(target.remoteInputs, fillInIntent, bundle)
                target.replyIntent.send(ctx, 0, fillInIntent)
                Pair(true, "Sent reply to ${target.sender} (${target.appName})")
            } catch (e: Exception) {
                Log.w(TAG, "RemoteInput reply failed: ${e.message}")
                Pair(false, e.message ?: "Reply PendingIntent failed")
            }
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        isServiceConnected = true
        try {
            activeNotifications?.forEach { recordStatusBarNotification(it) }
        } catch (e: Exception) {
            Log.w(TAG, "Failed seeding active notifications: ${e.message}")
        }
    }

    override fun onListenerDisconnected() {
        isServiceConnected = false
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn != null) {
            recordStatusBarNotification(sbn)
        }
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        if (sbn != null) {
            synchronized(registryLock) {
                byKey.remove(sbn.key)
            }
        }
    }

    private fun recordStatusBarNotification(sbn: StatusBarNotification) {
        if (sbn.packageName == packageName) return
        val notif = sbn.notification ?: return
        if ((notif.flags and Notification.FLAG_ONGOING_EVENT) != 0) return
        if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val extras = notif.extras ?: Bundle.EMPTY
        val convTitle = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString()?.trim()
        var messagingSender: String? = null
        var messagingText: String? = null
        val msgBundles = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            extras.getParcelableArray(Notification.EXTRA_MESSAGES, Bundle::class.java)
        } else {
            @Suppress("DEPRECATION")
            extras.getParcelableArray(Notification.EXTRA_MESSAGES)?.filterIsInstance<Bundle>()?.toTypedArray()
        }
        if (!msgBundles.isNullOrEmpty()) {
            val lastBundle = msgBundles.last()
            val rawMsg = lastBundle.getCharSequence("text")?.toString()?.trim()
            if (!rawMsg.isNullOrEmpty()) {
                messagingText = rawMsg
            }
            val bundleSender = lastBundle.getCharSequence("sender")?.toString()?.trim()
            if (!bundleSender.isNullOrEmpty()) {
                messagingSender = if (!convTitle.isNullOrEmpty() && !convTitle.equals(bundleSender, ignoreCase = true)) {
                    "$convTitle ($bundleSender)"
                } else {
                    bundleSender
                }
            }
        }
        val titleText = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim()
        val sender = messagingSender?.takeIf { it.isNotEmpty() }
            ?: convTitle?.takeIf { it.isNotEmpty() }
            ?: titleText?.takeIf { it.isNotEmpty() }
            ?: sbn.packageName
        val bigText = messagingText?.takeIf { it.isNotEmpty() }
            ?: extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim()
        val normalText = messagingText?.takeIf { it.isNotEmpty() }
            ?: extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim()
        val message = (bigText?.takeIf { it.isNotEmpty() } ?: normalText ?: "").take(300)
        if (sender.isEmpty() && message.isEmpty()) return

        var replyIntent: PendingIntent? = null
        var remoteInputs: Array<RemoteInput>? = null
        val actions = notif.actions
        if (actions != null) {
            for (act in actions) {
                val ris = act.remoteInputs
                if (ris != null && ris.isNotEmpty() && act.actionIntent != null) {
                    replyIntent = act.actionIntent
                    remoteInputs = ris
                    break
                }
            }
        }

        val appLabel = try {
            val ai = packageManager.getApplicationInfo(sbn.packageName, 0)
            packageManager.getApplicationLabel(ai).toString()
        } catch (_: Exception) {
            sbn.packageName
        }

        val rec = CapturedNotificationRecord(
            id = sbn.id.toString(),
            key = sbn.key,
            packageName = sbn.packageName,
            appName = appLabel,
            sender = sender,
            message = message,
            postTime = sbn.postTime,
            canReply = replyIntent != null && !remoteInputs.isNullOrEmpty(),
            replyIntent = replyIntent,
            remoteInputs = remoteInputs
        )

        synchronized(registryLock) {
            byKey.remove(sbn.key)
            byKey[sbn.key] = rec
            while (byKey.size > MAX_RECORDS) {
                val eldestKey = byKey.keys.firstOrNull() ?: break
                byKey.remove(eldestKey)
            }
        }
        try {
            onNotificationPostedCallback?.invoke(rec)
        } catch (_: Throwable) {
        }
    }
}
