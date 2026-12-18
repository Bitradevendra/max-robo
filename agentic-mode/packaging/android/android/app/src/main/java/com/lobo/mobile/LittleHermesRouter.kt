package com.lobo.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Native "Little Hermes" Hybrid Router for standalone Android execution (zero laptop required).
 *
 *  Tier 1 (0 API tokens):
 *    - Flashlight On/Off (CameraManager)
 *    - Open Chrome / URL / YouTube / Gmail / GitHub
 *    - Open Photos / Gallery & Files / Document Picker
 *    - Volume Up / Down / Mute / Unmute
 *    - Open any installed app by name (PackageManager)
 *    - Current time / date
 *
 *  Tier 2 (Lean LLM API Mode <= 150 input tokens):
 *    - Gemini 2026 API (active Flash models), Z.ai (glm-4.7-flash), or OpenRouter
 *    - Compact JSON function-calling schema + crisp spoken reply
 *    - Multimodal WAV speech transcription fallback via Gemini API
 */
object LittleHermesRouter {

    private const val PREFS_NAME = "lobo_mobile_cfg"

    data class MobileConfig(
        val provider: String = "gemini",
        val model: String = "gemini-3.8-flash",
        val geminiKey: String = "",
        val zaiKey: String = "",
        val openrouterKey: String = "",
        val baseUrl: String = "",
        val language: String = "en-us",
        val ttsVoice: String = "default",
        val micSource: String = "auto",
        val hmacSecret: String = "b00b027352087d52523fb0d724a6dcee91694b4fc4e42511b8bdd6b8cae4ffd6",
    ) {
        fun activeApiKey(): String = when (provider.lowercase(Locale.ROOT)) {
            "gemini" -> geminiKey
            "zai" -> zaiKey
            "openrouter" -> openrouterKey
            else -> geminiKey.ifBlank { openrouterKey.ifBlank { zaiKey } }
        }

        fun canonicalBaseUrl(): String = baseUrl.ifBlank {
            when (provider.lowercase(Locale.ROOT)) {
                "zai" -> "https://api.z.ai/api/paas/v4/"
                "openrouter" -> "https://openrouter.ai/api/v1"
                else -> "https://generativelanguage.googleapis.com/v1beta/openai/"
            }
        }
    }

    fun loadConfig(context: Context): MobileConfig {
        val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val provider = (p.getString("provider", "gemini") ?: "gemini").lowercase(Locale.ROOT)
        val defaultModel = when (provider) {
            "zai" -> "glm-4.7-flash"
            "openrouter" -> "nvidia/nemotron-3.5-lightning:free"
            else -> "gemini-3.8-flash"
        }
        return MobileConfig(
            provider = provider,
            model = (p.getString("model", defaultModel) ?: defaultModel).ifBlank { defaultModel },
            geminiKey = p.getString("gemini_key", "") ?: "",
            zaiKey = p.getString("zai_key", "") ?: "",
            openrouterKey = p.getString("openrouter_key", "") ?: "",
            baseUrl = p.getString("base_url", "") ?: "",
            language = p.getString("language", "en-us") ?: "en-us",
            ttsVoice = p.getString("tts_voice", "default") ?: "default",
            micSource = normalizeMicSource(p.getString("mic_source", "auto")),
            hmacSecret = p.getString(
                "hmac_secret",
                "b00b027352087d52523fb0d724a6dcee91694b4fc4e42511b8bdd6b8cae4ffd6"
            ) ?: "",
        )
    }

    fun saveConfig(context: Context, updates: JSONObject): MobileConfig {
        val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val e = p.edit()
        val prevProv = (p.getString("provider", "gemini") ?: "gemini").lowercase(Locale.ROOT)
        val prov = updates.optString("provider", prevProv).lowercase(Locale.ROOT).ifBlank { prevProv }
        if (updates.has("provider")) e.putString("provider", prov)
        if (updates.has("model")) {
            val m = updates.optString("model", "").trim()
            if (m.isNotEmpty()) e.putString("model", m)
        }
        if (updates.has("api_key")) {
            val k = updates.optString("api_key", "").trim()
            when (prov) {
                "gemini" -> if (k.isNotEmpty()) e.putString("gemini_key", k)
                "zai" -> if (k.isNotEmpty()) e.putString("zai_key", k)
                "openrouter" -> if (k.isNotEmpty()) e.putString("openrouter_key", k)
            }
        }
        if (updates.has("base_url")) e.putString("base_url", updates.optString("base_url", "").trim())
        if (updates.has("response_language")) e.putString("language", updates.optString("response_language", "en-us"))
        if (updates.has("tts_voice")) e.putString("tts_voice", updates.optString("tts_voice", "default"))
        if (updates.has("mic_source")) e.putString("mic_source", normalizeMicSource(updates.optString("mic_source", "auto")))
        if (updates.has("hmac_secret")) e.putString("hmac_secret", updates.optString("hmac_secret", ""))
        e.apply()
        return loadConfig(context)
    }

    fun normalizeMicSource(raw: String?): String = when (raw?.trim()?.lowercase(Locale.ROOT)) {
        "phone" -> "phone"
        "esp32" -> "esp32"
        else -> "auto"
    }

    // -------------------------------------------------------------------------
    // Tier 1: Zero-Token Phone Fast-Path
    // -------------------------------------------------------------------------

    fun tryFastPath(context: Context, rawText: String): String? {
        val clean = rawText.trim().replace(Regex("[?!.,]+$"), "")
        val low = clean.lowercase(Locale.ROOT)
        if (low.isBlank()) return null

        // Local clock
        if (Regex("^(?:what(?:'s| is)?\\s+(?:the\\s+)?time|current\\s+time|time\\s+is\\s+it)$").matches(low)) {
            return "The current time is ${SimpleDateFormat("h:mm a", Locale.getDefault()).format(Date())}."
        }
        if (Regex("^(?:what(?:'s| is)?\\s+(?:today(?:'s)?\\s+|the\\s+)?date|current\\s+date|what\\s+day\\s+is\\s+it)$").matches(low)) {
            return "Today is ${SimpleDateFormat("EEEE, MMMM d, yyyy", Locale.getDefault()).format(Date())}."
        }

        // Flashlight On / Off
        if (Regex("^(?:turn\\s+on\\s+(?:the\\s+)?|enable\\s+|open\\s+)?(?:flashlight|torch)(?:\\s+on)?$").matches(low) ||
            Regex("^flashlight\\s+on$|^torch\\s+on$").matches(low)
        ) {
            return setFlashlight(context, true)
        }
        if (Regex("^(?:turn\\s+off\\s+(?:the\\s+)?|disable\\s+|close\\s+)?(?:flashlight|torch)\\s+off$|^turn\\s+off\\s+(?:the\\s+)?(?:flashlight|torch)$").matches(low)) {
            return setFlashlight(context, false)
        }

        // Volume controls
        if (Regex("^(?:turn\\s+)?volume\\s+up$|^(?:increase|raise)\\s+(?:the\\s+)?volume$|^louder$").matches(low)) {
            return adjustVolume(context, "up")
        }
        if (Regex("^(?:turn\\s+)?volume\\s+down$|^(?:decrease|lower)\\s+(?:the\\s+)?volume$|^quieter$").matches(low)) {
            return adjustVolume(context, "down")
        }
        if (Regex("^mute(?:\\s+(?:audio|volume|sound))?$").matches(low)) {
            return adjustVolume(context, "mute")
        }
        if (Regex("^unmute(?:\\s+(?:audio|volume|sound))?$").matches(low)) {
            return adjustVolume(context, "unmute")
        }

        // Simple opens (do NOT hijack compound queries like "open youtube and search ESP32")
        val openMatch = Regex("^(?:please\\s+)?(?:open|launch|start)\\s+(.+)$").find(clean)
        if (openMatch != null) {
            val target = openMatch.groupValues[1].trim()
                .replace(Regex("^(?:the|my|app)\\s+", RegexOption.IGNORE_CASE), "")
            val tLow = target.lowercase(Locale.ROOT)
            if (tLow.contains(" and ") || tLow.contains("search ")) {
                return null
            }
            if (tLow in listOf("photos", "gallery", "google photos")) {
                return openPhotos(context)
            }
            if (tLow in listOf("files", "file manager", "my files")) {
                return openFiles(context)
            }
            if (tLow in listOf("chrome", "google chrome", "browser")) {
                return openChrome(context, null)
            }
            val quickUrl = QUICK_SITES[tLow]
            if (quickUrl != null) {
                return openUrl(context, quickUrl)
            }
            if (Regex("^https?://\\S+$", RegexOption.IGNORE_CASE).matches(target) ||
                Regex("^(?:www\\.)?[a-z0-9-]+\\.[a-z0-9.-]+$", RegexOption.IGNORE_CASE).matches(target)
            ) {
                val url = if (tLow.startsWith("http")) target else "https://$target"
                return openUrl(context, url)
            }
            return openAppByName(context, target)
        }
        return null
    }

    private val QUICK_SITES = mapOf(
        "youtube" to "https://www.youtube.com",
        "gmail" to "https://mail.google.com",
        "github" to "https://github.com",
        "google" to "https://www.google.com",
        "reddit" to "https://www.reddit.com",
        "whatsapp" to "https://web.whatsapp.com",
    )

    // -------------------------------------------------------------------------
    // Hardware Actions
    // -------------------------------------------------------------------------

    fun setFlashlight(context: Context, enable: Boolean): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return "Flashlight requires Android 6 or newer."
        }
        return try {
            val cm = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val camId = cm.cameraIdList.firstOrNull { id ->
                cm.getCameraCharacteristics(id).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            } ?: return "No camera flash found on this device."
            cm.setTorchMode(camId, enable)
            if (enable) "Turned on your flashlight." else "Turned off your flashlight."
        } catch (e: Exception) {
            "Could not change flashlight: ${e.message}"
        }
    }

    fun openUrl(context: Context, rawUrl: String): String {
        val url = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) rawUrl else "https://$rawUrl"
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                setPackage("com.android.chrome")
            }
            try {
                context.startActivity(intent)
            } catch (_: Exception) {
                intent.setPackage(null)
                context.startActivity(intent)
            }
            "Opened $url."
        } catch (e: Exception) {
            "Could not open URL: ${e.message}"
        }
    }

    fun openChrome(context: Context, url: String?): String {
        if (!url.isNullOrBlank()) return openUrl(context, url)
        return try {
            val launch = context.packageManager.getLaunchIntentForPackage("com.android.chrome")
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(launch)
                "Opened Chrome."
            } else {
                openUrl(context, "https://www.google.com")
            }
        } catch (e: Exception) {
            "Could not open Chrome: ${e.message}"
        }
    }

    fun openPhotos(context: Context): String {
        return try {
            val launchPhotos = context.packageManager.getLaunchIntentForPackage("com.google.android.apps.photos")
            if (launchPhotos != null) {
                launchPhotos.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(launchPhotos)
                return "Opened Photos."
            }
            val intent = Intent(Intent.ACTION_VIEW, MediaStore.Images.Media.EXTERNAL_CONTENT_URI).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            "Opened Photos."
        } catch (e: Exception) {
            "Could not open Photos: ${e.message}"
        }
    }

    fun openFiles(context: Context): String {
        val pkgs = listOf(
            "com.google.android.apps.nbu.files",
            "com.google.android.documentsui",
            "com.android.documentsui",
            "com.sec.android.app.myfiles",
        )
        for (pkg in pkgs) {
            try {
                val i = context.packageManager.getLaunchIntentForPackage(pkg)
                if (i != null) {
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    context.startActivity(i)
                    return "Opened Files."
                }
            } catch (_: Exception) {}
        }
        return try {
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                type = "*/*"
                addCategory(Intent.CATEGORY_OPENABLE)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(Intent.createChooser(intent, "Open Files").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            "Opened Files."
        } catch (e: Exception) {
            "Could not open Files: ${e.message}"
        }
    }

    fun adjustVolume(context: Context, dir: String): String {
        return try {
            val am = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
            when (dir.lowercase(Locale.ROOT)) {
                "up" -> {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
                    "Volume turned up."
                }
                "down" -> {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
                    "Volume turned down."
                }
                "mute" -> {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_MUTE, AudioManager.FLAG_SHOW_UI)
                    "Muted audio."
                }
                "unmute" -> {
                    am.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_UNMUTE, AudioManager.FLAG_SHOW_UI)
                    "Unmuted audio."
                }
                else -> "Unknown volume direction."
            }
        } catch (e: Exception) {
            "Volume error: ${e.message}"
        }
    }

    fun openAppByName(context: Context, query: String): String {
        val q = query.trim().lowercase(Locale.ROOT)
        if (q.isBlank()) return "Specify an app name to open."
        val pm = context.packageManager
        val mainIntent = Intent(Intent.ACTION_MAIN, null).apply { addCategory(Intent.CATEGORY_LAUNCHER) }
        val apps = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(mainIntent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(mainIntent, 0)
        }
        val matched = apps.firstOrNull {
            val label = it.loadLabel(pm).toString().lowercase(Locale.ROOT)
            label == q || label.contains(q)
        } ?: return "Could not find an installed app named $query."

        return try {
            val launch = pm.getLaunchIntentForPackage(matched.activityInfo.packageName)
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(launch)
                "Opened ${matched.loadLabel(pm)}."
            } else {
                "Cannot launch ${matched.loadLabel(pm)}."
            }
        } catch (e: Exception) {
            "Failed to open ${matched.loadLabel(pm)}: ${e.message}"
        }
    }

    // -------------------------------------------------------------------------
    // Tier 2: Lean LLM API Function Calling + Chat (<= 150 input tokens)
    // -------------------------------------------------------------------------

    private const val LEAN_PHONE_SYSTEM_PROMPT =
        "You are LOBO Little Hermes on Android. Output STRICT JSON only: " +
            "{\"tool\":\"flashlight|open_app|open_url|open_photos|open_files|volume|chat_reply\",\"arg\":\"...\",\"reply\":\"short spoken sentence\"}. " +
            "Use flashlight (on/off), open_url (https URL), open_app (app name), open_photos, open_files, volume (up/down/mute/unmute), or chat_reply."

    fun handleCommand(context: Context, userText: String): Pair<Boolean, String> {
        val fast = tryFastPath(context, userText)
        if (fast != null) {
            return true to fast
        }

        val cfg = loadConfig(context)
        val key = cfg.activeApiKey()
        if (key.isBlank()) {
            return false to "No API key configured for ${cfg.provider}. Add your key in Settings."
        }

        return try {
            val raw = if (cfg.provider == "gemini") {
                callGeminiGenerateContent(cfg.model, key, userText)
            } else {
                callOpenAiChat(cfg, key, userText)
            }
            val parsed = extractJson(raw)
            val tool = parsed.optString("tool", "chat_reply").lowercase(Locale.ROOT)
            val arg = parsed.optString("arg", "").trim()
            val spoken = parsed.optString("reply", "").trim()

            val actionOutcome = when (tool) {
                "flashlight" -> setFlashlight(context, arg.lowercase(Locale.ROOT) != "off")
                "open_url" -> openUrl(context, arg.ifBlank { "https://www.google.com" })
                "open_app" -> openAppByName(context, arg)
                "open_photos" -> openPhotos(context)
                "open_files" -> openFiles(context)
                "volume" -> adjustVolume(context, arg.ifBlank { "up" })
                else -> spoken.ifBlank { stripJsonNoise(raw) }
            }
            val finalReply = if (tool == "chat_reply") actionOutcome else (spoken.ifBlank { actionOutcome })
            true to finalReply
        } catch (e: ApiHttpError) {
            false to e.cleanMessage
        } catch (e: Exception) {
            false to "API error occurred: ${(e.message ?: "unknown").take(120)}"
        }
    }

    private class ApiHttpError(val cleanMessage: String, val spokenAlert: String) : RuntimeException(cleanMessage)

    private fun callGeminiGenerateContent(model: String, apiKey: String, prompt: String): String {
        val cleanModel = model.removePrefix("models/")
        val url = URL("https://generativelanguage.googleapis.com/v1beta/models/$cleanModel:generateContent?key=$apiKey")
        val body = JSONObject().apply {
            put("systemInstruction", JSONObject().put("parts", JSONArray().put(JSONObject().put("text", LEAN_PHONE_SYSTEM_PROMPT))))
            put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", JSONArray().put(JSONObject().put("text", prompt)))))
            put("generationConfig", JSONObject().apply {
                put("maxOutputTokens", 180)
                put("temperature", 0.4)
                put("responseMimeType", "application/json")
            })
        }
        val respJson = postJson(url, body, emptyMap())
        return respJson.optJSONArray("candidates")
            ?.optJSONObject(0)
            ?.optJSONObject("content")
            ?.optJSONArray("parts")
            ?.optJSONObject(0)
            ?.optString("text", "") ?: ""
    }

    private fun callOpenAiChat(cfg: MobileConfig, apiKey: String, prompt: String): String {
        val base = cfg.canonicalBaseUrl().trimEnd('/')
        val url = URL("$base/chat/completions")
        val messages = JSONArray().apply {
            put(JSONObject().put("role", "system").put("content", LEAN_PHONE_SYSTEM_PROMPT))
            put(JSONObject().put("role", "user").put("content", prompt))
        }
        val body = JSONObject().apply {
            put("model", cfg.model)
            put("messages", messages)
            put("max_tokens", 180)
            if (cfg.provider == "zai") {
                put("temperature", 0.7)
                put("thinking", JSONObject().put("type", "disabled"))
            } else if (cfg.provider == "openrouter") {
                put("reasoning", JSONObject().put("effort", "none"))
            }
        }
        val resp = postJson(url, body, mapOf("Authorization" to "Bearer $apiKey"))
        return resp.optJSONArray("choices")
            ?.optJSONObject(0)
            ?.optJSONObject("message")
            ?.optString("content", "") ?: ""
    }

    /**
     * Fallback ESP32 STT: send 16 kHz mono WAV clip directly to Gemini multimodal audio input.
     */
    fun transcribeWavWithGemini(context: Context, wavBytes: ByteArray): String {
        val cfg = loadConfig(context)
        val gemKey = cfg.geminiKey.ifBlank { return "" }
        val gemModel = if (cfg.provider == "gemini" && cfg.model.isNotBlank()) cfg.model else "gemini-3.8-flash"
        val url = URL("https://generativelanguage.googleapis.com/v1beta/models/$gemModel:generateContent?key=$gemKey")
        val b64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP)
        val parts = JSONArray().apply {
            put(JSONObject().put("text", "Transcribe this spoken audio accurately. Output ONLY the spoken words."))
            put(JSONObject().put("inlineData", JSONObject().put("mimeType", "audio/wav").put("data", b64)))
        }
        val body = JSONObject().apply {
            put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", parts)))
            put("generationConfig", JSONObject().put("maxOutputTokens", 120))
        }
        val resp = postJson(url, body, emptyMap())
        return resp.optJSONArray("candidates")
            ?.optJSONObject(0)
            ?.optJSONObject("content")
            ?.optJSONArray("parts")
            ?.optJSONObject(0)
            ?.optString("text", "")
            ?.trim() ?: ""
    }

    private fun postJson(url: URL, body: JSONObject, headers: Map<String, String>): JSONObject {
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 12000
            readTimeout = 20000
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            for ((k, v) in headers) setRequestProperty(k, v)
        }
        OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(body.toString()) }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.let { s -> BufferedReader(InputStreamReader(s, Charsets.UTF_8)).use { it.readText() } } ?: ""
        if (code == 429) throw ApiHttpError("API rate limit reached (HTTP 429). Wait a moment before retrying.", "API rate limit reached.")
        if (code == 401 || code == 403) throw ApiHttpError("API authentication failed (HTTP $code). Check Settings.", "API authentication failed.")
        if (code !in 200..299) throw ApiHttpError("API returned HTTP $code.", "API error occurred.")
        return JSONObject(text)
    }

    private fun extractJson(raw: String): JSONObject {
        val cleaned = raw.replace(Regex("<think>[\\s\\S]*?</think>", RegexOption.IGNORE_CASE), "")
            .replace(Regex("```(?:json)?|```"), "").trim()
        val s = cleaned.indexOf('{')
        val e = cleaned.lastIndexOf('}')
        if (s != -1 && e > s) {
            try { return JSONObject(cleaned.substring(s, e + 1)) } catch (_: Exception) {}
        }
        return JSONObject().put("tool", "chat_reply").put("reply", stripJsonNoise(cleaned))
    }

    private fun stripJsonNoise(raw: String): String {
        return raw.replace(Regex("[`#*]"), "").trim().ifBlank { "Done." }
    }
}
