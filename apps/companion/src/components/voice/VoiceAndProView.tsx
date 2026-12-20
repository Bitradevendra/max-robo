import React, { useState, useRef, useEffect } from "react";
import {
  Mic,
  MicOff,
  Check,
  ShieldAlert,
  ShieldCheck,
  MessageSquare,
  Key,
  Send,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
  Square,
  Lock,
  Unlock,
  Terminal,
  Loader2,
} from "lucide-react";
import { usePetBotStore } from "../../store/usePetBotStore.js";
import { useI18n } from "../../i18n.js";
import { webAudioSynth } from "../../services/web-audio-synth.js";
import { mobilePartnerBridge } from "../../mobile-harness/index.js";
import {
  robotConnection,
  getDesktopLoopbackApiBase,
} from "../../services/robot-connection.js";

type CommandFilter = "NONE" | "ALL" | "DESKTOP" | "WIDGETS" | "HABITS" | "PHONE";
type LogFilter = "ALL" | "EXECUTED" | "PENDING";

const COMMAND_SAMPLES: {
  category: "DESKTOP" | "WIDGETS" | "HABITS" | "PHONE";
  label: string;
}[] = [
  { category: "DESKTOP", label: "Check git status and summarize recent changes" },
  { category: "DESKTOP", label: "Take a screenshot and describe what is on screen" },
  { category: "DESKTOP", label: "Create a Python script to organize my Downloads" },
  { category: "HABITS", label: "Add Meditation 10m to habits" },
  { category: "HABITS", label: "Mark Drink Water complete" },
  { category: "HABITS", label: "Save a note: Call Alex at 5 PM" },
  { category: "WIDGETS", label: "Open Habits Tracker" },
  { category: "WIDGETS", label: "Open Quick Notes" },
  { category: "WIDGETS", label: "Start 25m focus timer" },
  { category: "PHONE", label: "Turn on phone flashlight" },
  { category: "PHONE", label: "Set alarm for 7:00 AM" },
];

export const VoiceAndProView: React.FC = () => {
  const { locale, t } = useI18n();
  const {
    subscription,
    setVoicePersona,
    wakeMode,
    setWakeMode,
    voiceHostLocked,
    setVoiceHostLocked,
    interruptRobotPlayback,
    harnessLogs,
    hardwareSettings,
    updateHardwareSettings,
    nvidiaApiKey,
    setNvidiaApiKey,
    resetNvidiaApiKey,
    geminiApiKey,
    setGeminiApiKey,
    lastVoiceStatus,
    executeVoiceCommand,
    desktopHarnessConnected,
    hermesStatus,
    isHermesCancelling,
    fetchHermesHealth,
    fetchHermesStatus,
    cancelHermesTask,
  } = usePetBotStore();

  const isDesktopMode = !mobilePartnerBridge.isNative();
  const isDesktopLoopback = getDesktopLoopbackApiBase() !== null;
  const showHermesBar = desktopHarnessConnected || isDesktopLoopback;

  const [isRecording, setIsRecording] = useState(false);
  const [micFeedback, setMicFeedback] = useState<string | null>(null);
  const [replyText, setReplyText] = useState<string | null>(null);
  const [commandInput, setCommandInput] = useState("");
  const [isSendingCommand, setIsSendingCommand] = useState(false);
  const [executedActionTags, setExecutedActionTags] = useState<string[]>([]);
  const commandInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<{ stop?: () => void; abort?: () => void } | null>(null);

  // Compact Toggles & Filters
  const [commandFilter, setCommandFilter] = useState<CommandFilter>("NONE");
  const [showVoicePicker, setShowVoicePicker] = useState(false);
  const [showMicSettings, setShowMicSettings] = useState(false);
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [nvidiaDraft, setNvidiaDraft] = useState(nvidiaApiKey);
  const [showNvidiaPlain, setShowNvidiaPlain] = useState(false);
  const [geminiDraft, setGeminiDraft] = useState(geminiApiKey);
  const [showActivityDrawer, setShowActivityDrawer] = useState(false);
  const [logFilter, setLogFilter] = useState<LogFilter>("ALL");

  useEffect(() => {
    setNvidiaDraft(nvidiaApiKey);
  }, [nvidiaApiKey]);

  useEffect(() => {
    setGeminiDraft(geminiApiKey);
  }, [geminiApiKey]);

  useEffect(() => {
    if (!showHermesBar) return;
    void fetchHermesHealth();
    const healthTimer = window.setInterval(() => {
      if (!isSendingCommand && !hermesStatus.active) {
        void fetchHermesHealth();
      }
    }, 10000);
    return () => window.clearInterval(healthTimer);
  }, [showHermesBar, fetchHermesHealth, isSendingCommand, hermesStatus.active]);

  useEffect(() => {
    if (!showHermesBar || (!isSendingCommand && !hermesStatus.active)) return;
    const immediateTimer = window.setTimeout(() => {
      void fetchHermesStatus();
    }, 350);
    const pollTimer = window.setInterval(() => {
      void fetchHermesStatus();
    }, 1200);
    return () => {
      window.clearTimeout(immediateTimer);
      window.clearInterval(pollTimer);
    };
  }, [showHermesBar, isSendingCommand, hermesStatus.active, fetchHermesStatus]);

  const handleStopHermesTask = async () => {
    webAudioSynth.play("TICK");
    const ok = await cancelHermesTask();
    setMicFeedback(ok ? "Stop requested for Hermes task." : "Could not stop desktop task.");
  };

  const handleRunCommand = async (text: string, speakOut = false) => {
    if (!text.trim() || isSendingCommand) return;
    setIsSendingCommand(true);
    setCommandInput("");
    setMicFeedback(t("voice.running"));
    webAudioSynth.play("CHIRP");

    try {
      const res = await executeVoiceCommand(text.trim());
      setReplyText(res.spokenText);
      setExecutedActionTags(res.actions);
      setMicFeedback(
        res.actions.length > 0 ? `Done (${res.actions.length} action)` : "Ready"
      );
      webAudioSynth.play("SUCCESS");
      if (speakOut && !robotConnection.isConnected()) {
        await mobilePartnerBridge.speakOutLoud(res.spokenText, locale);
      }
    } finally {
      setIsSendingCommand(false);
    }
  };

  const handleDictateCommand = async () => {
    if (isRecording) {
      setIsRecording(false);
      setMicFeedback(t("voice.stopped"));
      try {
        recognitionRef.current?.stop?.();
        recognitionRef.current = null;
        await mobilePartnerBridge.cancelSpeechRecognition?.();
      } catch {}
      return;
    }

    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (mobilePartnerBridge.isNative() || !SpeechRec) {
      setIsRecording(true);
      setMicFeedback(t("voice.listening"));
      webAudioSynth.play("CHIRP");
      try {
        const res = await mobilePartnerBridge.recognizeSpeech(7000, locale);
        if (res.success && res.transcript) {
          setCommandInput(res.transcript);
          setIsRecording(false);
          await handleRunCommand(res.transcript, true);
          return;
        }
        setMicFeedback(res.error || "Tap text box and use keyboard mic or type a command.");
      } finally {
        setIsRecording(false);
      }
      return;
    }

    try {
      const recognition = new SpeechRec();
      recognitionRef.current = recognition;
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.lang = locale;

      recognition.onstart = () => {
        setIsRecording(true);
        setMicFeedback(t("voice.listening"));
        webAudioSynth.play("CHIRP");
      };

      recognition.onresult = (event: any) => {
        const transcript = event.results[0]?.[0]?.transcript;
        if (transcript) {
          setCommandInput(transcript);
          void handleRunCommand(transcript, true);
        }
      };

      recognition.onerror = () => {
        recognitionRef.current = null;
        setIsRecording(false);
        setMicFeedback("Could not capture speech. Try typing a command.");
      };

      recognition.onend = () => {
        recognitionRef.current = null;
        setIsRecording(false);
      };

      recognition.start();
    } catch {
      recognitionRef.current = null;
      setIsRecording(false);
      commandInputRef.current?.focus();
    }
  };

  const personas = [
    {
      id: "Nova - Cheerful Cyber Pet",
      displayName: "Nova",
      tone: "Friendly",
      note: "Everyday assistant",
    },
    {
      id: "Atlas - Calm Deep-Work Coach",
      displayName: "Atlas",
      tone: "Calm",
      note: "Concise focus replies",
    },
    {
      id: "Pixel - Playful Sidekick",
      displayName: "Pixel",
      tone: "Playful",
      note: "Short upbeat replies",
    },
  ];

  const activePersonaObj =
    personas.find((p) => p.id === subscription.voicePersona) || personas[0]!;

  const filteredSamples =
    commandFilter === "NONE"
      ? []
      : commandFilter === "ALL"
      ? COMMAND_SAMPLES
      : COMMAND_SAMPLES.filter((c) => c.category === commandFilter);

  const filteredLogs = harnessLogs.filter((l) => {
    if (logFilter === "EXECUTED") return l.status === "EXECUTED" || l.status === "APPROVED";
    if (logFilter === "PENDING") return l.status === "PENDING";
    return true;
  });

  const formatDate = (timestamp: number) =>
    new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <div className="flex flex-col space-y-4">
      {/* 1. Compact Command Input & Filter Chips */}
      <section className="p-4 sm:p-5 rounded-2xl bg-white border border-zinc-200 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-lg font-semibold text-zinc-950 tracking-tight">
              {t("voice.title")}
            </h1>
            <p className="text-xs text-zinc-600">
              {isDesktopMode ? t("voice.subtitleDesktop") : t("voice.subtitleMobile")} ·{" "}
              <span className="font-mono">{locale}</span>
            </p>
          </div>

          <div className="flex items-center space-x-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void interruptRobotPlayback(true)}
              title="Stop Lobo speaking immediately and enter listening mode"
              className="flex items-center space-x-1 px-3 py-2 rounded-xl text-xs font-semibold border bg-white hover:bg-zinc-100 border-zinc-300 text-zinc-950 transition-colors shrink-0"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>{t("voice.stop")}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleDictateCommand()}
              aria-pressed={isRecording}
              className={`flex items-center space-x-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border transition-colors shrink-0 ${
                isRecording
                  ? "bg-red-600 border-red-600 text-white"
                  : "bg-zinc-950 border-zinc-950 text-white hover:bg-zinc-800"
              }`}
            >
              {isRecording ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
              <span>{isRecording ? t("voice.stopMic") : t("voice.speak")}</span>
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleRunCommand(commandInput);
          }}
          className="flex items-center gap-2"
        >
          <input
            ref={commandInputRef}
            type="text"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            placeholder={
              isDesktopMode
                ? 'Try "Check git status", "Take a screenshot", "Open Notes"...'
                : 'Try "Mark Water done", "Open Notes", "Start 25m timer"...'
            }
            className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-zinc-50 border border-zinc-300 focus:border-zinc-950 outline-none text-sm text-zinc-950 placeholder-zinc-400"
          />
          <button
            type="submit"
            disabled={isSendingCommand || !commandInput.trim()}
            className="flex items-center space-x-1 px-4 py-2.5 rounded-xl bg-zinc-950 hover:bg-zinc-800 disabled:opacity-40 text-white text-xs font-semibold shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{t("voice.run")}</span>
          </button>
        </form>

        {/* Live Hermes Desktop Agent Bar */}
        {showHermesBar && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-zinc-50 border border-zinc-200">
            <div className="flex items-center space-x-2 min-w-0">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  hermesStatus.active
                    ? "bg-amber-500 animate-pulse"
                    : hermesStatus.bridgeOnline
                      ? "bg-emerald-500"
                      : "bg-zinc-400"
                }`}
              />
              <span className="text-xs font-medium text-zinc-900">
                {hermesStatus.bridgeOnline ? "Hermes Engine: Ready" : "Hermes Engine: Offline"}
              </span>
              {(hermesStatus.active || (isSendingCommand && hermesStatus.currentTool)) && (
                <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-white border border-zinc-300 text-[11px] font-mono text-zinc-800 truncate max-w-[260px]">
                  <Terminal className="w-3 h-3 text-zinc-600 shrink-0" />
                  <span className="truncate">
                    Running: {hermesStatus.currentTool || "hermes_agent"}
                  </span>
                </span>
              )}
              {!hermesStatus.active && isSendingCommand && !hermesStatus.currentTool && (
                <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-white border border-zinc-200 text-[11px] font-mono text-zinc-600">
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  <span>Running...</span>
                </span>
              )}
            </div>

            {(hermesStatus.active || (isSendingCommand && isDesktopMode)) && (
              <button
                type="button"
                disabled={isHermesCancelling}
                onClick={() => void handleStopHermesTask()}
                className="flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-[11px] font-semibold transition-colors shrink-0"
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                <span>{isHermesCancelling ? "Stopping..." : "Stop Task"}</span>
              </button>
            )}
          </div>
        )}

        {/* Quick Examples Filter Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-zinc-500 mr-1">Examples:</span>
          {(
            [
              { id: "NONE", label: "Hidden" },
              { id: "DESKTOP", label: "Desktop (Hermes)" },
              { id: "WIDGETS", label: "Screens" },
              { id: "HABITS", label: "Habits & Notes" },
              { id: "PHONE", label: "Phone" },
              { id: "ALL", label: "All" },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setCommandFilter(f.id)}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors ${
                commandFilter === f.id
                  ? "bg-zinc-950 text-white border-zinc-950"
                  : "bg-zinc-50 text-zinc-600 border-zinc-200 hover:border-zinc-400"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {filteredSamples.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {filteredSamples.map((sample) => (
              <button
                key={sample.label}
                type="button"
                onClick={() => void handleRunCommand(sample.label)}
                className="px-2.5 py-1 rounded-lg bg-white hover:bg-zinc-50 border border-zinc-200 hover:border-zinc-400 text-xs text-zinc-800"
              >
                {sample.label}
              </button>
            ))}
          </div>
        )}

        {(micFeedback || replyText) && (
          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200 space-y-1.5">
            {replyText ? (
              <>
                <div className="flex items-center justify-between text-xs font-semibold text-zinc-950">
                  <span className="flex items-center space-x-1.5">
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>Lobo</span>
                  </span>
                  {micFeedback && <span className="font-normal text-zinc-500">{micFeedback}</span>}
                </div>
                <p className="text-sm text-zinc-900">{replyText}</p>
                {executedActionTags.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {executedActionTags.map((tag, i) => (
                      <span
                        key={i}
                        className="px-2 py-0.5 rounded bg-white border border-zinc-300 text-[11px] font-mono text-zinc-800"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="text-xs text-zinc-600">{micFeedback}</div>
            )}
          </div>
        )}
      </section>

      {/* 2. Compact Toggles for Voice Style, Wake Mode & Mic Settings */}
      <section className="p-4 rounded-2xl bg-white border border-zinc-200 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Voice Style Collapsible Selector */}
          <button
            type="button"
            onClick={() => setShowVoicePicker(!showVoicePicker)}
            className={`flex items-center space-x-2 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              showVoicePicker
                ? "bg-zinc-950 border-zinc-950 text-white"
                : "bg-zinc-50 border-zinc-200 text-zinc-900 hover:border-zinc-400"
            }`}
          >
            <span>Voice: {activePersonaObj.displayName}</span>
            {showVoicePicker ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>

          {/* Wake Mode Toggle */}
          <div className="flex items-center p-0.5 rounded-lg bg-zinc-100 border border-zinc-200 text-xs font-medium">
            <button
              type="button"
              onClick={() => setWakeMode("PUSH_TO_TALK")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                wakeMode === "PUSH_TO_TALK"
                  ? "bg-white text-zinc-950 shadow-sm"
                  : "text-zinc-600"
              }`}
            >
              Push-to-Talk
            </button>
            <button
              type="button"
              onClick={() => setWakeMode("VOICE_ACTIVITY")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                wakeMode === "VOICE_ACTIVITY"
                  ? "bg-white text-zinc-950 shadow-sm"
                  : "text-zinc-600"
              }`}
            >
              Wake Word
            </button>
          </div>

          {/* Host (Phone / PC) vs Lobo ESP32 Mic Source */}
          <button
            type="button"
            onClick={() =>
              void updateHardwareSettings({
                micSource: (hardwareSettings.micSource ?? "HOST") === "ROBOT" ? "HOST" : "ROBOT",
              })
            }
            title="Use Phone / PC mic by default instead of Lobo's ESP32 mic"
            className={`px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              (hardwareSettings.micSource ?? "HOST") !== "ROBOT"
                ? "bg-zinc-950 text-white border-zinc-950"
                : "bg-white hover:bg-zinc-50 text-zinc-800 border-zinc-300"
            }`}
          >
            {(hardwareSettings.micSource ?? "HOST") === "ROBOT"
              ? "Mic: Lobo"
              : isDesktopMode
                ? "Mic: Desktop"
                : "Mic: Phone"}
          </button>

          {/* Lock ESP32 UDP Audio to Phone vs Allow PC/Phone Handoff */}
          <button
            type="button"
            onClick={() => void setVoiceHostLocked(!voiceHostLocked)}
            title={
              isDesktopMode
                ? "When locked, ESP32 keeps UDP voice pinned to this PC until toggled or timed out"
                : "When locked, ESP32 keeps UDP voice pinned to this phone until toggled or timed out"
            }
            className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              voiceHostLocked
                ? "bg-zinc-950 text-white border-zinc-950"
                : "bg-white hover:bg-zinc-50 text-zinc-800 border-zinc-300"
            }`}
          >
            {voiceHostLocked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
            <span>
              {voiceHostLocked ? (isDesktopMode ? "Audio Lock: PC" : "Audio Lock: Phone") : "Audio: Auto"}
            </span>
          </button>

          {/* Mic Options Collapsible Toggle */}
          <button
            type="button"
            onClick={() => setShowMicSettings(!showMicSettings)}
            className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              showMicSettings
                ? "bg-zinc-950 border-zinc-950 text-white"
                : "bg-white border-zinc-300 text-zinc-700 hover:text-zinc-950"
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Mic &amp; Wake</span>
          </button>

          {/* Gemini API Key Collapsible Toggle */}
          <button
            type="button"
            onClick={() => setShowGeminiKey(!showGeminiKey)}
            className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              showGeminiKey
                ? "bg-zinc-950 border-zinc-950 text-white"
                : "bg-white border-zinc-300 text-zinc-700 hover:text-zinc-950"
            }`}
          >
            <Key className="w-3.5 h-3.5" />
            <span>{nvidiaApiKey ? "NVIDIA: Ready" : geminiApiKey ? "Gemini: Ready" : "API Keys"}</span>
          </button>
        </div>

        {lastVoiceStatus && (
          <div className="text-[11px] font-mono text-zinc-600 bg-zinc-50 border border-zinc-200 rounded-lg px-2.5 py-1.5">
            {lastVoiceStatus}
          </div>
        )}

        {showGeminiKey && (
          <div className="pt-2 border-t border-zinc-100 space-y-2.5">
            <div className="text-[11px] text-zinc-700 font-medium">
              Primary: NVIDIA API (Nemotron 3.5 Lightning &amp; Nano Omni Audio)
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                type={showNvidiaPlain ? "text" : "password"}
                value={nvidiaDraft}
                onChange={(e) => setNvidiaDraft(e.target.value)}
                placeholder="Paste nvapi-... NVIDIA API key"
                className="flex-1 px-3 py-1.5 rounded-lg bg-zinc-50 border border-zinc-300 focus:border-zinc-950 text-xs font-mono text-zinc-950 outline-none"
              />
              <button
                type="button"
                onClick={() => setShowNvidiaPlain(!showNvidiaPlain)}
                className="px-2 py-1.5 rounded-lg border border-zinc-300 text-[11px] text-zinc-700 bg-white"
              >
                {showNvidiaPlain ? "Hide" : "Show"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setNvidiaApiKey(nvidiaDraft);
                  webAudioSynth.play("SUCCESS");
                  setMicFeedback(nvidiaDraft.trim() ? "NVIDIA API key saved" : "NVIDIA API key cleared");
                }}
                className="px-3 py-1.5 rounded-lg bg-zinc-950 text-white text-xs font-medium"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  resetNvidiaApiKey();
                  webAudioSynth.play("TICK");
                  setMicFeedback("Restored default NVIDIA API key");
                }}
                className="px-2.5 py-1.5 rounded-lg border border-zinc-300 text-[11px] text-zinc-700 bg-white"
              >
                Default
              </button>
            </div>

            <div className="pt-1 border-t border-zinc-100 space-y-1.5">
              <div className="text-[11px] text-zinc-500">
                Optional Gemini Fallback Key (used only if NVIDIA key is cleared or unavailable)
              </div>
              <div className="flex items-center space-x-2">
                <input
                  type="password"
                  value={geminiDraft}
                  onChange={(e) => setGeminiDraft(e.target.value)}
                  placeholder="Optional AIza... Gemini fallback key"
                  className="flex-1 px-3 py-1.5 rounded-lg bg-zinc-50 border border-zinc-300 focus:border-zinc-950 text-xs font-mono text-zinc-950 outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    setGeminiApiKey(geminiDraft);
                    setShowGeminiKey(false);
                    webAudioSynth.play("SUCCESS");
                    setMicFeedback(geminiDraft.trim() ? "Gemini fallback key saved" : "Gemini key cleared");
                  }}
                  className="px-3 py-1.5 rounded-lg bg-zinc-950 text-white text-xs font-medium"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Expanded ONLY when user clicks Voice toggle */}
        {showVoicePicker && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-zinc-100">
            {personas.map((persona) => {
              const selected = subscription.voicePersona === persona.id;
              return (
                <button
                  key={persona.id}
                  type="button"
                  onClick={() => {
                    setVoicePersona(persona.id);
                    setShowVoicePicker(false);
                  }}
                  className={`p-2.5 rounded-xl border text-left transition-colors ${
                    selected
                      ? "bg-zinc-950 border-zinc-950 text-white"
                      : "bg-zinc-50 border-zinc-200 text-zinc-900 hover:border-zinc-400"
                  }`}
                >
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span>{persona.displayName}</span>
                    {selected && <Check className="w-3 h-3" />}
                  </div>
                  <div
                    className={`text-[11px] mt-0.5 ${
                      selected ? "text-zinc-300" : "text-zinc-500"
                    }`}
                  >
                    {persona.tone} · {persona.note}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Expanded ONLY when user clicks Mic & Wake toggle */}
        {showMicSettings && (
          <div className="pt-2 border-t border-zinc-100 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="px-2.5 py-1.5 rounded-md bg-zinc-950 text-white text-xs font-medium">
                Fixed Wake Word: &quot;Hey Max&quot; (static 6.0s listening window)
              </div>

              <button
                type="button"
                onClick={() => {
                  webAudioSynth.play("TICK");
                  void updateHardwareSettings({
                    wakeWordEnabled: !hardwareSettings.wakeWordEnabled,
                  });
                }}
                className={`px-2.5 py-1 rounded-md text-xs font-medium border ${
                  hardwareSettings.wakeWordEnabled
                    ? "bg-zinc-950 border-zinc-950 text-white"
                    : "bg-white border-zinc-300 text-zinc-600"
                }`}
              >
                Hands-Free: {hardwareSettings.wakeWordEnabled ? "On" : "Off"}
              </button>
            </div>

            <div className="space-y-1">
              <div className="flex justify-between text-xs">
                <span className="text-zinc-600">Mic Sensitivity</span>
                <span className="font-mono font-semibold text-zinc-950">
                  {hardwareSettings.vadSensitivity} RMS
                </span>
              </div>
              <input
                type="range"
                min={200}
                max={1500}
                step={50}
                value={hardwareSettings.vadSensitivity}
                onChange={(e) =>
                  void updateHardwareSettings({ vadSensitivity: Number(e.target.value) })
                }
                className="w-full accent-zinc-950 cursor-pointer"
              />
            </div>
          </div>
        )}
      </section>

      {/* 3. Compact Collapsible Activity Drawer with Status Filter */}
      <section className="p-4 rounded-2xl bg-white border border-zinc-200">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowActivityDrawer(!showActivityDrawer)}
            className="flex items-center space-x-2 text-xs font-semibold text-zinc-950"
          >
            <span>Activity ({harnessLogs.length})</span>
            {showActivityDrawer ? (
              <ChevronUp className="w-3.5 h-3.5 text-zinc-500" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
            )}
          </button>

          {showActivityDrawer && (
            <div className="flex items-center space-x-1">
              {(["ALL", "EXECUTED", "PENDING"] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setLogFilter(st)}
                  className={`px-2 py-0.5 rounded text-[11px] font-medium border ${
                    logFilter === st
                      ? "bg-zinc-950 border-zinc-950 text-white"
                      : "bg-zinc-50 border-zinc-200 text-zinc-600"
                  }`}
                >
                  {st === "ALL" ? "All" : st === "EXECUTED" ? "Done" : "Pending"}
                </button>
              ))}
            </div>
          )}
        </div>

        {showActivityDrawer && (
          <div className="mt-3 space-y-2">
            {filteredLogs.map((log) => {
              const isApproved = log.status === "APPROVED" || log.status === "EXECUTED";
              const isPending = log.status === "PENDING";
              return (
                <div
                  key={log.id}
                  className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-zinc-50 border border-zinc-200"
                >
                  <div className="flex items-center space-x-2.5 min-w-0">
                    {isPending ? (
                      <Key className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                    ) : isApproved ? (
                      <ShieldCheck className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                    ) : (
                      <ShieldAlert className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-zinc-950 truncate">{log.title}</div>
                      {log.details && (
                        <div className="text-[11px] text-zinc-500 truncate">{log.details}</div>
                      )}
                    </div>
                  </div>
                  <span className="text-[11px] font-mono text-zinc-500 shrink-0">
                    {formatDate(log.timestamp)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};

export default VoiceAndProView;
