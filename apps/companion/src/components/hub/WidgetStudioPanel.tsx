import React, { useState } from "react";
import {
  Clock,
  Watch,
  Timer,
  Droplets,
  Sparkles,
  Gauge,
  Activity,
  Play,
  Pause,
  RotateCcw,
  Plus,
  Trash2,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Bell,
} from "lucide-react";
import { usePetBotStore } from "../../store/usePetBotStore.js";
import { webAudioSynth } from "../../services/web-audio-synth.js";
import {
  CLOCK_FACE_PRESETS,
  FOCUS_STYLE_PRESETS,
  FOCUS_THEME_PRESETS,
  QUOTE_ANIM_PRESETS,
  QUOTE_PALETTE_PRESETS,
  AETHER_THEME_PRESETS,
  M_APEX_PALETTES,
  type AnalogPhysicsId,
  type ClockStyleId,
} from "../simulator/widget-studio-renderer.js";

type StudioSubPanel = "clock" | "focus" | "hydration" | "quotes" | "ferro" | "mapex";

function widgetIdToSubPanel(widgetId: string): StudioSubPanel | null {
  if (widgetId === "widget-clock-01" || widgetId === "widget-analog-clock-01") return "clock";
  if (widgetId === "widget-focus-04") return "focus";
  if (widgetId === "widget-hydration-02") return "hydration";
  if (widgetId === "widget-quote-05") return "quotes";
  if (widgetId === "widget-aether-ferro-06") return "ferro";
  if (widgetId === "widget-m-apex-07") return "mapex";
  return null;
}

export const WidgetStudioPanel: React.FC = () => {
  const {
    activeWidgetId,
    setActiveWidget,
    connectionState,
    widgetPrefs,
    pcTelemetry,
    updateWidgetPrefs,
    setClockStyle,
    controlFocusTimer,
    logHydrationCup,
    undoHydration,
    deleteHydrationEntry,
    resetHydration,
    triggerHydrationReminder,
    setHydrationConfig,
    nextQuote,
    prevQuote,
    selectQuote,
    addQuote,
    deleteQuote,
    syncNotesAndHabits,
  } = usePetBotStore();

  const [manualTab, setManualTab] = useState<StudioSubPanel>("clock");
  const [quoteText, setQuoteText] = useState("");
  const [quoteAuthor, setQuoteAuthor] = useState("");
  const [quoteTag, setQuoteTag] = useState("FOCUS * FLOW");
  const [inspectorZone, setInspectorZone] = useState<"cpu" | "gpu" | "ram" | "temp">("gpu");

  const activeStudioTab = widgetIdToSubPanel(activeWidgetId) ?? manualTab;
  const isMaxConnected = connectionState === "AGENTIC_ONLINE";
  const totalHydrationMl = widgetPrefs.hydrationEntries.reduce((s, e) => s + e.ml, 0);
  const hydrationPct = Math.min(999, Math.round((totalHydrationMl / Math.max(1, widgetPrefs.hydrationTargetMl)) * 100));

  const switchStudioTab = (tab: StudioSubPanel) => {
    setManualTab(tab);
    webAudioSynth.play("TICK");
    if (tab === "clock") {
      const isAnalog = ["orbita", "kinetic_drum", "horizon", "chromatic", "squircle"].includes(
        widgetPrefs.clockStyle
      );
      void setActiveWidget(isAnalog ? "widget-analog-clock-01" : "widget-clock-01");
    } else if (tab === "focus") {
      void setActiveWidget("widget-focus-04");
    } else if (tab === "hydration") {
      void setActiveWidget("widget-hydration-02");
    } else if (tab === "quotes") {
      void setActiveWidget("widget-quote-05");
    } else if (tab === "ferro") {
      void setActiveWidget("widget-aether-ferro-06");
    } else if (tab === "mapex") {
      void setActiveWidget("widget-m-apex-07");
    }
  };

  const renderSparklineSvg = (values: number[], strokeColor: string) => {
    const pts = values.length > 1 ? values : [20, 30, 25, 35];
    const d = pts
      .map((v, i) => {
        const x = (i / Math.max(1, pts.length - 1)) * 180;
        const y = 38 - (Math.min(100, Math.max(0, v)) / 100) * 34;
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    return (
      <svg viewBox="0 0 180 40" className="w-full h-10 overflow-visible">
        <path d={d} fill="none" stroke={strokeColor} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  };

  return (
    <section className="p-4 sm:p-5 rounded-2xl bg-white border border-zinc-200 space-y-4">
      {/* Header + Studio Selector */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[11px] font-medium text-zinc-500 uppercase tracking-wider">
            Interactive Max Face & Live Widget Studio
          </div>
          <h2 className="text-sm font-semibold text-zinc-950">
            {isMaxConnected
              ? "Live-synced to connected Max (1-click updates on hardware display)"
              : "Live Simulator Preview (auto-syncs to Max upon connection)"}
          </h2>
        </div>

        <button
          type="button"
          onClick={() => {
            webAudioSynth.play("CHIRP");
            void syncNotesAndHabits();
          }}
          className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-xs font-medium text-zinc-800 transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Sync Time & Widgets</span>
        </button>
      </div>

      {/* Studio Module Switcher Pills */}
      <div className="flex flex-wrap gap-1.5 p-1 bg-zinc-50 border border-zinc-200 rounded-xl">
        {(
          [
            { id: "clock", label: "Clocks (13)", Icon: Clock },
            { id: "focus", label: "Focus Timer", Icon: Timer },
            { id: "hydration", label: "Hydration", Icon: Droplets },
            { id: "quotes", label: "Quotes", Icon: Sparkles },
            { id: "ferro", label: "Aether Ferro", Icon: Activity },
            { id: "mapex", label: "BMW M Apex", Icon: Gauge },
          ] as const
        ).map(({ id, label, Icon }) => {
          const active = activeStudioTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => switchStudioTab(id)}
              className={`flex items-center space-x-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                active
                  ? "bg-zinc-950 text-white shadow-sm"
                  : "text-zinc-600 hover:text-zinc-950 hover:bg-white"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* 1. CLOCK STUDIO (ALL 8 DIGITAL + 5 MINIMALIST ANALOG CONCEPTS) */}
      {activeStudioTab === "clock" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-zinc-100">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void updateWidgetPrefs({ clock24H: !widgetPrefs.clock24H }, { navigatePage: "clock" })}
                className="px-3 py-1.5 rounded-lg border border-zinc-300 bg-white text-xs font-semibold text-zinc-900 hover:border-zinc-950"
              >
                Format: {widgetPrefs.clock24H ? "24H" : "12H"}
              </button>

              <button
                type="button"
                onClick={() =>
                  void updateWidgetPrefs({ digitalTimerMode: !widgetPrefs.digitalTimerMode }, { navigatePage: "clock" })
                }
                className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors ${
                  widgetPrefs.digitalTimerMode
                    ? "bg-sky-600 border-sky-600 text-white"
                    : "bg-white border-zinc-300 text-zinc-800 hover:border-zinc-950"
                }`}
              >
                Apex Mode: {widgetPrefs.digitalTimerMode ? "Countdown Timer" : "Clock"}
              </button>
            </div>

            <div className="flex items-center space-x-1.5">
              <span className="text-[11px] font-medium text-zinc-500">Analog Sweep:</span>
              {(["silk", "spring", "chrono5hz"] as AnalogPhysicsId[]).map((phys) => (
                <button
                  key={phys}
                  type="button"
                  onClick={() => void updateWidgetPrefs({ analogPhysics: phys }, { navigatePage: "clock" })}
                  className={`px-2 py-1 rounded-md text-[11px] font-medium border ${
                    widgetPrefs.analogPhysics === phys
                      ? "bg-zinc-950 text-white border-zinc-950"
                      : "bg-white text-zinc-700 border-zinc-200 hover:border-zinc-400"
                  }`}
                >
                  {phys === "silk" ? "Silk 60fps" : phys === "spring" ? "Spring Mech" : "5Hz"}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <div className="flex items-center space-x-1.5 mb-2 text-xs font-semibold text-zinc-700">
                <Clock className="w-3.5 h-3.5" />
                <span>Digital Clock & Telemetry Concepts (8)</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {CLOCK_FACE_PRESETS.filter((p) => p.category === "digital").map((preset) => {
                  const selected = widgetPrefs.clockStyle === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        webAudioSynth.play("CHIRP");
                        void setClockStyle(preset.id as ClockStyleId, true);
                      }}
                      className={`p-2.5 rounded-xl text-left border transition-all ${
                        selected
                          ? "border-2 border-zinc-950 bg-zinc-50 shadow-sm"
                          : "border-zinc-200 hover:border-zinc-400 bg-white"
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <div className="flex items-center space-x-1">
                          <span className="w-2.5 h-2.5 rounded-full border border-black/15" style={{ backgroundColor: preset.bgHex }} />
                          <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: preset.primaryHex }} />
                          <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: preset.accentHex }} />
                        </div>
                        {selected && (
                          <span className="text-[10px] font-bold text-zinc-950 uppercase">Active</span>
                        )}
                      </div>
                      <div className="text-xs font-semibold text-zinc-950">{preset.name}</div>
                      <div className="text-[10px] text-zinc-500 truncate">{preset.subtitle}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="flex items-center space-x-1.5 mb-2 text-xs font-semibold text-zinc-700">
                <Watch className="w-3.5 h-3.5" />
                <span>Minimalist Analog Watch Concepts (5)</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {CLOCK_FACE_PRESETS.filter((p) => p.category === "analog").map((preset) => {
                  const selected = widgetPrefs.clockStyle === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        webAudioSynth.play("CHIRP");
                        void setClockStyle(preset.id as ClockStyleId, true);
                      }}
                      className={`p-2.5 rounded-xl text-left border transition-all ${
                        selected
                          ? "border-2 border-zinc-950 bg-zinc-50 shadow-sm"
                          : "border-zinc-200 hover:border-zinc-400 bg-white"
                      }`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <div className="flex items-center space-x-1">
                          <span className="w-2.5 h-2.5 rounded-full border border-black/15" style={{ backgroundColor: preset.bgHex }} />
                          <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: preset.accentHex }} />
                        </div>
                        {selected && (
                          <span className="text-[10px] font-bold text-zinc-950 uppercase">Active</span>
                        )}
                      </div>
                      <div className="text-xs font-semibold text-zinc-950">{preset.name}</div>
                      <div className="text-[10px] text-zinc-500 truncate">{preset.subtitle}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 2. FOCUS TIMER STUDIO */}
      {activeStudioTab === "focus" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {FOCUS_STYLE_PRESETS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => void updateWidgetPrefs({ focusStyle: s.id }, { navigatePage: "pomodoro" })}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border ${
                    widgetPrefs.focusStyle === s.id
                      ? "bg-zinc-950 text-white border-zinc-950"
                      : "bg-white text-zinc-700 border-zinc-200 hover:border-zinc-400"
                  }`}
                >
                  {s.name}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              {FOCUS_THEME_PRESETS.map((th) => (
                <button
                  key={th.id}
                  type="button"
                  onClick={() => void updateWidgetPrefs({ focusTheme: th.id }, { navigatePage: "pomodoro" })}
                  className={`px-2 py-1 rounded-md text-[11px] font-medium border flex items-center space-x-1 ${
                    widgetPrefs.focusTheme === th.id
                      ? "border-2 border-zinc-950 bg-zinc-50 font-semibold"
                      : "border-zinc-200 bg-white text-zinc-700"
                  }`}
                >
                  <span className="w-2 h-2 rounded-full border border-black/20" style={{ backgroundColor: th.color }} />
                  <span>{th.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-100">
            <div className="flex flex-wrap items-center gap-1.5">
              {[1, 5, 15, 25, 45].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => void controlFocusTimer("start", m)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-mono font-semibold border ${
                    widgetPrefs.focusMinutes === m
                      ? "bg-zinc-900 text-white border-zinc-900"
                      : "bg-zinc-50 text-zinc-800 border-zinc-200 hover:border-zinc-400"
                  }`}
                >
                  {m}m
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void controlFocusTimer(widgetPrefs.focusRunning ? "pause" : "resume")
                }
                className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-xl bg-zinc-950 hover:bg-zinc-800 text-white text-xs font-semibold"
              >
                {widgetPrefs.focusRunning ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                <span>{widgetPrefs.focusRunning ? "Pause" : "Start Focus"}</span>
              </button>
              <button
                type="button"
                onClick={() => void controlFocusTimer("break")}
                className="px-3 py-1.5 rounded-xl border border-zinc-300 bg-white hover:border-zinc-950 text-xs font-medium text-zinc-800"
              >
                5m Break
              </button>
              <button
                type="button"
                onClick={() => void controlFocusTimer("reset")}
                className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-xl border border-zinc-300 bg-white hover:border-zinc-950 text-xs font-medium text-zinc-700"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. HYDRATION FLUID STUDIO */}
      {activeStudioTab === "hydration" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-lg font-bold text-zinc-950 tabular-nums">
                {totalHydrationMl} ml{" "}
                <span className="text-xs font-medium text-zinc-500">
                  / {widgetPrefs.hydrationTargetMl} ml ({hydrationPct}%)
                </span>
              </div>
              <div className="text-xs text-zinc-500">
                Cup size {widgetPrefs.hydrationCupMl} ml • Reminder{" "}
                {widgetPrefs.hydrationReminderMin === 0 ? "Off" : `every ${widgetPrefs.hydrationReminderMin}m`}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  webAudioSynth.play("CHIRP");
                  logHydrationCup();
                }}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold shadow-sm"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>+{widgetPrefs.hydrationCupMl} ml Drink</span>
              </button>
              <button
                type="button"
                onClick={() => undoHydration()}
                className="px-3 py-2 rounded-xl border border-zinc-300 bg-white text-xs font-medium text-zinc-700 hover:border-zinc-950"
              >
                Undo
              </button>
              <button
                type="button"
                onClick={() => triggerHydrationReminder()}
                className={`inline-flex items-center space-x-1 px-2.5 py-2 rounded-xl border text-xs font-medium ${
                  widgetPrefs.hydrationReminderActive
                    ? "bg-amber-50 border-amber-400 text-amber-800"
                    : "bg-white border-zinc-300 text-zinc-700"
                }`}
              >
                <Bell className="w-3.5 h-3.5" />
                <span>Sip Alert</span>
              </button>
              <button
                type="button"
                onClick={() => resetHydration()}
                className="px-2.5 py-2 rounded-xl border border-zinc-200 text-xs font-medium text-red-600 hover:bg-red-50"
              >
                Reset
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-zinc-100">
            <div>
              <div className="text-[11px] font-medium text-zinc-500 mb-1.5">Daily Goal</div>
              <div className="flex flex-wrap gap-1">
                {[2000, 2500, 3000, 3500, 4000].map((ml) => (
                  <button
                    key={ml}
                    type="button"
                    onClick={() => setHydrationConfig({ targetMl: ml })}
                    className={`px-2 py-1 rounded-md text-xs font-mono border ${
                      widgetPrefs.hydrationTargetMl === ml
                        ? "bg-zinc-950 text-white border-zinc-950"
                        : "bg-white text-zinc-700 border-zinc-200"
                    }`}
                  >
                    {(ml / 1000).toFixed(1)}L
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[11px] font-medium text-zinc-500 mb-1.5">Cup Size</div>
              <div className="flex flex-wrap gap-1">
                {[150, 200, 250, 350, 500].map((cup) => (
                  <button
                    key={cup}
                    type="button"
                    onClick={() => setHydrationConfig({ cupMl: cup })}
                    className={`px-2 py-1 rounded-md text-xs font-mono border ${
                      widgetPrefs.hydrationCupMl === cup
                        ? "bg-zinc-950 text-white border-zinc-950"
                        : "bg-white text-zinc-700 border-zinc-200"
                    }`}
                  >
                    {cup}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[11px] font-medium text-zinc-500 mb-1.5">Reminder</div>
              <div className="flex flex-wrap gap-1">
                {([0, 30, 45, 60] as const).map((rm) => (
                  <button
                    key={rm}
                    type="button"
                    onClick={() => setHydrationConfig({ reminderMin: rm })}
                    className={`px-2 py-1 rounded-md text-xs font-mono border ${
                      widgetPrefs.hydrationReminderMin === rm
                        ? "bg-zinc-950 text-white border-zinc-950"
                        : "bg-white text-zinc-700 border-zinc-200"
                    }`}
                  >
                    {rm === 0 ? "Off" : `${rm}m`}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {widgetPrefs.hydrationEntries.length > 0 && (
            <div className="max-h-28 overflow-y-auto flex flex-wrap gap-1.5 pt-2 border-t border-zinc-100">
              {[...widgetPrefs.hydrationEntries].reverse().slice(0, 12).map((entry) => (
                <div
                  key={entry.id}
                  className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-zinc-50 border border-zinc-200 text-xs font-mono text-zinc-700"
                >
                  <span className="text-sky-600 font-semibold">+{entry.ml}ml</span>
                  <span className="text-[10px] text-zinc-400">
                    {new Date(entry.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                  <button
                    type="button"
                    onClick={() => deleteHydrationEntry(entry.id)}
                    className="text-zinc-400 hover:text-red-600"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 4. AETHER QUOTE STUDIO */}
      {activeStudioTab === "quotes" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {QUOTE_ANIM_PRESETS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => void updateWidgetPrefs({ quoteAnim: a.id }, { navigatePage: "quotes" })}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                    widgetPrefs.quoteAnim === a.id
                      ? "bg-zinc-950 text-white border-zinc-950"
                      : "bg-white text-zinc-700 border-zinc-200"
                  }`}
                >
                  {a.name}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              {QUOTE_PALETTE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => void updateWidgetPrefs({ quotePalette: p.id }, { navigatePage: "quotes" })}
                  className={`w-6 h-6 rounded-full border-2 ${
                    widgetPrefs.quotePalette === p.id ? "border-zinc-950 scale-110" : "border-zinc-300"
                  }`}
                  style={{ backgroundColor: p.primary }}
                  title={p.name}
                />
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => prevQuote()}
                className="p-1.5 rounded-lg border border-zinc-300 bg-white hover:border-zinc-950"
                title="Previous quote"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => nextQuote()}
                className="p-1.5 rounded-lg border border-zinc-300 bg-white hover:border-zinc-950"
                title="Next quote"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
              <select
                value={widgetPrefs.quoteCycleSec}
                onChange={(e) =>
                  void updateWidgetPrefs({
                    quoteCycleSec: (Number(e.target.value) as 0 | 10 | 30 | 60) || 0,
                  })
                }
                className="px-2 py-1 rounded-lg border border-zinc-300 text-xs font-mono bg-white"
              >
                <option value={0}>Cycle: Off</option>
                <option value={10}>Cycle: 10s</option>
                <option value={30}>Cycle: 30s</option>
                <option value={60}>Cycle: 60s</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {widgetPrefs.quotes.map((q, idx) => (
              <div
                key={q.id}
                className={`inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg text-xs border cursor-pointer ${
                  widgetPrefs.quoteIndex === idx
                    ? "bg-zinc-950 text-white border-zinc-950"
                    : "bg-zinc-50 text-zinc-700 border-zinc-200 hover:border-zinc-400"
                }`}
                onClick={() => selectQuote(idx)}
              >
                <span className="max-w-[180px] truncate">{q.text}</span>
                {widgetPrefs.quotes.length > 1 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteQuote(q.id);
                    }}
                    className="opacity-70 hover:opacity-100"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!quoteText.trim()) return;
              addQuote({ text: quoteText, author: quoteAuthor, tag: quoteTag });
              setQuoteText("");
              webAudioSynth.play("CHIRP");
            }}
            className="grid grid-cols-1 sm:grid-cols-12 gap-2"
          >
            <input
              type="text"
              value={quoteText}
              onChange={(e) => setQuoteText(e.target.value)}
              placeholder="Write custom quote for Max..."
              className="sm:col-span-6 px-3 py-1.5 rounded-xl bg-zinc-50 border border-zinc-300 text-xs outline-none focus:border-zinc-950"
            />
            <input
              type="text"
              value={quoteAuthor}
              onChange={(e) => setQuoteAuthor(e.target.value)}
              placeholder="Author"
              className="sm:col-span-2 px-3 py-1.5 rounded-xl bg-zinc-50 border border-zinc-300 text-xs outline-none focus:border-zinc-950"
            />
            <input
              type="text"
              value={quoteTag}
              onChange={(e) => setQuoteTag(e.target.value)}
              placeholder="Tag"
              className="sm:col-span-2 px-3 py-1.5 rounded-xl bg-zinc-50 border border-zinc-300 text-xs outline-none focus:border-zinc-950"
            />
            <button
              type="submit"
              className="sm:col-span-2 px-3 py-1.5 rounded-xl bg-zinc-950 text-white text-xs font-semibold hover:bg-zinc-800"
            >
              Add Quote
            </button>
          </form>
        </div>
      )}

      {/* 5 & 6. AETHER FERRO-KINETIC & BMW M APEX TELEMETRY INSPECTORS */}
      {(activeStudioTab === "ferro" || activeStudioTab === "mapex") && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {activeStudioTab === "ferro" ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {AETHER_THEME_PRESETS.map((th) => (
                  <button
                    key={th.id}
                    type="button"
                    onClick={() =>
                      void updateWidgetPrefs(
                        { telemetryStyle: "aether_ferro", aetherTheme: th.id },
                        { navigatePage: "pc_telemetry" }
                      )
                    }
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold border flex items-center space-x-1.5 ${
                      widgetPrefs.aetherTheme === th.id
                        ? "bg-zinc-950 text-white border-zinc-950"
                        : "bg-white text-zinc-700 border-zinc-200"
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: th.primary }} />
                    <span>{th.name}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {M_APEX_PALETTES.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() =>
                      void updateWidgetPrefs(
                        { telemetryStyle: "m_apex", mApexPalette: p.id },
                        { navigatePage: "pc_telemetry" }
                      )
                    }
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold border flex items-center space-x-1.5 ${
                      widgetPrefs.mApexPalette === p.id
                        ? "bg-zinc-950 text-white border-zinc-950"
                        : "bg-white text-zinc-700 border-zinc-200"
                    }`}
                  >
                    <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: p.sky }} />
                    <span>{p.name}</span>
                  </button>
                ))}
              </div>
            )}
            <span className="text-[11px] font-mono text-zinc-500">
              Active Window: {pcTelemetry.activeApp}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {(
              [
                {
                  id: "cpu",
                  label: "CPU Core",
                  main: `${pcTelemetry.cpuPercent}%`,
                  sub: `${pcTelemetry.cpuGhz.toFixed(2)} GHz • ${pcTelemetry.cpuTempC}°C`,
                  col: "#00A8E8",
                },
                {
                  id: "gpu",
                  label: "GPU Engine",
                  main: `${pcTelemetry.gpuPercent}%`,
                  sub: `${pcTelemetry.gpuClockMhz} MHz • ${pcTelemetry.gpuPowerW}W`,
                  col: "#E7222E",
                },
                {
                  id: "ram",
                  label: "System RAM",
                  main: `${pcTelemetry.ramPercent}%`,
                  sub: `${pcTelemetry.ramUsedGb.toFixed(1)} / ${pcTelemetry.ramTotalGb.toFixed(0)} GB`,
                  col: "#2554FF",
                },
                {
                  id: "temp",
                  label: "Thermal & Fan",
                  main: `${Math.max(pcTelemetry.cpuTempC, pcTelemetry.gpuTempC)}°C`,
                  sub: `VRAM ${pcTelemetry.vramUsedGb.toFixed(1)}G • ${pcTelemetry.fanRpm} RPM`,
                  col: "#F59E0B",
                },
              ] as const
            ).map((card) => (
              <button
                key={card.id}
                type="button"
                onClick={() => setInspectorZone(card.id)}
                className={`p-3 rounded-xl border text-left transition-all ${
                  inspectorZone === card.id
                    ? "border-2 border-zinc-950 bg-zinc-50"
                    : "border-zinc-200 bg-white hover:border-zinc-400"
                }`}
              >
                <div className="text-[10px] font-mono uppercase text-zinc-500">{card.label}</div>
                <div className="text-lg font-bold text-zinc-950 tabular-nums">{card.main}</div>
                <div className="text-[10px] font-mono text-zinc-600 truncate">{card.sub}</div>
              </button>
            ))}
          </div>

          <div className="p-3 rounded-xl bg-zinc-950 text-white">
            <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400 mb-1">
              <span>LIVE TELEMETRY TRACE ({inspectorZone.toUpperCase()})</span>
              <span>
                {inspectorZone === "cpu"
                  ? `${pcTelemetry.cpuPercent}% Load`
                  : inspectorZone === "gpu"
                    ? `${pcTelemetry.gpuPercent}% (${pcTelemetry.vramUsedGb.toFixed(1)}/${pcTelemetry.vramTotalGb.toFixed(0)} GB VRAM)`
                    : inspectorZone === "ram"
                      ? `${pcTelemetry.ramUsedGb.toFixed(1)} GB Active`
                      : `${Math.max(pcTelemetry.cpuTempC, pcTelemetry.gpuTempC)}°C Peak`}
              </span>
            </div>
            {renderSparklineSvg(
              inspectorZone === "cpu"
                ? pcTelemetry.history.cpu
                : inspectorZone === "gpu"
                  ? pcTelemetry.history.gpu
                  : inspectorZone === "ram"
                    ? pcTelemetry.history.ram
                    : pcTelemetry.history.temp,
              inspectorZone === "gpu"
                ? "#FF2A5F"
                : inspectorZone === "ram"
                  ? "#2554FF"
                  : inspectorZone === "temp"
                    ? "#F59E0B"
                    : "#00E5FF"
            )}
          </div>
        </div>
      )}
    </section>
  );
};
