package com.lobo.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import androidx.core.content.ContextCompat
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * Foreground Android Service hosting:
 *  - UDP 8444 Auto-Discovery Responder (replies to ESP32 LOBO_DISCOVER with Hotspot IP + :8443)
 *  - WebSocket Server on :8443 implementing exact 'PB' binary protocol with ESP32-S3
 *  - Built-in Android SpeechRecognizer + Android 13+ audio pipe / Gemini WAV STT fallback
 *  - Built-in Android TextToSpeech -> 16 kHz mono PCM16 ESP32 downlink (0x11) / phone speaker
 *  - Little Hermes hybrid command & LLM API router
 */
class LoboMobileService : Service(), TextToSpeech.OnInitListener {

    companion object {
        private const val TAG = "LoboMobileService"
        private const val CHANNEL_ID = "lobo_mobile_fg"
        private const val NOTIF_ID = 101
        private const val ESP32_WS_PORT = 8443
        private const val DISCOVERY_UDP_PORT = 8444

        @Volatile
        var instance: LoboMobileService? = null

        @Volatile
        var uiEventSink: ((JSONObject) -> Unit)? = null

        fun startService(context: Context) {
            val intent = Intent(context, LoboMobileService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val workerExec = Executors.newSingleThreadExecutor()

    private var wsServer: Esp32PbWsServer? = null
    private var udpSocket: DatagramSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    @Volatile private var running = false

    private val esp32Sessions = ConcurrentHashMap<WebSocket, Esp32Session>()
    private val pending2FaChallenges = ConcurrentHashMap<String, String>()
    private var seqOut = 1
    private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false
    private val ttsReadyLatch = CountDownLatch(1)
    private val ttsUtterances = ConcurrentHashMap<String, CountDownLatch>()

    private var activeRecognizer: SpeechRecognizer? = null
    @Volatile private var isPhoneListening = false
    @Volatile private var isEsp32Listening = false
    @Volatile private var robotState = "IDLE"
    @Volatile private var robotDetail = "Phone Direct Ready"

    private data class Esp32Session(
        val conn: WebSocket,
        val uplinkChunks: MutableList<ByteArray> = ArrayList(),
        var hadSpeech: Boolean = false,
    )

    override fun onCreate() {
        super.onCreate()
        instance = this
        running = true
        createNotificationChannel()
        startForegroundSafe("Phone Direct ready (UDP 8444 / WS 8443)")

        tts = TextToSpeech(this, this)
        startUdpDiscoveryResponder()
        startWsServer()
        emitUiState("IDLE", "Phone Direct Ready")
    }

    private fun startForegroundSafe(text: String) {
        val notif = buildNotification(text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val hasAudioPerm = ContextCompat.checkSelfPermission(
                this, Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && hasAudioPerm) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            }
            startForeground(NOTIF_ID, notif, fgsType)
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    fun isEsp32Connected(): Boolean = esp32Sessions.isNotEmpty()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        running = false
        instance = null
        try { udpSocket?.close() } catch (_: Exception) {}
        try { multicastLock?.release() } catch (_: Exception) {}
        try { wsServer?.stop(500) } catch (_: Exception) {}
        try { tts?.shutdown() } catch (_: Exception) {}
        mainHandler.post { try { activeRecognizer?.destroy() } catch (_: Exception) {} }
        workerExec.shutdownNow()
        super.onDestroy()
    }

    override fun onInit(status: Int) {
        if (status == TextToSpeech.SUCCESS) {
            ttsReady = true
            tts?.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            applyConfiguredTtsLocale()
            tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {}
                override fun onDone(utteranceId: String?) {
                    if (utteranceId != null) ttsUtterances.remove(utteranceId)?.countDown()
                }
                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    if (utteranceId != null) ttsUtterances.remove(utteranceId)?.countDown()
                }
                override fun onError(utteranceId: String?, errorCode: Int) {
                    if (utteranceId != null) ttsUtterances.remove(utteranceId)?.countDown()
                }
            })
        } else {
            Log.w(TAG, "Android TextToSpeech init failed with status=$status")
        }
        ttsReadyLatch.countDown()
    }

    fun applyConfiguredTtsLocale() {
        val t = tts ?: return
        if (!ttsReady) return
        val cfg = LittleHermesRouter.loadConfig(this)
        val loc = when (cfg.language.lowercase(Locale.ROOT)) {
            "hi", "hi-in" -> Locale("hi", "IN")
            "te", "te-in" -> Locale("te", "IN")
            "en-gb" -> Locale.UK
            "ja" -> Locale.JAPAN
            "cmn" -> Locale.SIMPLIFIED_CHINESE
            "es" -> Locale("es", "ES")
            "fr-fr" -> Locale.FRANCE
            "it" -> Locale.ITALY
            "pt-br" -> Locale("pt", "BR")
            else -> Locale.US
        }
        t.language = loc
        if (cfg.ttsVoice.isNotBlank() && cfg.ttsVoice != "default") {
            val matched = t.voices?.firstOrNull { it.name == cfg.ttsVoice }
            if (matched != null) t.voice = matched
        }
    }

    fun getAvailableVoicesCatalog(): JSONObject {
        val langs = JSONObject()
        val entries = listOf(
            Triple("en-us", "English (US)", Locale.US),
            Triple("en-gb", "English (UK)", Locale.UK),
            Triple("hi", "Hindi", Locale("hi", "IN")),
            Triple("te-IN", "Telugu", Locale("te", "IN")),
            Triple("ja", "Japanese", Locale.JAPAN),
            Triple("cmn", "Mandarin Chinese", Locale.SIMPLIFIED_CHINESE),
            Triple("es", "Spanish", Locale("es", "ES")),
            Triple("fr-fr", "French", Locale.FRANCE),
            Triple("it", "Italian", Locale.ITALY),
            Triple("pt-br", "Brazilian Portuguese", Locale("pt", "BR")),
        )
        val systemVoices = if (ttsReady) (tts?.voices ?: emptySet()) else emptySet()
        for ((code, name, loc) in entries) {
            val arr = org.json.JSONArray()
            val matched = systemVoices.filter { it.locale.language == loc.language }.take(8)
            if (matched.isEmpty()) {
                arr.put(JSONObject().put("id", "default").put("name", "Android System Default"))
            } else {
                for (v in matched) {
                    arr.put(JSONObject().put("id", v.name).put("name", v.name))
                }
            }
            val firstId = arr.optJSONObject(0)?.optString("id", "default") ?: "default"
            langs.put(code, JSONObject()
                .put("language_code", code)
                .put("language_name", name)
                .put("default_voice", firstId)
                .put("voices", arr))
        }
        val cfg = LittleHermesRouter.loadConfig(this)
        return JSONObject()
            .put("engine", "android_tts")
            .put("current", JSONObject().put("language", cfg.language).put("voice", cfg.ttsVoice))
            .put("languages", langs)
    }

    fun getStatusJson(): JSONObject {
        val cfg = LittleHermesRouter.loadConfig(this)
        return JSONObject()
            .put("state", robotState)
            .put("detail", robotDetail)
            .put("esp32_connected", esp32Sessions.isNotEmpty())
            .put("esp32_count", esp32Sessions.size)
            .put("mic_source", cfg.micSource)
            .put("host_ip", resolveHotspotOrLanIp("192.168.43.1"))
    }

    // -------------------------------------------------------------------------
    // Public Actions from UI Plugin
    // -------------------------------------------------------------------------

    fun handleUserText(text: String) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        workerExec.execute { processTurn(clean) }
    }

    fun triggerVoice(requestedMicSource: String? = null) {
        val cfg = LittleHermesRouter.loadConfig(this)
        val src = LittleHermesRouter.normalizeMicSource(requestedMicSource ?: cfg.micSource)
        val usePhoneMic = when (src) {
            "phone" -> true
            "esp32" -> false
            else -> esp32Sessions.isEmpty()
        }
        if (usePhoneMic) {
            triggerPhoneMic()
        } else {
            triggerEsp32Mic()
        }
    }

    fun triggerEsp32Mic() {
        if (esp32Sessions.isEmpty()) {
            emitUiEvent(
                JSONObject()
                    .put("type", "error")
                    .put("error", "ESP32 is offline. Switch Mic Source to Auto or Phone Mic to use the phone microphone.")
            )
            emitUiState("IDLE", "ESP32 Offline")
            return
        }
        val method = if (isEsp32Listening) "stop_ptt" else "start_ptt"
        isEsp32Listening = !isEsp32Listening
        val rpc = mapOf(
            "callId" to "ptt_${System.currentTimeMillis()}",
            "method" to method,
            "params" to emptyMap<String, Any>(),
        )
        for (session in esp32Sessions.values) {
            try {
                session.conn.send(PbProtocol.encodeControlFrame(PbProtocol.FrameType.HARNESS_RPC_REQ, rpc, seqId = ++seqOut))
            } catch (_: Exception) {}
        }
        if (isEsp32Listening) {
            emitUiState("LISTENING", "Listening (ESP32 Mic)...")
        } else {
            emitUiState("THINKING", "Processing ESP32 speech...")
        }
    }

    fun triggerPhoneMic() {
        mainHandler.post {
            if (isPhoneListening && activeRecognizer != null) {
                isPhoneListening = false
                try { activeRecognizer?.stopListening() } catch (_: Exception) {}
                emitUiState("THINKING", "Processing speech...")
                return@post
            }

            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                emitUiEvent(JSONObject().put("type", "error").put("error", "Microphone permission (RECORD_AUDIO) is required."))
                emitUiState("IDLE", "Mic Permission Needed")
                return@post
            }

            // Upgrade FGS type cleanly now that RECORD_AUDIO is granted
            try { startForegroundSafe(if (esp32Sessions.isNotEmpty()) "ESP32 Connected • Little Hermes Ready" else "Phone Direct Ready (Mic Active)") } catch (_: Exception) {}

            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                emitUiEvent(JSONObject().put("type", "error").put("error", "Android SpeechRecognizer unavailable on device."))
                emitUiState("IDLE", "SpeechRecognizer Unavailable")
                return@post
            }

            try { tts?.stop() } catch (_: Exception) {}
            isPhoneListening = true
            emitUiState("LISTENING", "Listening (Phone Mic)...")
            try { activeRecognizer?.destroy() } catch (_: Exception) {}
            val sr = SpeechRecognizer.createSpeechRecognizer(this)
            activeRecognizer = sr
            sr.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    emitUiState("LISTENING", "Speak now...")
                }
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {
                    isPhoneListening = false
                    emitUiState("THINKING", "Transcribing...")
                }
                override fun onPartialResults(partialResults: Bundle?) {
                    val partial = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim() ?: ""
                    if (partial.isNotEmpty()) {
                        emitUiState("LISTENING", partial.take(56))
                    }
                }
                override fun onEvent(eventType: Int, params: Bundle?) {}
                override fun onError(error: Int) {
                    isPhoneListening = false
                    val msg = speechErrorDescription(error)
                    if (error != SpeechRecognizer.ERROR_NO_MATCH && error != SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                        emitUiEvent(JSONObject().put("type", "error").put("error", msg))
                    }
                    emitUiState("IDLE", msg)
                }
                override fun onResults(results: Bundle?) {
                    isPhoneListening = false
                    val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val said = matches?.firstOrNull()?.trim() ?: ""
                    if (said.isNotEmpty()) {
                        workerExec.execute { processTurn(said) }
                    } else {
                        emitUiState("IDLE", "No speech recognized")
                    }
                }
            })

            val cfg = LittleHermesRouter.loadConfig(this)
            val langTag = when (cfg.language.lowercase(Locale.ROOT)) {
                "hi", "hi-in" -> "hi-IN"
                "te", "te-in" -> "te-IN"
                "en-gb" -> "en-GB"
                "ja" -> "ja-JP"
                "cmn" -> "zh-CN"
                "es" -> "es-ES"
                "fr-fr" -> "fr-FR"
                "it" -> "it-IT"
                "pt-br" -> "pt-BR"
                else -> "en-US"
            }
            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, langTag)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            }
            sr.startListening(intent)
        }
    }

    private fun speechErrorDescription(code: Int): String = when (code) {
        SpeechRecognizer.ERROR_AUDIO -> "Audio recording error"
        SpeechRecognizer.ERROR_CLIENT -> "Speech cancelled"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission required"
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Speech network error"
        SpeechRecognizer.ERROR_NO_MATCH -> "Didn't catch that. Tap mic and try again."
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Speech recognizer busy"
        SpeechRecognizer.ERROR_SERVER -> "Speech recognition service error"
        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech detected"
        else -> "Speech error ($code)"
    }

    fun previewVoice(text: String) {
        workerExec.execute { speakReply(text.ifBlank { "Hello! LOBO Android voice is ready." }) }
    }

    fun sendPetEmotion(ear: String) {
        emitUiState("HAPPY", "Happy $ear ear pet!")
        workerExec.execute {
            try { Thread.sleep(1800) } catch (_: InterruptedException) {}
            emitUiState("IDLE", "Phone Direct Ready")
        }
    }

    fun register2FaChallenge(challengeId: String, nonce: String) {
        if (challengeId.isNotBlank() && nonce.isNotBlank()) {
            pending2FaChallenges[challengeId] = nonce
        }
    }

    fun send2FaChallenge(challenge: Map<String, Any?>) {
        val cid = challenge["challengeId"]?.toString() ?: ""
        val nonce = challenge["nonce"]?.toString() ?: ""
        if (cid.isBlank() || nonce.isBlank()) {
            Log.w(TAG, "Refusing to send 2FA challenge without challengeId/nonce")
            return
        }
        register2FaChallenge(cid, nonce)
        for (session in esp32Sessions.values) {
            try {
                session.conn.send(
                    PbProtocol.encodeControlFrame(
                        PbProtocol.FrameType.TOUCH_2FA_CHALLENGE,
                        challenge,
                        seqId = ++seqOut,
                    )
                )
            } catch (_: Exception) {}
        }
    }

    fun submit2FaDecision(challengeId: String, decision: String) {
        pending2FaChallenges.remove(challengeId)
        val approved = decision.uppercase(Locale.ROOT).startsWith("APPROVED")
        emitUiEvent(JSONObject()
            .put("type", "touch_2fa_resolved")
            .put("challengeId", challengeId)
            .put("decision", decision)
            .put("approved", approved))
    }

    private fun processTurn(userText: String) {
        emitUiEvent(JSONObject().put("type", "transcript").put("text", userText))
        emitUiState("THINKING", "Little Hermes: ${userText.take(40)}")

        val (ok, reply) = LittleHermesRouter.handleCommand(this, userText)
        if (ok) {
            emitUiEvent(JSONObject().put("type", "reply").put("text", reply))
            emitUiState("SPEAKING", reply.take(56))
            speakReply(reply)
        } else {
            emitUiEvent(JSONObject().put("type", "error").put("error", reply))
            val shortAlert = if ("429" in reply) "API rate limit reached." else "API error occurred."
            emitUiState("SPEAKING", shortAlert)
            speakReply(shortAlert)
        }
        emitUiState("IDLE", "Phone Direct Ready")
    }

    // -------------------------------------------------------------------------
    // UDP 8444 Auto-Discovery Responder
    // -------------------------------------------------------------------------

    private fun startUdpDiscoveryResponder() {
        Thread({
            try {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                multicastLock = wm.createMulticastLock("lobo_udp_discovery").apply { acquire() }
            } catch (_: Exception) {}

            try {
                val sock = DatagramSocket(null).apply {
                    reuseAddress = true
                    broadcast = true
                    bind(InetSocketAddress(DISCOVERY_UDP_PORT))
                }
                udpSocket = sock
                val buf = ByteArray(512)
                Log.i(TAG, "UDP 8444 discovery responder started")
                while (running && !sock.isClosed) {
                    val pkt = DatagramPacket(buf, buf.size)
                    sock.receive(pkt)
                    val msg = String(pkt.data, pkt.offset, pkt.length, Charsets.UTF_8).trim()
                    if ("LOBO_DISCOVER" in msg) {
                        val remoteIp = pkt.address?.hostAddress ?: "192.168.43.1"
                        val localIp = resolveHotspotOrLanIp(remoteIp)
                        val resp = JSONObject()
                            .put("type", "lobo_brain")
                            .put("host", localIp)
                            .put("port", ESP32_WS_PORT)
                            .put("service", "lobo-mobile-little-hermes")
                            .toString()
                            .toByteArray(Charsets.UTF_8)
                        val replyPkt = DatagramPacket(resp, resp.size, pkt.address, pkt.port)
                        sock.send(replyPkt)
                        Log.i(TAG, "UDP 8444 replied -> $remoteIp:${pkt.port} host=$localIp:$ESP32_WS_PORT")
                    }
                }
            } catch (e: Exception) {
                if (running) Log.w(TAG, "UDP discovery stopped: ${e.message}")
            }
        }, "lobo-udp-discovery").start()
    }

    private fun resolveHotspotOrLanIp(remoteIp: String): String {
        try {
            DatagramSocket().use { probe ->
                probe.connect(InetSocketAddress(remoteIp, DISCOVERY_UDP_PORT))
                val addr = probe.localAddress?.hostAddress
                if (!addr.isNullOrBlank() && addr != "0.0.0.0" && addr != "127.0.0.1") {
                    return addr
                }
            }
        } catch (_: Exception) {}

        try {
            val ifaces = NetworkInterface.getNetworkInterfaces()
            for (iface in ifaces) {
                if (!iface.isUp || iface.isLoopback) continue
                for (addr in iface.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        return addr.hostAddress ?: continue
                    }
                }
            }
        } catch (_: Exception) {}
        return "192.168.43.1"
    }

    // -------------------------------------------------------------------------
    // Port 8443 WebSocket Server ('PB' Binary Protocol with ESP32-S3)
    // -------------------------------------------------------------------------

    private fun startWsServer() {
        val srv = Esp32PbWsServer(InetSocketAddress("0.0.0.0", ESP32_WS_PORT))
        srv.isReuseAddr = true
        wsServer = srv
        srv.start()
        Log.i(TAG, "ESP32 'PB' WebSocket server listening on :$ESP32_WS_PORT")
    }

    private inner class Esp32PbWsServer(addr: InetSocketAddress) : WebSocketServer(addr) {
        override fun onStart() {
            Log.i(TAG, "WebSocketServer bound on :$ESP32_WS_PORT")
        }

        override fun onOpen(conn: WebSocket, handshake: ClientHandshake?) {
            val session = Esp32Session(conn)
            esp32Sessions[conn] = session
            val hostHello = mapOf(
                "deviceId" to "lobo-android-little-hermes",
                "firmwareVersion" to "1.0.0",
                "capabilities" to listOf("android_stt", "android_tts", "little_hermes", "touch_2fa"),
            )
            conn.send(PbProtocol.encodeControlFrame(PbProtocol.FrameType.HELLO_HANDSHAKE, hostHello, seqId = ++seqOut))
        }

        override fun onClose(conn: WebSocket, code: Int, reason: String?, remote: Boolean) {
            esp32Sessions.remove(conn)
            updateNotification()
            emitUiState(robotState, robotDetail)
        }

        override fun onError(conn: WebSocket?, ex: Exception?) {
            Log.w(TAG, "WS error: ${ex?.message}")
        }

        override fun onMessage(conn: WebSocket, message: String) {
            try {
                val obj = JSONObject(message)
                when (obj.optString("type")) {
                    "pet" -> sendPetEmotion(obj.optString("ear", "right"))
                    "voice_trigger" -> triggerVoice(obj.optString("mic_source", "").ifBlank { null })
                }
            } catch (_: Exception) {}
        }

        override fun onMessage(conn: WebSocket, blob: ByteBuffer) {
            val raw = ByteArray(blob.remaining())
            blob.get(raw)
            val frame = PbProtocol.decodeFrame(raw) ?: return
            val session = esp32Sessions[conn] ?: return

            when (frame.frameType) {
                PbProtocol.FrameType.HELLO_HANDSHAKE -> {
                    val modeMsg = mapOf(
                        "targetMode" to 1,
                        "companionHost" to resolveHotspotOrLanIp("192.168.43.1"),
                        "companionPort" to ESP32_WS_PORT,
                        "transitionReason" to "LITTLE_HERMES_READY",
                    )
                    conn.send(PbProtocol.encodeControlFrame(PbProtocol.FrameType.MODE_TRANSITION, modeMsg, seqId = ++seqOut))
                    updateNotification()
                    emitUiState("IDLE", "ESP32 Connected (Phone Direct)")
                }

                PbProtocol.FrameType.HEARTBEAT_PING -> {
                    val pong = mapOf("timestampUs" to System.currentTimeMillis() * 1000L, "batteryPercent" to 100)
                    conn.send(PbProtocol.encodeControlFrame(PbProtocol.FrameType.HEARTBEAT_PONG, pong, seqId = frame.seqId))
                }

                PbProtocol.FrameType.TOUCH_2FA_RESPONSE -> {
                    val map = PbProtocol.decodeMsgPackMap(frame.payload)
                    val cid = map["challengeId"]?.toString() ?: ""
                    val dec = map["decision"]?.toString() ?: ""
                    val ts = (map["touchTimestampMs"] as? Number)?.toLong() ?: 0L
                    val sig = map["signatureHex"]?.toString() ?: ""
                    val nonce = pending2FaChallenges[cid]
                    if (cid.isBlank() || nonce.isNullOrBlank()) {
                        Log.w(TAG, "Rejected 2FA response for unknown/missing-nonce challengeId=$cid")
                        return
                    }
                    val cfg = LittleHermesRouter.loadConfig(this@LoboMobileService)
                    val secret = PbProtocol.parseSecretKey(cfg.hmacSecret)
                    if (secret.isNotEmpty() && PbProtocol.verifyTouch2FaHmac(secret, cid, nonce, dec, ts, sig)) {
                        submit2FaDecision(cid, dec)
                    } else {
                        Log.w(TAG, "Rejected 2FA response with invalid HMAC or unconfigured secret for challengeId=$cid")
                    }
                }

                PbProtocol.FrameType.AUDIO_UPLINK_FRAME -> {
                    val uplink = PbProtocol.decodeAudioUplinkPayload(frame.payload) ?: return
                    if (uplink.sampleCount > 0 && uplink.audioData.isNotEmpty()) {
                        session.uplinkChunks.add(uplink.audioData)
                        if (uplink.vadActive) session.hadSpeech = true
                        if (session.uplinkChunks.sumOf { it.size } >= 320000) {
                            flushEsp32Uplink(session)
                        }
                    } else {
                        flushEsp32Uplink(session)
                    }
                }
            }
        }
    }

    private fun flushEsp32Uplink(session: Esp32Session) {
        if (session.uplinkChunks.isEmpty()) return
        val out = ByteArrayOutputStream()
        for (chunk in session.uplinkChunks) out.write(chunk)
        session.uplinkChunks.clear()
        val hadSpeech = session.hadSpeech
        session.hadSpeech = false
        val pcm16 = out.toByteArray()
        if (!hadSpeech && pcm16.size < 3200) return

        emitUiState("LISTENING", "Transcribing ESP32 speech...")
        workerExec.execute {
            val transcript = transcribeEsp32Pcm16(pcm16)
            if (transcript.isNotBlank()) {
                processTurn(transcript)
            } else {
                emitUiState("IDLE", "No speech recognized")
            }
        }
    }

    /**
     * ESP32 16 kHz PCM16 STT:
     *   1. Try Android 13+ SpeechRecognizer EXTRA_AUDIO_SOURCE pipe when on-device recognition works.
     *   2. Automatically fall back to Gemini multimodal WAV transcription so all Android versions work.
     */
    private fun transcribeEsp32Pcm16(pcm16: ByteArray): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val viaAndroid13 = tryAndroid13PipeStt(pcm16)
            if (viaAndroid13.isNotBlank()) return viaAndroid13
        }
        return try {
            val wav = wrapPcm16ToWav(pcm16, 16000)
            LittleHermesRouter.transcribeWavWithGemini(this, wav)
        } catch (e: Exception) {
            Log.w(TAG, "Gemini WAV fallback failed: ${e.message}")
            ""
        }
    }

    private fun tryAndroid13PipeStt(pcm16: ByteArray): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return ""
        val latch = CountDownLatch(1)
        var textResult = ""
        try {
            val pipe = ParcelFileDescriptor.createPipe()
            val readEnd = pipe[0]
            val writeEnd = pipe[1]

            mainHandler.post {
                if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                    try { readEnd.close() } catch (_: Exception) {}
                    latch.countDown()
                    return@post
                }
                val sr = SpeechRecognizer.createSpeechRecognizer(this)
                sr.setRecognitionListener(object : RecognitionListener {
                    override fun onReadyForSpeech(params: Bundle?) {}
                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}
                    override fun onEndOfSpeech() {}
                    override fun onPartialResults(partialResults: Bundle?) {}
                    override fun onEvent(eventType: Int, params: Bundle?) {}
                    override fun onError(error: Int) {
                        sr.destroy()
                        latch.countDown()
                    }
                    override fun onResults(results: Bundle?) {
                        textResult = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: ""
                        sr.destroy()
                        latch.countDown()
                    }
                })
                val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, readEnd)
                    putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                    putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                    putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, 16000)
                }
                sr.startListening(intent)
            }

            ParcelFileDescriptor.AutoCloseOutputStream(writeEnd).use { os ->
                os.write(pcm16)
                os.flush()
            }
            latch.await(6, TimeUnit.SECONDS)
        } catch (e: Exception) {
            Log.w(TAG, "Android 13 EXTRA_AUDIO_SOURCE STT skipped: ${e.message}")
        }
        return textResult.trim()
    }

    // -------------------------------------------------------------------------
    // Android TextToSpeech -> 16 kHz PCM16 ESP32 Downlink OR Phone Speaker
    // -------------------------------------------------------------------------

    private fun speakViaPhoneSpeaker(clean: String) {
        val uid = "spk_${System.currentTimeMillis()}"
        val latch = CountDownLatch(1)
        ttsUtterances[uid] = latch
        val rc = tts?.speak(clean, TextToSpeech.QUEUE_FLUSH, null, uid) ?: TextToSpeech.ERROR
        if (rc == TextToSpeech.SUCCESS) {
            latch.await(45, TimeUnit.SECONDS)
        } else {
            ttsUtterances.remove(uid)
            Log.w(TAG, "Android TTS speak() failed rc=$rc")
        }
    }

    private fun speakReply(text: String) {
        val clean = text.replace(Regex("[`#*]"), " ").trim()
        if (clean.isBlank()) return
        if (!ttsReady) {
            try { ttsReadyLatch.await(3, TimeUnit.SECONDS) } catch (_: InterruptedException) {}
        }
        if (!ttsReady) return
        applyConfiguredTtsLocale()

        if (esp32Sessions.isEmpty()) {
            speakViaPhoneSpeaker(clean)
            return
        }

        val tmpWav = File(cacheDir, "lobo_tts_out.wav")
        if (tmpWav.exists()) tmpWav.delete()
        val uid = "syn_${System.currentTimeMillis()}"
        val latch = CountDownLatch(1)
        ttsUtterances[uid] = latch
        val rc = tts?.synthesizeToFile(clean, Bundle(), tmpWav, uid) ?: TextToSpeech.ERROR
        if (rc != TextToSpeech.SUCCESS) {
            ttsUtterances.remove(uid)
            speakViaPhoneSpeaker(clean)
            return
        }
        latch.await(20, TimeUnit.SECONDS)
        if (!tmpWav.isFile || tmpWav.length() <= 44) {
            speakViaPhoneSpeaker(clean)
            return
        }

        val pcm16k = decodeWavTo16KhzMonoPcm16(tmpWav.readBytes())
        if (pcm16k.isEmpty()) {
            speakViaPhoneSpeaker(clean)
            return
        }

        // Stream 640-byte 20ms 0x11 PB audio downlink frames to ESP32-S3
        var offset = 0
        while (offset < pcm16k.size && running) {
            val end = min(offset + PbProtocol.AUDIO_FRAME_BYTES, pcm16k.size)
            val chunk = ByteArray(PbProtocol.AUDIO_FRAME_BYTES)
            System.arraycopy(pcm16k, offset, chunk, 0, end - offset)
            val mouth = computeMouthOpen(chunk)
            val downlink = PbProtocol.encodeAudioDownlinkPayload(chunk, PbProtocol.EmotionId.SPEAKING, mouth)
            for (session in esp32Sessions.values) {
                val frame = PbProtocol.encodeFrame(PbProtocol.FrameType.AUDIO_DOWNLINK_FRAME, downlink, seqId = ++seqOut)
                try { session.conn.send(frame) } catch (_: Exception) {}
            }
            offset += PbProtocol.AUDIO_FRAME_BYTES
            try { Thread.sleep(18) } catch (_: InterruptedException) { break }
        }
    }

    private fun computeMouthOpen(pcm640: ByteArray): Int {
        val bb = ByteBuffer.wrap(pcm640).order(ByteOrder.LITTLE_ENDIAN)
        var sumSq = 0.0
        val count = pcm640.size / 2
        for (i in 0 until count) {
            val s = bb.short.toDouble()
            sumSq += s * s
        }
        val rms = if (count > 0) sqrt(sumSq / count) else 0.0
        return ((rms / 6500.0).coerceIn(0.0, 1.0) * 255.0).roundToInt().coerceIn(0, 255)
    }

    private fun decodeWavTo16KhzMonoPcm16(wav: ByteArray): ByteArray {
        if (wav.size < 44) return ByteArray(0)
        var pos = 12
        var channels = 1
        var srcRate = 16000
        var bitsPerSample = 16
        var pcmData = ByteArray(0)

        while (pos + 8 <= wav.size) {
            val id = String(wav, pos, 4, Charsets.US_ASCII)
            val size = ByteBuffer.wrap(wav, pos + 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
            pos += 8
            if (size < 0 || pos + size > wav.size) break
            if (id == "fmt " && size >= 16) {
                channels = ByteBuffer.wrap(wav, pos + 2, 2).order(ByteOrder.LITTLE_ENDIAN).short.toInt() and 0xFFFF
                srcRate = ByteBuffer.wrap(wav, pos + 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
                bitsPerSample = ByteBuffer.wrap(wav, pos + 14, 2).order(ByteOrder.LITTLE_ENDIAN).short.toInt() and 0xFFFF
            } else if (id == "data") {
                pcmData = wav.copyOfRange(pos, pos + size)
                break
            }
            pos += size + (size and 1)
        }
        if (pcmData.isEmpty() || bitsPerSample != 16 || channels < 1 || srcRate <= 0) return ByteArray(0)

        val frameCount = pcmData.size / (2 * channels)
        val mono = FloatArray(frameCount)
        val bb = ByteBuffer.wrap(pcmData).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until frameCount) {
            var acc = 0f
            for (c in 0 until channels) acc += bb.short.toFloat()
            mono[i] = acc / channels
        }

        if (srcRate == PbProtocol.AUDIO_SAMPLE_RATE_HZ) {
            val out = ByteBuffer.allocate(frameCount * 2).order(ByteOrder.LITTLE_ENDIAN)
            for (s in mono) out.putShort(s.roundToInt().coerceIn(-32768, 32767).toShort())
            return out.array()
        }

        val targetLen = ((frameCount.toDouble() / srcRate) * PbProtocol.AUDIO_SAMPLE_RATE_HZ).roundToInt().coerceAtLeast(1)
        val out = ByteBuffer.allocate(targetLen * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until targetLen) {
            val srcPos = i.toDouble() * (frameCount - 1) / (targetLen - 1).coerceAtLeast(1)
            val idx0 = srcPos.toInt().coerceIn(0, frameCount - 1)
            val idx1 = min(idx0 + 1, frameCount - 1)
            val frac = (srcPos - idx0).toFloat()
            val sample = mono[idx0] * (1f - frac) + mono[idx1] * frac
            out.putShort(sample.roundToInt().coerceIn(-32768, 32767).toShort())
        }
        return out.array()
    }

    private fun wrapPcm16ToWav(pcm16: ByteArray, sampleRate: Int): ByteArray {
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray(Charsets.US_ASCII))
        header.putInt(36 + pcm16.size)
        header.put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
        header.putInt(16)
        header.putShort(1) // PCM
        header.putShort(1) // Mono
        header.putInt(sampleRate)
        header.putInt(sampleRate * 2)
        header.putShort(2)
        header.putShort(16)
        header.put("data".toByteArray(Charsets.US_ASCII))
        header.putInt(pcm16.size)
        return header.array() + pcm16
    }

    // -------------------------------------------------------------------------
    // Helpers & Notifications
    // -------------------------------------------------------------------------

    private fun emitUiState(state: String, detail: String) {
        robotState = state
        robotDetail = detail
        val micSource = try { LittleHermesRouter.loadConfig(this).micSource } catch (_: Exception) { "auto" }
        emitUiEvent(JSONObject()
            .put("type", "state")
            .put("state", state)
            .put("detail", detail)
            .put("mic_source", micSource)
            .put("esp32_connected", esp32Sessions.isNotEmpty()))

        val emo = when (state) {
            "LISTENING" -> "LISTENING"
            "THINKING", "TOOL_CALL" -> "FOCUSED"
            "WAITING_2FA" -> "ALERT"
            "SPEAKING" -> "SPEAKING"
            "HAPPY" -> "HAPPY"
            else -> "IDLE"
        }
        val rpc = mapOf(
            "callId" to "expr_${System.currentTimeMillis()}",
            "method" to "set_expression",
            "params" to mapOf("emotion" to emo, "state" to state, "detail" to detail.take(64)),
        )
        for (session in esp32Sessions.values) {
            try {
                session.conn.send(PbProtocol.encodeControlFrame(PbProtocol.FrameType.HARNESS_RPC_REQ, rpc, seqId = ++seqOut))
            } catch (_: Exception) {}
        }
    }

    private fun emitUiEvent(obj: JSONObject) {
        uiEventSink?.invoke(obj)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            val ch = NotificationChannel(CHANNEL_ID, "LOBO Little Hermes Service", NotificationManager.IMPORTANCE_LOW)
            nm?.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setContentTitle("LOBO Agentic Companion")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .build()
    }

    private fun updateNotification() {
        val nm = getSystemService(NotificationManager::class.java)
        val txt = if (esp32Sessions.isNotEmpty()) {
            "ESP32 Connected • Little Hermes Ready"
        } else {
            "Listening UDP 8444 / WS 8443"
        }
        nm?.notify(NOTIF_ID, buildNotification(txt))
    }
}
