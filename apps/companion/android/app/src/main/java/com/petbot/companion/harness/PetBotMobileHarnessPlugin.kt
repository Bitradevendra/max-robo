package com.petbot.companion.harness

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaMetadata
import android.media.MediaRecorder
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.MediaStore
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.util.Log
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyStore
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

/**
 * PetBot Mobile Partner Harness Plugin for Capacitor (Standard Android APIs)
 *
 * Connects the companion app and ESP32-S3 Pet Robot to the Android smartphone using
 * standard, Play-safe Android APIs and explicit runtime user permission prompts:
 * - Runtime Permissions: Nearby Bluetooth LE (BLUETOOTH_SCAN/CONNECT) and POST_NOTIFICATIONS
 * - Standard Intent Dispatch: Dialer (ACTION_DIAL), Clock Alarms/Timers, Calendar UI, Maps/Geo Navigation, Media, Torch, Ringer, Safe Deep Links
 * - Local Alerts: Standard NotificationChannel / NotificationCompat alerts
 * - Pocket Vault Share Target: Standard Android Share Sheet staging for MicroSD sync
 */
@CapacitorPlugin(
    name = "PetBotMobileHarness",
    permissions = [
        Permission(
            strings = [
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT
            ],
            alias = "bluetooth"
        ),
        Permission(
            strings = [Manifest.permission.ACCESS_FINE_LOCATION],
            alias = "location"
        ),
        Permission(
            strings = [Manifest.permission.POST_NOTIFICATIONS],
            alias = "notifications"
        ),
        Permission(
            strings = [Manifest.permission.RECORD_AUDIO],
            alias = "microphone"
        )
    ]
)
class PetBotMobileHarnessPlugin : Plugin() {

    companion object {
        private const val TAG = "PetBotMobilePlugin"
        private const val ALERT_CHANNEL_ID = "lobo_companion_alerts"
        private const val ALERT_CHANNEL_NAME = "Lobo Companion Alerts"
        private val ALLOWED_DEEP_LINK_SCHEMES = setOf("http", "https", "tel", "mailto", "geo", "petbot")

        private val PETBOT_SERVICE_UUID: UUID = UUID.fromString("6e400001-b5a3-f393-e0a9-e50e24dcca9e")
        private val PETBOT_CHAR_RX_UUID: UUID = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e")
        private val PETBOT_CHAR_TX_UUID: UUID = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dcca9e")
        private val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        private const val SECURE_STORAGE_KEY_ALIAS = "lobo_companion_aes_gcm_v1"
        private const val SECURE_STORAGE_PREFS = "lobo_secure_prefs_v1"
        private const val SECURE_STORAGE_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val SECURE_STORAGE_GCM_IV_BYTES = 12
        private const val SECURE_STORAGE_GCM_TAG_BITS = 128
    }

    private val secureStorageLock = Any()

    @Volatile private var isTorchOn = false
    private var torchCallback: CameraManager.TorchCallback? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private val bleWriteExecutor = Executors.newSingleThreadExecutor()
    private val ttsExecutor = Executors.newSingleThreadExecutor()
    @Volatile private var ttsEngine: TextToSpeech? = null
    @Volatile private var ttsReady = false
    @Volatile private var ttsInitLatch = CountDownLatch(1)
    private val ttsUtteranceCallbacks = ConcurrentHashMap<String, (Boolean) -> Unit>()
    private val bleLock = Any()
    private var activeGatt: BluetoothGatt? = null
    @Volatile private var connectingGatt: BluetoothGatt? = null
    private var connectTimeoutRunnable: Runnable? = null
    private var bleConnectRunnable: Runnable? = null
    private var activeRxChar: BluetoothGattCharacteristic? = null
    private var activeTxChar: BluetoothGattCharacteristic? = null
    private var currentMtuPayloadBytes = 20
    private var scannedWifiIp: String? = null
    private var scannedWsPort: Int = 8443
    private var pendingConnectCall: PluginCall? = null
    private var activeScanCallback: ScanCallback? = null
    @Volatile private var activeSpeechRecognizer: SpeechRecognizer? = null
    @Volatile private var phoneWakeActive = false
    @Volatile private var phoneWakePausedUntilMs = 0L
    @Volatile private var phoneWakeSensitivity = 55
    @Volatile private var phoneCommandMode = false
    @Volatile private var phoneCommandDeadlineMs = 0L
    @Volatile private var phoneCommandLastSpeechMs = 0L
    @Volatile private var phoneCommandSpokeOnce = false
    @Volatile private var phoneCommandWindowMs = 6000L
    @Volatile private var phoneAudioRecord: AudioRecord? = null
    private var phoneAudioWakeThread: Thread? = null
    private val phoneAudioWakeLock = Any()
    private var activeScanner: BluetoothLeScanner? = null
    private var scanTimeoutRunnable: Runnable? = null
    @Volatile private var writeAckLatch: CountDownLatch? = null
    @Volatile private var lastWriteOk = false

    // Fast LAN UDP Voice Listener (receives live ESP32 LBUD frames & sends LBST interrupts)
    private val udpLock = Any()
    @Volatile private var udpRxSocket: DatagramSocket? = null
    private var udpVoiceThread: Thread? = null
    @Volatile private var udpRunning = false
    @Volatile private var udpDownlinkAbort = false
    @Volatile private var udpTargetHost: String? = null
    @Volatile private var udpLockPriority: Byte = 0
    @Volatile private var udpCommandListening = false
    @Volatile private var udpCommandSilenceMs = 6000L
    @Volatile private var udpCommandUntilMs = 0L
    @Volatile private var resetUdpVadState = false
    @Volatile private var preservePostWakeRequested = false
    @Volatile private var isDownlinkTransmitting = false
    @Volatile private var downlinkGuardExpiresAtMs = 0L
    @Volatile private var postDownlinkCooldownUntilMs = 0L
    @Volatile private var downlinkGen = 0L
    @Volatile private var udpSensitivityFloorRms = 195.0
    @Volatile private var lastStandbyTailPcm: ByteArray? = null
    @Volatile private var lastStandbyWakeSnapPos = 0
    @Volatile private var lastStandbyFlushMs = 0L
    private var multicastLock: WifiManager.MulticastLock? = null
    private val udpCtrlExecutor = Executors.newSingleThreadExecutor()
    private val udpDownlinkExecutor = Executors.newSingleThreadExecutor()
    private val httpExecutor = Executors.newCachedThreadPool()
    private val nsdExecutor = Executors.newSingleThreadExecutor()
    private val nsdResolveLock = Any()

    override fun load() {
        super.load()
        ensureNotificationChannel()
        initTtsEngineIfNeeded()
        prewarmNvidiaTls()
        registerTorchStateCallback()
        PetBotNotificationListenerService.onNotificationPostedCallback = { rec ->
            notifyListeners("notificationPosted", JSObject().apply {
                put("id", rec.id)
                put("key", rec.key)
                put("packageName", rec.packageName)
                put("appName", rec.appName)
                put("sender", rec.sender)
                put("message", rec.message)
                put("postTime", rec.postTime)
                put("canReply", rec.canReply)
            })
        }
        Log.i(TAG, "PetBotMobileHarnessPlugin loaded with standard Android APIs")
    }

    private fun prewarmNvidiaTls() {
        httpExecutor.execute {
            try {
                val conn = (URL("https://integrate.api.nvidia.com/v1/models").openConnection() as HttpURLConnection).apply {
                    requestMethod = "HEAD"
                    connectTimeout = 4000
                    readTimeout = 4000
                    setRequestProperty("Connection", "Keep-Alive")
                }
                conn.responseCode
                conn.inputStream?.close()
            } catch (_: Throwable) {
            }
        }
    }

    @Synchronized
    private fun initTtsEngineIfNeeded(force: Boolean = false) {
        if (ttsReady && ttsEngine != null) return
        if (!force && ttsEngine != null && ttsInitLatch.count > 0L) return
        ttsReady = false
        val latch = CountDownLatch(1)
        ttsInitLatch = latch
        try {
            ttsEngine?.shutdown()
        } catch (_: Throwable) {
        }
        ttsEngine = null
        try {
            ttsEngine = TextToSpeech(context.applicationContext) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    ttsEngine?.language = Locale.getDefault()
                    ttsEngine?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                        override fun onStart(utteranceId: String?) {}
                        override fun onDone(utteranceId: String?) {
                            if (utteranceId != null) {
                                ttsUtteranceCallbacks.remove(utteranceId)?.invoke(true)
                            }
                        }
                        override fun onStop(utteranceId: String?, interrupted: Boolean) {
                            if (utteranceId != null) {
                                ttsUtteranceCallbacks.remove(utteranceId)?.invoke(false)
                            }
                        }
                        @Deprecated("Required for API compat")
                        override fun onError(utteranceId: String?) {
                            if (utteranceId != null) {
                                ttsUtteranceCallbacks.remove(utteranceId)?.invoke(false)
                            }
                        }
                        override fun onError(utteranceId: String?, errorCode: Int) {
                            if (utteranceId != null) {
                                ttsUtteranceCallbacks.remove(utteranceId)?.invoke(false)
                            }
                        }
                    })
                    ttsReady = true
                }
                latch.countDown()
            }
        } catch (t: Throwable) {
            Log.w(TAG, "TextToSpeech init deferred/failed: ${t.message}")
            latch.countDown()
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val existing = nm.getNotificationChannel(ALERT_CHANNEL_ID)
            if (existing == null) {
                val channel = NotificationChannel(
                    ALERT_CHANNEL_ID,
                    ALERT_CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "Reminders, timers, and status alerts from your Lobo pet."
                }
                nm.createNotificationChannel(channel)
            }
        }
    }

    private fun hasBluetoothPermission(): Boolean {
        val ctx = context
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.BLUETOOTH) == PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun hasNotificationPermission(): Boolean {
        val ctx = context
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            NotificationManagerCompat.from(ctx).areNotificationsEnabled()
        }
    }

    private fun hasDndPolicyAccess(): Boolean {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        return nm.isNotificationPolicyAccessGranted
    }

    private fun hasNotificationListenerPermission(): Boolean {
        return try {
            PetBotNotificationListenerService.isServiceConnected ||
                NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)
        } catch (_: Exception) {
            false
        }
    }

    private fun hasAccessibilityPermission(): Boolean {
        if (PetBotAccessibilityService.instance != null) return true
        return try {
            val enabled = Settings.Secure.getString(
                context.contentResolver,
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
            ) ?: ""
            enabled.contains("${context.packageName}/") &&
                enabled.contains("PetBotAccessibilityService")
        } catch (_: Exception) {
            false
        }
    }

    private fun hasMicrophonePermission(): Boolean {
        return ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun hasBatteryOptimizationExemption(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
                pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }
    }

    private fun hasOverlayPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Settings.canDrawOverlays(context)
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }
    }

    private fun startActivitySafely(intent: Intent) {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val svc = PetBotAccessibilityService.instance
        if (svc != null) {
            try {
                svc.startActivity(intent)
                return
            } catch (_: Throwable) {
            }
        }
        context.startActivity(intent)
    }

    private fun buildPermissionsPayload(): JSObject {
        val bluetoothGranted = hasBluetoothPermission()
        val notificationsGranted = hasNotificationPermission()
        val micGranted = hasMicrophonePermission()
        val batteryExempt = hasBatteryOptimizationExemption()
        val overlayGranted = hasOverlayPermission()
        val dndGranted = hasDndPolicyAccess()
        val notifListenerGranted = hasNotificationListenerPermission()
        val a11yGranted = hasAccessibilityPermission()

        return JSObject().apply {
            put("bluetooth", bluetoothGranted)
            put("notifications", notificationsGranted)
            put("microphone", micGranted)
            put("batteryOptimizationExempt", batteryExempt)
            put("overlay", overlayGranted)
            put("dndAccess", dndGranted)
            put("standardApisReady", true)
            put("notificationListener", notifListenerGranted)
            put("accessibilityService", a11yGranted)
            put("callPhone", false)
        }
    }

    // --- Standard Runtime Permission APIs ---

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        call.resolve(buildPermissionsPayload())
    }

    @PluginMethod
    fun requestPermission(call: PluginCall) {
        val permission = (call.getString("permission") ?: "ALL").uppercase()
        val ctx = context

        when (permission) {
            "BLUETOOTH" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !hasBluetoothPermission()) {
                    requestPermissionForAlias("bluetooth", call, "permissionResultCallback")
                } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && !hasBluetoothPermission()) {
                    requestPermissionForAlias("location", call, "permissionResultCallback")
                } else {
                    val res = buildPermissionsPayload().apply {
                        put("granted", hasBluetoothPermission())
                        put("opened", false)
                    }
                    call.resolve(res)
                }
            }

            "NOTIFICATIONS" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    if (!hasNotificationPermission()) {
                        requestPermissionForAlias("notifications", call, "permissionResultCallback")
                    } else {
                        val res = buildPermissionsPayload().apply {
                            put("granted", true)
                            put("opened", false)
                        }
                        call.resolve(res)
                    }
                } else if (NotificationManagerCompat.from(ctx).areNotificationsEnabled()) {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                } else {
                    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                        putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(intent)
                    val res = buildPermissionsPayload().apply {
                        put("granted", false)
                        put("opened", true)
                    }
                    call.resolve(res)
                }
            }

            "DND" -> {
                if (hasDndPolicyAccess()) {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                } else {
                    val intent = Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(intent)
                    val res = buildPermissionsPayload().apply {
                        put("granted", false)
                        put("opened", true)
                    }
                    call.resolve(res)
                }
            }

            "NOTIFICATION_LISTENER" -> {
                if (hasNotificationListenerPermission()) {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                } else {
                    val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(intent)
                    val res = buildPermissionsPayload().apply {
                        put("granted", false)
                        put("opened", true)
                    }
                    call.resolve(res)
                }
            }

            "ACCESSIBILITY" -> {
                if (hasAccessibilityPermission()) {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                } else {
                    val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(intent)
                    val res = buildPermissionsPayload().apply {
                        put("granted", false)
                        put("opened", true)
                    }
                    call.resolve(res)
                }
            }

            "MICROPHONE" -> {
                if (!hasMicrophonePermission()) {
                    requestPermissionForAlias("microphone", call, "permissionResultCallback")
                } else {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                }
            }

            "BATTERY_OPTIMIZATION" -> {
                if (hasBatteryOptimizationExemption()) {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                } else {
                    var opened = false
                    try {
                        val intent = Intent(
                            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                            Uri.parse("package:${ctx.packageName}")
                        ).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        ctx.startActivity(intent)
                        opened = true
                    } catch (_: Throwable) {
                        try {
                            val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            ctx.startActivity(fallback)
                            opened = true
                        } catch (_: Throwable) {
                        }
                    }
                    val res = buildPermissionsPayload().apply {
                        put("granted", hasBatteryOptimizationExemption())
                        put("opened", opened)
                    }
                    call.resolve(res)
                }
            }

            "OVERLAY" -> {
                if (hasOverlayPermission()) {
                    val res = buildPermissionsPayload().apply {
                        put("granted", true)
                        put("opened", false)
                    }
                    call.resolve(res)
                } else {
                    var opened = false
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        try {
                            val intent = Intent(
                                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                Uri.parse("package:${ctx.packageName}")
                            ).apply {
                                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            ctx.startActivity(intent)
                            opened = true
                        } catch (_: Throwable) {
                        }
                    }
                    val res = buildPermissionsPayload().apply {
                        put("granted", hasOverlayPermission())
                        put("opened", opened)
                    }
                    call.resolve(res)
                }
            }

            "ALL" -> {
                val aliases = mutableListOf<String>()
                if (!hasBluetoothPermission()) {
                    aliases.add(if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) "bluetooth" else "location")
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
                    aliases.add("notifications")
                }
                if (!hasMicrophonePermission()) {
                    aliases.add("microphone")
                }

                if (aliases.isNotEmpty()) {
                    requestPermissionForAliases(aliases.toTypedArray(), call, "permissionResultCallback")
                } else {
                    val granted = hasBluetoothPermission() && hasNotificationPermission() && hasMicrophonePermission()
                    val res = buildPermissionsPayload().apply {
                        put("granted", granted)
                        put("opened", false)
                    }
                    call.resolve(res)
                }
            }

            "APP_INFO" -> {
                var opened = false
                try {
                    val intent = Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:${ctx.packageName}")
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    ctx.startActivity(intent)
                    opened = true
                } catch (_: Throwable) {
                }
                val res = buildPermissionsPayload().apply {
                    put("granted", false)
                    put("opened", opened)
                }
                call.resolve(res)
            }

            else -> {
                call.reject("Unsupported permission request: $permission")
            }
        }
    }

    @PluginMethod
    fun openAppInfoSettings(call: PluginCall) {
        try {
            val intent = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${context.packageName}")
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            call.resolve(JSObject().put("success", true).put("opened", true))
        } catch (e: Exception) {
            call.resolve(
                JSObject()
                    .put("success", false)
                    .put("opened", false)
                    .put("error", e.message ?: "Failed to open App Info settings")
            )
        }
    }

    @PermissionCallback
    fun permissionResultCallback(call: PluginCall) {
        val requested = (call.getString("permission") ?: "ALL").uppercase()
        val payload = buildPermissionsPayload().apply {
            val granted = when (requested) {
                "BLUETOOTH" -> optBoolean("bluetooth", false)
                "NOTIFICATIONS" -> optBoolean("notifications", false)
                "MICROPHONE" -> optBoolean("microphone", false)
                "BATTERY_OPTIMIZATION" -> optBoolean("batteryOptimizationExempt", false)
                "ALL" -> optBoolean("bluetooth", false) && optBoolean("notifications", false) && optBoolean("microphone", false)
                else -> false
            }
            put("granted", granted)
            put("opened", false)
        }
        call.resolve(payload)
    }

    // --- Standard Local Notifications ---

    @PluginMethod
    fun postLocalNotification(call: PluginCall) {
        if (!hasNotificationPermission()) {
            call.resolve(JSObject().apply {
                put("success", false)
                put("permissionRequired", "NOTIFICATIONS")
            })
            return
        }

        val title = call.getString("title") ?: "Lobo Companion"
        val body = call.getString("body") ?: ""
        val notifId = call.getInt("id") ?: (System.currentTimeMillis() and 0x7fffffff).toInt()

        ensureNotificationChannel()
        val builder = NotificationCompat.Builder(context, ALERT_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)

        NotificationManagerCompat.from(context).notify(notifId, builder.build())
        call.resolve(JSObject().put("success", true).put("id", notifId))
    }

    @PluginMethod
    fun getRecentNotifications(call: PluginCall) {
        if (!hasNotificationListenerPermission()) {
            call.resolve(JSObject().apply {
                put("notifications", JSArray())
                put("permissionRequired", "NOTIFICATION_LISTENER")
                put("error", "Notification access not enabled for Lobo")
            })
            return
        }
        val list = PetBotNotificationListenerService.getRecentNotifications()
        val arr = JSArray()
        for (rec in list) {
            arr.put(JSObject().apply {
                put("id", rec.id)
                put("key", rec.key)
                put("packageName", rec.packageName)
                put("appName", rec.appName)
                put("sender", rec.sender)
                put("message", rec.message)
                put("postTime", rec.postTime)
                put("canReply", rec.canReply)
            })
        }
        call.resolve(JSObject().apply {
            put("notifications", arr)
            put("count", arr.length())
        })
    }

    @PluginMethod
    fun sendNotificationReply(call: PluginCall) {
        if (!hasNotificationListenerPermission()) {
            call.resolve(JSObject().apply {
                put("success", false)
                put("permissionRequired", "NOTIFICATION_LISTENER")
                put("reason", "Enable Notification Access for Lobo to reply to messages")
            })
            return
        }
        val key = call.getString("notificationKey") ?: ""
        val replyText = call.getString("replyText") ?: ""
        val (ok, reason) = PetBotNotificationListenerService.sendReply(context, key, replyText)
        call.resolve(JSObject().apply {
            put("success", ok)
            put("reason", reason)
        })
    }

    // --- Pillar 2: Standard Android Intent & Hardware Control Dispatcher ---

    @PluginMethod
    fun dispatchIntentAction(call: PluginCall) {
        val actionType = call.getString("actionType")?.uppercase()
        val params = call.getObject("params") ?: JSObject()
        val ctx = context

        try {
            when (actionType) {
                "CALL" -> {
                    // Uses standard ACTION_DIAL so the user confirms in the system dialer without CALL_PHONE permission
                    val phone = params.optString("phoneNumber", "").trim()
                    if (phone.isEmpty()) {
                        call.reject("Missing phoneNumber")
                        return
                    }
                    val intent = Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", phone, null))
                    startActivitySafely(intent)
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("mode", "ACTION_DIAL")
                        put("completionState", "PENDING_CONFIRMATION")
                        put("requiresUserAction", "CONFIRM_CALL")
                    })
                }

                "ALARM" -> {
                    val hour = params.optInt("hour", 7).coerceIn(0, 23)
                    val minutes = params.optInt("minutes", 0).coerceIn(0, 59)
                    val message = params.optString("message", "Lobo Alarm")
                    val skipUi = params.optBoolean("skipUi", false)

                    val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
                        putExtra(AlarmClock.EXTRA_HOUR, hour)
                        putExtra(AlarmClock.EXTRA_MINUTES, minutes)
                        putExtra(AlarmClock.EXTRA_MESSAGE, message)
                        putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi)
                    }
                    startActivitySafely(intent)
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("completionState", if (skipUi) "DISPATCHED" else "PENDING_CONFIRMATION")
                        if (!skipUi) put("requiresUserAction", "CONFIRM_SAVE")
                    })
                }

                "TIMER" -> {
                    val seconds = params.optInt("seconds", 60).coerceAtLeast(1)
                    val message = params.optString("message", "Lobo Timer")
                    val skipUi = params.optBoolean("skipUi", false)

                    val intent = Intent(AlarmClock.ACTION_SET_TIMER).apply {
                        putExtra(AlarmClock.EXTRA_LENGTH, seconds)
                        putExtra(AlarmClock.EXTRA_MESSAGE, message)
                        putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi)
                    }
                    startActivitySafely(intent)
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("completionState", if (skipUi) "DISPATCHED" else "PENDING_CONFIRMATION")
                        if (!skipUi) put("requiresUserAction", "CONFIRM_START")
                    })
                }

                "CALENDAR" -> {
                    val title = params.optString("title", "New Event")
                    val startTime = params.optLong("startTime", System.currentTimeMillis())
                    val endTime = params.optLong("endTime", startTime + 3600000)
                    val description = params.optString("description", "")

                    val intent = Intent(Intent.ACTION_INSERT).apply {
                        data = CalendarContract.Events.CONTENT_URI
                        putExtra(CalendarContract.Events.TITLE, title)
                        putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startTime)
                        putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endTime)
                        putExtra(CalendarContract.Events.DESCRIPTION, description)
                    }
                    startActivitySafely(intent)
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("completionState", "PENDING_CONFIRMATION")
                        put("requiresUserAction", "CONFIRM_SAVE")
                    })
                }

                "NAVIGATION" -> {
                    val destination = params.optString("destination", "").trim()
                    if (destination.isEmpty()) {
                        call.resolve(JSObject().put("success", false).put("error", "Empty navigation destination"))
                        return
                    }
                    val mode = params.getString("mode", "driving") ?: "driving"
                    val mapsIntent = Intent(
                        Intent.ACTION_VIEW,
                        Uri.parse("google.navigation:q=" + Uri.encode(destination) + "&mode=" + Uri.encode(mode))
                    ).apply {
                        setPackage("com.google.android.apps.maps")
                    }

                    try {
                        startActivitySafely(mapsIntent)
                    } catch (_: ActivityNotFoundException) {
                        val fallbackIntent = Intent(
                            Intent.ACTION_VIEW,
                            Uri.parse("geo:0,0?q=" + Uri.encode(destination))
                        )
                        startActivitySafely(fallbackIntent)
                    }
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("completionState", "DISPATCHED")
                        put("requiresUserAction", "START_NAVIGATION_IF_NEEDED")
                    })
                }

                "MEDIA" -> {
                    val command = params.getString("command", "PLAY_PAUSE")?.uppercase()
                    val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                    val keyCode = when (command) {
                        "PLAY" -> KeyEvent.KEYCODE_MEDIA_PLAY
                        "PAUSE" -> KeyEvent.KEYCODE_MEDIA_PAUSE
                        "NEXT" -> KeyEvent.KEYCODE_MEDIA_NEXT
                        "PREVIOUS" -> KeyEvent.KEYCODE_MEDIA_PREVIOUS
                        else -> KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                    }
                    audioManager.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, keyCode))
                    audioManager.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, keyCode))
                    call.resolve(JSObject().put("success", true).put("completionState", "DISPATCHED"))
                }

                "TORCH" -> {
                    if (!ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)) {
                        call.reject("Device does not support camera flash")
                        return
                    }
                    val enable = params.optBoolean("enabled", !isTorchOn)
                    val cameraManager = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
                    val cameraId = findFlashCameraId(cameraManager)
                    if (cameraId == null) {
                        call.reject("No flash-capable camera unit available")
                        return
                    }
                    cameraManager.setTorchMode(cameraId, enable)
                    isTorchOn = enable
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("torchEnabled", isTorchOn)
                    })
                }

                "RINGER" -> {
                    val mode = params.getString("mode", "NORMAL")?.uppercase()
                    val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                    val targetMode = when (mode) {
                        "SILENT" -> AudioManager.RINGER_MODE_SILENT
                        "VIBRATE" -> AudioManager.RINGER_MODE_VIBRATE
                        else -> AudioManager.RINGER_MODE_NORMAL
                    }

                    if (!hasDndPolicyAccess() &&
                        (targetMode == AudioManager.RINGER_MODE_SILENT || audioManager.ringerMode == AudioManager.RINGER_MODE_SILENT)
                    ) {
                        call.resolve(JSObject().apply {
                            put("success", false)
                            put("permissionRequired", "DND")
                        })
                        return
                    }

                    audioManager.ringerMode = targetMode
                    call.resolve(JSObject().put("success", true))
                }

                "OPEN_APP" -> {
                    val requested = params.optString("appName", "").trim()
                    if (requested.isEmpty()) {
                        call.resolve(JSObject().put("success", false).put("error", "No app name specified"))
                        return
                    }

                    val lower = requested.lowercase(Locale.getDefault())
                    if (lower == "settings" || lower == "phone settings") {
                        startActivitySafely(Intent(Settings.ACTION_SETTINGS))
                        call.resolve(JSObject().put("success", true).put("appName", "Settings"))
                        return
                    }
                    if (lower == "camera") {
                        val camIntent = Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA)
                        try {
                            startActivitySafely(camIntent)
                            call.resolve(JSObject().put("success", true).put("appName", "Camera"))
                            return
                        } catch (_: Throwable) {
                            // Fall through to launcher package scan
                        }
                    }

                    val pm = ctx.packageManager
                    val mainIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                    val apps = pm.queryIntentActivities(mainIntent, 0)
                    val normalizedQuery = lower.replace(" ", "")

                    var bestPkg: String? = null
                    var bestLabel: String? = null
                    for (ri in apps) {
                        val pkg = ri.activityInfo?.packageName ?: continue
                        val label = ri.loadLabel(pm).toString()
                        val labelLower = label.lowercase(Locale.getDefault())
                        if (labelLower == lower || labelLower.replace(" ", "") == normalizedQuery) {
                            bestPkg = pkg
                            bestLabel = label
                            break
                        }
                        if (bestPkg == null && (labelLower.contains(lower) || pkg.lowercase(Locale.getDefault()).contains(normalizedQuery))) {
                            bestPkg = pkg
                            bestLabel = label
                        }
                    }

                    if (bestPkg == null) {
                        val knownPackages = mapOf(
                            "youtube" to "com.google.android.youtube",
                            "whatsapp" to "com.whatsapp",
                            "chrome" to "com.android.chrome",
                            "instagram" to "com.instagram.android",
                            "spotify" to "com.spotify.music",
                            "maps" to "com.google.android.apps.maps",
                            "googlemaps" to "com.google.android.apps.maps",
                            "gmail" to "com.google.android.gm",
                            "photos" to "com.google.android.apps.photos",
                            "gallery" to "com.google.android.apps.photos",
                            "calculator" to "com.google.android.calculator",
                            "clock" to "com.google.android.deskclock",
                            "calendar" to "com.google.android.calendar",
                            "messages" to "com.google.android.apps.messaging",
                            "playstore" to "com.android.vending"
                        )
                        val aliasPkg = knownPackages[normalizedQuery]
                        if (aliasPkg != null && pm.getLaunchIntentForPackage(aliasPkg) != null) {
                            bestPkg = aliasPkg
                            bestLabel = requested
                        }
                    }

                    if (bestPkg != null) {
                        val launchIntent = pm.getLaunchIntentForPackage(bestPkg)
                        if (launchIntent != null) {
                            startActivitySafely(launchIntent)
                            call.resolve(JSObject().put("success", true).put("appName", bestLabel ?: requested).put("packageName", bestPkg))
                            return
                        }
                    }

                    call.resolve(JSObject().put("success", false).put("error", "App '$requested' not found on this phone"))
                }

                "PLAY_MEDIA" -> {
                    val q = params.optString("query", "").trim()
                    val app = params.optString("app", "youtube").lowercase(Locale.getDefault())
                    if (q.isEmpty()) {
                        call.resolve(JSObject().put("success", false).put("error", "Empty media query"))
                        return
                    }
                    val pm = ctx.packageManager
                    val targetPkg = when {
                        app.contains("spotify") -> "com.spotify.music"
                        app.contains("music") -> "com.google.android.apps.youtube.music"
                        else -> "com.google.android.youtube"
                    }
                    val pkgInstalled = pm.getLaunchIntentForPackage(targetPkg) != null
                    var launched = false
                    var launchPkg = targetPkg

                    val sortByDate = params.optBoolean("sortByDate", false) ||
                        params.optString("sortBy", "").equals("latest", ignoreCase = true) ||
                        params.optString("sortBy", "").equals("date", ignoreCase = true) ||
                        params.optString("sort", "").equals("latest", ignoreCase = true)

                    if (app.contains("spotify") || app.contains("music")) {
                        val playIntent = Intent("android.media.action.MEDIA_PLAY_FROM_SEARCH").apply {
                            putExtra(android.app.SearchManager.QUERY, q)
                            if (pkgInstalled) setPackage(targetPkg)
                        }
                        try {
                            startActivitySafely(playIntent)
                            launched = true
                        } catch (_: Throwable) {
                        }
                    }

                    if (!launched) {
                        val ytSearchUrl = "https://www.youtube.com/results?search_query=" +
                            Uri.encode(q) +
                            if (sortByDate) "&sp=CAI%3D" else ""
                        val ytIntent = Intent(Intent.ACTION_VIEW, Uri.parse(ytSearchUrl)).apply {
                            if (pm.getLaunchIntentForPackage("com.google.android.youtube") != null) {
                                setPackage("com.google.android.youtube")
                                launchPkg = "com.google.android.youtube"
                            } else {
                                launchPkg = ""
                            }
                        }
                        try {
                            startActivitySafely(ytIntent)
                            launched = true
                        } catch (_: Throwable) {
                            val fallback = Intent(Intent.ACTION_VIEW, Uri.parse(ytSearchUrl))
                            startActivitySafely(fallback)
                            launched = true
                            launchPkg = ""
                        }
                    }
                    call.resolve(JSObject().put("success", launched).put("query", q).put("packageName", launchPkg))
                }

                "SEARCH_WEB" -> {
                    val q = params.optString("query", "").trim()
                    val target = params.optString("target", "google").lowercase(Locale.getDefault())
                    val sortByDate = params.optBoolean("sortByDate", false) ||
                        params.optString("sortBy", "").equals("latest", ignoreCase = true) ||
                        params.optString("sortBy", "").equals("date", ignoreCase = true) ||
                        params.optString("sort", "").equals("latest", ignoreCase = true)
                    if (q.isEmpty()) {
                        call.resolve(JSObject().put("success", false).put("error", "Empty search query"))
                        return
                    }
                    val url = if (target == "youtube") {
                        "https://www.youtube.com/results?search_query=" +
                            Uri.encode(q) +
                            if (sortByDate) "&sp=CAI%3D" else ""
                    } else {
                        "https://www.google.com/search?q=" + Uri.encode(q)
                    }
                    val pm = ctx.packageManager
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                        if (target == "youtube" && pm.getLaunchIntentForPackage("com.google.android.youtube") != null) {
                            setPackage("com.google.android.youtube")
                        }
                    }
                    try {
                        startActivitySafely(intent)
                    } catch (_: Throwable) {
                        startActivitySafely(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    }
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("url", url)
                        put("completionState", "PENDING_VERIFICATION")
                        put("requiresScreenVerification", true)
                    })
                }

                "DEEP_LINK" -> {
                    val rawUrl = params.getString("url")?.trim() ?: ""
                    val normalizedUrl = if (rawUrl.contains("youtube.com", ignoreCase = true) && rawUrl.contains("sp=CAI%253D")) {
                        rawUrl.replace("sp=CAI%253D", "sp=CAI%3D")
                    } else {
                        rawUrl
                    }
                    val parsed = Uri.parse(normalizedUrl)
                    val scheme = parsed.scheme?.lowercase()
                    if (scheme == null || !ALLOWED_DEEP_LINK_SCHEMES.contains(scheme)) {
                        call.reject("Unsupported or unsafe deep link scheme")
                        return
                    }
                    val intent = Intent(Intent.ACTION_VIEW, parsed).apply {
                        if (normalizedUrl.contains("youtube.com", ignoreCase = true) &&
                            ctx.packageManager.getLaunchIntentForPackage("com.google.android.youtube") != null) {
                            setPackage("com.google.android.youtube")
                        }
                    }
                    try {
                        startActivitySafely(intent)
                    } catch (_: Throwable) {
                        startActivitySafely(Intent(Intent.ACTION_VIEW, parsed))
                    }
                    call.resolve(JSObject().put("success", true))
                }

                else -> {
                    call.reject("Unsupported intent actionType: $actionType")
                }
            }
        } catch (se: SecurityException) {
            Log.w(TAG, "Missing permission executing $actionType: ${se.message}")
            call.resolve(JSObject().apply {
                put("success", false)
                put("permissionRequired", actionType)
                put("error", se.message)
            })
        } catch (e: Exception) {
            Log.e(TAG, "Error executing intent action $actionType: ${e.message}", e)
            call.reject("Intent execution failed: ${e.message}")
        }
    }

    private fun registerTorchStateCallback() {
        try {
            if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)) return
            val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return
            val flashId = findFlashCameraId(cameraManager) ?: return
            val cb = object : CameraManager.TorchCallback() {
                override fun onTorchModeChanged(cameraId: String, enabled: Boolean) {
                    if (cameraId == flashId) {
                        isTorchOn = enabled
                    }
                }
            }
            cameraManager.registerTorchCallback(cb, mainHandler)
            torchCallback = cb
        } catch (_: Throwable) {
        }
    }

    private fun findFlashCameraId(cameraManager: CameraManager): String? {
        var fallbackId: String? = null
        for (id in cameraManager.cameraIdList) {
            val chars = cameraManager.getCameraCharacteristics(id)
            val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            if (!hasFlash) continue
            val facing = chars.get(CameraCharacteristics.LENS_FACING)
            if (facing == CameraCharacteristics.LENS_FACING_BACK) {
                return id
            }
            if (fallbackId == null) {
                fallbackId = id
            }
        }
        return fallbackId
    }

    // --- Pillar 3: Screen Automation Compatibility Endpoints ---

    @PluginMethod
    fun dumpAccessibilityTree(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            call.reject("Accessibility service not enabled. Enable Lobo Screen Control in Android Accessibility settings.")
            return
        }
        val tree = svc.dumpTreeJson()
        if (tree == null) {
            call.reject("Active window tree unavailable right now")
            return
        }
        call.resolve(JSObject().put("tree", tree))
    }

    @PluginMethod
    fun performAccessibilityAction(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            call.resolve(JSObject().apply {
                put("success", false)
                put("permissionRequired", "ACCESSIBILITY")
                put("reason", "Accessibility service not enabled for Lobo")
            })
            return
        }
        val nodeId = call.getString("nodeId")
        val textMatch = call.getString("textMatch")
        val resourceId = call.getString("resourceId")
        val actionType = call.getString("actionType") ?: "CLICK"
        val actionArg = call.getString("actionArg")
        httpExecutor.execute {
            val (ok, reason) = svc.performNodeAction(
                nodeId = nodeId,
                textMatch = textMatch,
                resourceId = resourceId,
                actionType = actionType,
                actionArg = actionArg
            )
            call.resolve(JSObject().apply {
                put("success", ok)
                put("reason", reason)
            })
        }
    }

    @PluginMethod
    fun performGlobalAction(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            call.resolve(JSObject().apply {
                put("success", false)
                put("permissionRequired", "ACCESSIBILITY")
                put("reason", "Accessibility service not enabled for Lobo")
            })
            return
        }
        val action = call.getString("action") ?: "BACK"
        val ok = svc.performGlobalNavigation(action)
        call.resolve(JSObject().apply {
            put("success", ok)
            put("action", action)
        })
    }

    // --- Artemis Native Accessibility Engine Methods ---

    private fun resolveAccessibilityDenied(call: PluginCall, includeSnapshotFields: Boolean = false) {
        val obj = JSObject().apply {
            put("success", false)
            put("permissionRequired", "ACCESSIBILITY")
            put("error", "Accessibility service not enabled for Lobo")
            if (includeSnapshotFields) {
                put("packageName", "")
                put("activityName", "")
                put("width", 0)
                put("height", 0)
                put("rotation", 0)
                put("hasScreenshot", false)
                put("screenshotBase64", "")
                put("screenshotMime", "image/jpeg")
                put("elements", JSArray())
                put("xml", "")
            }
        }
        call.resolve(obj)
    }

    @PluginMethod
    fun artemisSnapshot(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            resolveAccessibilityDenied(call, includeSnapshotFields = true)
            return
        }
        val includeScreenshot = call.getBoolean("includeScreenshot") ?: true
        val wantXml = call.getBoolean("wantXml") ?: false
        httpExecutor.execute {
            try {
                val raw = svc.artemisCaptureSnapshot(includeScreenshot, wantXml)
                val ok = raw.optBoolean("success", false)
                val hasScreenshot = raw.optBoolean("has_screenshot", false)
                val out = JSObject().apply {
                    put("success", ok)
                    put("packageName", raw.optString("package", svc.getCurrentPackageName()))
                    put("activityName", raw.optString("activity", svc.getCurrentActivityName()))
                    put("width", raw.optInt("width", 0))
                    put("height", raw.optInt("height", 0))
                    put("rotation", raw.optInt("rotation", 0))
                    put("hasScreenshot", hasScreenshot)
                    put("screenshotBase64", raw.optString("screenshot_base64", ""))
                    put("screenshotMime", "image/jpeg")
                    put("elements", raw.optJSONArray("elements") ?: JSONArray())
                    put("xml", raw.optString("xml", ""))
                    val err = raw.optString("error", "")
                    if (err.isNotEmpty()) {
                        put("error", err)
                    } else if (!hasScreenshot && includeScreenshot) {
                        val ssErr = raw.optString("screenshot_error", "")
                        if (ssErr.isNotEmpty()) put("screenshotError", ssErr)
                    }
                }
                call.resolve(out)
            } catch (t: Throwable) {
                call.resolve(JSObject().apply {
                    put("success", false)
                    put("packageName", svc.getCurrentPackageName())
                    put("activityName", svc.getCurrentActivityName())
                    put("width", 0)
                    put("height", 0)
                    put("rotation", 0)
                    put("hasScreenshot", false)
                    put("screenshotBase64", "")
                    put("screenshotMime", "image/jpeg")
                    put("elements", JSArray())
                    put("xml", "")
                    put("error", t.message ?: "artemisSnapshot failed")
                })
            }
        }
    }

    @PluginMethod
    fun artemisTap(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            resolveAccessibilityDenied(call)
            return
        }
        val index = call.getInt("index")
        val expectedText = call.getString("expectedText")?.trim()
        val expectedDesc = call.getString("expectedDesc")?.trim()
        val xNorm = call.getDouble("xNorm")
        val yNorm = call.getDouble("yNorm")
        val xPxArg = call.getDouble("xPx")
        val yPxArg = call.getDouble("yPx")
        val boundsObj = call.getObject("bounds")
        val boundsArr = call.getArray("bounds")
        val longPress = call.getBoolean("longPress") ?: false
        val durationMs = (call.getInt("durationMs") ?: 700).coerceIn(500, 5000).toLong()

        httpExecutor.execute {
            val (screenW, screenH) = svc.getLastArtemisScreenSize()
            var targetX: Float? = null
            var targetY: Float? = null

            val parsedBounds: DoubleArray? = when {
                boundsObj != null -> {
                    val left = boundsObj.optDouble("left", Double.NaN)
                    val top = boundsObj.optDouble("top", Double.NaN)
                    val right = boundsObj.optDouble("right", Double.NaN)
                    val bottom = boundsObj.optDouble("bottom", Double.NaN)
                    if (!left.isNaN() && !top.isNaN() && !right.isNaN() && !bottom.isNaN()) {
                        doubleArrayOf(left, top, right, bottom)
                    } else null
                }
                boundsArr != null && boundsArr.length() >= 4 -> {
                    val left = boundsArr.optDouble(0, Double.NaN)
                    val top = boundsArr.optDouble(1, Double.NaN)
                    val right = boundsArr.optDouble(2, Double.NaN)
                    val bottom = boundsArr.optDouble(3, Double.NaN)
                    if (!left.isNaN() && !top.isNaN() && !right.isNaN() && !bottom.isNaN()) {
                        doubleArrayOf(left, top, right, bottom)
                    } else null
                }
                else -> null
            }

            if (xPxArg != null && yPxArg != null) {
                targetX = xPxArg.toFloat()
                targetY = yPxArg.toFloat()
            } else if (xNorm != null && yNorm != null) {
                targetX = ((xNorm.coerceIn(0.0, 1000.0) / 1000.0) * screenW).toFloat()
                targetY = ((yNorm.coerceIn(0.0, 1000.0) / 1000.0) * screenH).toFloat()
            } else if (index != null) {
                val verifyTarget = !expectedText.isNullOrEmpty() || !expectedDesc.isNullOrEmpty() || parsedBounds != null
                if (verifyTarget) {
                    svc.artemisCaptureSnapshot(includeScreenshot = false, wantXml = false)
                }
                var elem = svc.getLastArtemisElements().firstOrNull { it.index == index }
                if (elem == null && !verifyTarget) {
                    svc.artemisCaptureSnapshot(includeScreenshot = false, wantXml = false)
                    elem = svc.getLastArtemisElements().firstOrNull { it.index == index }
                }
                if (elem == null) {
                    call.resolve(JSObject().apply {
                        put("success", false)
                        put("error", "Element index $index not found on current screen")
                    })
                    return@execute
                }
                if (!expectedText.isNullOrEmpty()) {
                    val matchesText = elem.text.contains(expectedText, ignoreCase = true) ||
                        elem.contentDesc.contains(expectedText, ignoreCase = true)
                    if (!matchesText) {
                        call.resolve(JSObject().apply {
                            put("success", false)
                            put("error", "Stale target at index $index: expected text '$expectedText' not found (got '${elem.text}' / '${elem.contentDesc}')")
                        })
                        return@execute
                    }
                }
                if (!expectedDesc.isNullOrEmpty() && !elem.contentDesc.contains(expectedDesc, ignoreCase = true)) {
                    call.resolve(JSObject().apply {
                        put("success", false)
                        put("error", "Stale target at index $index: expected desc '$expectedDesc' not found (got '${elem.contentDesc}')")
                    })
                    return@execute
                }
                if (parsedBounds != null) {
                    val expCenterX = (parsedBounds[0] + parsedBounds[2]) / 2.0
                    val expCenterY = (parsedBounds[1] + parsedBounds[3]) / 2.0
                    val dx = kotlin.math.abs(elem.centerX - expCenterX)
                    val dy = kotlin.math.abs(elem.centerY - expCenterY)
                    if (dx > 48.0 || dy > 48.0) {
                        call.resolve(JSObject().apply {
                            put("success", false)
                            put("error", "Stale target at index $index: element moved from ($expCenterX, $expCenterY) to (${elem.centerX}, ${elem.centerY})")
                        })
                        return@execute
                    }
                }
                targetX = elem.centerX.toFloat()
                targetY = elem.centerY.toFloat()
            } else if (parsedBounds != null) {
                targetX = ((parsedBounds[0] + parsedBounds[2]) / 2.0).toFloat()
                targetY = ((parsedBounds[1] + parsedBounds[3]) / 2.0).toFloat()
            }

            if (targetX == null || targetY == null || targetX < 0f || targetY < 0f) {
                call.resolve(JSObject().apply {
                    put("success", false)
                    put("error", "Valid tap target (index, xNorm/yNorm, xPx/yPx, or bounds) required")
                })
                return@execute
            }

            var ok = if (longPress) {
                svc.artemisLongPress(targetX, targetY, durationMs)
            } else {
                svc.artemisTapCoords(targetX, targetY)
            }
            var method = if (longPress) "gesture_long_press" else "gesture_tap"
            if (!ok) {
                ok = svc.artemisClickNodeAt(targetX.roundToInt(), targetY.roundToInt(), longPress)
                if (ok) {
                    method = if (longPress) "node_long_click" else "node_click"
                }
            }
            call.resolve(JSObject().apply {
                put("success", ok)
                put("xPx", targetX.roundToInt())
                put("yPx", targetY.roundToInt())
                put("method", method)
                if (!ok) put("error", "Tap failed at (${targetX.roundToInt()}, ${targetY.roundToInt()})")
            })
        }
    }

    @PluginMethod
    fun artemisSwipe(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            resolveAccessibilityDenied(call)
            return
        }
        val direction = call.getString("direction")?.trim()?.lowercase()
        val x1NormArg = call.getDouble("x1Norm")
        val y1NormArg = call.getDouble("y1Norm")
        val x2NormArg = call.getDouble("x2Norm")
        val y2NormArg = call.getDouble("y2Norm")
        val durationMs = (call.getInt("durationMs") ?: 350).coerceIn(50, 5000).toLong()

        httpExecutor.execute {
            val (screenW, screenH) = svc.getLastArtemisScreenSize()
            val normCoords: List<Double>? = if (
                x1NormArg != null && y1NormArg != null && x2NormArg != null && y2NormArg != null
            ) {
                listOf(x1NormArg, y1NormArg, x2NormArg, y2NormArg)
            } else {
                when (direction) {
                    "up" -> listOf(500.0, 780.0, 500.0, 240.0)
                    "down" -> listOf(500.0, 240.0, 500.0, 780.0)
                    "left" -> listOf(820.0, 500.0, 180.0, 500.0)
                    "right" -> listOf(180.0, 500.0, 820.0, 500.0)
                    else -> null
                }
            }
            if (normCoords == null) {
                call.resolve(JSObject().apply {
                    put("success", false)
                    put("error", "Provide direction (up/down/left/right) or x1Norm/y1Norm/x2Norm/y2Norm")
                })
                return@execute
            }

            val x1 = ((normCoords[0].coerceIn(0.0, 1000.0) / 1000.0) * screenW).toFloat()
            val y1 = ((normCoords[1].coerceIn(0.0, 1000.0) / 1000.0) * screenH).toFloat()
            val x2 = ((normCoords[2].coerceIn(0.0, 1000.0) / 1000.0) * screenW).toFloat()
            val y2 = ((normCoords[3].coerceIn(0.0, 1000.0) / 1000.0) * screenH).toFloat()

            val ok = svc.artemisSwipe(x1, y1, x2, y2, durationMs)
            call.resolve(JSObject().apply {
                put("success", ok)
                put("x1Px", x1.roundToInt())
                put("y1Px", y1.roundToInt())
                put("x2Px", x2.roundToInt())
                put("y2Px", y2.roundToInt())
                put("durationMs", durationMs)
                if (!ok) put("error", "Swipe gesture failed or cancelled")
            })
        }
    }

    @PluginMethod
    fun artemisTypeText(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            resolveAccessibilityDenied(call)
            return
        }
        val text = call.getString("text") ?: ""
        val xNorm = call.getDouble("xNorm")
        val yNorm = call.getDouble("yNorm")
        val append = call.getBoolean("append") ?: false
        val submit = call.getBoolean("submit") ?: false

        httpExecutor.execute {
            if (xNorm != null && yNorm != null) {
                val (screenW, screenH) = svc.getLastArtemisScreenSize()
                val xPx = ((xNorm.coerceIn(0.0, 1000.0) / 1000.0) * screenW).toFloat()
                val yPx = ((yNorm.coerceIn(0.0, 1000.0) / 1000.0) * screenH).toFloat()
                val tapped = svc.artemisTapCoords(xPx, yPx) ||
                    svc.artemisClickNodeAt(xPx.roundToInt(), yPx.roundToInt(), false)
                if (tapped) {
                    try {
                        Thread.sleep(180L)
                    } catch (_: InterruptedException) {
                    }
                }
            }
            val ok = svc.artemisTypeText(text, append, submit)
            call.resolve(JSObject().apply {
                put("success", ok)
                put("textLength", text.length)
                put("submitted", submit)
                if (!ok) put("error", "No editable/focused input node accepted text")
            })
        }
    }

    @PluginMethod
    fun artemisGlobalAction(call: PluginCall) {
        val svc = PetBotAccessibilityService.instance
        if (svc == null) {
            resolveAccessibilityDenied(call)
            return
        }
        val action = (call.getString("action") ?: "back").trim().lowercase()
        httpExecutor.execute {
            val ok = svc.artemisGlobalAction(action)
            call.resolve(JSObject().apply {
                put("success", ok)
                put("action", action)
                if (!ok) put("error", "Global action failed or unsupported: $action")
            })
        }
    }

    @PluginMethod
    fun setBackgroundKeepAlive(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: true
        try {
            if (enabled) {
                PetBotForegroundService.start(context)
            } else {
                PetBotForegroundService.stop(context)
            }
            call.resolve(JSObject().apply {
                put("success", true)
                put("active", enabled)
            })
        } catch (e: Exception) {
            call.resolve(JSObject().apply {
                put("success", false)
                put("error", e.message ?: "Failed updating foreground service")
            })
        }
    }

    @PluginMethod
    fun waitForScreenSettle(call: PluginCall) {
        val expectedPkg = call.getString("expectedPackage")?.trim()?.lowercase() ?: ""
        val previousPkg = call.getString("previousPackage")?.trim() ?: ""
        val timeoutMs = (call.getInt("timeoutMs") ?: 1500).coerceIn(200, 5000).toLong()
        Thread {
            val deadline = System.currentTimeMillis() + timeoutMs
            var currentPkg = ""
            var settled = false
            while (System.currentTimeMillis() < deadline) {
                val svc = PetBotAccessibilityService.instance
                currentPkg = svc?.currentPackageName() ?: ""
                if (expectedPkg.isNotEmpty() && currentPkg.lowercase().contains(expectedPkg)) {
                    settled = true
                    break
                }
                if (previousPkg.isNotEmpty() && currentPkg.isNotEmpty() && currentPkg != previousPkg) {
                    settled = true
                    break
                }
                try {
                    Thread.sleep(150)
                } catch (_: InterruptedException) {
                    break
                }
            }
            if (!settled) {
                currentPkg = PetBotAccessibilityService.instance?.currentPackageName() ?: currentPkg
                if (expectedPkg.isEmpty() && currentPkg.isNotEmpty()) {
                    settled = true
                }
            }
            call.resolve(JSObject().apply {
                put("settled", settled)
                put("packageName", currentPkg)
            })
        }.start()
    }

    // --- Pillar 4: Pocket Vault Auto-Sync & Staging ---

    @PluginMethod
    fun getPendingShareFiles(call: PluginCall) {
        val files = PetBotShareReceiverActivity.getPendingStagedFiles(context)
        val arr = JSArray()

        for (f in files) {
            val item = JSObject().apply {
                put("id", f.id)
                put("fileName", f.fileName)
                put("mimeType", f.mimeType)
                put("sizeBytes", f.sizeBytes)
                put("filePath", f.filePath)
                put("stagedTimestamp", f.stagedTimestamp)

                if (f.sizeBytes < 20 * 1024 * 1024) {
                    val fileObj = File(f.filePath)
                    if (fileObj.exists()) {
                        val bytes = FileInputStream(fileObj).use { it.readBytes() }
                        put("base64Data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    }
                }
            }
            arr.put(item)
        }

        call.resolve(JSObject().put("files", arr))
    }

    @PluginMethod
    fun clearPendingShareFiles(call: PluginCall) {
        val cleared = PetBotShareReceiverActivity.clearPendingStagedFiles(context)
        call.resolve(JSObject().put("cleared", cleared))
    }

    // --- System Telemetry ---

    @PluginMethod
    fun getMobileTelemetry(call: PluginCall) {
        val ctx = context
        val batteryManager = ctx.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val rawBatteryPct = batteryManager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val batteryPct = if (rawBatteryPct in 0..100) rawBatteryPct else 100
        val isCharging = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val status = batteryManager.getIntProperty(BatteryManager.BATTERY_PROPERTY_STATUS)
            status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        } else {
            false
        }

        val connManager = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val networkType = connManager.activeNetwork?.let { network ->
            val caps = connManager.getNetworkCapabilities(network)
            when {
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> "WIFI"
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true -> "CELLULAR"
                else -> "OTHER"
            }
        } ?: "NONE"

        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val ringer = when (audioManager.ringerMode) {
            AudioManager.RINGER_MODE_SILENT -> "SILENT"
            AudioManager.RINGER_MODE_VIBRATE -> "VIBRATE"
            else -> "NORMAL"
        }

        val res = JSObject().apply {
            put("batteryPct", batteryPct)
            put("isCharging", isCharging)
            put("networkType", networkType)
            put("ringerMode", ringer)
            put("torchEnabled", isTorchOn)
            put("permissions", buildPermissionsPayload())
        }
        call.resolve(res)
    }

    @PluginMethod
    fun getDeviceStateSnapshot(call: PluginCall) {
        val ctx = context
        val svc = PetBotAccessibilityService.instance
        val foregroundPackage = svc?.getCurrentPackageName() ?: ""
        val foregroundActivity = svc?.getCurrentActivityName() ?: ""

        val audioManager = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val ringerMode = when (audioManager?.ringerMode) {
            AudioManager.RINGER_MODE_SILENT -> "SILENT"
            AudioManager.RINGER_MODE_VIBRATE -> "VIBRATE"
            else -> "NORMAL"
        }
        val isMusicActive = try {
            audioManager?.isMusicActive == true
        } catch (_: Throwable) {
            false
        }

        val alarmManager = ctx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        val nextAlarmTriggerMs: Long? = try {
            alarmManager?.nextAlarmClock?.triggerTime
        } catch (_: Throwable) {
            null
        }

        val mediaSessionsArr = JSArray()
        var mediaSessionsAvailable = false
        try {
            val msm = ctx.getSystemService(Context.MEDIA_SESSION_SERVICE) as? MediaSessionManager
            if (msm != null) {
                val listenerComponent = ComponentName(ctx, PetBotNotificationListenerService::class.java)
                val controllers: List<MediaController> = msm.getActiveSessions(listenerComponent)
                mediaSessionsAvailable = true
                for (ctrl in controllers) {
                    val pb = ctrl.playbackState
                    val stateStr = when (pb?.state) {
                        PlaybackState.STATE_PLAYING -> "PLAYING"
                        PlaybackState.STATE_PAUSED -> "PAUSED"
                        PlaybackState.STATE_STOPPED -> "STOPPED"
                        PlaybackState.STATE_BUFFERING -> "BUFFERING"
                        null, PlaybackState.STATE_NONE -> "NONE"
                        else -> "OTHER"
                    }
                    val meta = ctrl.metadata
                    val title = (
                        meta?.getString(MediaMetadata.METADATA_KEY_TITLE)
                            ?: meta?.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE)
                            ?: ""
                        ).trim()
                    val artist = (
                        meta?.getString(MediaMetadata.METADATA_KEY_ARTIST)
                            ?: meta?.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST)
                            ?: ""
                        ).trim()
                    val rawPos = pb?.position ?: 0L
                    val positionMs = if (rawPos >= 0L) rawPos else 0L
                    val pkg = ctrl.packageName ?: ""
                    mediaSessionsArr.put(JSObject().apply {
                        put("packageName", pkg)
                        put("package", pkg)
                        put("playbackState", stateStr)
                        put("title", title)
                        put("artist", artist)
                        put("positionMs", positionMs)
                    })
                }
            }
        } catch (_: SecurityException) {
            mediaSessionsAvailable = false
        } catch (_: Throwable) {
            mediaSessionsAvailable = false
        }

        call.resolve(JSObject().apply {
            put("timestamp", System.currentTimeMillis())
            put("foregroundPackage", foregroundPackage)
            put("foregroundActivity", foregroundActivity)
            put("accessibilityAvailable", svc != null)
            put("mediaSessionsAvailable", mediaSessionsAvailable)
            put("mediaSessions", mediaSessionsArr)
            put("torchEnabled", isTorchOn)
            put("ringerMode", ringerMode)
            put("nextAlarmTriggerMs", nextAlarmTriggerMs ?: JSONObject.NULL)
            put("isMusicActive", isMusicActive)
        })
    }

    // --- Standard Native Android BLE GATT Bridge ---

    @SuppressLint("MissingPermission")
    private fun cleanupBleConnection(notifyJs: Boolean) {
        scanTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        scanTimeoutRunnable = null
        connectTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        connectTimeoutRunnable = null
        bleConnectRunnable?.let { mainHandler.removeCallbacks(it) }
        bleConnectRunnable = null

        activeScanCallback?.let { cb ->
            try {
                activeScanner?.stopScan(cb)
            } catch (_: Throwable) {
            }
        }
        activeScanCallback = null
        activeScanner = null

        val gattToClose: BluetoothGatt?
        val pendingGattToClose: BluetoothGatt?
        synchronized(bleLock) {
            gattToClose = activeGatt
            pendingGattToClose = connectingGatt
            activeGatt = null
            connectingGatt = null
            activeRxChar = null
            activeTxChar = null
            currentMtuPayloadBytes = 20
            scannedWifiIp = null
            scannedWsPort = 8443
            lastWriteOk = false
            writeAckLatch?.countDown()
            writeAckLatch = null
        }

        if (pendingGattToClose != null && pendingGattToClose !== gattToClose) {
            try {
                pendingGattToClose.disconnect()
                pendingGattToClose.close()
            } catch (_: Throwable) {
            }
        }

        if (gattToClose != null) {
            try {
                gattToClose.disconnect()
                gattToClose.close()
            } catch (_: Throwable) {
            }
            if (notifyJs) {
                notifyListeners("bleDisconnected", JSObject())
            }
        }
    }

    private fun resolvePendingConnect(connected: Boolean, error: String? = null, deviceName: String? = null, address: String? = null) {
        connectTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        connectTimeoutRunnable = null
        val call = synchronized(bleLock) {
            val c = pendingConnectCall
            pendingConnectCall = null
            c
        } ?: return

        val res = JSObject().apply {
            put("connected", connected)
            if (error != null) put("error", error)
            if (deviceName != null) put("deviceName", deviceName)
            if (address != null) put("address", address)
            put("mtuPayloadBytes", currentMtuPayloadBytes)
            scannedWifiIp?.let { put("wifiIp", it) }
            if (scannedWsPort > 0) put("wsPort", scannedWsPort)
        }
        call.resolve(res)
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun connectBleDevice(call: PluginCall) {
        val btManager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        val adapter: BluetoothAdapter? = btManager?.adapter
        if (adapter == null) {
            call.resolve(JSObject().put("connected", false).put("error", "Bluetooth hardware unavailable"))
            return
        }
        if (!adapter.isEnabled) {
            call.resolve(JSObject().put("connected", false).put("error", "Please turn on Bluetooth in phone settings"))
            return
        }
        if (!hasBluetoothPermission()) {
            call.resolve(JSObject().put("connected", false).put("error", "Bluetooth permission is required to scan"))
            return
        }

        val scanner = adapter.bluetoothLeScanner
        if (scanner == null) {
            call.resolve(JSObject().put("connected", false).put("error", "Bluetooth LE scanner unavailable"))
            return
        }

        val timeoutMs = (call.getInt("timeoutMs") ?: 8000).toLong().coerceIn(2500L, 15000L)
        resolvePendingConnect(false, "Superseded by new scan")
        cleanupBleConnection(false)

        synchronized(bleLock) {
            pendingConnectCall = call
        }

        val gattCallback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
                val wasActive = synchronized(bleLock) { activeGatt === gatt }
                val isKnown = synchronized(bleLock) { activeGatt === gatt || connectingGatt === gatt }
                if (status != BluetoothGatt.GATT_SUCCESS && newState != BluetoothProfile.STATE_CONNECTED) {
                    Log.w(TAG, "GATT connection state failed status=$status newState=$newState")
                    cleanupBleConnection(wasActive)
                    if (!isKnown) {
                        try { gatt.close() } catch (_: Throwable) {}
                    }
                    resolvePendingConnect(false, "BLE connection failed (status $status)")
                    return
                }

                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    synchronized(bleLock) {
                        activeGatt = gatt
                        if (connectingGatt === gatt) connectingGatt = null
                    }
                    val mtuOk = try {
                        gatt.requestMtu(512)
                    } catch (_: Throwable) {
                        false
                    }
                    if (!mtuOk) {
                        mainHandler.post { gatt.discoverServices() }
                    }
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    cleanupBleConnection(wasActive)
                    if (!isKnown) {
                        try { gatt.close() } catch (_: Throwable) {}
                    }
                    resolvePendingConnect(false, "Device disconnected during pairing")
                }
            }

            override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
                if (status == BluetoothGatt.GATT_SUCCESS && mtu > 23) {
                    currentMtuPayloadBytes = (mtu - 3).coerceIn(20, 505)
                }
                mainHandler.post {
                    try {
                        gatt.discoverServices()
                    } catch (_: Throwable) {
                        cleanupBleConnection(false)
                        resolvePendingConnect(false, "BLE discoverServices denied")
                    }
                }
            }

            override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    cleanupBleConnection(false)
                    resolvePendingConnect(false, "Service discovery failed ($status)")
                    return
                }

                try {
                    gatt.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH)
                } catch (_: Throwable) {
                }

                val service = gatt.getService(PETBOT_SERVICE_UUID)
                val rxChar = service?.getCharacteristic(PETBOT_CHAR_RX_UUID)
                val txChar = service?.getCharacteristic(PETBOT_CHAR_TX_UUID)

                if (service == null || rxChar == null || txChar == null) {
                    cleanupBleConnection(false)
                    resolvePendingConnect(false, "PetBot BLE service characteristics missing")
                    return
                }

                synchronized(bleLock) {
                    activeRxChar = rxChar
                    activeTxChar = txChar
                }

                gatt.setCharacteristicNotification(txChar, true)
                val cccd = txChar.getDescriptor(CCCD_UUID)
                if (cccd == null) {
                    resolvePendingConnect(
                        true,
                        deviceName = gatt.device?.name ?: "PetBot-Agent",
                        address = gatt.device?.address
                    )
                    return
                }

                val wrote = try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        gatt.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) == BluetoothStatusCodes.SUCCESS
                    } else {
                        @Suppress("DEPRECATION")
                        cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                        @Suppress("DEPRECATION")
                        gatt.writeDescriptor(cccd)
                    }
                } catch (_: Throwable) {
                    false
                }
                if (!wrote) {
                    cleanupBleConnection(false)
                    resolvePendingConnect(false, "Failed to subscribe to robot BLE notifications")
                }
            }

            override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    resolvePendingConnect(
                        true,
                        deviceName = gatt.device?.name ?: "PetBot-Agent",
                        address = gatt.device?.address
                    )
                } else {
                    cleanupBleConnection(false)
                    resolvePendingConnect(false, "BLE notification enable failed ($status)")
                }
            }

            override fun onCharacteristicWrite(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                status: Int
            ) {
                lastWriteOk = (status == BluetoothGatt.GATT_SUCCESS)
                val latch = writeAckLatch
                writeAckLatch = null
                latch?.countDown()
            }

            override fun onCharacteristicChanged(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray
            ) {
                if (characteristic.uuid == PETBOT_CHAR_TX_UUID && value.isNotEmpty()) {
                    val b64 = Base64.encodeToString(value, Base64.NO_WRAP)
                    notifyListeners("bleRxData", JSObject().put("base64", b64))
                }
            }

            @Deprecated("Used on Android < 13")
            override fun onCharacteristicChanged(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic
            ) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU && characteristic.uuid == PETBOT_CHAR_TX_UUID) {
                    @Suppress("DEPRECATION")
                    val bytes = characteristic.value
                    if (bytes != null && bytes.isNotEmpty()) {
                        val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                        notifyListeners("bleRxData", JSObject().put("base64", b64))
                    }
                }
            }
        }

        val scanCb = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                if (activeScanCallback !== this) return
                val hasUuid = result.scanRecord?.serviceUuids?.any { it.uuid == PETBOT_SERVICE_UUID } == true
                val devName = result.device.name ?: result.scanRecord?.deviceName ?: ""
                val hasName = devName.startsWith("PetBot", ignoreCase = true) || devName.startsWith("Lobo", ignoreCase = true)
                if (!hasUuid && !hasName) {
                    return
                }

                scanTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                scanTimeoutRunnable = null
                try {
                    scanner.stopScan(this)
                } catch (_: Throwable) {
                }
                activeScanCallback = null

                Log.i(TAG, "Matched BLE robot: name='$devName' addr=${result.device.address} rssi=${result.rssi}")
                var beaconIp: String? = null
                var beaconPort = 8443
                val mfgData = result.scanRecord?.manufacturerSpecificData
                if (mfgData != null) {
                    for (idx in 0 until mfgData.size()) {
                        val bytes = mfgData.valueAt(idx) ?: continue
                        if (bytes.size >= 14) {
                            val b0 = bytes[0].toInt() and 0xFF
                            val b1 = bytes[1].toInt() and 0xFF
                            val b2 = bytes[2].toInt() and 0xFF
                            val b3 = bytes[3].toInt() and 0xFF
                            if (bytes.size == 16 && b0 == 0x50 && b1 == 0x42) {
                                val a = b2; val b = bytes[9].toInt() and 0xFF
                                val candidate = "${bytes[8].toInt() and 0xFF}.$b.${bytes[10].toInt() and 0xFF}.${bytes[11].toInt() and 0xFF}"
                                if (a >= 0 && (bytes[8].toInt() and 0xFF) > 0) {
                                    beaconIp = candidate
                                    beaconPort = (bytes[12].toInt() and 0xFF) or ((bytes[13].toInt() and 0xFF) shl 8)
                                }
                            } else if (bytes.size == 14 && mfgData.keyAt(idx) == 0x4250) {
                                val ip0 = bytes[6].toInt() and 0xFF
                                if (ip0 > 0) {
                                    beaconIp = "$ip0.${bytes[7].toInt() and 0xFF}.${bytes[8].toInt() and 0xFF}.${bytes[9].toInt() and 0xFF}"
                                    beaconPort = (bytes[10].toInt() and 0xFF) or ((bytes[11].toInt() and 0xFF) shl 8)
                                }
                            }
                        }
                    }
                }
                scannedWifiIp = beaconIp
                scannedWsPort = beaconPort
                val timeoutWatchdog = Runnable {
                    val timedOutGatt = synchronized(bleLock) {
                        if (pendingConnectCall == null) return@Runnable
                        connectingGatt
                    }
                    Log.w(TAG, "BLE GATT handshake timed out")
                    try { timedOutGatt?.disconnect(); timedOutGatt?.close() } catch (_: Throwable) {}
                    cleanupBleConnection(false)
                    resolvePendingConnect(false, "Bluetooth GATT handshake timed out")
                }
                connectTimeoutRunnable = timeoutWatchdog
                mainHandler.postDelayed(timeoutWatchdog, 8000L)
                val delayedConnect = Runnable {
                    val stillPending = synchronized(bleLock) { pendingConnectCall != null }
                    if (!stillPending) return@Runnable
                    try {
                        val gatt = result.device.connectGatt(context, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
                        synchronized(bleLock) { connectingGatt = gatt }
                    } catch (_: Throwable) {
                        cleanupBleConnection(false)
                        resolvePendingConnect(false, "Bluetooth permission missing while connecting")
                    }
                }
                bleConnectRunnable = delayedConnect
                mainHandler.postDelayed(delayedConnect, 150L)
            }

            override fun onScanFailed(errorCode: Int) {
                scanTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                scanTimeoutRunnable = null
                activeScanCallback = null
                resolvePendingConnect(false, "BLE scan failed (code $errorCode)")
            }
        }

        activeScanner = scanner
        activeScanCallback = scanCb

        val timeoutTask = Runnable {
            try {
                scanner.stopScan(scanCb)
            } catch (_: Throwable) {
            }
            activeScanCallback = null
            resolvePendingConnect(false, "No nearby Lobo found via Bluetooth. Ensure Lobo is powered on.")
        }
        scanTimeoutRunnable = timeoutTask
        mainHandler.postDelayed(timeoutTask, timeoutMs)

        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()
        scanner.startScan(null, settings, scanCb)
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun writeBleRx(call: PluginCall) {
        val b64 = call.getString("base64") ?: ""
        val noResponse = call.getBoolean("noResponse") ?: false
        if (b64.isEmpty()) {
            call.resolve(JSObject().put("success", false))
            return
        }

        val bytes = try {
            Base64.decode(b64, Base64.DEFAULT)
        } catch (_: Throwable) {
            call.resolve(JSObject().put("success", false))
            return
        }

        bleWriteExecutor.execute {
            val gatt: BluetoothGatt?
            val rxChar: BluetoothGattCharacteristic?
            val chunkCap: Int
            synchronized(bleLock) {
                gatt = activeGatt
                rxChar = activeRxChar
                chunkCap = currentMtuPayloadBytes.coerceIn(20, 505)
            }

            if (gatt == null || rxChar == null) {
                call.resolve(JSObject().put("success", false))
                return@execute
            }

            val writeType = if (noResponse) {
                BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            } else {
                BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            }

            var offset = 0
            while (offset < bytes.size) {
                val end = minOf(offset + chunkCap, bytes.size)
                val slice = bytes.copyOfRange(offset, end)
                val latch = if (!noResponse) CountDownLatch(1) else null
                if (latch != null) {
                    writeAckLatch = latch
                    lastWriteOk = false
                }

                val started = try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        gatt.writeCharacteristic(rxChar, slice, writeType) == BluetoothStatusCodes.SUCCESS
                    } else {
                        @Suppress("DEPRECATION")
                        rxChar.value = slice
                        rxChar.writeType = writeType
                        @Suppress("DEPRECATION")
                        gatt.writeCharacteristic(rxChar)
                    }
                } catch (_: Throwable) {
                    false
                }

                if (!started) {
                    writeAckLatch = null
                    call.resolve(JSObject().put("success", false))
                    return@execute
                }

                if (latch != null) {
                    val awaited = latch.await(2500L, TimeUnit.MILLISECONDS)
                    writeAckLatch = null
                    if (!awaited || !lastWriteOk) {
                        call.resolve(JSObject().put("success", false))
                        return@execute
                    }
                } else {
                    try {
                        Thread.sleep(6)
                    } catch (_: InterruptedException) {
                    }
                }

                offset = end
            }

            call.resolve(JSObject().put("success", true))
        }
    }

    @PluginMethod
    fun disconnectBle(call: PluginCall) {
        resolvePendingConnect(false, "Disconnected")
        cleanupBleConnection(false)
        call.resolve(JSObject().put("disconnected", true))
    }

    private fun resolveTtsLocale(requested: String?): Locale? {
        val raw = requested?.trim()?.replace('_', '-') ?: return null
        if (raw.isEmpty()) return null
        return when (raw.lowercase(Locale.ROOT)) {
            "en", "en-us" -> Locale.forLanguageTag("en-US")
            "hi", "hi-in" -> Locale.forLanguageTag("hi-IN")
            "te", "te-in" -> Locale.forLanguageTag("te-IN")
            else -> {
                val parsed = Locale.forLanguageTag(raw)
                if (parsed.language.isNullOrBlank()) null else parsed
            }
        }
    }

    private fun applyTtsLocale(tts: TextToSpeech, call: PluginCall): Locale {
        val requestedTag = call.getString("locale") ?: call.getString("language")
        val target = resolveTtsLocale(requestedTag) ?: Locale.getDefault()
        val availability = tts.setLanguage(target)
        if (availability == TextToSpeech.LANG_MISSING_DATA || availability == TextToSpeech.LANG_NOT_SUPPORTED) {
            Log.w(TAG, "Requested TTS locale '${target.toLanguageTag()}' unavailable ($availability); falling back to device default.")
            val fallback = Locale.getDefault()
            tts.setLanguage(fallback)
            return fallback
        }
        return target
    }

    @PluginMethod
    fun synthesizeSpeechToWav(call: PluginCall) {
        val text = (call.getString("text") ?: "").trim()
        if (text.isEmpty()) {
            call.resolve(JSObject().put("success", false).put("error", "Empty text"))
            return
        }

        ttsExecutor.execute {
            if (!ttsReady || ttsEngine == null) {
                initTtsEngineIfNeeded()
                try {
                    ttsInitLatch.await(2500, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                }
                if (!ttsReady || ttsEngine == null) {
                    initTtsEngineIfNeeded(force = true)
                    try {
                        ttsInitLatch.await(2500, TimeUnit.MILLISECONDS)
                    } catch (_: InterruptedException) {
                    }
                }
            }
            val tts = ttsEngine
            if (!ttsReady || tts == null) {
                call.resolve(JSObject().put("success", false).put("error", "Android TTS engine not ready"))
                return@execute
            }

            val appliedLocale = applyTtsLocale(tts, call)
            val uttId = "lobo_${System.currentTimeMillis()}_${java.util.UUID.randomUUID().toString().take(6)}"
            val outFile = File(context.cacheDir, "$uttId.wav")
            val latch = CountDownLatch(1)
            var synthOk = false

            ttsUtteranceCallbacks[uttId] = { ok ->
                synthOk = ok
                latch.countDown()
            }

            val params = Bundle()
            val queued = tts.synthesizeToFile(text, params, outFile, uttId)
            if (queued != TextToSpeech.SUCCESS) {
                ttsUtteranceCallbacks.remove(uttId)
                outFile.delete()
                call.resolve(
                    JSObject()
                        .put("success", false)
                        .put("locale", appliedLocale.toLanguageTag())
                        .put("error", "TTS queue failed ($queued)")
                )
                return@execute
            }

            val completed = latch.await(8000, TimeUnit.MILLISECONDS)
            ttsUtteranceCallbacks.remove(uttId)
            if (!completed || !synthOk || !outFile.exists()) {
                outFile.delete()
                call.resolve(JSObject().put("success", false).put("error", "TTS synthesis timeout"))
                return@execute
            }

            try {
                val wavBytes = outFile.readBytes()
                val rawPcm16k = extractAndResampleWavTo16kMono(wavBytes)
                val pcm16k = trimTrailingSilencePcm16k(rawPcm16k)
                if (pcm16k.isEmpty()) {
                    call.resolve(JSObject().put("success", false).put("error", "TTS produced silent audio"))
                    return@execute
                }
                val base64Pcm = Base64.encodeToString(pcm16k, Base64.NO_WRAP)
                val durationMs = ((pcm16k.size / 2.0) / 16.0).roundToInt()
                call.resolve(JSObject().apply {
                    put("success", true)
                    put("sampleRate", 16000)
                    put("durationMs", durationMs)
                    put("base64Pcm", base64Pcm)
                })
            } catch (e: Exception) {
                call.resolve(JSObject().put("success", false).put("error", "WAV resample error: ${e.message}"))
            } finally {
                outFile.delete()
            }
        }
    }

    private fun trimTrailingSilencePcm16k(pcm16k: ByteArray): ByteArray {
        val totalSamples = pcm16k.size / 2
        if (totalSamples == 0) return pcm16k
        var lastActiveSample = -1
        for (i in totalSamples - 1 downTo 0) {
            val lo = pcm16k[i * 2].toInt() and 0xFF
            val hi = pcm16k[i * 2 + 1].toInt()
            val sample = (hi shl 8) or lo
            if (kotlin.math.abs(sample) > 24) {
                lastActiveSample = i
                break
            }
        }
        if (lastActiveSample < 0) return ByteArray(0)
        val trailingSilentSamples = (totalSamples - 1) - lastActiveSample
        val maxAllowedTailSamples = 1280 // 80ms at 16kHz
        if (trailingSilentSamples <= maxAllowedTailSamples) {
            return pcm16k
        }
        val keepSamples = (lastActiveSample + 1 + 320).coerceAtMost(totalSamples)
        return pcm16k.copyOf(keepSamples * 2)
    }

    private fun extractAndResampleWavTo16kMono(wavBytes: ByteArray): ByteArray {
        if (wavBytes.size < 44) return ByteArray(0)
        val bb = ByteBuffer.wrap(wavBytes).order(ByteOrder.LITTLE_ENDIAN)

        var audioFormat = 1
        var channels = 1
        var srcRate = 22050
        var bitsPerSample = 16
        var dataOffset = 44
        var dataSize = (wavBytes.size - 44).coerceAtLeast(0)

        var pos = 12
        while (pos + 8 <= wavBytes.size) {
            val id = String(wavBytes, pos, 4, Charsets.US_ASCII)
            val rawSize = bb.getInt(pos + 4).toLong() and 0xFFFFFFFFL
            val payloadPos = pos + 8
            val maxAvail = (wavBytes.size - payloadPos).toLong().coerceAtLeast(0L)
            val chunkSize = minOf(rawSize, maxAvail).toInt()
            if (id == "fmt " && payloadPos + 16 <= wavBytes.size) {
                audioFormat = bb.getShort(payloadPos).toInt() and 0xFFFF
                if (audioFormat == 0xFFFE && payloadPos + 26 <= wavBytes.size) {
                    // WAVE_FORMAT_EXTENSIBLE: actual sub-format code stored at offset +24
                    audioFormat = bb.getShort(payloadPos + 24).toInt() and 0xFFFF
                }
                channels = bb.getShort(payloadPos + 2).toInt().coerceIn(1, 2)
                srcRate = bb.getInt(payloadPos + 4).coerceIn(8000, 96000)
                bitsPerSample = bb.getShort(payloadPos + 14).toInt().coerceIn(8, 32)
            } else if (id == "data" && payloadPos <= wavBytes.size) {
                dataOffset = payloadPos
                dataSize = if (rawSize == 0xFFFFFFFFL || rawSize == 0L) {
                    maxAvail.toInt()
                } else {
                    chunkSize
                }
                break
            }
            val step = 8 + chunkSize + (chunkSize and 1)
            if (step <= 8) break
            pos += step
        }

        val sampleBytes = (bitsPerSample / 8).coerceAtLeast(1)
        val bytesPerFrame = sampleBytes * channels
        if (bytesPerFrame <= 0 || dataSize <= 0 || dataOffset + dataSize > wavBytes.size) return ByteArray(0)
        val srcFrames = dataSize / bytesPerFrame
        if (srcFrames <= 0) return ByteArray(0)

        val monoSrc = ShortArray(srcFrames)
        for (i in 0 until srcFrames) {
            val framePos = dataOffset + i * bytesPerFrame
            var sum = 0L
            for (ch in 0 until channels) {
                val sPos = framePos + ch * sampleBytes
                val sample = when {
                    audioFormat == 3 && bitsPerSample == 32 && sPos + 4 <= wavBytes.size -> {
                        val f = java.lang.Float.intBitsToFloat(bb.getInt(sPos)).coerceIn(-1.0f, 1.0f)
                        (f * 32767.0f).roundToInt()
                    }
                    bitsPerSample == 8 -> ((wavBytes[sPos].toInt() and 0xFF) - 128) shl 8
                    bitsPerSample == 16 && sPos + 2 <= wavBytes.size -> bb.getShort(sPos).toInt()
                    bitsPerSample == 24 && sPos + 3 <= wavBytes.size -> {
                        val raw24 = (wavBytes[sPos].toInt() and 0xFF) or
                            ((wavBytes[sPos + 1].toInt() and 0xFF) shl 8) or
                            (wavBytes[sPos + 2].toInt() shl 16)
                        raw24 shr 8
                    }
                    bitsPerSample == 32 && sPos + 4 <= wavBytes.size -> bb.getInt(sPos) shr 16
                    sPos + 2 <= wavBytes.size -> bb.getShort(sPos + ((sampleBytes - 2).coerceAtLeast(0))).toInt()
                    else -> ((wavBytes[sPos].toInt() and 0xFF) - 128) shl 8
                }
                sum += sample.toLong()
            }
            monoSrc[i] = (sum / channels).coerceIn(-32768L, 32767L).toShort()
        }

        val dstFrames = ((srcFrames.toLong() * 16000L) / srcRate.toLong()).toInt().coerceAtLeast(1)
        val out = ByteArray(dstFrames * 2)
        val outBb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until dstFrames) {
            val srcPos = (i.toDouble() * srcFrames) / dstFrames
            val i0 = srcPos.toInt().coerceIn(0, srcFrames - 1)
            val i1 = (i0 + 1).coerceIn(0, srcFrames - 1)
            val frac = srcPos - i0
            val interp = (monoSrc[i0] * (1.0 - frac) + monoSrc[i1] * frac).roundToInt().coerceIn(-32767, 32767)
            outBb.putShort(i * 2, interp.toShort())
        }
        return out
    }

    @PluginMethod
    fun sendUdpInterrupt(call: PluginCall) {
        val enterListening = call.getBoolean("enterListening") ?: true
        val rawIp = call.getString("esp32Ip")?.trim()
        val host = rawIp.takeUnless { it.isNullOrEmpty() || it == "petbot.local" } ?: udpTargetHost
        udpDownlinkAbort = true
        downlinkGen++
        isDownlinkTransmitting = false
        downlinkGuardExpiresAtMs = 0L
        postDownlinkCooldownUntilMs = 0L
        if (host.isNullOrEmpty()) {
            call.resolve(JSObject().put("success", false).put("error", "No ESP32 UDP host known"))
            return
        }
        udpCtrlExecutor.execute {
            val ok = sendRawUdpCtrlPacket(host, byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'S'.code.toByte(), 'T'.code.toByte(), if (enterListening) 1 else 0))
            call.resolve(JSObject().put("success", ok).put("esp32Ip", host))
        }
    }

    @PluginMethod
    fun setUdpCommandMode(call: PluginCall) {
        val active = call.getBoolean("active") ?: true
        // Static deterministic command window (5s-8s, default 6s) so ambient noise can never trap Listening!
        val windowMs = (call.getInt("silenceGapMs") ?: 6000).toLong().coerceIn(5000L, 8000L)
        val preservePostWake = call.getBoolean("preservePostWake") ?: false
        val rawIp = call.getString("esp32Ip")?.trim()
        val hintIp = rawIp.takeUnless { it.isNullOrEmpty() || it == "petbot.local" } ?: udpTargetHost

        synchronized(udpLock) {
            udpCommandSilenceMs = windowMs
            udpCommandUntilMs = if (active) System.currentTimeMillis() + windowMs else 0L
            if (active) {
                isDownlinkTransmitting = false
                downlinkGuardExpiresAtMs = 0L
                postDownlinkCooldownUntilMs = 0L
                if (preservePostWake) {
                    resetUdpVadState = false
                    preservePostWakeRequested = true
                } else {
                    preservePostWakeRequested = false
                    resetUdpVadState = true
                }
                udpCommandListening = true
                if (!hintIp.isNullOrEmpty()) {
                    val lo = (windowMs and 0xFFL).toInt().toByte()
                    val hi = ((windowMs ushr 8) and 0xFFL).toInt().toByte()
                    udpCtrlExecutor.execute {
                        sendRawUdpCtrlPacket(
                            hintIp,
                            byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'C'.code.toByte(), 'M'.code.toByte(), 1, lo, hi)
                        )
                    }
                }
            } else {
                udpCommandListening = false
                preservePostWakeRequested = false
            }
        }
        call.resolve(JSObject().put("success", true).put("active", active).put("silenceGapMs", windowMs))
    }

    @PluginMethod
    fun setUdpSensitivity(call: PluginCall) {
        val sliderRms = (call.getInt("sensitivityRms") ?: 650).coerceIn(200, 1500)
        // Maps UI slider (200..1500 RMS) to responsive standby detection floor (130..455 RMS)
        udpSensitivityFloorRms = 130.0 + ((sliderRms - 200) / 1300.0) * 325.0
        call.resolve(JSObject().put("success", true).put("floorRms", udpSensitivityFloorRms))
    }

    @PluginMethod
    fun setUdpDownlinkGuard(call: PluginCall) {
        val active = call.getBoolean("active") ?: false
        val cooldownMs = (call.getInt("cooldownMs") ?: 950).toLong().coerceIn(0L, 4000L)
        val cmdWindowActive = udpCommandListening && System.currentTimeMillis() < udpCommandUntilMs
        val keepCommandWindow = call.getBoolean("keepCommandWindow") ?: cmdWindowActive
        if (active) {
            downlinkGen++
            isDownlinkTransmitting = true
            downlinkGuardExpiresAtMs = System.currentTimeMillis() + 30000L
            if (!keepCommandWindow) {
                udpCommandListening = false
                resetUdpVadState = true
            }
        } else {
            downlinkGen++
            isDownlinkTransmitting = false
            downlinkGuardExpiresAtMs = 0L
            val inCmd = udpCommandListening && System.currentTimeMillis() < udpCommandUntilMs
            val effectiveCooldown = if (inCmd) kotlin.math.min(cooldownMs, 250L) else cooldownMs
            postDownlinkCooldownUntilMs = System.currentTimeMillis() + effectiveCooldown
            if (!inCmd) {
                resetUdpVadState = true
            }
        }
        call.resolve(JSObject().put("success", true).put("active", active))
    }

    @PluginMethod
    fun sendUdpDownlinkPcm(call: PluginCall) {
        val base64Pcm = call.getString("base64Pcm") ?: ""
        val emotionId = (call.getInt("emotionId") ?: 5).coerceIn(0, 255)
        val rawIp = call.getString("esp32Ip")?.trim()
        val host = rawIp.takeUnless { it.isNullOrEmpty() || it == "petbot.local" } ?: udpTargetHost
        if (base64Pcm.isEmpty() || host.isNullOrEmpty()) {
            call.resolve(JSObject().put("success", false).put("aborted", false))
            return
        }

        val pcmBytes = try {
            Base64.decode(base64Pcm, Base64.DEFAULT)
        } catch (e: Exception) {
            call.resolve(JSObject().put("success", false).put("error", e.message))
            return
        }

        val alignedLen = pcmBytes.size - (pcmBytes.size % 2)
        if (alignedLen <= 0) {
            call.resolve(JSObject().put("success", false).put("aborted", false))
            return
        }

        val cmdWindowActive = udpCommandListening && System.currentTimeMillis() < udpCommandUntilMs
        val keepCommandWindow = call.getBoolean("keepCommandWindow") ?: cmdWindowActive
        if (!keepCommandWindow) {
            udpCommandListening = false
            resetUdpVadState = true
        }
        val myGen = ++downlinkGen
        udpDownlinkAbort = false
        isDownlinkTransmitting = true
        downlinkGuardExpiresAtMs = System.currentTimeMillis() + 30000L
        udpDownlinkExecutor.execute {
            val chunkBytes = 640 // 20ms @ 16kHz PCM16 mono
            var seq = 0
            var aborted = false
            val startNs = System.nanoTime()

            try {
                DatagramSocket().use { sock ->
                    val addr = InetAddress.getByName(host)
                    var offset = 0
                    while (offset < alignedLen) {
                        if (udpDownlinkAbort) {
                            aborted = true
                            break
                        }
                        val len = minOf(chunkBytes, alignedLen - offset)
                        val sampleCount = len / 2
                        val bbIn = ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN)
                        var sumSq = 0.0
                        for (i in 0 until sampleCount) {
                            val s = bbIn.getShort(offset + i * 2).toDouble()
                            sumSq += s * s
                        }
                        val rms = kotlin.math.sqrt(sumSq / sampleCount)
                        val viseme = ((rms / 9000.0) * 255.0).toInt().coerceIn(0, 255)

                        val pkt = ByteArray(10 + len)
                        val hdr = ByteBuffer.wrap(pkt).order(ByteOrder.LITTLE_ENDIAN)
                        pkt[0] = 'L'.code.toByte(); pkt[1] = 'B'.code.toByte(); pkt[2] = 'D'.code.toByte(); pkt[3] = 'L'.code.toByte()
                        pkt[4] = viseme.toByte()
                        pkt[5] = emotionId.toByte()
                        hdr.putShort(6, sampleCount.toShort())
                        hdr.putShort(8, (seq and 0xFFFF).toShort())
                        System.arraycopy(pcmBytes, offset, pkt, 10, len)

                        sock.send(DatagramPacket(pkt, pkt.size, addr, 8446))
                        seq++
                        offset += len

                        if (seq > 3 && !udpDownlinkAbort) {
                            val targetNs = startNs + (seq - 3) * 19_500_000L
                            val sleepNs = targetNs - System.nanoTime()
                            if (sleepNs > 1_000_000L) {
                                Thread.sleep(sleepNs / 1_000_000L, (sleepNs % 1_000_000L).toInt())
                            }
                        }
                    }
                }
                call.resolve(JSObject().put("success", !aborted).put("aborted", aborted).put("packets", seq))
            } catch (e: Throwable) {
                call.resolve(JSObject().put("success", false).put("aborted", aborted).put("error", e.message ?: "UDP send failed"))
            } finally {
                if (downlinkGen == myGen) {
                    isDownlinkTransmitting = false
                    downlinkGuardExpiresAtMs = 0L
                    val inCmd = udpCommandListening && System.currentTimeMillis() < udpCommandUntilMs
                    postDownlinkCooldownUntilMs = System.currentTimeMillis() + if (inCmd) 250L else 950L
                    if (!inCmd) {
                        resetUdpVadState = true
                    }
                }
            }
        }
    }

    @PluginMethod
    fun stopUdpVoiceListener(call: PluginCall) {
        udpDownlinkAbort = true
        downlinkGen++
        synchronized(udpLock) {
            stopUdpVoiceInternal()
        }
        call.resolve(JSObject().put("success", true))
    }

    @PluginMethod
    fun startUdpVoiceListener(call: PluginCall) {
        val rawHint = call.getString("esp32Ip")?.trim()
        val hintIp = rawHint.takeUnless { it.isNullOrEmpty() || !it.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$")) }
        val lockHost = call.getBoolean("lockHost") ?: false
        udpLockPriority = if (lockHost) 1 else 0
        if (!hintIp.isNullOrEmpty()) {
            udpTargetHost = hintIp
            udpCtrlExecutor.execute {
                sendRawUdpCtrlPacket(hintIp, byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'P'.code.toByte(), 'I'.code.toByte(), 0xFD.toByte(), 0x20, udpLockPriority))
            }
        } else {
            // Fast LAN broadcast wake discovery (global + subnet broadcasts for Hotspot/AP compatibility)
            val localIps = resolveLocalLanIpv4s()
            udpCtrlExecutor.execute {
                try {
                    DatagramSocket().use { s ->
                        s.broadcast = true
                        s.soTimeout = 400
                        val msg = "LOBO_DISCOVER".toByteArray(Charsets.UTF_8)
                        val bcasts = LinkedHashSet<String>().apply {
                            add("255.255.255.255")
                            for (ip in localIps) {
                                val sub = ip.substringBeforeLast('.')
                                if (sub.isNotEmpty()) add("$sub.255")
                            }
                        }
                        for (bcast in bcasts) {
                            try {
                                s.send(DatagramPacket(msg, msg.size, InetAddress.getByName(bcast), 8444))
                            } catch (_: Throwable) {
                            }
                        }
                        val buf = ByteArray(512)
                        val resp = DatagramPacket(buf, buf.size)
                        s.receive(resp)
                        val foundIp = resp.address?.hostAddress
                        if (!foundIp.isNullOrEmpty() && foundIp.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$"))) {
                            udpTargetHost = foundIp
                            sendRawUdpCtrlPacket(foundIp, byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'P'.code.toByte(), 'I'.code.toByte(), 0xFD.toByte(), 0x20, udpLockPriority))
                        }
                    }
                } catch (_: Throwable) {
                }
            }
        }
        synchronized(udpLock) {
            if (udpRunning && udpVoiceThread?.isAlive == true) {
                call.resolve(JSObject().put("success", true).put("alreadyRunning", true))
                return
            }
            udpRunning = true
        }
        try {
            val wifiMgr = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            if (wifiMgr != null) {
                multicastLock = wifiMgr.createMulticastLock("lobo_udp_voice").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (_: Throwable) {
        }
        val bindLatch = CountDownLatch(1)
        val bindErrorRef = java.util.concurrent.atomic.AtomicReference<String?>(null)
        udpVoiceThread = Thread({
            val sock = try {
                DatagramSocket(8445).apply {
                    reuseAddress = true
                    broadcast = true
                    receiveBufferSize = 65536
                    soTimeout = 200
                }
            } catch (e: Exception) {
                Log.w(TAG, "UDP voice bind failed on 8445: ${e.message}")
                bindErrorRef.set(e.message ?: "UDP voice bind failed on 8445")
                udpRunning = false
                bindLatch.countDown()
                return@Thread
            }
            udpRxSocket = sock
            bindLatch.countDown()

            val preRoll = ArrayDeque<ByteArray>(14)
            val utterance = ByteArrayOutputStream(96000)
            var speaking = false
            var speechAudioSamples = 0
            var silenceAudioSamples = 0
            var earlySnapshotSent = false
            var wakeSnapBytePos = 0
            var lastPacketRxMs = System.currentTimeMillis()
            var lastUdpSeq = -1L
            var onsetHits = 0
            var voicedSpeechFrames = 0
            var warmupFrames = 0
            var noiseFloor = 210.0
            var lastPingMs = 0L
            val pktBuf = ByteArray(1500)

            while (udpRunning) {
                val now = System.currentTimeMillis()
                if (resetUdpVadState) {
                    resetUdpVadState = false
                    preservePostWakeRequested = false
                    utterance.reset()
                    preRoll.clear()
                    speaking = false
                    speechAudioSamples = 0
                    silenceAudioSamples = 0
                    earlySnapshotSent = false
                    wakeSnapBytePos = 0
                    onsetHits = 0
                    voicedSpeechFrames = 0
                } else if (preservePostWakeRequested) {
                    preservePostWakeRequested = false
                    val raw = utterance.toByteArray()
                    utterance.reset()
                    if (speaking && wakeSnapBytePos in 0 until raw.size) {
                        utterance.write(raw, wakeSnapBytePos, raw.size - wakeSnapBytePos)
                    } else if (!speaking && lastStandbyTailPcm != null && (now - lastStandbyFlushMs) <= 2500L) {
                        val tail = lastStandbyTailPcm!!
                        val pos = lastStandbyWakeSnapPos
                        if (pos in 0 until tail.size) {
                            utterance.write(tail, pos, tail.size - pos)
                        }
                    }
                    lastStandbyTailPcm = null
                    lastStandbyWakeSnapPos = 0
                    preRoll.clear()
                    speaking = false
                    speechAudioSamples = 0
                    silenceAudioSamples = 0
                    earlySnapshotSent = false
                    wakeSnapBytePos = 0
                    onsetHits = 0
                    voicedSpeechFrames = 0
                }
                if (udpCommandListening && now >= udpCommandUntilMs) {
                    udpCommandListening = false
                    knownIpIfAny(udpTargetHost)
                    val captured = utterance.toByteArray()
                    utterance.reset()
                    preRoll.clear()
                    speaking = false
                    speechAudioSamples = 0
                    silenceAudioSamples = 0
                    earlySnapshotSent = false
                    wakeSnapBytePos = 0
                    onsetHits = 0
                    voicedSpeechFrames = 0
                    val trimmed = trimStaticCommandPcm(captured, minRms = kotlin.math.max(125.0, noiseFloor * 1.2))
                    if (trimmed.size >= 3600) {
                        notifyListeners("udpCommandEnded", JSObject().put("reason", "flushed"))
                        flushUdpUtterance(trimmed, udpTargetHost, false)
                    } else {
                        notifyListeners("udpCommandEnded", JSObject().put("reason", "timeout"))
                    }
                }
                val knownIp = udpTargetHost
                if (!knownIp.isNullOrEmpty() && knownIp.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$")) && (now - lastPingMs) >= 4000L) {
                    lastPingMs = now
                    udpCtrlExecutor.execute {
                        sendRawUdpCtrlPacket(knownIp, byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'P'.code.toByte(), 'I'.code.toByte(), 0xFD.toByte(), 0x20, udpLockPriority))
                    }
                }

                val packet = DatagramPacket(pktBuf, pktBuf.size)
                try {
                    sock.receive(packet)
                } catch (_: Throwable) {
                    val tNow = System.currentTimeMillis()
                    if (udpCommandListening && tNow >= udpCommandUntilMs) {
                        udpCommandListening = false
                        knownIpIfAny(udpTargetHost)
                        val captured = utterance.toByteArray()
                        utterance.reset()
                        preRoll.clear()
                        speaking = false
                        speechAudioSamples = 0
                        silenceAudioSamples = 0
                        earlySnapshotSent = false
                        wakeSnapBytePos = 0
                        onsetHits = 0
                        voicedSpeechFrames = 0
                        val trimmed = trimStaticCommandPcm(captured, minRms = kotlin.math.max(125.0, noiseFloor * 1.2))
                        if (trimmed.size >= 3600) {
                            notifyListeners("udpCommandEnded", JSObject().put("reason", "flushed"))
                            flushUdpUtterance(trimmed, udpTargetHost, false)
                        } else {
                            notifyListeners("udpCommandEnded", JSObject().put("reason", "timeout"))
                        }
                    } else if (!udpCommandListening && speaking && (tNow - lastPacketRxMs) >= 340L) {
                        val rawTail = utterance.toByteArray()
                        if (earlySnapshotSent && wakeSnapBytePos in 0 until rawTail.size) {
                            lastStandbyTailPcm = rawTail
                            lastStandbyWakeSnapPos = wakeSnapBytePos
                            lastStandbyFlushMs = tNow
                        }
                        if (voicedSpeechFrames >= 4) {
                            val trimmedWake = trimStaticCommandPcm(
                                rawTail,
                                padSamples = 1600,
                                minRms = kotlin.math.max(125.0, noiseFloor * 1.2)
                            )
                            if (trimmedWake.size >= 3600) {
                                flushUdpUtterance(trimmedWake, udpTargetHost, false)
                            }
                        }
                        utterance.reset()
                        preRoll.clear()
                        speaking = false
                        speechAudioSamples = 0
                        silenceAudioSamples = 0
                        earlySnapshotSent = false
                        wakeSnapBytePos = 0
                        onsetHits = 0
                        voicedSpeechFrames = 0
                    }
                    continue
                }

                lastPacketRxMs = now

                val len = packet.length
                if (len < 12 || pktBuf[0] != 'L'.code.toByte() || pktBuf[1] != 'B'.code.toByte() ||
                    pktBuf[2] != 'U'.code.toByte() || pktBuf[3] != 'D'.code.toByte()
                ) {
                    continue
                }

                val hdrBb = ByteBuffer.wrap(pktBuf, 4, 8).order(ByteOrder.LITTLE_ENDIAN)
                val pktSeq = hdrBb.getInt(0).toLong() and 0xFFFFFFFFL
                if (lastUdpSeq >= 0L && pktSeq == lastUdpSeq) {
                    continue
                }
                lastUdpSeq = pktSeq

                val srcIp = packet.address?.hostAddress
                if (!srcIp.isNullOrEmpty() && udpTargetHost != srcIp) {
                    udpTargetHost = srcIp
                    udpCtrlExecutor.execute {
                        sendRawUdpCtrlPacket(srcIp, byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'P'.code.toByte(), 'I'.code.toByte(), 0xFD.toByte(), 0x20, udpLockPriority))
                    }
                }

                val flagsAndCount = (pktBuf[10].toInt() and 0xFF) or ((pktBuf[11].toInt() and 0xFF) shl 8)
                val sampleCount = flagsAndCount and 0x0FFF
                val spkPlaying = (flagsAndCount and 0x1000) != 0
                val audioBytes = sampleCount * 2
                if (sampleCount <= 0 || len < 12 + audioBytes) continue

                val frameBytes = ByteArray(audioBytes)
                System.arraycopy(pktBuf, 12, frameBytes, 0, audioBytes)

                if (isDownlinkTransmitting && downlinkGuardExpiresAtMs in 1L..now) {
                    isDownlinkTransmitting = false
                    downlinkGuardExpiresAtMs = 0L
                }

                // Guard against recording our own speaker TTS output or room reverb tail (fixes repeating twice!)
                val echoGuarded = isDownlinkTransmitting || spkPlaying || now < postDownlinkCooldownUntilMs
                if (!udpCommandListening && echoGuarded) {
                    if (spkPlaying) {
                        postDownlinkCooldownUntilMs = now + 700L
                    }
                    utterance.reset()
                    preRoll.clear()
                    speaking = false
                    speechAudioSamples = 0
                    silenceAudioSamples = 0
                    earlySnapshotSent = false
                    wakeSnapBytePos = 0
                    onsetHits = 0
                    voicedSpeechFrames = 0
                    continue
                }

                // Static 5-8s (default 6s) command recording mode: record unconditionally until deadline
                // (while briefly pausing frame capture during TTS/"Yes?" echo without clobbering the window)
                if (udpCommandListening) {
                    if (!echoGuarded) {
                        if (utterance.size() < 256000) {
                            utterance.write(frameBytes)
                        }
                    } else if (spkPlaying) {
                        postDownlinkCooldownUntilMs = kotlin.math.max(postDownlinkCooldownUntilMs, now + 200L)
                    }
                    if (now >= udpCommandUntilMs && !isDownlinkTransmitting) {
                        udpCommandListening = false
                        knownIpIfAny(udpTargetHost)
                        val captured = utterance.toByteArray()
                        utterance.reset()
                        preRoll.clear()
                        speaking = false
                        speechAudioSamples = 0
                        silenceAudioSamples = 0
                        earlySnapshotSent = false
                        wakeSnapBytePos = 0
                        onsetHits = 0
                        voicedSpeechFrames = 0
                        val trimmed = trimStaticCommandPcm(captured, minRms = kotlin.math.max(125.0, noiseFloor * 1.2))
                        if (trimmed.size >= 3600) {
                            notifyListeners("udpCommandEnded", JSObject().put("reason", "flushed"))
                            flushUdpUtterance(trimmed, udpTargetHost, false)
                        } else {
                            notifyListeners("udpCommandEnded", JSObject().put("reason", "timeout"))
                        }
                    }
                    continue
                }

                // DC-removed RMS and zero-crossings (low-voice friendly vocal band 4..135)
                val bb = ByteBuffer.wrap(frameBytes).order(ByteOrder.LITTLE_ENDIAN)
                var dcSum = 0.0
                for (i in 0 until sampleCount) {
                    dcSum += bb.getShort(i * 2).toDouble()
                }
                val dcMean = dcSum / sampleCount
                var sumSq = 0.0
                var zcr = 0
                var prevSign = 0
                for (i in 0 until sampleCount) {
                    val ac = bb.getShort(i * 2).toDouble() - dcMean
                    sumSq += ac * ac
                    val sign = if (ac >= 0.0) 1 else -1
                    if (prevSign != 0 && sign != prevSign) zcr++
                    prevSign = sign
                }
                val rms = kotlin.math.sqrt(sumSq / sampleCount)
                val inSpeechBand = (zcr in 4..135)

                if (warmupFrames < 25) {
                    noiseFloor = if (warmupFrames == 0) {
                        rms.coerceIn(75.0, 650.0)
                    } else {
                        (noiseFloor * 0.80 + rms * 0.20).coerceIn(75.0, 650.0)
                    }
                    warmupFrames++
                } else if (!speaking) {
                    // Slow ambient tracking; fast drop on quiet, capped at 650 so room noise bursts can't trap threshold
                    if (rms < noiseFloor) {
                        noiseFloor = (noiseFloor * 0.94 + rms * 0.06).coerceIn(75.0, 650.0)
                    } else if (rms < noiseFloor * 1.40) {
                        noiseFloor = (noiseFloor * 0.994 + rms * 0.006).coerceIn(75.0, 650.0)
                    }
                }

                val vadThresh = kotlin.math.max(udpSensitivityFloorRms, noiseFloor * 1.55 + 75.0)
                val isSpeechFrame = inSpeechBand && rms >= vadThresh
                if (!speaking) {
                    if (isSpeechFrame) {
                        onsetHits++
                        if (preRoll.size >= 13) preRoll.removeFirst()
                        preRoll.addLast(frameBytes)
                        if (onsetHits >= 2) {
                            speaking = true
                            voicedSpeechFrames = onsetHits
                            onsetHits = 0
                            speechAudioSamples = sampleCount * (preRoll.size)
                            silenceAudioSamples = 0
                            earlySnapshotSent = false
                            wakeSnapBytePos = 0
                            utterance.reset()
                            for (p in preRoll) utterance.write(p)
                            preRoll.clear()
                        }
                    } else {
                        onsetHits = kotlin.math.max(0, onsetHits - 1)
                        if (preRoll.size >= 13) preRoll.removeFirst()
                        preRoll.addLast(frameBytes)
                    }
                } else {
                    if (isSpeechFrame || (inSpeechBand && rms >= vadThresh * 0.78)) {
                        silenceAudioSamples = 0
                        voicedSpeechFrames++
                    } else {
                        silenceAudioSamples += sampleCount
                    }
                    speechAudioSamples += sampleCount
                    utterance.write(frameBytes)

                    // Instant early wake snapshot at ~0.65s so "Hey Lobo" starts verifying BEFORE user finishes speaking
                    if (!earlySnapshotSent && speechAudioSamples >= 10400 && voicedSpeechFrames >= 4) {
                        wakeSnapBytePos = utterance.size()
                        earlySnapshotSent = true
                        val snapTrimmed = trimStaticCommandPcm(
                            utterance.toByteArray(),
                            padSamples = 1600,
                            minRms = kotlin.math.max(125.0, noiseFloor * 1.2)
                        )
                        if (snapTrimmed.size >= 3600) {
                            flushUdpUtterance(snapTrimmed, udpTargetHost, true)
                        }
                    }

                    // Sample-accurate flush: 300ms (4800 samples) crisp pause OR 2.4s (38400 samples) standby cap
                    if (speechAudioSamples >= 38400 || silenceAudioSamples >= 4800) {
                        val rawStandby = utterance.toByteArray()
                        if (earlySnapshotSent && wakeSnapBytePos in 0 until rawStandby.size) {
                            lastStandbyTailPcm = rawStandby
                            lastStandbyWakeSnapPos = wakeSnapBytePos
                            lastStandbyFlushMs = now
                        }
                        if (voicedSpeechFrames >= 4) {
                            val trimmedWake = trimStaticCommandPcm(
                                rawStandby,
                                padSamples = 1600,
                                minRms = kotlin.math.max(125.0, noiseFloor * 1.2)
                            )
                            if (trimmedWake.size >= 3600) {
                                flushUdpUtterance(trimmedWake, udpTargetHost, false)
                            }
                        }
                        utterance.reset()
                        preRoll.clear()
                        speaking = false
                        speechAudioSamples = 0
                        silenceAudioSamples = 0
                        earlySnapshotSent = false
                        wakeSnapBytePos = 0
                        onsetHits = 0
                        voicedSpeechFrames = 0
                    }
                }
            }
            try { sock.close() } catch (_: Throwable) {}
        }, "lobo-android-udp-voice").apply {
            isDaemon = true
            start()
        }

        val bound = try {
            bindLatch.await(1500L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            false
        }
        val bindErr = bindErrorRef.get()
        if (!bound || bindErr != null || udpRxSocket == null) {
            stopUdpVoiceInternal()
            call.resolve(
                JSObject()
                    .put("success", false)
                    .put("error", bindErr ?: "Timed out binding UDP port 8445")
            )
            return
        }

        call.resolve(JSObject().put("success", true))
    }

    private fun knownIpIfAny(host: String?) {
        if (!host.isNullOrEmpty()) {
            udpCtrlExecutor.execute {
                sendRawUdpCtrlPacket(host, byteArrayOf('L'.code.toByte(), 'B'.code.toByte(), 'C'.code.toByte(), 'M'.code.toByte(), 0, 0, 0))
            }
        }
    }

    private fun sendRawUdpCtrlPacket(host: String, payload: ByteArray): Boolean {
        return try {
            DatagramSocket().use { s ->
                val addr = InetAddress.getByName(host)
                s.send(DatagramPacket(payload, payload.size, addr, 8446))
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun flushUdpUtterance(
        pcmBytes: ByteArray,
        esp32Ip: String?,
        isWakeSnapshot: Boolean = false
    ) {
        if (pcmBytes.size < 3600) return // ignore <112ms clicks
        val normalizedPcm = normalizeQuietPcm(pcmBytes)
        val evt = JSObject().apply {
            put("base64Pcm", Base64.encodeToString(normalizedPcm, Base64.NO_WRAP))
            put("durationMs", ((normalizedPcm.size / 2.0) / 16.0).roundToInt())
            put("esp32Ip", esp32Ip ?: "")
            put("isWakeSnapshot", isWakeSnapshot)
        }
        notifyListeners("udpVoiceUtterance", evt)
    }

    private fun trimStaticCommandPcm(
        pcmBytes: ByteArray,
        padSamples: Int = 3200,
        minRms: Double = 145.0
    ): ByteArray {
        val sampleCount = pcmBytes.size / 2
        if (sampleCount < 320) return ByteArray(0)
        val bb = ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN)
        var totalSum = 0.0
        for (i in 0 until sampleCount) {
            totalSum += bb.getShort(i * 2).toDouble()
        }
        val dcMean = totalSum / sampleCount

        val winSamples = 320 // 20ms windows
        var firstActive = -1
        var lastActive = -1
        var wStart = 0
        while (wStart + winSamples <= sampleCount) {
            var sumSq = 0.0
            for (i in 0 until winSamples) {
                val ac = bb.getShort((wStart + i) * 2).toDouble() - dcMean
                sumSq += ac * ac
            }
            val rms = kotlin.math.sqrt(sumSq / winSamples)
            if (rms >= minRms) {
                if (firstActive < 0) firstActive = wStart
                lastActive = wStart + winSamples
            }
            wStart += winSamples
        }
        if (firstActive < 0) return ByteArray(0)
        val startIdx = kotlin.math.max(0, firstActive - padSamples)
        val endIdx = kotlin.math.min(sampleCount, lastActive + padSamples)
        val byteStart = startIdx * 2
        val byteLen = (endIdx - startIdx) * 2
        if (byteLen <= 0) return ByteArray(0)
        val out = ByteArray(byteLen)
        System.arraycopy(pcmBytes, byteStart, out, 0, byteLen)
        return out
    }

    private fun normalizeQuietPcm(pcmBytes: ByteArray): ByteArray {
        val sampleCount = pcmBytes.size / 2
        if (sampleCount <= 0) return pcmBytes
        val bb = ByteBuffer.wrap(pcmBytes).order(ByteOrder.LITTLE_ENDIAN)
        var dcSum = 0.0
        for (i in 0 until sampleCount) {
            dcSum += bb.getShort(i * 2).toDouble()
        }
        val dcMean = dcSum / sampleCount
        var peak = 0
        for (i in 0 until sampleCount) {
            val a = kotlin.math.abs((bb.getShort(i * 2).toDouble() - dcMean).toInt())
            if (a > peak) peak = a
        }
        if (peak !in 120..16000) return pcmBytes
        val gain = kotlin.math.min(14.0, 23000.0 / peak.toDouble())
        val out = ByteArray(pcmBytes.size)
        val bbOut = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until sampleCount) {
            val scaled = ((bb.getShort(i * 2).toDouble() - dcMean) * gain).toInt().coerceIn(-32767, 32767)
            bbOut.putShort(i * 2, scaled.toShort())
        }
        return out
    }

    private fun stopUdpVoiceInternal() {
        udpRunning = false
        udpTargetHost = null
        lastStandbyTailPcm = null
        try { udpRxSocket?.close() } catch (_: Throwable) {}
        udpRxSocket = null
        try { udpVoiceThread?.join(400) } catch (_: Throwable) {}
        udpVoiceThread = null
        try {
            if (multicastLock?.isHeld == true) {
                multicastLock?.release()
            }
        } catch (_: Throwable) {
        }
        multicastLock = null
    }

    @PluginMethod
    fun getLocalWifiInfo(call: PluginCall) {
        val ip = resolveLocalWifiIpv4()
        val subnet = ip?.substringBeforeLast('.') ?: ""
        val res = JSObject().apply {
            put("localIp", ip ?: "")
            put("subnet", subnet)
            put("isWifi", !ip.isNullOrEmpty())
        }
        call.resolve(res)
    }

    @PluginMethod
    fun getLocalWifiIp(call: PluginCall) {
        val targetHost = call.getString("targetHost")?.trim() ?: ""
        val allIps = resolveLocalLanIpv4s()
        val ip = if (targetHost.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$"))) {
            val prefix = targetHost.substringBeforeLast('.') + "."
            allIps.firstOrNull { it.startsWith(prefix) } ?: allIps.firstOrNull()
        } else {
            allIps.firstOrNull()
        }
        call.resolve(JSObject().put("ip", ip ?: ""))
    }

    @PluginMethod
    fun saveDownloadedFile(call: PluginCall) {
        val rawName = (call.getString("filename") ?: "").trim().ifEmpty { "vault_${System.currentTimeMillis()}.bin" }
        val safeName = File(rawName).name.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .ifEmpty { "vault_${System.currentTimeMillis()}.bin" }
        val mimeType = (call.getString("mimeType") ?: "").trim().ifEmpty { "application/octet-stream" }
        val base64Data = call.getString("base64Data") ?: ""
        if (base64Data.isEmpty()) {
            call.resolve(JSObject().put("success", false).put("error", "Empty file payload"))
            return
        }

        val bytes = try {
            Base64.decode(base64Data, Base64.DEFAULT)
        } catch (e: Throwable) {
            call.resolve(JSObject().put("success", false).put("error", e.message ?: "Invalid base64 payload"))
            return
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/LoboVault")
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val resolver = context.contentResolver
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    val out = resolver.openOutputStream(uri)
                        ?: throw IllegalStateException("Failed to open MediaStore output stream")
                    out.use { it.write(bytes) }
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    resolver.update(uri, values, null, null)
                    call.resolve(JSObject().apply {
                        put("success", true)
                        put("filename", safeName)
                        put("uri", uri.toString())
                    })
                    return
                }
            }

            val dir = File(
                context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir,
                "LoboVault"
            )
            if (!dir.exists()) dir.mkdirs()
            val outFile = File(dir, safeName)
            FileOutputStream(outFile).use { it.write(bytes) }
            call.resolve(JSObject().apply {
                put("success", true)
                put("filename", safeName)
                put("path", outFile.absolutePath)
            })
        } catch (e: Throwable) {
            Log.w(TAG, "saveDownloadedFile failed: ${e.message}")
            call.resolve(JSObject().put("success", false).put("error", e.message ?: "Save failed"))
        }
    }

    @PluginMethod
    fun discoverMeshNodes(call: PluginCall) {
        val timeoutMs = (call.getInt("timeoutMs") ?: 2000).coerceIn(400, 5000).toLong()
        val knownHosts = mutableListOf<String>()
        val rawKnown = call.getArray("knownHosts")
        if (rawKnown != null) {
            for (i in 0 until rawKnown.length()) {
                val h = rawKnown.optString(i, "").trim()
                if (h.isNotEmpty()) knownHosts.add(h)
            }
        }

        Thread({
            val discovered = ConcurrentHashMap<String, JSObject>()
            val localIps = resolveLocalLanIpv4s()
            val localIp = localIps.firstOrNull()
            val subnet = localIp?.substringBeforeLast('.')
            var nsdManager: NsdManager? = null
            var discoveryListener: NsdManager.DiscoveryListener? = null
            var mcastLock: WifiManager.MulticastLock? = null

            try {
                try {
                    val wifiMgr = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                    mcastLock = wifiMgr?.createMulticastLock("lobo_mesh_nsd")?.apply {
                        setReferenceCounted(false)
                        acquire()
                    }
                } catch (_: Throwable) {
                }

                // 0. Ultra-fast <25ms UDP LOBO_DISCOVER broadcast (works across Wi-Fi & Mobile Hotspot subnets!)
                try {
                    DatagramSocket().use { udpSock ->
                        udpSock.broadcast = true
                        udpSock.soTimeout = 280
                        val probeBytes = "LOBO_DISCOVER".toByteArray(Charsets.UTF_8)
                        val bcastTargets = LinkedHashSet<String>().apply {
                            add("255.255.255.255")
                            for (ipAddr in localIps) {
                                val sub = ipAddr.substringBeforeLast('.')
                                if (sub.isNotEmpty()) add("$sub.255")
                            }
                        }
                        for (bcast in bcastTargets) {
                            try {
                                udpSock.send(DatagramPacket(probeBytes, probeBytes.size, InetAddress.getByName(bcast), 8444))
                            } catch (_: Throwable) {
                            }
                        }
                        val deadlineUdp = System.currentTimeMillis() + 360L
                        val rxBuf = ByteArray(1024)
                        while (System.currentTimeMillis() < deadlineUdp) {
                            try {
                                val rxPkt = DatagramPacket(rxBuf, rxBuf.size)
                                udpSock.receive(rxPkt)
                                val senderIp = rxPkt.address?.hostAddress?.trim() ?: ""
                                if (senderIp.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$"))) {
                                    val txt = String(rxPkt.data, 0, rxPkt.length, Charsets.UTF_8)
                                    val json = try { JSONObject(txt) } catch (_: Throwable) { JSONObject() }
                                    val wsPort = json.optInt("wsPort", 8443)
                                    val hostIp = json.optString("ip", senderIp).ifEmpty { senderIp }
                                    discovered["robot:$hostIp:$wsPort"] = JSObject().apply {
                                        put("role", "robot")
                                        put("host", hostIp)
                                        put("port", wsPort)
                                        put("wsPort", wsPort)
                                        put("source", "udp_discover")
                                    }
                                }
                            } catch (_: Throwable) {
                                break
                            }
                        }
                    }
                } catch (_: Throwable) {
                }

                // 1. Native Android mDNS / NSD discovery (_petbot._tcp.)
                try {
                    nsdManager = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
                    if (nsdManager != null) {
                        val listener = object : NsdManager.DiscoveryListener {
                            override fun onDiscoveryStarted(regType: String) {}
                            override fun onDiscoveryStopped(serviceType: String) {}
                            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {}
                            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
                            override fun onServiceLost(service: NsdServiceInfo) {}
                            override fun onServiceFound(service: NsdServiceInfo) {
                                nsdExecutor.execute {
                                    synchronized(nsdResolveLock) {
                                        val resolveLatch = CountDownLatch(1)
                                        try {
                                            @Suppress("DEPRECATION")
                                            nsdManager.resolveService(service, object : NsdManager.ResolveListener {
                                                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                                                    resolveLatch.countDown()
                                                }
                                                override fun onServiceResolved(resolved: NsdServiceInfo) {
                                                    try {
                                                        @Suppress("DEPRECATION")
                                                        val hostIp = resolved.host?.hostAddress?.trim() ?: return
                                                        val svcPort = if (resolved.port > 0) resolved.port else 8443
                                                        val roleAttr = resolved.attributes["role"]?.let { String(it) } ?: ""
                                                        val role = if (roleAttr == "desktop-harness" || svcPort == 8788 || resolved.serviceName.contains("Desktop", ignoreCase = true)) {
                                                            "desktop"
                                                        } else {
                                                            "robot"
                                                        }
                                                        val entry = JSObject().apply {
                                                            put("role", role)
                                                            put("host", hostIp)
                                                            put("port", svcPort)
                                                            put("wsPort", svcPort)
                                                            put("hostname", resolved.serviceName ?: "")
                                                            put("source", "mdns")
                                                        }
                                                        discovered["$role:$hostIp:$svcPort"] = entry
                                                    } finally {
                                                        resolveLatch.countDown()
                                                    }
                                                }
                                            })
                                            resolveLatch.await(1200L, TimeUnit.MILLISECONDS)
                                        } catch (_: Throwable) {
                                        }
                                    }
                                }
                            }
                        }
                        discoveryListener = listener
                        nsdManager.discoverServices("_petbot._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
                    }
                } catch (e: Throwable) {
                    Log.w(TAG, "NSD mDNS discovery skipped: ${e.message}")
                }

                // 2. Fast Parallel LAN TCP/HTTP sweep across ALL local Wi-Fi + Hotspot /24 subnets
                val candidates = LinkedHashSet<String>()
                for (h in knownHosts) {
                    if (h != "petbot.local") candidates.add(h)
                }
                val localSet = localIps.toSet()
                for (ipAddr in localIps) {
                    val sub = ipAddr.substringBeforeLast('.')
                    if (sub.isNotEmpty()) {
                        for (hostByte in 1..254) {
                            val candidateIp = "$sub.$hostByte"
                            if (!localSet.contains(candidateIp)) {
                                candidates.add(candidateIp)
                            }
                        }
                    }
                }

                val pool = Executors.newFixedThreadPool(48)
                val deadlineMs = System.currentTimeMillis() + timeoutMs
                for (host in candidates) {
                    pool.execute {
                        if (System.currentTimeMillis() > deadlineMs) return@execute
                        var resolvedIp = host
                        if (!host.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$"))) {
                            resolvedIp = try {
                                InetAddress.getByName(host)?.hostAddress ?: host
                            } catch (_: Throwable) {
                                host
                            }
                        }
                        if (!resolvedIp.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$"))) return@execute

                        probeDesktopHarnessHttpIfOpen(resolvedIp, discovered)
                        probeRobotWsPort(resolvedIp, 8443, discovered)
                    }
                }
                pool.shutdown()
                val remainingMs = (deadlineMs - System.currentTimeMillis()).coerceAtLeast(150L)
                pool.awaitTermination(remainingMs, TimeUnit.MILLISECONDS)
                pool.shutdownNow()
            } catch (e: Throwable) {
                Log.w(TAG, "discoverMeshNodes error: ${e.message}")
            } finally {
                try {
                    if (nsdManager != null && discoveryListener != null) {
                        nsdManager.stopServiceDiscovery(discoveryListener)
                    }
                } catch (_: Throwable) {
                }
                try {
                    if (mcastLock?.isHeld == true) {
                        mcastLock.release()
                    }
                } catch (_: Throwable) {
                }
            }

            val arr = JSArray()
            for (node in discovered.values) {
                arr.put(node)
            }
            val out = JSObject().apply {
                put("localIp", localIp ?: "")
                put("subnet", subnet ?: "")
                put("nodes", arr)
            }
            call.resolve(out)
        }, "lobo-mesh-discover").apply {
            isDaemon = true
            start()
        }
    }

    private fun resolveLocalLanIpv4s(): List<String> {
        val result = LinkedHashSet<String>()
        try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (cm != null) {
                val activeNet = cm.activeNetwork
                val caps = if (activeNet != null) cm.getNetworkCapabilities(activeNet) else null
                if (activeNet != null && caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    val lp: LinkProperties? = cm.getLinkProperties(activeNet)
                    if (lp != null) {
                        for (la in lp.linkAddresses) {
                            val addr = la.address
                            if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                                val ip = addr.hostAddress
                                if (!ip.isNullOrEmpty()) result.add(ip)
                            }
                        }
                    }
                }
            }
        } catch (_: Throwable) {
        }
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces()
            while (ifaces != null && ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val ifName = (iface.name ?: "").lowercase()
                if (ifName.startsWith("rmnet") || ifName.startsWith("v4-rmnet") ||
                    ifName.startsWith("clat") || ifName.startsWith("ccmni") ||
                    ifName.startsWith("pdp") || ifName.startsWith("tun") ||
                    ifName.startsWith("ppp") || ifName.startsWith("dummy")
                ) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        val ip = addr.hostAddress ?: continue
                        val parts = ip.split('.')
                        val secondOctet = if (parts.size == 4) (parts[1].toIntOrNull() ?: -1) else -1
                        val isRfc1918 = ip.startsWith("192.168.") || ip.startsWith("10.") ||
                            (ip.startsWith("172.") && secondOctet in 16..31)
                        if (isRfc1918) {
                            result.add(ip)
                        }
                    }
                }
            }
        } catch (_: Throwable) {
        }
        return result.toList()
    }

    private fun resolveLocalWifiIpv4(): String? {
        return resolveLocalLanIpv4s().firstOrNull()
    }

    private fun probeDesktopHarnessHttpIfOpen(ip: String, out: ConcurrentHashMap<String, JSObject>) {
        var tcpOpen = false
        try {
            Socket().use { sock ->
                sock.connect(InetSocketAddress(ip, 8788), 100)
                tcpOpen = sock.isConnected
            }
        } catch (_: Throwable) {
        }
        if (tcpOpen) {
            probeDesktopHarnessHttp(ip, out)
        }
    }

    private fun probeDesktopHarnessHttp(ip: String, out: ConcurrentHashMap<String, JSObject>) {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL("http://$ip:8788/").openConnection() as HttpURLConnection).apply {
                connectTimeout = 160
                readTimeout = 200
                requestMethod = "GET"
            }
            if (conn.responseCode == 200) {
                val body = conn.inputStream.bufferedReader().use { it.readText() }
                if (body.contains("petbot-desktop-harness")) {
                    val json = JSONObject(body)
                    val wsPort = json.optInt("wsPort", 8788)
                    val hostAddr = json.optString("localIp", ip).ifEmpty { ip }
                    out["desktop:$hostAddr:$wsPort"] = JSObject().apply {
                        put("role", "desktop")
                        put("host", hostAddr)
                        put("port", wsPort)
                        put("wsPort", wsPort)
                        put("hostname", json.optString("hostname", ""))
                        put("harnessId", json.optString("harnessId", ""))
                        put("source", "lan_http")
                    }
                }
            }
        } catch (_: Throwable) {
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }
    }

    private fun probeRobotWsPort(ip: String, port: Int, out: ConcurrentHashMap<String, JSObject>) {
        try {
            Socket().use { sock ->
                sock.connect(InetSocketAddress(ip, port), 105)
                if (sock.isConnected && !out.containsKey("robot:$ip:$port")) {
                    out["robot:$ip:$port"] = JSObject().apply {
                        put("role", "robot")
                        put("host", ip)
                        put("port", port)
                        put("wsPort", port)
                        put("source", "lan_tcp")
                    }
                }
            }
        } catch (_: Throwable) {
        }
    }

    @PluginMethod
    fun speakOutLoud(call: PluginCall) {
        val text = (call.getString("text") ?: "").trim()
        if (text.isEmpty()) {
            call.resolve(JSObject().put("success", false))
            return
        }
        val cmdWindowActive = udpCommandListening && System.currentTimeMillis() < udpCommandUntilMs
        val keepCommandWindow = call.getBoolean("keepCommandWindow") ?: cmdWindowActive
        ttsExecutor.execute {
            if (!ttsReady || ttsEngine == null) {
                initTtsEngineIfNeeded()
                try {
                    ttsInitLatch.await(1800, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                }
            }
            val tts = ttsEngine
            if (!ttsReady || tts == null) {
                call.resolve(JSObject().put("success", false).put("error", "TTS not ready"))
                return@execute
            }
            val appliedLocale = applyTtsLocale(tts, call)
            val speakId = "lobo_speak_${System.currentTimeMillis()}_${java.util.UUID.randomUUID().toString().take(6)}"
            if (udpRunning) {
                isDownlinkTransmitting = true
                downlinkGuardExpiresAtMs = System.currentTimeMillis() + 15000L
                if (!keepCommandWindow) {
                    udpCommandListening = false
                    resetUdpVadState = true
                }
                ttsUtteranceCallbacks[speakId] = { okDone ->
                    isDownlinkTransmitting = false
                    downlinkGuardExpiresAtMs = 0L
                    val inCmd = udpCommandListening && System.currentTimeMillis() < udpCommandUntilMs
                    postDownlinkCooldownUntilMs = System.currentTimeMillis() + if (inCmd) {
                        200L
                    } else if (okDone) {
                        850L
                    } else {
                        650L
                    }
                    if (!inCmd) {
                        resetUdpVadState = true
                    }
                }
            }
            val ok = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, speakId) == TextToSpeech.SUCCESS
            if (!ok && udpRunning) {
                ttsUtteranceCallbacks.remove(speakId)
                isDownlinkTransmitting = false
                downlinkGuardExpiresAtMs = 0L
            }
            call.resolve(JSObject().put("success", ok).put("locale", appliedLocale.toLanguageTag()))
        }
    }

    @Volatile private var pendingSpeechCancel: (() -> Unit)? = null

    @PluginMethod
    fun cancelSpeechRecognition(call: PluginCall) {
        mainHandler.post {
            pendingSpeechCancel?.invoke()
            pendingSpeechCancel = null
            activeSpeechRecognizer?.let { rec ->
                try { rec.cancel() } catch (_: Throwable) {}
                try { rec.destroy() } catch (_: Throwable) {}
            }
            activeSpeechRecognizer = null
            call.resolve(JSObject().put("cancelled", true))
        }
    }

    @PluginMethod
    fun recognizeSpeech(call: PluginCall) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            call.resolve(JSObject().put("success", false).put("transcript", "").put("error", "Microphone permission denied"))
            return
        }
        val timeoutMs = (call.getInt("timeoutMs") ?: 7000).toLong().coerceIn(2500L, 15000L)
        mainHandler.post {
            if (!SpeechRecognizer.isRecognitionAvailable(context)) {
                call.resolve(JSObject().put("success", false).put("transcript", "").put("error", "Android Speech Recognition unavailable"))
                return@post
            }
            pendingSpeechCancel?.invoke()
            activeSpeechRecognizer?.let { old ->
                try { old.cancel() } catch (_: Throwable) {}
                try { old.destroy() } catch (_: Throwable) {}
            }
            val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
            activeSpeechRecognizer = recognizer
            var done = false
            lateinit var timeoutRun: Runnable
            val finish = { ok: Boolean, text: String, err: String? ->
                if (!done) {
                    done = true
                    mainHandler.removeCallbacks(timeoutRun)
                    pendingSpeechCancel = null
                    if (activeSpeechRecognizer === recognizer) {
                        activeSpeechRecognizer = null
                    }
                    try { recognizer.destroy() } catch (_: Throwable) {}
                    call.resolve(JSObject().apply {
                        put("success", ok)
                        put("transcript", text)
                        if (err != null) put("error", err)
                    })
                }
            }
            timeoutRun = Runnable { finish(false, "", "Listening timed out") }
            pendingSpeechCancel = { finish(false, "", "Cancelled") }
            mainHandler.postDelayed(timeoutRun, timeoutMs)

            recognizer.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
                override fun onPartialResults(partialResults: Bundle?) {}
                override fun onError(error: Int) {
                    finish(false, "", "Speech error ($error)")
                }
                override fun onResults(results: Bundle?) {
                    val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val top = matches?.firstOrNull()?.trim() ?: ""
                    finish(top.isNotEmpty(), top, if (top.isEmpty()) "No speech recognized" else null)
                }
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            }
            try {
                recognizer.startListening(intent)
            } catch (t: Throwable) {
                finish(false, "", "Speech recognizer failed to start: ${t.message}")
            }
        }
    }

    private fun closePhoneAudioRecord(rec: AudioRecord?) {
        if (rec == null) return
        try {
            if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                rec.stop()
            }
        } catch (_: Throwable) {
        }
        try {
            rec.release()
        } catch (_: Throwable) {
        }
    }

    private fun openPhoneAudioRecord(bufferBytes: Int): AudioRecord? {
        val sources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC
        )
        for (source in sources) {
            var candidate: AudioRecord? = null
            try {
                candidate = AudioRecord(
                    source,
                    16000,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferBytes
                )
                if (candidate.state == AudioRecord.STATE_INITIALIZED) {
                    candidate.startRecording()
                    if (candidate.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                        return candidate
                    }
                }
            } catch (_: Throwable) {
            }
            closePhoneAudioRecord(candidate)
        }
        return null
    }

    private fun emitPhoneMicUtterance(pcmBytes: ByteArray, isCommand: Boolean) {
        val durMs = (pcmBytes.size / 32L).toInt()
        val b64 = Base64.encodeToString(pcmBytes, Base64.NO_WRAP)
        notifyListeners(
            "phoneMicUtterance",
            JSObject()
                .put("base64Pcm", b64)
                .put("durationMs", durMs)
                .put("sampleRate", 16000)
                .put("isCommand", isCommand)
                .put("isWakeSnapshot", false)
        )
    }

    private fun runPhoneAudioWakeLoop() {
        val sampleRate = 16000
        val frameSamples = 320 // 20ms @ 16kHz
        val frameBytes = frameSamples * 2
        val minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        ).coerceAtLeast(sampleRate)
        val recordBufBytes = kotlin.math.max(minBuf * 2, sampleRate * 2)

        val frameBuf = ByteArray(frameBytes)
        val samples = ShortArray(frameSamples)
        val preRollCount = 12 // 240ms circular pre-roll so wake onset is not clipped
        val preRoll = Array(preRollCount) { ByteArray(frameBytes) }
        var preRollWriteIdx = 0
        var preRollFilled = 0

        val wakeBuf = ByteArrayOutputStream(sampleRate * 2 * 5)
        val commandBuf = ByteArrayOutputStream(sampleRate * 2 * 8)

        var noiseFloor = 55.0
        var wakeActive = false
        var onsetCount = 0
        var wakeVoicedFrames = 0
        var wakeBurstStartMs = 0L
        var wakeLastVoiceMs = 0L

        var commandSeeded = false
        var commandVoicedFrames = 0
        var consecutiveInitFailures = 0

        var localRec: AudioRecord? = null
        try {
            while (phoneWakeActive && !Thread.currentThread().isInterrupted) {
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    phoneWakeActive = false
                    notifyListeners(
                        "phoneWakeEvent",
                        JSObject().put("type", "error").put("transcript", "").put("error", "Microphone permission denied")
                    )
                    break
                }

                // Yield mic HAL only when explicit manual push-to-talk SpeechRecognizer is running.
                if (activeSpeechRecognizer != null) {
                    if (localRec != null) {
                        closePhoneAudioRecord(localRec)
                        localRec = null
                        phoneAudioRecord = null
                    }
                    try {
                        Thread.sleep(150L)
                    } catch (_: InterruptedException) {
                        break
                    }
                    continue
                }

                if (localRec == null) {
                    localRec = openPhoneAudioRecord(recordBufBytes)
                    phoneAudioRecord = localRec
                    if (localRec == null) {
                        consecutiveInitFailures++
                        if (consecutiveInitFailures == 3) {
                            notifyListeners(
                                "phoneWakeEvent",
                                JSObject().put("type", "error").put("transcript", "").put("error", "AudioRecord unavailable")
                            )
                        }
                        try {
                            Thread.sleep(kotlin.math.min(1500L, 250L * consecutiveInitFailures))
                        } catch (_: InterruptedException) {
                            break
                        }
                        continue
                    }
                    consecutiveInitFailures = 0
                }

                var bytesReadTotal = 0
                while (bytesReadTotal < frameBytes && phoneWakeActive && !Thread.currentThread().isInterrupted) {
                    val n = localRec.read(frameBuf, bytesReadTotal, frameBytes - bytesReadTotal)
                    if (n <= 0) break
                    bytesReadTotal += n
                }
                if (!phoneWakeActive || Thread.currentThread().isInterrupted) break
                if (bytesReadTotal < frameBytes) {
                    closePhoneAudioRecord(localRec)
                    localRec = null
                    phoneAudioRecord = null
                    try {
                        Thread.sleep(80L)
                    } catch (_: InterruptedException) {
                        break
                    }
                    continue
                }

                var sum = 0.0
                for (i in 0 until frameSamples) {
                    val lo = frameBuf[i * 2].toInt() and 0xFF
                    val hi = frameBuf[i * 2 + 1].toInt()
                    val s = ((hi shl 8) or lo).toShort()
                    samples[i] = s
                    sum += s.toDouble()
                }
                val mean = sum / frameSamples
                var sumSq = 0.0
                var zc = 0
                var prevSign = (samples[0].toDouble() - mean) >= 0.0
                for (i in 0 until frameSamples) {
                    val ac = samples[i].toDouble() - mean
                    sumSq += ac * ac
                    val sign = ac >= 0.0
                    if (i > 0 && sign != prevSign) zc++
                    prevSign = sign
                }
                val rms = kotlin.math.sqrt(sumSq / frameSamples)
                val zcr = zc.toDouble() / frameSamples

                val sensNorm = (100 - phoneWakeSensitivity).coerceIn(0, 100) / 50.0
                val startRms = kotlin.math.max(125.0, noiseFloor * (1.75 + 0.95 * sensNorm))
                val keepRms = kotlin.math.max(90.0, startRms * 0.68)
                val looksLikeSpeech = rms >= startRms && (zcr in 0.015..0.52 || rms >= startRms * 1.45)
                val keepsSpeech = rms >= keepRms
                val now = System.currentTimeMillis()

                var cmdActive = false
                var cmdDeadline = 0L
                var cmdLastSpeech = 0L
                var cmdSpoke = false
                synchronized(phoneAudioWakeLock) {
                    cmdActive = phoneCommandMode
                    cmdDeadline = phoneCommandDeadlineMs
                    cmdLastSpeech = phoneCommandLastSpeechMs
                    cmdSpoke = phoneCommandSpokeOnce
                }

                if (cmdActive) {
                    if (!commandSeeded) {
                        commandBuf.reset()
                        wakeActive = false
                        wakeBuf.reset()
                        onsetCount = 0
                        commandVoicedFrames = 0
                        // Seed 240ms pre-roll on entering command capture so fast speech is preserved.
                        val startSlot = (preRollWriteIdx - preRollFilled + preRollCount) % preRollCount
                        for (k in 0 until preRollFilled) {
                            commandBuf.write(preRoll[(startSlot + k) % preRollCount])
                        }
                        commandSeeded = true
                    }
                    commandBuf.write(frameBuf)
                    if (looksLikeSpeech) {
                        commandVoicedFrames++
                        synchronized(phoneAudioWakeLock) {
                            phoneCommandSpokeOnce = true
                            phoneCommandLastSpeechMs = now
                            cmdSpoke = true
                            cmdLastSpeech = now
                        }
                    }

                    val expired = now >= cmdDeadline
                    val earlyEos = cmdSpoke && commandVoicedFrames >= 12 && (now - cmdLastSpeech) >= 1350L
                    if (expired || earlyEos) {
                        val rawCmd = commandBuf.toByteArray()
                        commandBuf.reset()
                        commandSeeded = false
                        val finishedVoiced = commandVoicedFrames
                        commandVoicedFrames = 0
                        synchronized(phoneAudioWakeLock) {
                            phoneCommandMode = false
                            phoneCommandSpokeOnce = false
                        }
                        val minTrimRms = kotlin.math.max(115.0, noiseFloor * 1.2)
                        val trimmed = trimStaticCommandPcm(rawCmd, padSamples = 3200, minRms = minTrimRms)
                        val normalized = if (trimmed.isNotEmpty()) normalizeQuietPcm(trimmed) else ByteArray(0)
                        if (normalized.size >= 16000 * 2 * 220 / 1000 && finishedVoiced >= 8) {
                            emitPhoneMicUtterance(normalized, isCommand = true)
                        } else {
                            notifyListeners(
                                "phoneCommandEnded",
                                JSObject().put("reason", if (expired) "timeout_silence" else "empty_speech")
                            )
                        }
                    }
                    // Keep preRoll circular buffer updated even after seeding.
                    System.arraycopy(frameBuf, 0, preRoll[preRollWriteIdx], 0, frameBytes)
                    preRollWriteIdx = (preRollWriteIdx + 1) % preRollCount
                    if (preRollFilled < preRollCount) preRollFilled++
                    continue
                }

                commandSeeded = false
                if (now < phoneWakePausedUntilMs) {
                    wakeActive = false
                    wakeBuf.reset()
                    onsetCount = 0
                    wakeVoicedFrames = 0
                    noiseFloor = 0.96 * noiseFloor + 0.04 * rms.coerceIn(35.0, 900.0)
                    System.arraycopy(frameBuf, 0, preRoll[preRollWriteIdx], 0, frameBytes)
                    preRollWriteIdx = (preRollWriteIdx + 1) % preRollCount
                    if (preRollFilled < preRollCount) preRollFilled++
                    continue
                }

                if (!wakeActive) {
                    if (looksLikeSpeech) {
                        onsetCount++
                        if (onsetCount >= 2) {
                            wakeActive = true
                            wakeBuf.reset()
                            val startSlot = (preRollWriteIdx - preRollFilled + preRollCount) % preRollCount
                            for (k in 0 until preRollFilled) {
                                wakeBuf.write(preRoll[(startSlot + k) % preRollCount])
                            }
                            wakeBuf.write(frameBuf)
                            wakeVoicedFrames = onsetCount
                            wakeBurstStartMs = now
                            wakeLastVoiceMs = now
                            onsetCount = 0
                        }
                    } else {
                        onsetCount = 0
                        noiseFloor = 0.96 * noiseFloor + 0.04 * rms.coerceIn(35.0, 900.0)
                    }
                    System.arraycopy(frameBuf, 0, preRoll[preRollWriteIdx], 0, frameBytes)
                    preRollWriteIdx = (preRollWriteIdx + 1) % preRollCount
                    if (preRollFilled < preRollCount) preRollFilled++
                } else {
                    wakeBuf.write(frameBuf)
                    if (keepsSpeech) {
                        wakeVoicedFrames++
                        wakeLastVoiceMs = now
                    }
                    val hangoverDone = (now - wakeLastVoiceMs) >= 480L
                    val maxWakeBurstDone = (now - wakeBurstStartMs) >= 4800L
                    if (hangoverDone || maxWakeBurstDone) {
                        val rawWake = wakeBuf.toByteArray()
                        wakeBuf.reset()
                        val voiced = wakeVoicedFrames
                        wakeActive = false
                        wakeVoicedFrames = 0
                        onsetCount = 0

                        // Require >= 180ms voiced energy before running STT so brief coughs/taps are ignored.
                        if (voiced >= 9) {
                            val minTrimRms = kotlin.math.max(115.0, noiseFloor * 1.2)
                            val trimmed = trimStaticCommandPcm(rawWake, padSamples = 3200, minRms = minTrimRms)
                            val normalized = if (trimmed.isNotEmpty()) normalizeQuietPcm(trimmed) else ByteArray(0)
                            if (normalized.size >= 16000 * 2 * 220 / 1000) {
                                emitPhoneMicUtterance(normalized, isCommand = false)
                            }
                        }
                    }
                    System.arraycopy(frameBuf, 0, preRoll[preRollWriteIdx], 0, frameBytes)
                    preRollWriteIdx = (preRollWriteIdx + 1) % preRollCount
                    if (preRollFilled < preRollCount) preRollFilled++
                }
            }
        } finally {
            closePhoneAudioRecord(localRec)
            synchronized(phoneAudioWakeLock) {
                if (phoneAudioRecord === localRec) {
                    phoneAudioRecord = null
                }
                phoneCommandMode = false
                phoneCommandSpokeOnce = false
            }
        }
    }

    private fun stopPhoneAudioWakeInternal() {
        phoneWakeActive = false
        val threadToJoin: Thread?
        val recToClose: AudioRecord?
        synchronized(phoneAudioWakeLock) {
            phoneCommandMode = false
            phoneCommandSpokeOnce = false
            threadToJoin = phoneAudioWakeThread
            phoneAudioWakeThread = null
            recToClose = phoneAudioRecord
            phoneAudioRecord = null
        }
        try {
            recToClose?.stop()
        } catch (_: Throwable) {
        }
        threadToJoin?.interrupt()
        try {
            threadToJoin?.join(450L)
        } catch (_: InterruptedException) {
        }
    }

    @PluginMethod
    fun startContinuousPhoneWake(call: PluginCall) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            call.resolve(JSObject().put("success", false).put("active", false).put("error", "Microphone permission denied"))
            return
        }
        synchronized(phoneAudioWakeLock) {
            phoneWakeActive = true
            val existing = phoneAudioWakeThread
            if (existing == null || !existing.isAlive) {
                val worker = Thread({ runPhoneAudioWakeLoop() }, "PetBotPhoneAudioWake")
                worker.isDaemon = true
                phoneAudioWakeThread = worker
                worker.start()
            }
        }
        call.resolve(JSObject().put("success", true).put("active", true).put("engine", "audio_record"))
    }

    @PluginMethod
    fun stopContinuousPhoneWake(call: PluginCall) {
        stopPhoneAudioWakeInternal()
        call.resolve(JSObject().put("success", true).put("active", false))
    }

    @PluginMethod
    fun pausePhoneMicWake(call: PluginCall) {
        val durationMs = (call.getInt("durationMs") ?: 2500).toLong().coerceIn(250L, 12000L)
        phoneWakePausedUntilMs = System.currentTimeMillis() + durationMs
        call.resolve(JSObject().put("success", true).put("pausedUntilMs", phoneWakePausedUntilMs))
    }

    @PluginMethod
    fun setPhoneCommandMode(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: true
        val windowMs = (call.getInt("windowMs") ?: 6000).toLong().coerceIn(1500L, 12000L)
        val now = System.currentTimeMillis()
        synchronized(phoneAudioWakeLock) {
            phoneCommandMode = enabled
            phoneCommandWindowMs = windowMs
            phoneCommandDeadlineMs = now + windowMs
            phoneCommandLastSpeechMs = now
            phoneCommandSpokeOnce = false
        }
        call.resolve(JSObject().put("success", true).put("active", enabled).put("windowMs", windowMs))
    }

    @PluginMethod
    fun setPhoneWakeSensitivity(call: PluginCall) {
        val sens = (call.getInt("sensitivity") ?: 55).coerceIn(0, 100)
        phoneWakeSensitivity = sens
        call.resolve(JSObject().put("success", true).put("sensitivity", sens))
    }

    @PluginMethod
    fun httpPostJson(call: PluginCall) {
        val urlStr = (call.getString("url") ?: "").trim()
        val bodyStr = call.getString("body") ?: "{}"
        val timeoutMs = (call.getInt("timeoutMs") ?: 25000).coerceIn(2000, 60000)
        val headersObj = call.getObject("headers")
        if (urlStr.isEmpty() || (!urlStr.startsWith("https://") && !urlStr.startsWith("http://"))) {
            call.resolve(JSObject().put("ok", false).put("status", 0).put("body", "").put("error", "Valid HTTP/HTTPS URL required"))
            return
        }

        httpExecutor.execute {
            var conn: HttpURLConnection? = null
            try {
                val url = URL(urlStr)
                conn = (url.openConnection() as? HttpURLConnection)
                    ?: throw IllegalStateException("Unsupported URL connection")
                conn.apply {
                    requestMethod = "POST"
                    connectTimeout = timeoutMs
                    readTimeout = timeoutMs
                    doInput = true
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    if (headersObj != null) {
                        val keys = headersObj.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            val v = headersObj.optString(k, "")
                            if (v.isNotEmpty()) {
                                setRequestProperty(k, v)
                            }
                        }
                    }
                }
                val bytes = bodyStr.toByteArray(Charsets.UTF_8)
                conn.outputStream.use { os ->
                    os.write(bytes)
                    os.flush()
                }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val respText = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                call.resolve(
                    JSObject()
                        .put("ok", code in 200..299)
                        .put("status", code)
                        .put("body", respText)
                )
            } catch (e: Throwable) {
                call.resolve(
                    JSObject()
                        .put("ok", false)
                        .put("status", 0)
                        .put("body", "")
                        .put("error", e.message ?: "Native HTTP request failed")
                )
            } finally {
                try { conn?.disconnect() } catch (_: Throwable) {}
            }
        }
    }

    private fun getSecureStoragePrefs(): SharedPreferences {
        return context.getSharedPreferences(SECURE_STORAGE_PREFS, Context.MODE_PRIVATE)
    }

    private fun getOrCreateSecureStorageKey(): SecretKey {
        synchronized(secureStorageLock) {
            val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (keyStore.containsAlias(SECURE_STORAGE_KEY_ALIAS)) {
                val existing = keyStore.getKey(SECURE_STORAGE_KEY_ALIAS, null) as? SecretKey
                if (existing != null) return existing
            }
            val keyGenerator = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES,
                "AndroidKeyStore"
            )
            val spec = KeyGenParameterSpec.Builder(
                SECURE_STORAGE_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
            keyGenerator.init(spec)
            return keyGenerator.generateKey()
        }
    }

    @PluginMethod
    fun secureStoreSet(call: PluginCall) {
        val key = call.getString("key")?.trim() ?: ""
        if (key.isEmpty()) {
            call.resolve(JSObject().put("success", false).put("error", "Key is required"))
            return
        }
        val value = call.getString("value")
        if (value == null) {
            try {
                synchronized(secureStorageLock) {
                    getSecureStoragePrefs().edit().remove(key).commit()
                }
                call.resolve(JSObject().put("success", true))
            } catch (e: Throwable) {
                call.resolve(
                    JSObject()
                        .put("success", false)
                        .put("error", e.message ?: "Secure store remove failed")
                )
            }
            return
        }
        try {
            val saved = synchronized(secureStorageLock) {
                val secretKey = getOrCreateSecureStorageKey()
                val cipher = Cipher.getInstance(SECURE_STORAGE_TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, secretKey)
                val iv = cipher.iv
                val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
                val combined = ByteArray(iv.size + ciphertext.size)
                System.arraycopy(iv, 0, combined, 0, iv.size)
                System.arraycopy(ciphertext, 0, combined, iv.size, ciphertext.size)
                val encoded = Base64.encodeToString(combined, Base64.NO_WRAP)
                getSecureStoragePrefs().edit().putString(key, encoded).commit()
            }
            call.resolve(
                JSObject().apply {
                    put("success", saved)
                    if (!saved) put("error", "Failed to persist encrypted value")
                }
            )
        } catch (e: Throwable) {
            Log.w(TAG, "secureStoreSet failed for key=$key", e)
            call.resolve(
                JSObject()
                    .put("success", false)
                    .put("error", e.message ?: "Secure store set failed")
            )
        }
    }

    @PluginMethod
    fun secureStoreGet(call: PluginCall) {
        val key = call.getString("key")?.trim() ?: ""
        if (key.isEmpty()) {
            call.resolve(
                JSObject()
                    .put("success", false)
                    .put("value", JSONObject.NULL)
                    .put("error", "Key is required")
            )
            return
        }
        try {
            val plaintext: String? = synchronized(secureStorageLock) {
                val prefs = getSecureStoragePrefs()
                val encoded = prefs.getString(key, null) ?: return@synchronized null
                try {
                    val combined = Base64.decode(encoded, Base64.NO_WRAP)
                    if (combined.size <= SECURE_STORAGE_GCM_IV_BYTES) {
                        prefs.edit().remove(key).commit()
                        return@synchronized null
                    }
                    val iv = combined.copyOfRange(0, SECURE_STORAGE_GCM_IV_BYTES)
                    val ciphertext = combined.copyOfRange(SECURE_STORAGE_GCM_IV_BYTES, combined.size)
                    val secretKey = getOrCreateSecureStorageKey()
                    val cipher = Cipher.getInstance(SECURE_STORAGE_TRANSFORMATION)
                    cipher.init(
                        Cipher.DECRYPT_MODE,
                        secretKey,
                        GCMParameterSpec(SECURE_STORAGE_GCM_TAG_BITS, iv)
                    )
                    String(cipher.doFinal(ciphertext), Charsets.UTF_8)
                } catch (decryptErr: Throwable) {
                    Log.w(TAG, "Removing corrupt secure storage entry for key=$key", decryptErr)
                    prefs.edit().remove(key).commit()
                    null
                }
            }
            call.resolve(
                JSObject()
                    .put("success", true)
                    .put("value", plaintext ?: JSONObject.NULL)
            )
        } catch (e: Throwable) {
            Log.w(TAG, "secureStoreGet failed for key=$key", e)
            call.resolve(
                JSObject()
                    .put("success", true)
                    .put("value", JSONObject.NULL)
            )
        }
    }

    @PluginMethod
    fun secureStoreRemove(call: PluginCall) {
        val key = call.getString("key")?.trim() ?: ""
        if (key.isEmpty()) {
            call.resolve(JSObject().put("success", false).put("error", "Key is required"))
            return
        }
        try {
            synchronized(secureStorageLock) {
                getSecureStoragePrefs().edit().remove(key).commit()
            }
            call.resolve(JSObject().put("success", true))
        } catch (e: Throwable) {
            call.resolve(
                JSObject()
                    .put("success", false)
                    .put("error", e.message ?: "Secure store remove failed")
            )
        }
    }

    override fun handleOnDestroy() {
        PetBotNotificationListenerService.onNotificationPostedCallback = null
        torchCallback?.let { cb ->
            try {
                val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
                cameraManager?.unregisterTorchCallback(cb)
            } catch (_: Throwable) {
            }
        }
        torchCallback = null
        stopPhoneAudioWakeInternal()
        stopUdpVoiceInternal()
        cleanupBleConnection(false)
        ttsUtteranceCallbacks.clear()
        mainHandler.post {
            pendingSpeechCancel?.invoke()
            activeSpeechRecognizer?.let { rec ->
                try { rec.cancel() } catch (_: Throwable) {}
                try { rec.destroy() } catch (_: Throwable) {}
            }
            activeSpeechRecognizer = null
        }
        mainHandler.removeCallbacksAndMessages(null)
        try {
            ttsEngine?.stop()
            ttsEngine?.shutdown()
        } catch (_: Throwable) {
        }
        ttsExecutor.shutdownNow()
        udpCtrlExecutor.shutdownNow()
        udpDownlinkExecutor.shutdownNow()
        bleWriteExecutor.shutdownNow()
        httpExecutor.shutdownNow()
        nsdExecutor.shutdownNow()
        super.handleOnDestroy()
    }
}
