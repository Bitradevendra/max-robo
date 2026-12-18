package com.lobo.mobile

import android.Manifest
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject
import java.util.Locale

@CapacitorPlugin(
    name = "LoboMobile",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "audio"),
        Permission(strings = [Manifest.permission.CAMERA], alias = "camera"),
        Permission(strings = ["android.permission.POST_NOTIFICATIONS"], alias = "notifications"),
    ]
)
class LoboMobilePlugin : Plugin() {

    override fun load() {
        super.load()
        LoboMobileService.startService(context)
        LoboMobileService.uiEventSink = { json ->
            val obj = JSObject.fromJSONObject(json)
            notifyListeners("loboEvent", obj)
        }
    }

    @PluginMethod
    fun ensurePermissions(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "permissionsDone")
        } else {
            promptOverlayPermissionOnce()
            call.resolve(
                JSObject()
                    .put("granted", true)
                    .put("audioGranted", getPermissionState("audio") == PermissionState.GRANTED)
            )
        }
    }

    @PermissionCallback
    private fun permissionsDone(call: PluginCall) {
        promptOverlayPermissionOnce()
        call.resolve(
            JSObject()
                .put("granted", true)
                .put("audioGranted", getPermissionState("audio") == PermissionState.GRANTED)
        )
    }

    @PluginMethod
    fun requestOverlayPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }
        call.resolve()
    }

    private fun promptOverlayPermissionOnce() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        if (Settings.canDrawOverlays(context)) return
        val prefs = context.getSharedPreferences("lobo_mobile_cfg", Context.MODE_PRIVATE)
        if (prefs.getBoolean("overlay_prompted", false)) return
        prefs.edit().putBoolean("overlay_prompted", true).apply()
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (_: Exception) {}
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        LoboMobileService.startService(context)
        val status = LoboMobileService.instance?.getStatusJson() ?: JSONObject()
            .put("state", "IDLE")
            .put("detail", "Service Starting...")
            .put("esp32_connected", false)
        call.resolve(JSObject.fromJSONObject(status))
    }

    @PluginMethod
    fun getConfig(call: PluginCall) {
        val cfg = LittleHermesRouter.loadConfig(context)
        val apiKeys = JSObject()
            .put("gemini", cfg.geminiKey)
            .put("zai", cfg.zaiKey)
            .put("openrouter", cfg.openrouterKey)
        call.resolve(
            JSObject()
                .put("provider", cfg.provider)
                .put("model", cfg.model)
                .put("api_key", cfg.activeApiKey())
                .put("base_url", cfg.canonicalBaseUrl())
                .put("response_language", cfg.language)
                .put("tts_voice", cfg.ttsVoice)
                .put("mic_source", cfg.micSource)
                .put("api_keys", apiKeys)
        )
    }

    @PluginMethod
    fun saveConfig(call: PluginCall) {
        val cfg = LittleHermesRouter.saveConfig(context, call.data)
        LoboMobileService.instance?.applyConfiguredTtsLocale()
        call.resolve(
            JSObject()
                .put("status", "ok")
                .put("provider", cfg.provider)
                .put("model", cfg.model)
                .put("base_url", cfg.canonicalBaseUrl())
                .put("response_language", cfg.language)
                .put("tts_voice", cfg.ttsVoice)
                .put("mic_source", cfg.micSource)
        )
    }

    @PluginMethod
    fun getVoices(call: PluginCall) {
        val svc = LoboMobileService.instance
        if (svc != null) {
            call.resolve(JSObject.fromJSONObject(svc.getAvailableVoicesCatalog()))
        } else {
            call.resolve(JSObject().put("engine", "android_tts").put("languages", JSObject()))
        }
    }

    @PluginMethod
    fun testVoice(call: PluginCall) {
        val text = call.getString("text") ?: "Hello! I am LOBO."
        LoboMobileService.startService(context)
        LoboMobileService.instance?.previewVoice(text)
        call.resolve(JSObject().put("status", "ok"))
    }

    @PluginMethod
    fun sendCommand(call: PluginCall) {
        val text = (call.getString("text") ?: "").trim()
        LoboMobileService.startService(context)
        LoboMobileService.instance?.handleUserText(text)
        call.resolve(JSObject().put("status", "ok"))
    }

    @PluginMethod
    fun triggerVoice(call: PluginCall) {
        LoboMobileService.startService(context)
        val cfg = LittleHermesRouter.loadConfig(context)
        val micSource = LittleHermesRouter.normalizeMicSource(call.getString("micSource") ?: cfg.micSource)
        val esp32Connected = LoboMobileService.instance?.isEsp32Connected() == true
        val wantsPhoneMic = when (micSource) {
            "phone" -> true
            "esp32" -> false
            else -> !esp32Connected
        }
        if (wantsPhoneMic && getPermissionState("audio") != PermissionState.GRANTED) {
            requestPermissionForAlias("audio", call, "voiceAudioPermissionCallback")
            return
        }
        dispatchVoiceTrigger(call, micSource)
    }

    @PermissionCallback
    private fun voiceAudioPermissionCallback(call: PluginCall) {
        val cfg = LittleHermesRouter.loadConfig(context)
        val micSource = LittleHermesRouter.normalizeMicSource(call.getString("micSource") ?: cfg.micSource)
        if (getPermissionState("audio") == PermissionState.GRANTED) {
            dispatchVoiceTrigger(call, micSource)
        } else {
            val errObj = JSONObject()
                .put("type", "error")
                .put("error", "Microphone permission (RECORD_AUDIO) denied. Grant mic permission to use Phone Mic.")
            notifyListeners("loboEvent", JSObject.fromJSONObject(errObj))
            call.reject("RECORD_AUDIO permission denied")
        }
    }

    private fun dispatchVoiceTrigger(call: PluginCall, micSource: String, retriesLeft: Int = 6) {
        val svc = LoboMobileService.instance
        if (svc != null) {
            svc.triggerVoice(micSource)
            call.resolve(JSObject().put("status", "ok").put("micSource", micSource))
            return
        }
        if (retriesLeft <= 0) {
            call.reject("LOBO Mobile service still starting; please try again.")
            return
        }
        Handler(Looper.getMainLooper()).postDelayed({
            dispatchVoiceTrigger(call, micSource, retriesLeft - 1)
        }, 80L)
    }

    @PluginMethod
    fun sendPet(call: PluginCall) {
        val ear = call.getString("ear") ?: "right"
        LoboMobileService.startService(context)
        LoboMobileService.instance?.sendPetEmotion(ear)
        call.resolve(JSObject().put("status", "ok"))
    }

    @PluginMethod
    fun send2FaResponse(call: PluginCall) {
        val cid = call.getString("challengeId") ?: ""
        val decision = call.getString("decision") ?: "DENIED_LEFT_TOUCH"
        LoboMobileService.instance?.submit2FaDecision(cid, decision)
        call.resolve(JSObject().put("status", "ok"))
    }
}
