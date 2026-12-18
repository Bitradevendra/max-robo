package com.petbot.companion.harness

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Keeps PetBot Companion alive with a WakeLock and connectedDevice notification while running
 * multi-step Android UI tasks, Accessibility interactions, or long ESP32/PC sessions in background.
 */
class PetBotForegroundService : Service() {
    companion object {
        const val CHANNEL_ID = "lobo_harness_keepalive"
        const val NOTIFICATION_ID = 4407
        const val ACTION_STOP = "com.petbot.companion.harness.STOP_KEEPALIVE"
        private const val PREFS_NAME = "lobo_fg_service_prefs"
        private const val KEY_KEEPALIVE_ACTIVE = "keepalive_active"

        fun isKeepAliveEnabled(ctx: Context): Boolean {
            return try {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getBoolean(KEY_KEEPALIVE_ACTIVE, false)
            } catch (_: Throwable) {
                false
            }
        }

        private fun setKeepAliveEnabled(ctx: Context, enabled: Boolean) {
            try {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putBoolean(KEY_KEEPALIVE_ACTIVE, enabled)
                    .apply()
            } catch (_: Throwable) {
            }
        }

        fun start(ctx: Context) {
            setKeepAliveEnabled(ctx, true)
            try {
                val intent = Intent(ctx, PetBotForegroundService::class.java)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    ctx.startForegroundService(intent)
                } else {
                    ctx.startService(intent)
                }
            } catch (t: Throwable) {
                android.util.Log.w("PetBotFgService", "Foreground start deferred: ${t.message}")
            }
        }

        fun stop(ctx: Context) {
            setKeepAliveEnabled(ctx, false)
            try {
                ctx.stopService(Intent(ctx, PetBotForegroundService::class.java))
            } catch (_: Throwable) {
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    @Volatile private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Lobo Background Agent Active")
            .setContentText("Low-latency ESP32 Wi-Fi voice & background automation active")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val hasBt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    ContextCompat.checkSelfPermission(
                        this,
                        Manifest.permission.BLUETOOTH_CONNECT
                    ) == PackageManager.PERMISSION_GRANTED
                } else {
                    ContextCompat.checkSelfPermission(
                        this,
                        Manifest.permission.BLUETOOTH
                    ) == PackageManager.PERMISSION_GRANTED
                }
                val hasMic = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                    ContextCompat.checkSelfPermission(
                        this,
                        Manifest.permission.RECORD_AUDIO
                    ) == PackageManager.PERMISSION_GRANTED
                val fgsType = if (hasBt) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or
                        if (hasMic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or
                        if (hasMic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
                }
                startForeground(NOTIFICATION_ID, notification, fgsType)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundStarted = true
        } catch (t: Throwable) {
            android.util.Log.w("PetBotFgService", "startForeground failed: ${t.message}")
            foregroundStarted = false
            stopSelf()
            return
        }

        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PetBot:AgentKeepAlive")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            wakeLock = null
        }

        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm?.createWifiLock(mode, "PetBot:UdpVoiceLowLatency")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            wifiLock = null
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            setKeepAliveEnabled(this, false)
        }
        val keepAlive = isKeepAliveEnabled(this)
        if (!foregroundStarted || intent?.action == ACTION_STOP || (intent == null && !keepAlive)) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                }
            } catch (_: Throwable) {
            }
            stopSelf()
            return START_NOT_STICKY
        }
        return if (keepAlive) START_STICKY else START_NOT_STICKY
    }

    override fun onTimeout(startId: Int) {
        android.util.Log.w("PetBotFgService", "Foreground timeout signaled (API 34); stopping cleanly")
        stopSelf()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        android.util.Log.w("PetBotFgService", "Foreground timeout signaled (API 35, type=$fgsType); stopping cleanly")
        stopSelf()
    }

    override fun onDestroy() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
        }
        wakeLock = null
        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        } catch (_: Exception) {
        }
        wifiLock = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            if (mgr != null && mgr.getNotificationChannel(CHANNEL_ID) == null) {
                val chan = NotificationChannel(
                    CHANNEL_ID,
                    "Lobo Background Agent",
                    NotificationManager.IMPORTANCE_LOW
                )
                mgr.createNotificationChannel(chan)
            }
        }
    }
}
