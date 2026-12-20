/**
 * Unified 60 FPS Canvas 2D Studio Renderer & Shared Style Registry
 *
 * Ports all 8 HTML Robot Widget Studios into LOBO's 160x128 / 320x256
 * TFT display pipeline with exact palettes, typography, fluid springs,
 * ferrofluid containment field, BMW M wings, and all 13 Digital & Analog clocks.
 */

export type ClockStyleId =
  | "phosphor"
  | "mercury"
  | "kinetik"
  | "quantum"
  | "chroma"
  | "apex"
  | "pulse"
  | "cyber"
  | "orbita"
  | "kinetic_drum"
  | "horizon"
  | "chromatic"
  | "squircle";

export type AnalogPhysicsId = "silk" | "spring" | "chrono5hz";

export type FocusStyleId = "chrono" | "orbital" | "aero" | "apex" | "pulse" | "cyber";
export type FocusThemeId = "stealth" | "racing" | "cobalt" | "swiss";
export type FocusMotionId = "smooth" | "quartz";

export type QuoteAnimId = "aether" | "orbital" | "zen" | "ember";
export type QuotePaletteId = "amber" | "cyan" | "lunar" | "sage";
export type QuoteFontId = "editorial" | "clean" | "mono";

export type TelemetryStyleId = "m_apex" | "aether_ferro" | "classic";
export type AetherThemeId = "cryo" | "mthermal" | "flir" | "arctic";
export type MApexPaletteId = "m_carbon" | "alpine_white" | "gt3_night" | "csl_titanium";

export interface QuoteEntry {
  id: string;
  text: string;
  author: string;
  tag: string;
}

export interface HydrationEntry {
  id: string;
  ml: number;
  timestamp: number;
}

export interface WidgetStudioPrefs {
  clockStyle: ClockStyleId;
  clock24H: boolean;
  digitalTimerMode: boolean;
  analogPhysics: AnalogPhysicsId;
  focusStyle: FocusStyleId;
  focusTheme: FocusThemeId;
  focusMotion: FocusMotionId;
  focusMinutes: number;
  focusRunning: boolean;
  focusIsBreak: boolean;
  focusRemainingSec: number;
  focusTotalSec: number;
  focusCycleIndex: number;
  focusUpdatedAtMs: number;
  quoteAnim: QuoteAnimId;
  quotePalette: QuotePaletteId;
  quoteFont: QuoteFontId;
  quoteCycleSec: 0 | 10 | 30 | 60;
  quoteIndex: number;
  quotes: QuoteEntry[];
  quoteSwitchedAtMs: number;
  hydrationTargetMl: number;
  hydrationCupMl: number;
  hydrationReminderMin: 0 | 30 | 45 | 60;
  hydrationDateKey: string;
  hydrationEntries: HydrationEntry[];
  hydrationLastDrinkMs: number;
  hydrationReminderActive: boolean;
  telemetryStyle: TelemetryStyleId;
  aetherTheme: AetherThemeId;
  mApexPalette: MApexPaletteId;
}

export interface PcTelemetryLive {
  cpuPercent: number;
  ramPercent: number;
  gpuPercent: number;
  cpuTempC: number;
  gpuTempC: number;
  cpuGhz: number;
  ramUsedGb: number;
  ramTotalGb: number;
  vramUsedGb: number;
  vramTotalGb: number;
  gpuClockMhz: number;
  gpuPowerW: number;
  fanRpm: number;
  batteryPct: number;
  activeApp: string;
  mediaTrack: string;
  mediaPlaying: boolean;
  weatherTempC?: number | undefined;
  weatherCondition?: string | undefined;
  weatherCity?: string | undefined;
  history: {
    cpu: number[];
    ram: number[];
    gpu: number[];
    temp: number[];
  };
}

export interface ClockFacePreset {
  id: ClockStyleId;
  name: string;
  category: "digital" | "analog";
  subtitle: string;
  primaryHex: string;
  accentHex: string;
  bgHex: string;
}

export const CLOCK_FACE_PRESETS: ClockFacePreset[] = [
  { id: "phosphor", name: "Phosphor Grid", category: "digital", subtitle: "VFD Fluorescent 7-Seg + Wave", primaryHex: "#40F9D2", accentHex: "#FF6B4A", bgHex: "#040608" },
  { id: "mercury", name: "Mercury Flow", category: "digital", subtitle: "Liquid Bezier Morph + Ribbon", primaryHex: "#F5F7FA", accentHex: "#7B6FFF", bgHex: "#000000" },
  { id: "kinetik", name: "Kinetik Grid", category: "digital", subtitle: "Swiss 68/32 Split + 60-Cell", primaryHex: "#F4F1EA", accentHex: "#FF4D00", bgHex: "#08080A" },
  { id: "quantum", name: "Quantum Grain", category: "digital", subtitle: "Champagne Gold 5x7 Matrix", primaryHex: "#F2C97D", accentHex: "#FFFDF7", bgHex: "#05070B" },
  { id: "chroma", name: "Chroma Depth", category: "digital", subtitle: "Prism Cyan/Rose Beam", primaryHex: "#FFFFFF", accentHex: "#00E5FF", bgHex: "#0A1324" },
  { id: "apex", name: "Apex Telemetry", category: "digital", subtitle: "M-Perimeter + 24-Seg RPM", primaryHex: "#FFFFFF", accentHex: "#00B4FF", bgHex: "#05070B" },
  { id: "pulse", name: "Pulse Roller", category: "digital", subtitle: "Split-Flap Telemetry Cards", primaryHex: "#FFFFFF", accentHex: "#0088FF", bgHex: "#000000" },
  { id: "cyber", name: "Cyber Minimal", category: "digital", subtitle: "Optical Encoder Ruler", primaryHex: "#FFFFFF", accentHex: "#FF1E32", bgHex: "#000000" },
  { id: "orbita", name: "Orbita", category: "analog", subtitle: "Planetary Eclipse Horology", primaryHex: "#F3EFE6", accentHex: "#FF6B2B", bgHex: "#07080B" },
  { id: "kinetic_drum", name: "Kinetic Drum", category: "analog", subtitle: "Rotating Vernier Aperture", primaryHex: "#FFFFFF", accentHex: "#FF3B30", bgHex: "#101215" },
  { id: "horizon", name: "Horizon", category: "analog", subtitle: "Proximity Blades + Sine", primaryHex: "#EBF8F4", accentHex: "#5BF2A8", bgHex: "#051216" },
  { id: "chromatic", name: "Chromatic Sector", category: "analog", subtitle: "Klein Cobalt + Coral Fill", primaryHex: "#EDE3D2", accentHex: "#1D5BFF", bgHex: "#050507" },
  { id: "squircle", name: "Magnetic Squircle", category: "analog", subtitle: "Stadium Ripple + Gold Hands", primaryHex: "#E6C27A", accentHex: "#F7F7F7", bgHex: "#0B0B0D" },
];

export const FOCUS_STYLE_PRESETS: { id: FocusStyleId; name: string }[] = [
  { id: "chrono", name: "Chrono Dial" },
  { id: "orbital", name: "Orbital Gauge" },
  { id: "aero", name: "Aero Cockpit" },
  { id: "apex", name: "Apex Digital" },
  { id: "pulse", name: "Pulse Roller" },
  { id: "cyber", name: "Cyber Ruler" },
];

export const FOCUS_THEME_PRESETS: { id: FocusThemeId; name: string; color: string }[] = [
  { id: "stealth", name: "Stealth Aero", color: "#FF2A3C" },
  { id: "racing", name: "Racing Chrono", color: "#FFFFFF" },
  { id: "cobalt", name: "Cobalt Night", color: "#0084FF" },
  { id: "swiss", name: "Swiss Contrast", color: "#E2E8F0" },
];

export const QUOTE_ANIM_PRESETS: { id: QuoteAnimId; name: string }[] = [
  { id: "aether", name: "Aether Silk" },
  { id: "orbital", name: "Orbital Halo" },
  { id: "zen", name: "Zen Ripples" },
  { id: "ember", name: "Ember Drift" },
];

export const QUOTE_PALETTE_PRESETS: { id: QuotePaletteId; name: string; primary: string; secondary: string; bgTop: string; bgBot: string }[] = [
  { id: "amber", name: "Frosted Amber", primary: "#f5b873", secondary: "#d8e6f2", bgTop: "#08070a", bgBot: "#050608" },
  { id: "cyan", name: "Arctic Cyan", primary: "#67e8f9", secondary: "#e0f2fe", bgTop: "#05090d", bgBot: "#040609" },
  { id: "lunar", name: "Lunar Mono", primary: "#e5e7eb", secondary: "#9ca3af", bgTop: "#09090b", bgBot: "#050507" },
  { id: "sage", name: "Aurora Sage", primary: "#6ee7b7", secondary: "#a7f3d0", bgTop: "#050a08", bgBot: "#040706" },
];

export const AETHER_THEME_PRESETS: {
  id: AetherThemeId;
  name: string;
  bg: string;
  bg2: string;
  text: string;
  muted: string;
  primary: string;
  secondary: string;
  hot: string;
  warm: string;
  isLight?: boolean;
}[] = [
  { id: "cryo", name: "Cryo-Plasma", bg: "#06080E", bg2: "#0C1220", text: "#F8FAFC", muted: "#7C8CA8", primary: "#00E5FF", secondary: "#2962FF", hot: "#FF2A5F", warm: "#F59E0B" },
  { id: "mthermal", name: "M-Thermal", bg: "#090B10", bg2: "#101522", text: "#F1F5F9", muted: "#7F8FA8", primary: "#00A0E3", secondary: "#00429D", hot: "#E31837", warm: "#F59E0B" },
  { id: "flir", name: "FLIR Noir", bg: "#06040C", bg2: "#110B22", text: "#FAF5FF", muted: "#9D8EC2", primary: "#8B5CF6", secondary: "#F59E0B", hot: "#F43F5E", warm: "#F59E0B" },
  { id: "arctic", name: "Arctic Ceramic", bg: "#F3F6FA", bg2: "#FFFFFF", text: "#0F172A", muted: "#64748B", primary: "#0048FF", secondary: "#0EA5E9", hot: "#E11D48", warm: "#D97706", isLight: true },
];

export const M_APEX_PALETTES: {
  id: MApexPaletteId;
  name: string;
  bg: string;
  bgInner: string;
  text: string;
  muted: string;
  sky: string;
  blue: string;
  red: string;
  grid: string;
  isLight?: boolean;
}[] = [
  { id: "m_carbon", name: "M Carbon", bg: "#07090F", bgInner: "#0D121F", text: "#F8FAFC", muted: "#7B8BA6", sky: "#00A8E8", blue: "#2554FF", red: "#E7222E", grid: "rgba(255,255,255,0.04)" },
  { id: "alpine_white", name: "Alpine White", bg: "#F2F5FA", bgInner: "#FFFFFF", text: "#0F172A", muted: "#64748B", sky: "#0090D4", blue: "#1D4ED8", red: "#DC143C", grid: "rgba(15,23,42,0.05)", isLight: true },
  { id: "gt3_night", name: "M4 GT3 Night", bg: "#030407", bgInner: "#070910", text: "#FFFFFF", muted: "#6B7A94", sky: "#24C4FF", blue: "#3366FF", red: "#FF2236", grid: "rgba(255,255,255,0.035)" },
  { id: "csl_titanium", name: "CSL Titanium", bg: "#141821", bgInner: "#1B212E", text: "#F1F5F9", muted: "#8A99B3", sky: "#38BDF8", blue: "#2563EB", red: "#F43F5E", grid: "rgba(255,255,255,0.04)" },
];

export const STUDIO_WIDGET_PAGE_MAP: Record<string, string> = {
  "widget-pet-face-00": "home",
  "widget-clock-01": "clock",
  "widget-analog-clock-01": "clock",
  "widget-habits-02": "habits",
  "widget-note-03": "notes",
  "widget-focus-04": "pomodoro",
  "widget-hydration-02": "hydration",
  "widget-quote-05": "quotes",
  "widget-aether-ferro-06": "pc_telemetry",
  "widget-m-apex-07": "pc_telemetry",
};

export function isStudioRenderedWidget(widgetId: string): boolean {
  return (
    widgetId === "widget-clock-01" ||
    widgetId === "widget-analog-clock-01" ||
    widgetId === "widget-focus-04" ||
    widgetId === "widget-hydration-02" ||
    widgetId === "widget-quote-05" ||
    widgetId === "widget-aether-ferro-06" ||
    widgetId === "widget-m-apex-07"
  );
}

// Per-canvas animation physics cache
interface AnimState {
  levelRatio: number;
  springsH: Float32Array;
  springsV: Float32Array;
  bubbles: { x: number; y: number; r: number; vy: number; wob: number }[];
  dropActive: boolean;
  dropY: number;
  dropVy: number;
  lastHydrationMl: number;
  focusProgress: number;
  secAngle: number;
  peakCpu: number;
  peakGpu: number;
  liveCpu: number;
  liveRam: number;
  liveGpu: number;
  liveTemp: number;
  heatParticles: { x: number; y: number; vy: number; r: number }[];
  embers: { x: number; y: number; vy: number; r: number }[];
  lastMs: number;
}

const animCache = new WeakMap<object, AnimState>();

function getAnim(keyObj: object): AnimState {
  let st = animCache.get(keyObj);
  if (!st) {
    st = {
      levelRatio: 0.35,
      springsH: new Float32Array(44),
      springsV: new Float32Array(44),
      bubbles: Array.from({ length: 14 }, (_, i) => ({
        x: ((i * 29) % 300) + 10,
        y: ((i * 37) % 180) + 40,
        r: 1.4 + (i % 3) * 0.7,
        vy: 0.35 + (i % 4) * 0.18,
        wob: i * 0.9,
      })),
      dropActive: false,
      dropY: 0,
      dropVy: 0,
      lastHydrationMl: -1,
      focusProgress: 1,
      secAngle: 0,
      peakCpu: 0,
      peakGpu: 0,
      liveCpu: 18,
      liveRam: 42,
      liveGpu: 22,
      liveTemp: 46,
      heatParticles: Array.from({ length: 18 }, (_, i) => ({
        x: ((i * 17) % 36) + 6,
        y: ((i * 23) % 90) + 10,
        vy: 0.3 + (i % 4) * 0.16,
        r: 1 + (i % 2),
      })),
      embers: Array.from({ length: 18 }, (_, i) => ({
        x: (i * 19) % 320,
        y: (i * 27) % 240,
        vy: 0.25 + (i % 3) * 0.15,
        r: 1 + (i % 2) * 0.8,
      })),
      lastMs: typeof performance !== "undefined" ? performance.now() : Date.now(),
    };
    animCache.set(keyObj, st);
  }
  return st;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return hex;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

// 7-segment polygon coordinates on 46x92 digit box
const SEG_MASKS = [0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f];

function draw7SegCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
  digit: number,
  onCol: string,
  ghostCol: string
): void {
  const mask = SEG_MASKS[digit] ?? 0;
  const my = y + h / 2;
  const segs: [boolean, number, number, number, number][] = [
    [(mask & 1) !== 0, x + t, y, w - 2 * t, t],
    [(mask & 2) !== 0, x + w - t, y + t, t, h / 2 - t - 1],
    [(mask & 4) !== 0, x + w - t, my + 1, t, h / 2 - t - 1],
    [(mask & 8) !== 0, x + t, y + h - t, w - 2 * t, t],
    [(mask & 16) !== 0, x, my + 1, t, h / 2 - t - 1],
    [(mask & 32) !== 0, x, y + t, t, h / 2 - t - 1],
    [(mask & 64) !== 0, x + t, my - t / 2, w - 2 * t, t],
  ];
  for (const [on, sx, sy, sw, sh] of segs) {
    ctx.save();
    if (on) {
      ctx.shadowColor = onCol;
      ctx.shadowBlur = 10;
      ctx.fillStyle = onCol;
    } else {
      ctx.fillStyle = ghostCol;
    }
    roundRectPath(ctx, sx, sy, sw, sh, Math.max(1, t / 3));
    ctx.fill();
    ctx.restore();
  }
}

const MATRIX_DIGITS = [
  [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
  [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
  [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
];

const MERCURY_BEZIER: number[][][] = [
  [[0.5,0.06],[0.88,0.06],[0.92,0.28],[0.92,0.5],[0.92,0.72],[0.88,0.94],[0.5,0.94],[0.12,0.94],[0.08,0.72],[0.08,0.5],[0.08,0.28],[0.12,0.06],[0.5,0.06]],
  [[0.24,0.22],[0.38,0.14],[0.48,0.09],[0.55,0.07],[0.55,0.24],[0.55,0.38],[0.55,0.52],[0.55,0.68],[0.55,0.82],[0.55,0.93],[0.55,0.93],[0.55,0.93],[0.55,0.93]],
  [[0.14,0.24],[0.18,0.04],[0.84,0.04],[0.86,0.27],[0.88,0.48],[0.42,0.64],[0.12,0.92],[0.36,0.92],[0.64,0.92],[0.9,0.92],[0.9,0.92],[0.9,0.92],[0.9,0.92]],
  [[0.16,0.14],[0.46,0.02],[0.88,0.1],[0.86,0.29],[0.84,0.44],[0.52,0.48],[0.34,0.48],[0.66,0.48],[0.9,0.62],[0.88,0.78],[0.86,0.96],[0.34,0.96],[0.14,0.84]],
  [[0.68,0.93],[0.68,0.65],[0.68,0.35],[0.68,0.08],[0.48,0.3],[0.26,0.48],[0.1,0.66],[0.34,0.66],[0.62,0.66],[0.9,0.66],[0.9,0.66],[0.9,0.66],[0.9,0.66]],
  [[0.84,0.08],[0.58,0.08],[0.34,0.08],[0.18,0.08],[0.16,0.22],[0.15,0.34],[0.16,0.46],[0.56,0.4],[0.9,0.52],[0.88,0.74],[0.86,0.94],[0.36,0.96],[0.14,0.86]],
  [[0.78,0.08],[0.32,0.06],[0.12,0.34],[0.12,0.66],[0.12,0.92],[0.88,0.96],[0.88,0.7],[0.88,0.44],[0.24,0.42],[0.12,0.64],[0.12,0.64],[0.12,0.64],[0.12,0.64]],
  [[0.14,0.08],[0.4,0.08],[0.66,0.08],[0.88,0.08],[0.72,0.34],[0.54,0.62],[0.36,0.93],[0.36,0.93],[0.36,0.93],[0.36,0.93],[0.36,0.93],[0.36,0.93],[0.36,0.93]],
  [[0.5,0.48],[0.88,0.46],[0.88,0.06],[0.5,0.06],[0.12,0.06],[0.12,0.46],[0.5,0.48],[0.92,0.52],[0.92,0.94],[0.5,0.94],[0.08,0.94],[0.08,0.52],[0.5,0.48]],
  [[0.86,0.42],[0.7,0.64],[0.12,0.6],[0.12,0.3],[0.12,0.02],[0.88,0.02],[0.88,0.36],[0.88,0.68],[0.66,0.94],[0.22,0.92],[0.22,0.92],[0.22,0.92],[0.22,0.92]],
];

function computeAnalogSecAngle(sec: number, ms: number, phys: AnalogPhysicsId): number {
  const sub = ms / 1000;
  let s = sec + sub;
  if (phys === "chrono5hz") {
    s = sec + Math.floor(sub * 5) / 5;
  } else if (phys === "spring" && sub < 0.14) {
    const p = sub / 0.14;
    const bounce = 1 - Math.exp(-p * 6.5) * Math.cos(p * 11);
    s = sec + Math.min(1.18, Math.max(0, bounce)) * 0.14;
  }
  return -Math.PI / 2 + (s / 60) * Math.PI * 2;
}

function drawMStripe(ctx: CanvasRenderingContext2D, x: number, y: number, sky: string, blue: string, red: string): void {
  [sky, blue, red].forEach((col, i) => {
    const sx = x + i * 5;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(sx + 3, y);
    ctx.lineTo(sx + 7, y);
    ctx.lineTo(sx + 4, y + 11);
    ctx.lineTo(sx, y + 11);
    ctx.closePath();
    ctx.fill();
  });
}

export function renderClockWidget320(
  ctx: CanvasRenderingContext2D,
  prefs: WidgetStudioPrefs,
  telem: PcTelemetryLive,
  st: AnimState,
  widgetId: string
): void {
  const W = 320;
  const H = 240;
  const nowDate = new Date();
  const rawH = nowDate.getHours();
  const m = nowDate.getMinutes();
  const s = nowDate.getSeconds();
  const ms = nowDate.getMilliseconds();
  const isPm = rawH >= 12;
  const dispH = prefs.clock24H ? rawH : (rawH % 12 || 12);
  const amPmBadge = prefs.clock24H ? "24H" : isPm ? "PM" : "AM";
  const d0 = Math.floor(dispH / 10);
  const d1 = dispH % 10;
  const d2 = Math.floor(m / 10);
  const d3 = m % 10;
  const secFloat = s + ms / 1000;
  const timeSec = performance.now() * 0.001;
  const dayStr = nowDate.toLocaleDateString("en-US", { weekday: "short" }).toUpperCase();
  const dateStr = `${dayStr} ${String(nowDate.getDate()).padStart(2, "0")} ${nowDate.toLocaleDateString("en-US", { month: "short" }).toUpperCase()}`;

  // If user is previewing the Analog card while digital style is active, show Orbita unless an analog style is selected
  let style = prefs.clockStyle;
  if (
    widgetId === "widget-analog-clock-01" &&
    style !== "orbita" &&
    style !== "kinetic_drum" &&
    style !== "horizon" &&
    style !== "chromatic" &&
    style !== "squircle"
  ) {
    style = "orbita";
  }

  switch (style) {
    case "phosphor": {
      ctx.fillStyle = "#040608";
      ctx.fillRect(0, 0, W, H);
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillStyle = "#40F9D2";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const wx = telem.weatherTempC !== undefined ? `  •  ${telem.weatherTempC}°C` : "";
      ctx.fillText(`VFD // ${dateStr}${wx}`, 16, 20);

      roundRectPath(ctx, W - 46, 11, 32, 17, 4);
      ctx.fillStyle = "#FF6B4A";
      ctx.fill();
      ctx.fillStyle = "#040608";
      ctx.textAlign = "center";
      ctx.fillText(amPmBadge, W - 30, 20);

      ctx.strokeStyle = "#10211F";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(14, 36);
      ctx.lineTo(W - 14, 36);
      ctx.stroke();

      draw7SegCanvas(ctx, 16, 58, 46, 92, 8, d0, "#40F9D2", "#0D1C1A");
      draw7SegCanvas(ctx, 70, 58, 46, 92, 8, d1, "#40F9D2", "#0D1C1A");
      const colonOn = ms < 540;
      ctx.fillStyle = colonOn ? "#40F9D2" : "#0D1C1A";
      ctx.fillRect(123, 86, 6, 6);
      ctx.fillRect(123, 116, 6, 6);
      draw7SegCanvas(ctx, 136, 58, 46, 92, 8, d2, "#40F9D2", "#0D1C1A");
      draw7SegCanvas(ctx, 190, 58, 46, 92, 8, d3, "#40F9D2", "#0D1C1A");

      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = "#5C998F";
      ctx.textAlign = "center";
      ctx.fillText("SEC", 279, 82);
      draw7SegCanvas(ctx, 250, 96, 24, 44, 4.5, Math.floor(s / 10), "#FF6B4A", "#0D1C1A");
      draw7SegCanvas(ctx, 282, 96, 24, 44, 4.5, s % 10, "#FF6B4A", "#0D1C1A");

      // Dual-phase harmonic wave
      ctx.beginPath();
      for (let x = 16; x <= W - 16; x += 2) {
        const u = (x - 16) / (W - 32);
        const py = 184 + Math.sin(u * Math.PI * 5 + timeSec * 5) * 9 * Math.sin(u * Math.PI);
        if (x === 16) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      ctx.strokeStyle = "#40F9D2";
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // 60-tick bar
      for (let i = 0; i < 60; i++) {
        const tx = 16 + (i * (W - 32)) / 60;
        const cur = i === s;
        const lit = i <= s;
        ctx.strokeStyle = cur ? "#FF6B4A" : lit ? "#40F9D2" : "#10211F";
        ctx.lineWidth = cur ? 2.4 : 1.4;
        ctx.beginPath();
        ctx.moveTo(tx, i % 5 === 0 ? 206 : 210);
        ctx.lineTo(tx, 222);
        ctx.stroke();
      }
      break;
    }

    case "mercury": {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, W, H);
      const drawMerc = (x: number, y: number, w: number, h: number, dig: number) => {
        const pts = MERCURY_BEZIER[dig]!;
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.shadowColor = "rgba(123,111,255,0.75)";
        ctx.shadowBlur = 14;
        ctx.strokeStyle = "#7B6FFF";
        ctx.lineWidth = 10.5;
        ctx.beginPath();
        ctx.moveTo(x + pts[0]![0]! * w, y + pts[0]![1]! * h);
        for (let k = 0; k < 4; k++) {
          const i = 1 + k * 3;
          ctx.bezierCurveTo(
            x + pts[i]![0]! * w, y + pts[i]![1]! * h,
            x + pts[i + 1]![0]! * w, y + pts[i + 1]![1]! * h,
            x + pts[i + 2]![0]! * w, y + pts[i + 2]![1]! * h
          );
        }
        ctx.stroke();
        ctx.shadowBlur = 4;
        ctx.shadowColor = "#F5F7FA";
        ctx.strokeStyle = "#F5F7FA";
        ctx.lineWidth = 6.2;
        ctx.stroke();
        ctx.restore();
      };
      drawMerc(28, 42, 48, 92, d0);
      drawMerc(90, 42, 48, 92, d1);
      const cPulse = 0.5 + 0.5 * Math.sin(secFloat * Math.PI * 2);
      ctx.save();
      ctx.fillStyle = "#B4AEFF";
      ctx.shadowColor = "#7B6FFF";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(160, 72, 3.2 + cPulse * 1.1, 0, Math.PI * 2);
      ctx.arc(160, 104, 3.2 + cPulse * 1.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      drawMerc(182, 42, 48, 92, d2);
      drawMerc(244, 42, 48, 92, d3);

      const amp = 3 + 9 * Math.exp(-ms / 320);
      ctx.save();
      const g = ctx.createLinearGradient(20, 172, W - 20, 172);
      g.addColorStop(0, "rgba(123,111,255,0)");
      g.addColorStop(0.5, "#B4AEFF");
      g.addColorStop(1, "rgba(123,111,255,0)");
      ctx.strokeStyle = g;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      for (let x = 20; x <= W - 20; x += 2) {
        const u = (x - 20) / (W - 40);
        const py = 172 + (Math.sin(u * 10 - timeSec * 4.5) * 3 + Math.sin(u * 16 - timeSec * 8) * amp) * Math.sin(u * Math.PI);
        if (x === 20) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      ctx.stroke();
      ctx.restore();

      ctx.font = '600 11px "JetBrains Mono", monospace';
      ctx.fillStyle = "#94A3B8";
      ctx.textAlign = "left";
      ctx.fillText(dateStr, 26, 214);
      ctx.fillStyle = "#B4AEFF";
      ctx.textAlign = "right";
      ctx.fillText(`${String(s).padStart(2, "0")}s  ${amPmBadge}`, W - 26, 214);
      break;
    }

    case "kinetik": {
      ctx.fillStyle = "#08080A";
      ctx.fillRect(0, 0, W, H);
      const splitX = 216;
      ctx.strokeStyle = "#1E1E22";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(splitX, 0); ctx.lineTo(splitX, H);
      ctx.moveTo(0, 120); ctx.lineTo(splitX, 120);
      ctx.moveTo(splitX, 68); ctx.lineTo(W, 68);
      ctx.moveTo(splitX, 126); ctx.lineTo(W, 126);
      ctx.stroke();

      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = "#52525B";
      ctx.textAlign = "left";
      ctx.fillText("HR", 14, 18);
      ctx.fillText("MN", 14, 136);

      ctx.font = '800 88px "Space Grotesk", sans-serif';
      ctx.fillStyle = "#F4F1EA";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${d0}${d1}`, splitX / 2, 66);
      ctx.fillText(`${d2}${d3}`, splitX / 2, 184);

      if (ms < 160 && s === 0) {
        ctx.fillStyle = "#FF4D00";
        ctx.fillRect(10, 118, splitX - 20, 4);
      }

      ctx.font = '700 36px "JetBrains Mono", monospace';
      ctx.fillStyle = "#FF4D00";
      ctx.fillText(String(s).padStart(2, "0"), splitX + (W - splitX) / 2, 36);

      ctx.font = '700 11px "Inter", sans-serif';
      ctx.fillStyle = "#E5E7EB";
      ctx.fillText(dateStr, splitX + (W - splitX) / 2, 86);
      roundRectPath(ctx, splitX + 34, 98, 36, 18, 4);
      ctx.fillStyle = "#1E1E22";
      ctx.fill();
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillStyle = "#F4F1EA";
      ctx.fillText(amPmBadge, splitX + (W - splitX) / 2, 108);

      // 6x10 micro-matrix
      for (let i = 0; i < 60; i++) {
        const col = i % 6;
        const row = 9 - Math.floor(i / 6);
        const cx = splitX + 14 + col * 13.5;
        const cy = 136 + row * 9.5;
        ctx.fillStyle = i === s ? "#FF4D00" : i < s ? "#F4F1EA" : "#1E1E22";
        ctx.fillRect(cx, cy, 10, 6.5);
      }
      break;
    }

    case "quantum": {
      ctx.fillStyle = "#05070B";
      ctx.fillRect(0, 0, W, H);
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillStyle = "#7A8BA8";
      ctx.textAlign = "left";
      ctx.fillText(dateStr, 18, 22);
      ctx.fillStyle = "#F2C97D";
      ctx.textAlign = "right";
      ctx.fillText(amPmBadge, W - 18, 22);

      const xs = [19, 86, 176, 243];
      const digs = [d0, d1, d2, d3];
      digs.forEach((dg, di) => {
        const mat = MATRIX_DIGITS[dg]!;
        const x0 = xs[di]!;
        const y0 = 64;
        for (let r = 0; r < 7; r++) {
          for (let c = 0; c < 5; c++) {
            const on = ((mat[r]! >> (4 - c)) & 1) !== 0;
            const px = x0 + c * 11.5;
            const py = y0 + r * 11.5;
            ctx.fillStyle = on ? (r < 3 ? "#FFFDF7" : "#F2C97D") : "#0F1522";
            roundRectPath(ctx, px, py, 9.5, 9.5, 2.2);
            ctx.fill();
          }
        }
      });

      const cLit = ms < 600;
      ctx.fillStyle = cLit ? "#FFFDF7" : "#1C2436";
      ctx.beginPath();
      ctx.arc(160, 88, 4.5, 0, Math.PI * 2);
      ctx.arc(160, 122, 4.5, 0, Math.PI * 2);
      ctx.fill();

      // Golden progress stream
      const fx = 20 + (secFloat / 60) * 280;
      ctx.strokeStyle = "#1C2436";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(20, 214); ctx.lineTo(300, 214); ctx.stroke();
      ctx.strokeStyle = "#F2C97D";
      ctx.beginPath(); ctx.moveTo(20, 214); ctx.lineTo(fx, 214); ctx.stroke();
      ctx.fillStyle = "#FFFDF7";
      ctx.beginPath(); ctx.arc(fx, 214, 4, 0, Math.PI * 2); ctx.fill();
      break;
    }

    case "chroma": {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, W, H);
      const vg = ctx.createRadialGradient(160, 110, 10, 160, 110, 170);
      vg.addColorStop(0, "#0A1324");
      vg.addColorStop(1, "#000000");
      ctx.fillStyle = vg;
      ctx.fillRect(0, 0, W, H);

      const off = 2 + Math.sin((ms / 1000) * Math.PI * 2) * 2.2;
      const drawTime = (dx: number, col: string, alpha = 1) => {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = col;
        ctx.textBaseline = "middle";
        ctx.font = '800 80px "Inter", sans-serif';
        ctx.textAlign = "right";
        ctx.fillText(`${d0}${d1}`, 144 + dx, 104);
        ctx.font = '300 54px "Inter", sans-serif';
        ctx.textAlign = "center";
        ctx.fillText(":", 160 + dx, 100);
        ctx.font = '200 80px "Inter", sans-serif';
        ctx.textAlign = "left";
        ctx.fillText(`${d2}${d3}`, 176 + dx, 104);
        ctx.restore();
      };
      drawTime(-off, "#00E5FF", 0.72);
      drawTime(off, "#FF2A85", 0.72);
      drawTime(0, "#FFFFFF", 1);

      roundRectPath(ctx, 42, 178, 236, 34, 17);
      ctx.fillStyle = "rgba(10,19,36,0.9)";
      ctx.fill();
      const bgGrad = ctx.createLinearGradient(42, 178, 278, 178);
      bgGrad.addColorStop(0, "#00E5FF");
      bgGrad.addColorStop(0.5, "#FFFFFF");
      bgGrad.addColorStop(1, "#FF2A85");
      ctx.strokeStyle = bgGrad;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.font = '600 11px "JetBrains Mono", monospace';
      ctx.fillStyle = "#CBD5E1";
      ctx.textAlign = "center";
      ctx.fillText(`${dateStr}  •  ${String(s).padStart(2, "0")}s ${amPmBadge}`, 160, 196);
      break;
    }

    case "apex":
    case "pulse":
    case "cyber": {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, W, H);
      const isTimer = prefs.digitalTimerMode;
      const rem = isTimer ? prefs.focusRemainingSec : 0;
      const tot = Math.max(1, prefs.focusTotalSec);
      const prog = isTimer ? Math.max(0, Math.min(1, rem / tot)) : secFloat / 60;
      const critical = isTimer && (prog <= 0.2 || rem <= 10);
      const accent = critical ? "#FF1E32" : isTimer && prog <= 0.5 ? "#FFFFFF" : "#00B4FF";

      drawMStripe(ctx, 14, 12, "#00B4FF", "#FFFFFF", "#FF1E32");
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillStyle = "#7B8BA6";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(isTimer ? (prefs.focusRunning ? "TIMER ACTIVE" : "TIMER HOLD") : dateStr, 34, 18);
      ctx.fillStyle = accent;
      ctx.textAlign = "right";
      ctx.fillText(isTimer ? `${String(dispH).padStart(2, "0")}:${String(m).padStart(2, "0")} ${amPmBadge}` : amPmBadge, W - 16, 18);

      const leftN = isTimer ? Math.floor(rem / 60) : dispH;
      const rightN = isTimer ? rem % 60 : m;
      const digs = [Math.floor(leftN / 10), leftN % 10, Math.floor(rightN / 10), rightN % 10];
      if (style === "pulse") {
        const cardX = [24, 82, 182, 240];
        digs.forEach((dg, idx) => {
          roundRectPath(ctx, cardX[idx]!, 52, 54, 114, 10);
          ctx.fillStyle = "#0E131E";
          ctx.fill();
          ctx.strokeStyle = "#1E293B";
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.font = '800 64px "JetBrains Mono", monospace';
          ctx.fillStyle = "#FFFFFF";
          ctx.textAlign = "center";
          ctx.fillText(String(dg), cardX[idx]! + 27, 112);
          ctx.fillStyle = "#000000";
          ctx.fillRect(cardX[idx]! + 2, 108, 50, 1.5);
        });
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(160, 94, 4, 0, Math.PI * 2);
        ctx.arc(160, 126, 4, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.font = style === "cyber" ? '700 84px "Space Grotesk", sans-serif' : '700 82px "Chakra Petch", "Space Grotesk", sans-serif';
        ctx.fillStyle = "#FFFFFF";
        ctx.textAlign = "center";
        ctx.fillText(`${digs[0]}${digs[1]}:${digs[2]}${digs[3]}`, 160, 114);
      }

      // Footer
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.arc(20, 196, 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillStyle = "#7B8BA6";
      ctx.textAlign = "left";
      ctx.fillText(isTimer ? (critical ? "FINAL BURN" : "COUNTDOWN") : "TELEMETRY SYNC", 30, 196);
      ctx.fillStyle = accent;
      ctx.textAlign = "right";
      ctx.fillText(isTimer ? `.${String(Math.floor((1000 - ms) / 10)).padStart(2, "0")}` : `SEC ${String(s).padStart(2, "0")}`, W - 18, 196);

      if (style === "cyber") {
        roundRectPath(ctx, 16, 208, W - 32, 20, 4);
        ctx.fillStyle = "#05070B";
        ctx.fill();
        for (let px = 22; px < W - 22; px += 8) {
          const maj = ((px / 8 + Math.floor(prog * 30)) % 5) === 0;
          ctx.strokeStyle = maj ? "#00B4FF" : "#283548";
          ctx.lineWidth = maj ? 1.5 : 1;
          ctx.beginPath();
          ctx.moveTo(px, maj ? 210 : 214);
          ctx.lineTo(px, 225);
          ctx.stroke();
        }
        ctx.fillStyle = "#FF1E32";
        ctx.fillRect(159, 207, 2, 22);
      } else {
        const lit = Math.round(prog * 24);
        for (let i = 0; i < 24; i++) {
          ctx.fillStyle = i >= lit ? "#121824" : i >= 20 ? "#FF1E32" : i >= 15 ? "#00B4FF" : "#0088FF";
          roundRectPath(ctx, 16 + i * 12, 214, 9, 8, 2);
          ctx.fill();
        }
      }

      // Perimeter border progress
      const perimGrad = ctx.createLinearGradient(0, 0, W, H);
      perimGrad.addColorStop(0, "#00B4FF");
      perimGrad.addColorStop(0.5, critical ? "#FFFFFF" : "#0088FF");
      perimGrad.addColorStop(1, "#FF1E32");
      ctx.save();
      roundRectPath(ctx, 3, 3, W - 6, H - 6, 8);
      ctx.strokeStyle = "rgba(255,255,255,0.08)";
      ctx.lineWidth = 3;
      ctx.stroke();
      const dashTotal = 1090;
      ctx.setLineDash([dashTotal * prog, dashTotal]);
      ctx.strokeStyle = perimGrad;
      ctx.stroke();
      ctx.restore();
      break;
    }

    // ---- 5 MINIMALIST ANALOG WATCH CONCEPTS ----
    case "orbita": {
      ctx.fillStyle = "#07080B";
      ctx.fillRect(0, 0, W, H);
      const cx = 160, cy = 120;
      const aSec = computeAnalogSecAngle(s, ms, prefs.analogPhysics);
      const aMin = -Math.PI / 2 + ((m + secFloat / 60) / 60) * Math.PI * 2;
      const aHr = -Math.PI / 2 + (((rawH % 12) + m / 60) / 12) * Math.PI * 2;

      [40, 68, 96].forEach((r) => {
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.strokeStyle = "#1C2029"; ctx.lineWidth = 1.2; ctx.stroke();
      });
      for (let h = 0; h < 12; h++) {
        const ha = (h * Math.PI) / 6 - Math.PI / 2;
        ctx.fillStyle = "#3A4152";
        ctx.beginPath(); ctx.arc(cx + Math.cos(ha) * 105, cy + Math.sin(ha) * 105, 1.5, 0, Math.PI * 2); ctx.fill();
      }

      // Eclipse hour moon
      const hx = cx + Math.cos(aHr) * 40, hy = cy + Math.sin(aHr) * 40;
      ctx.fillStyle = "#F3EFE6";
      ctx.beginPath(); ctx.arc(hx, hy, 10.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#07080B";
      ctx.beginPath(); ctx.arc(hx + 3.8, hy - 2.4, 6.2, 0, Math.PI * 2); ctx.fill();

      // Minute tangential capsule + tether
      const mx = cx + Math.cos(aMin) * 68, my = cy + Math.sin(aMin) * 68;
      ctx.strokeStyle = "#3A4152"; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(mx, my); ctx.stroke();
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(aMin + Math.PI / 2);
      roundRectPath(ctx, -8.5, -3.2, 17, 6.4, 3.2);
      ctx.fillStyle = "#F3EFE6";
      ctx.fill();
      ctx.restore();

      // Second comet trail + spark
      ctx.save();
      ctx.strokeStyle = "#FF6B2B";
      ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.arc(cx, cy, 96, aSec - 0.84, aSec); ctx.stroke();
      ctx.fillStyle = "#FFF5EE";
      ctx.shadowColor = "#FF6B2B";
      ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.arc(cx + Math.cos(aSec) * 96, cy + Math.sin(aSec) * 96, 3.2, 0, Math.PI * 2); ctx.fill();
      ctx.restore();

      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = "#8C95A6";
      ctx.textAlign = "left";
      ctx.fillText(dayStr, 14, 112);
      ctx.font = '700 13px "Space Grotesk", sans-serif';
      ctx.fillStyle = "#F3EFE6";
      ctx.fillText(String(nowDate.getDate()).padStart(2, "0"), 14, 128);
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.textAlign = "right";
      ctx.fillStyle = "#8C95A6";
      ctx.fillText(amPmBadge, W - 14, 98);
      ctx.fillStyle = "#1C2029";
      ctx.fillRect(W - 18, 108, 3, 34);
      ctx.fillStyle = "#FF6B2B";
      const dh = (rawH / 24) * 34;
      ctx.fillRect(W - 18, 142 - dh, 3, dh);
      break;
    }

    case "kinetic_drum": {
      ctx.fillStyle = "#101215";
      ctx.fillRect(0, 0, W, H);
      const cx = 116, cy = 120;
      ctx.fillStyle = "#15181D";
      ctx.beginPath(); ctx.arc(cx, cy, 104, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#303640"; ctx.stroke();

      const minRot = -((m + secFloat / 60) * 6 * Math.PI) / 180;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(minRot);
      for (let i = 0; i < 60; i++) {
        const a = (i * 6 * Math.PI) / 180;
        const ten = i % 10 === 0;
        ctx.strokeStyle = ten ? "#FFFFFF" : i % 5 === 0 ? "#8C95A6" : "#484F5A";
        ctx.lineWidth = ten ? 1.8 : 1;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * (101 - (ten ? 11 : 5)), Math.sin(a) * (101 - (ten ? 11 : 5)));
        ctx.lineTo(Math.cos(a) * 101, Math.sin(a) * 101);
        ctx.stroke();
      }
      ctx.restore();

      ctx.fillStyle = "#1B1F26";
      ctx.beginPath(); ctx.arc(cx, cy, 66, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#303640"; ctx.stroke();
      const hrRot = -((((rawH % 12) + m / 60) * 30) * Math.PI) / 180;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(hrRot);
      for (let h = 0; h < 12; h++) {
        const a = (h * 30 * Math.PI) / 180;
        ctx.save();
        ctx.rotate(a);
        ctx.fillStyle = "#FFFFFF";
        ctx.font = '700 13px "Space Grotesk", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(h === 0 ? "12" : String(h), 48, 0);
        ctx.restore();
      }
      ctx.restore();

      // Vernier aperture window at 3 o'clock
      roundRectPath(ctx, cx + 26, cy - 22, 118, 44, 6);
      ctx.fillStyle = "rgba(16,18,21,0.92)";
      ctx.fill();
      ctx.strokeStyle = "#FF3B30";
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.font = '700 22px "JetBrains Mono", monospace';
      ctx.fillStyle = "#FFFFFF";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(`${String(dispH).padStart(2, "0")}:${String(m).padStart(2, "0")}`, cx + 78, cy);

      // Right vertical seconds strip
      roundRectPath(ctx, 252, 34, 52, 172, 6);
      ctx.fillStyle = "#15181D";
      ctx.fill();
      ctx.strokeStyle = "#303640";
      ctx.stroke();
      for (let ds = -3; ds <= 3; ds++) {
        const sv = (s + ds + 60) % 60;
        const yPos = 120 + ds * 22;
        ctx.font = ds === 0 ? '700 15px "JetBrains Mono", monospace' : '500 11px "JetBrains Mono", monospace';
        ctx.fillStyle = ds === 0 ? "#FF3B30" : "#8C95A6";
        ctx.fillText(String(sv).padStart(2, "0"), 278, yPos);
      }
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = "#D0D6E0";
      ctx.fillText(`${dateStr} • ${amPmBadge}`, 254, 18);
      break;
    }

    case "horizon": {
      ctx.fillStyle = "#051216";
      ctx.fillRect(0, 0, W, H);
      const cx = 160, cy = 108, R = 88;
      const aSec = computeAnalogSecAngle(s, ms, prefs.analogPhysics);
      const aMin = -Math.PI / 2 + ((m + secFloat / 60) / 60) * Math.PI * 2;
      const aHr = -Math.PI / 2 + (((rawH % 12) + m / 60) / 12) * Math.PI * 2;

      for (let i = 0; i < 12; i++) {
        const ba = -Math.PI / 2 + (i / 12) * Math.PI * 2;
        const prox = (ang: number) => {
          let d = Math.abs(ba - ang);
          if (d > Math.PI) d = Math.PI * 2 - d;
          return d < 0.63 ? 0.5 + 0.5 * Math.cos(d * (Math.PI / 0.63)) : 0;
        };
        const g = Math.max(prox(aHr), prox(aMin), prox(aSec));
        ctx.strokeStyle = g > 0.2 ? "#5BF2A8" : "#142D35";
        ctx.lineWidth = 2.6 + g * 1.4;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(ba) * (R - 14), cy + Math.sin(ba) * (R - 14));
        ctx.lineTo(cx + Math.cos(ba) * R, cy + Math.sin(ba) * R);
        ctx.stroke();
      }
      ctx.strokeStyle = "#EBF8F4";
      ctx.lineWidth = 5;
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(aHr) * 10, cy + Math.sin(aHr) * 10); ctx.lineTo(cx + Math.cos(aHr) * 54, cy + Math.sin(aHr) * 54); ctx.stroke();
      ctx.strokeStyle = "#5BF2A8";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(aMin) * 10, cy + Math.sin(aMin) * 10); ctx.lineTo(cx + Math.cos(aMin) * 76, cy + Math.sin(aMin) * 76); ctx.stroke();
      ctx.fillStyle = "#051216"; ctx.strokeStyle = "#EBF8F4"; ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.arc(cx, cy, 9.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = "#5BF2A8";
      ctx.beginPath(); ctx.arc(cx + Math.cos(aSec) * (R + 6), cy + Math.sin(aSec) * (R + 6), 3.6, 0, Math.PI * 2); ctx.fill();

      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = "#38636E";
      ctx.textAlign = "left";
      ctx.fillText(dateStr, 14, 18);
      ctx.textAlign = "right";
      ctx.fillText(amPmBadge, W - 14, 18);

      ctx.beginPath();
      for (let x = 18; x <= W - 18; x += 2) {
        const u = (x - 18) / (W - 36);
        const py = 222 + (Math.sin(u * 9 + timeSec * 4) * 5 + Math.sin(u * 17 - timeSec * 6) * 2.5) * Math.sin(u * Math.PI);
        if (x === 18) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      ctx.strokeStyle = "#5BF2A8";
      ctx.lineWidth = 1.8;
      ctx.stroke();
      break;
    }

    case "chromatic": {
      ctx.fillStyle = "#050507";
      ctx.fillRect(0, 0, W, H);
      const cx = 126, cy = 120, RF = 86, RR = 98;
      ctx.fillStyle = "#0D0E14";
      ctx.beginPath(); ctx.arc(cx, cy, RF, 0, Math.PI * 2); ctx.fill();

      const aHr = -Math.PI / 2 + (((rawH % 12) + m / 60) / 12) * Math.PI * 2;
      ctx.fillStyle = "#1D5BFF";
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, RF, -Math.PI / 2, aHr);
      ctx.closePath();
      ctx.fill();

      const isFill = m % 2 === 0;
      const aSec = -Math.PI / 2 + (secFloat / 60) * Math.PI * 2;
      ctx.strokeStyle = "#FF4D5A";
      ctx.lineWidth = 4;
      ctx.beginPath();
      if (isFill) ctx.arc(cx, cy, RR, -Math.PI / 2, aSec);
      else ctx.arc(cx, cy, RR, aSec, Math.PI * 1.5);
      ctx.stroke();

      const aMin = -Math.PI / 2 + ((m + secFloat / 60) / 60) * Math.PI * 2;
      ctx.strokeStyle = "#EDE3D2";
      ctx.lineWidth = 4.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(cx - Math.cos(aMin) * 12, cy - Math.sin(aMin) * 12);
      ctx.lineTo(cx + Math.cos(aMin) * 66, cy + Math.sin(aMin) * 66);
      ctx.stroke();
      ctx.fillStyle = "#0D0E14";
      ctx.strokeStyle = "#EDE3D2";
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(cx + Math.cos(aMin) * 66, cy + Math.sin(aMin) * 66, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

      ctx.strokeStyle = "#1E222E"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(238, 22); ctx.lineTo(238, 218); ctx.stroke();
      ctx.font = '700 18px "Space Grotesk", sans-serif';
      ctx.fillStyle = "#EDE3D2";
      ctx.textAlign = "left";
      ctx.fillText(String(nowDate.getDate()).padStart(2, "0"), 248, 36);
      ctx.font = '600 9.5px "JetBrains Mono", monospace';
      ctx.fillStyle = "#7E8291";
      ctx.fillText(dayStr, 248, 54);
      ctx.fillStyle = "#1E222E";
      ctx.fillRect(248, 70, 4, 88);
      ctx.fillStyle = "#FF4D5A";
      const fh = (secFloat / 60) * 88;
      ctx.fillRect(248, 158 - fh, 4, fh);
      ctx.fillStyle = "#FF4D5A";
      ctx.fillText(isFill ? "FILL" : "DRAIN", 248, 180);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(amPmBadge, 248, 198);
      break;
    }

    case "squircle": {
      ctx.fillStyle = "#0B0B0D";
      ctx.fillRect(0, 0, W, H);
      const cx = 160, cy = 120;
      for (let i = 0; i < 60; i++) {
        const a = -Math.PI / 2 + (i / 60) * Math.PI * 2;
        let dist = Math.abs(i - secFloat);
        if (dist > 30) dist = 60 - dist;
        const wave = Math.exp(-(dist * dist) / 7.2);
        const ca = Math.cos(a), sa = Math.sin(a);
        const normR = Math.pow(Math.pow(Math.abs(ca) / 142, 4) + Math.pow(Math.abs(sa) / 102, 4), -0.25);
        const rIn = normR - 8 - wave * 13.5;
        ctx.strokeStyle = wave > 0.25 ? "#E6C27A" : "#2B2B32";
        ctx.lineWidth = i % 5 === 0 ? 2.4 : 1.4;
        ctx.beginPath();
        ctx.moveTo(cx + ca * rIn, cy + sa * rIn);
        ctx.lineTo(cx + ca * normR, cy + sa * normR);
        ctx.stroke();
      }
      const aMin = -Math.PI / 2 + ((m + secFloat / 60) / 60) * Math.PI * 2;
      const aHr = -Math.PI / 2 + (((rawH % 12) + m / 60) / 12) * Math.PI * 2;
      ctx.strokeStyle = "#E6C27A";
      ctx.lineWidth = 5.5;
      ctx.lineCap = "round";
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(aHr) * 14, cy + Math.sin(aHr) * 14); ctx.lineTo(cx + Math.cos(aHr) * 62, cy + Math.sin(aHr) * 62); ctx.stroke();
      ctx.strokeStyle = "#F7F7F7";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx + Math.cos(aMin) * 16, cy + Math.sin(aMin) * 16); ctx.lineTo(cx + Math.cos(aMin) * 86, cy + Math.sin(aMin) * 86); ctx.stroke();
      ctx.fillStyle = "#E6C27A";
      ctx.beginPath(); ctx.arc(cx, cy, 3.6, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "#E6C27A"; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(cx, cy, 6.8, 0, Math.PI * 2); ctx.stroke();
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = "#52525C";
      ctx.textAlign = "center";
      ctx.fillText(dateStr, cx, 174);
      break;
    }
  }
}

export function renderHydrationWidget320(
  ctx: CanvasRenderingContext2D,
  prefs: WidgetStudioPrefs,
  st: AnimState,
  dt: number
): void {
  const W = 320;
  const H = 240;
  const totalMl = prefs.hydrationEntries.reduce((s, e) => s + e.ml, 0);
  const targetMl = Math.max(500, prefs.hydrationTargetMl || 3000);
  const isGoalMet = totalMl >= targetMl;
  const ratio = Math.min(1, totalMl / targetMl);

  if (st.lastHydrationMl >= 0 && totalMl > st.lastHydrationMl) {
    st.dropActive = true;
    st.dropY = 26;
    st.dropVy = 1.8;
  }
  st.lastHydrationMl = totalMl;
  st.levelRatio += (ratio - st.levelRatio) * Math.min(1, dt * 3.5);
  const baseY = H - 16 - st.levelRatio * (H - 38);

  // Update 1D spring columns
  for (let i = 0; i < 44; i++) {
    const f = -0.028 * st.springsH[i]! - 0.032 * st.springsV[i]!;
    st.springsV[i]! += f;
    st.springsH[i]! += st.springsV[i]!;
  }
  for (let p = 0; p < 3; p++) {
    for (let i = 0; i < 43; i++) {
      const d = 0.22 * (st.springsH[i]! - st.springsH[i + 1]!);
      st.springsV[i + 1]! += d;
      st.springsV[i]! -= d;
      st.springsH[i + 1]! += d;
    }
  }

  if (st.dropActive) {
    st.dropVy += 0.52;
    st.dropY += st.dropVy;
    if (st.dropY >= baseY) {
      st.dropActive = false;
      st.springsV[30]! += 16;
      st.springsV[29]! += 10;
      st.springsV[31]! += 10;
    }
  }

  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#030812");
  bg.addColorStop(1, "#071426");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const t = performance.now() * 0.001;
  // Back depth wave
  ctx.fillStyle = isGoalMet ? "rgba(56,249,215,0.2)" : "rgba(0,153,255,0.26)";
  ctx.beginPath();
  ctx.moveTo(0, H);
  for (let x = 0; x <= W; x += 6) {
    const wy = baseY + Math.sin(x * 0.032 - t * 2.2) * 4.5 + 3;
    ctx.lineTo(x, wy);
  }
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fill();

  // Front gradient spring wave
  const fg = ctx.createLinearGradient(0, baseY - 12, 0, H);
  if (isGoalMet) {
    fg.addColorStop(0, "#38F9D7");
    fg.addColorStop(0.45, "#00F2FE");
    fg.addColorStop(1, "#0047B3");
  } else {
    fg.addColorStop(0, "#00F2FE");
    fg.addColorStop(0.4, "#0099FF");
    fg.addColorStop(1, "#0047B3");
  }
  ctx.fillStyle = fg;
  ctx.beginPath();
  ctx.moveTo(0, H);
  for (let i = 0; i < 44; i++) {
    const x = (i / 43) * W;
    const wy = baseY + st.springsH[i]! + Math.sin(x * 0.04 + t * 3) * 3;
    ctx.lineTo(x, wy);
  }
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fill();

  // Specular meniscus
  ctx.strokeStyle = "#E8FFFF";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let i = 0; i < 44; i++) {
    const x = (i / 43) * W;
    const wy = baseY + st.springsH[i]! + Math.sin(x * 0.04 + t * 3) * 3;
    if (i === 0) ctx.moveTo(x, wy);
    else ctx.lineTo(x, wy);
  }
  ctx.stroke();

  // Rising bubbles + falling drop
  st.bubbles.forEach((b) => {
    b.y -= b.vy * (isGoalMet ? 1.5 : 1);
    b.wob += 0.06;
    if (b.y < baseY + 4) b.y = H + 2;
    ctx.strokeStyle = "rgba(232,255,255,0.45)";
    ctx.beginPath();
    ctx.arc(b.x + Math.sin(b.wob) * 2, b.y, b.r, 0, Math.PI * 2);
    ctx.stroke();
  });

  if (st.dropActive) {
    ctx.fillStyle = "#00F2FE";
    ctx.beginPath();
    ctx.arc(0.68 * W, st.dropY, 6, 0, Math.PI * 2);
    ctx.fill();
  }

  // HUD
  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillStyle = "#8BB8D6";
  ctx.textAlign = "left";
  ctx.fillText("WAVE  //  HYDRATION", 16, 20);
  if (isGoalMet) {
    roundRectPath(ctx, W - 96, 10, 82, 18, 9);
    ctx.fillStyle = "rgba(56,249,215,0.18)";
    ctx.fill();
    ctx.strokeStyle = "#38F9D7";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = "#38F9D7";
    ctx.textAlign = "center";
    ctx.fillText("GOAL MET", W - 55, 19.5);
  } else if (prefs.hydrationReminderActive) {
    roundRectPath(ctx, W - 96, 10, 82, 18, 9);
    ctx.fillStyle = "rgba(36,17,11,0.9)";
    ctx.fill();
    ctx.strokeStyle = "#FF8A65";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = "#FF8A65";
    ctx.textAlign = "center";
    ctx.fillText("SIP WATER", W - 55, 19.5);
  }

  ctx.textAlign = "left";
  ctx.font = '900 42px "Inter", sans-serif';
  ctx.fillStyle = "#FFFFFF";
  ctx.fillText(`${totalMl}`, 18, 76);
  const numW = ctx.measureText(`${totalMl}`).width;
  ctx.font = '700 16px "Inter", sans-serif';
  ctx.fillStyle = isGoalMet ? "#38F9D7" : "#00F2FE";
  ctx.fillText("ml", 24 + numW, 76);

  const pct = Math.min(999, Math.round((totalMl / targetMl) * 100));
  ctx.font = '600 12px "Inter", sans-serif';
  ctx.fillStyle = "#8BB8D6";
  ctx.fillText(`of ${targetMl} ml  •  ${pct}%`, 18, 102);

  const cupMl = Math.max(50, prefs.hydrationCupMl || 250);
  const drankCups = Math.floor(totalMl / cupMl);
  const goalCups = Math.max(1, Math.round(targetMl / cupMl));
  for (let i = 0; i < 8; i++) {
    roundRectPath(ctx, 18 + i * 11, 118, 7, 13, 2);
    ctx.fillStyle = i < drankCups ? (isGoalMet ? "#38F9D7" : "#00F2FE") : "rgba(139,184,214,0.22)";
    ctx.fill();
  }
  ctx.fillStyle = "#FFFFFF";
  ctx.fillText(`${drankCups} / ${goalCups} cups`, 114, 128);

  // Bottom quick tap pill
  roundRectPath(ctx, 16, 192, 160, 32, 10);
  ctx.fillStyle = "rgba(3,8,18,0.75)";
  ctx.fill();
  ctx.strokeStyle = isGoalMet ? "#38F9D7" : "#0099FF";
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.font = '700 12px "Inter", sans-serif';
  ctx.fillStyle = "#E8FFFF";
  ctx.textAlign = "center";
  ctx.fillText(`TAP  +${cupMl} ml`, 96, 209);
}

export function renderFocusWidget320(
  ctx: CanvasRenderingContext2D,
  prefs: WidgetStudioPrefs,
  st: AnimState,
  dt: number
): void {
  const W = 320;
  const H = 240;
  if (prefs.focusStyle === "apex" || prefs.focusStyle === "pulse" || prefs.focusStyle === "cyber") {
    renderClockWidget320(ctx, { ...prefs, clockStyle: prefs.focusStyle, digitalTimerMode: true }, {
      cpuPercent: 0, ramPercent: 0, gpuPercent: 0, cpuTempC: 0, gpuTempC: 0,
      cpuGhz: 0, ramUsedGb: 0, ramTotalGb: 0, vramUsedGb: 0, vramTotalGb: 0,
      gpuClockMhz: 0, gpuPowerW: 0, fanRpm: 0, batteryPct: 100, activeApp: "",
      mediaTrack: "", mediaPlaying: false, history: { cpu: [], ram: [], gpu: [], temp: [] },
    }, st, "widget-focus-04");
    return;
  }

  const themes: Record<FocusThemeId, { bg: string; panel: string; track: string; txt: string; muted: string; minor: string; major: string; focus: string; brk: string; dual?: boolean; light?: boolean }> = {
    stealth: { bg: "#000000", panel: "#0A0A0D", track: "#1D222B", txt: "#FFFFFF", muted: "#8E99A8", minor: "#3A4250", major: "#FFFFFF", focus: "#FF2A3C", brk: "#0084FF" },
    racing: { bg: "#000000", panel: "#08080A", track: "#20242C", txt: "#FFFFFF", muted: "#9EA7B3", minor: "#4A5260", major: "#FFFFFF", focus: "#FF2A3C", brk: "#0084FF", dual: true },
    cobalt: { bg: "#000000", panel: "#060A12", track: "#162236", txt: "#FFFFFF", muted: "#7E98B8", minor: "#263D5E", major: "#FFFFFF", focus: "#0084FF", brk: "#1E90FF" },
    swiss: { bg: "#FFFFFF", panel: "#F2F4F8", track: "#DCE1E8", txt: "#000000", muted: "#4B5563", minor: "#9CA3AF", major: "#000000", focus: "#FF2A3C", brk: "#0084FF", light: true },
  };
  const th = themes[prefs.focusTheme] ?? themes.stealth;
  const accent = prefs.focusIsBreak ? th.brk : th.focus;
  const secCol = prefs.focusIsBreak ? th.focus : th.brk;
  const tot = Math.max(1, prefs.focusTotalSec);
  const rawProg = Math.max(0, Math.min(1, 1 - prefs.focusRemainingSec / tot));
  st.focusProgress += (rawProg - st.focusProgress) * Math.min(1, dt * (prefs.focusMotion === "quartz" ? 18 : 10));

  ctx.fillStyle = th.bg;
  ctx.fillRect(0, 0, W, H);
  const mmss = `${String(Math.floor(prefs.focusRemainingSec / 60)).padStart(2, "0")}:${String(prefs.focusRemainingSec % 60).padStart(2, "0")}`;

  if (prefs.focusStyle === "chrono") {
    const cx = 104, cy = 120, outerR = 92, arcR = 78, innerR = 54;
    ctx.beginPath(); ctx.arc(cx, cy, outerR + 4, 0, Math.PI * 2);
    ctx.strokeStyle = th.track; ctx.lineWidth = 1.5; ctx.stroke();

    for (let i = 0; i < 60; i++) {
      const a = -Math.PI / 2 + (i / 60) * Math.PI * 2;
      const maj = i % 5 === 0;
      const q = i % 15 === 0;
      const r2 = q ? outerR - 11 : maj ? outerR - 8 : outerR - 4.5;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * outerR, cy + Math.sin(a) * outerR);
      ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
      ctx.strokeStyle = th.dual && maj ? (i < 30 ? "#FF2A3C" : "#0084FF") : maj ? th.major : th.minor;
      ctx.lineWidth = q ? 2.4 : maj ? 1.8 : 1;
      ctx.stroke();
    }

    ctx.beginPath(); ctx.arc(cx, cy, arcR, 0, Math.PI * 2);
    ctx.strokeStyle = th.track; ctx.lineWidth = 7; ctx.stroke();
    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = th.light ? 4 : 12;
    ctx.beginPath();
    ctx.arc(cx, cy, arcR, -Math.PI / 2, -Math.PI / 2 + Math.max(0.01, st.focusProgress) * Math.PI * 2);
    ctx.strokeStyle = accent; ctx.lineWidth = 7; ctx.lineCap = "round"; ctx.stroke();
    ctx.restore();

    ctx.beginPath(); ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
    ctx.strokeStyle = th.track; ctx.lineWidth = 1.5; ctx.stroke();
    const sA = -Math.PI / 2 + (((prefs.focusRemainingSec % 60) / 60) * Math.PI * 2);
    ctx.fillStyle = secCol;
    ctx.beginPath(); ctx.arc(cx + Math.cos(sA) * innerR, cy + Math.sin(sA) * innerR, 3.2, 0, Math.PI * 2); ctx.fill();

    // Sweeping needle
    const nA = -Math.PI / 2 + st.focusProgress * Math.PI * 2;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(nA);
    ctx.fillStyle = th.dual ? "#FFFFFF" : accent;
    ctx.beginPath();
    ctx.moveTo(-16, -2.5); ctx.lineTo(arcR + 4, 0); ctx.lineTo(-16, 2.5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = th.txt;
    ctx.beginPath(); ctx.arc(cx, cy, 5, 0, Math.PI * 2); ctx.fill();

    ctx.strokeStyle = th.track; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(202, 24); ctx.lineTo(202, 216); ctx.stroke();
    roundRectPath(ctx, 208, 24, 102, 24, 6);
    ctx.fillStyle = th.panel; ctx.fill();
    ctx.font = '800 10px "Inter", sans-serif';
    ctx.fillStyle = accent;
    ctx.textAlign = "center";
    ctx.fillText(prefs.focusIsBreak ? "● BREAK" : "● FOCUS", 259, 39);

    ctx.font = '800 32px "JetBrains Mono", monospace';
    ctx.fillStyle = th.txt;
    ctx.textAlign = "left";
    ctx.fillText(mmss, 208, 102);

    ctx.font = '700 10px "JetBrains Mono", monospace';
    ctx.fillStyle = th.muted;
    ctx.fillText(`TARGET ${Math.round(tot / 60)}m`, 210, 128);
    ctx.fillText("CYCLE", 210, 156);
    for (let i = 0; i < 4; i++) {
      ctx.fillStyle = i < (prefs.focusCycleIndex % 4) + 1 ? accent : th.track;
      ctx.beginPath(); ctx.arc(216 + i * 18, 174, 4.5, 0, Math.PI * 2); ctx.fill();
    }

    roundRectPath(ctx, 208, 196, 34, 16, 5);
    ctx.fillStyle = th.panel; ctx.fill();
    const blink = (performance.now() % 4200) < 160;
    ctx.fillStyle = accent;
    if (blink) {
      ctx.fillRect(216, 203, 5, 2);
      ctx.fillRect(228, 203, 5, 2);
    } else {
      ctx.fillRect(217, 200, 4, 7);
      ctx.fillRect(229, 200, 4, 7);
    }
    ctx.fillStyle = prefs.focusRunning ? accent : th.muted;
    ctx.fillText(prefs.focusRunning ? "ACTIVE" : "PAUSED", 248, 208);
  } else if (prefs.focusStyle === "orbital") {
    const cx = 160, cy = 120;
    ctx.beginPath(); ctx.arc(cx, cy, 104, 0, Math.PI * 2);
    ctx.strokeStyle = th.track; ctx.lineWidth = 9; ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, 104, -Math.PI / 2, -Math.PI / 2 + Math.max(0.01, st.focusProgress) * Math.PI * 2);
    ctx.strokeStyle = accent; ctx.lineWidth = 9; ctx.lineCap = "round"; ctx.stroke();

    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * Math.PI * 2 + st.focusProgress * 0.5;
      ctx.fillStyle = i % 3 === 0 ? th.major : th.minor;
      ctx.beginPath(); ctx.arc(cx + Math.cos(a) * 86, cy + Math.sin(a) * 86, i % 3 === 0 ? 2 : 1, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = th.panel;
    ctx.beginPath(); ctx.arc(cx, cy, 64, 0, Math.PI * 2); ctx.fill();
    ctx.font = '800 34px "JetBrains Mono", monospace';
    ctx.fillStyle = th.txt;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(mmss, cx, cy - 6);
    ctx.font = '700 10px "Inter", sans-serif';
    ctx.fillStyle = accent;
    ctx.fillText(prefs.focusIsBreak ? "● BREAK" : "● FOCUS", cx, cy + 24);
  } else {
    // Aero Cockpit
    const cx = 160, cy = 140, r = 114;
    const a0 = 1.05 * Math.PI, a1 = 1.95 * Math.PI;
    ctx.beginPath(); ctx.arc(cx, cy, r, a0, a1);
    ctx.strokeStyle = th.track; ctx.lineWidth = 10; ctx.lineCap = "round"; ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, r, a0, a0 + (a1 - a0) * Math.max(0.01, st.focusProgress));
    ctx.strokeStyle = accent; ctx.stroke();
    ctx.font = '800 54px "JetBrains Mono", monospace';
    ctx.fillStyle = th.txt;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(mmss, cx, 146);
    roundRectPath(ctx, 24, 204, 272, 10, 5);
    ctx.fillStyle = th.track; ctx.fill();
    roundRectPath(ctx, 24, 204, Math.max(10, 272 * st.focusProgress), 10, 5);
    ctx.fillStyle = accent; ctx.fill();
  }
}

export function renderQuoteWidget320(
  ctx: CanvasRenderingContext2D,
  prefs: WidgetStudioPrefs,
  st: AnimState,
  dt: number
): void {
  const W = 320;
  const H = 240;
  const pal = QUOTE_PALETTE_PRESETS.find((p) => p.id === prefs.quotePalette) ?? QUOTE_PALETTE_PRESETS[0]!;
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, pal.bgTop);
  bg.addColorStop(1, pal.bgBot);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const t = performance.now() * 0.001;
  if (prefs.quoteAnim === "orbital") {
    ctx.strokeStyle = hexToRgba(pal.primary, 0.25);
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.arc(160, 120, 88 + Math.sin(t * 1.4) * 5, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = hexToRgba(pal.secondary, 0.2);
    ctx.beginPath(); ctx.arc(160, 120, 58 + Math.cos(t * 1.8) * 4, 0, Math.PI * 2); ctx.stroke();
  } else if (prefs.quoteAnim === "zen") {
    for (let i = 0; i < 3; i++) {
      const rr = ((t * 26 + i * 38) % 115);
      ctx.strokeStyle = hexToRgba(pal.primary, Math.max(0.05, 0.35 * (1 - rr / 115)));
      ctx.beginPath(); ctx.arc(160, 120, 12 + rr, 0, Math.PI * 2); ctx.stroke();
    }
  } else if (prefs.quoteAnim === "ember") {
    st.embers.forEach((em) => {
      em.y -= em.vy * (dt * 60);
      if (em.y < -4) em.y = H + 4;
      ctx.fillStyle = hexToRgba(pal.primary, 0.45);
      ctx.beginPath(); ctx.arc(em.x, em.y, em.r, 0, Math.PI * 2); ctx.fill();
    });
  } else {
    for (let k = 0; k < 2; k++) {
      ctx.strokeStyle = hexToRgba(k === 0 ? pal.primary : pal.secondary, 0.24);
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      for (let x = 0; x <= W; x += 6) {
        const u = x / W;
        const py = 120 + Math.sin(u * Math.PI * 2 + t * 1.2 + k) * 32 + Math.cos(u * 4 - t) * 14;
        if (x === 0) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      ctx.stroke();
    }
  }

  const qList = prefs.quotes.length > 0 ? prefs.quotes : [{ id: "q1", text: "Quiet minds hear the signals others miss.", author: "Aether", tag: "MIND * CALM" }];
  const idx = ((prefs.quoteIndex % qList.length) + qList.length) % qList.length;
  const q = qList[idx]!;

  // Header dot + tag + counter
  ctx.fillStyle = pal.primary;
  ctx.beginPath(); ctx.arc(24, 24, 3 + Math.sin(t * 2.2) * 0.7, 0, Math.PI * 2); ctx.fill();
  ctx.font = '600 10px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.secondary;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(q.tag || "AETHER", 36, 24);
  ctx.fillStyle = pal.primary;
  ctx.textAlign = "right";
  ctx.fillText(`${String(idx + 1).padStart(2, "0")} / ${String(qList.length).padStart(2, "0")}`, W - 22, 24);

  // Word-wrapped quote body
  const fontSpec =
    prefs.quoteFont === "mono"
      ? '500 15px "JetBrains Mono", monospace'
      : prefs.quoteFont === "clean"
        ? '600 18px "Space Grotesk", "Inter", sans-serif'
        : '500 20px "Cormorant Garamond", Georgia, serif';
  ctx.font = fontSpec;
  ctx.fillStyle = "#F3F4F6";
  ctx.textAlign = "center";
  const words = q.text.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const test = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(test).width <= 264) cur = test;
    else {
      if (cur) lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  const vis = lines.slice(0, 4);
  const startY = 114 - ((vis.length - 1) * 24) / 2;
  vis.forEach((line, li) => ctx.fillText(line, 160, startY + li * 24));

  // Author row
  ctx.strokeStyle = hexToRgba(pal.primary, 0.55);
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(86, 192); ctx.lineTo(106, 192); ctx.moveTo(214, 192); ctx.lineTo(234, 192); ctx.stroke();
  ctx.font = '500 10px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.secondary;
  ctx.fillText(q.author || "Aether Companion", 160, 192);

  // Auto-cycle progress hairline
  ctx.fillStyle = "rgba(255,255,255,0.08)";
  ctx.fillRect(30, 218, W - 60, 2);
  if (prefs.quoteCycleSec > 0) {
    const prog = Math.min(1, ((Date.now() - prefs.quoteSwitchedAtMs) / (prefs.quoteCycleSec * 1000)) % 1);
    const pg = ctx.createLinearGradient(30, 218, W - 30, 218);
    pg.addColorStop(0, "transparent");
    pg.addColorStop(1, pal.primary);
    ctx.fillStyle = pg;
    ctx.fillRect(30, 218, (W - 60) * prog, 2);
  }
}

export function renderAetherFerroWidget320(
  ctx: CanvasRenderingContext2D,
  prefs: WidgetStudioPrefs,
  telem: PcTelemetryLive,
  st: AnimState,
  dt: number
): void {
  const W = 320;
  const H = 240;
  const th = AETHER_THEME_PRESETS.find((x) => x.id === prefs.aetherTheme) ?? AETHER_THEME_PRESETS[0]!;
  st.liveGpu += (telem.gpuPercent - st.liveGpu) * Math.min(1, dt * 5);
  st.liveRam += (telem.ramPercent - st.liveRam) * Math.min(1, dt * 5);
  const effTemp = Math.max(telem.cpuTempC, telem.gpuTempC) || Math.round(36 + Math.max(telem.cpuPercent, telem.gpuPercent) * 0.44);
  st.liveTemp += (effTemp - st.liveTemp) * Math.min(1, dt * 4);

  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, th.bg);
  bg.addColorStop(1, th.bg2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const t = performance.now() * 0.001;
  const comb = (telem.cpuPercent + telem.ramPercent + telem.gpuPercent) / 3;
  const mode = st.liveTemp >= 80 || comb > 80 ? "THERMAL PEAK" : comb > 55 ? "GAMING" : comb > 24 ? "AI / STUDIO" : "IDLE";

  // Top Micro-Header
  ctx.fillStyle = st.liveTemp >= 78 ? th.hot : th.primary;
  ctx.beginPath(); ctx.arc(14, 15, 3, 0, Math.PI * 2); ctx.fill();
  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillStyle = th.text;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("AETHER // FERRO", 24, 15);

  roundRectPath(ctx, 130, 8, 74, 14, 4);
  ctx.fillStyle = hexToRgba(th.secondary, 0.25);
  ctx.fill();
  ctx.strokeStyle = hexToRgba(th.secondary, 0.55);
  ctx.lineWidth = 0.8;
  ctx.stroke();
  ctx.font = '700 8.5px "JetBrains Mono", monospace';
  ctx.fillStyle = th.isLight ? th.secondary : th.text;
  ctx.textAlign = "center";
  ctx.fillText(mode, 167, 15.5);

  ctx.textAlign = "right";
  ctx.fillStyle = th.muted;
  ctx.fillText(`VRAM ${telem.vramUsedGb.toFixed(1)}G`, W - 46, 15);
  const fanK = telem.fanRpm > 0 ? (telem.fanRpm / 1000).toFixed(1) : (0.9 + ((st.liveTemp - 30) / 70) * 2.4).toFixed(1);
  ctx.fillStyle = th.text;
  ctx.fillText(`${fanK}k`, W - 12, 15);

  // Chamber 1: GPU Ferrofluid Core (cx=108, cy=90)
  const gcx = 108, gcy = 90;
  const gLoad = st.liveGpu / 100;
  ctx.save();
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = hexToRgba(th.muted, 0.28);
  ctx.beginPath(); ctx.arc(gcx, gcy, 54, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(gcx, gcy, 44, 0, Math.PI * 2); ctx.stroke();
  ctx.restore();

  // Multi-harmonic ferrofluid polar spline orb
  const orbR = 26 + gLoad * 16;
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i <= 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    const harm = Math.sin(a * 5 + t * 4) * 0.5 + Math.sin(a * 8 - t * 5.2) * 0.35 + Math.sin(a * 13 + t * 3) * 0.15;
    const rr = orbR + harm * (2.5 + gLoad * 7.5);
    const px = gcx + Math.cos(a) * rr;
    const py = gcy + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  const fGrad = ctx.createRadialGradient(gcx, gcy, 4, gcx, gcy, orbR + 12);
  fGrad.addColorStop(0, th.text);
  fGrad.addColorStop(0.5, st.liveGpu > 82 ? th.hot : th.primary);
  fGrad.addColorStop(1, hexToRgba(th.secondary, 0.35));
  ctx.fillStyle = fGrad;
  ctx.fill();
  ctx.restore();

  // Gyro ellipses
  ctx.save();
  ctx.translate(gcx, gcy);
  ctx.rotate(t * (1 + gLoad * 2));
  ctx.strokeStyle = hexToRgba(th.primary, 0.55);
  ctx.lineWidth = 1.2;
  ctx.beginPath(); ctx.ellipse(0, 0, 50, 18, 0, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = th.text;
  ctx.beginPath(); ctx.arc(50, 0, 2.5, 0, Math.PI * 2); ctx.fill();
  ctx.restore();

  ctx.textAlign = "center";
  ctx.font = '700 8px "JetBrains Mono", monospace';
  ctx.fillStyle = th.muted;
  ctx.fillText("GPU CORE", gcx, gcy - 18);
  ctx.font = '800 22px "Space Grotesk", sans-serif';
  ctx.fillStyle = th.text;
  ctx.fillText(`${Math.round(st.liveGpu)}%`, gcx, gcy + 2);
  ctx.font = '600 8.5px "JetBrains Mono", monospace';
  ctx.fillStyle = th.primary;
  ctx.fillText(`${telem.gpuClockMhz} MHz`, gcx, gcy + 18);

  // Chamber 2: Thermal Convection Capsule (x=242..286, y=34..134)
  roundRectPath(ctx, 242, 34, 44, 96, 14);
  ctx.fillStyle = hexToRgba(th.muted, 0.12);
  ctx.fill();
  ctx.strokeStyle = hexToRgba(th.muted, 0.4);
  ctx.lineWidth = 1.2;
  ctx.stroke();

  const tempFrac = Math.max(0.08, Math.min(1, (st.liveTemp - 30) / 70));
  const fillH = tempFrac * 88;
  const tCol = st.liveTemp >= 78 ? th.hot : st.liveTemp >= 60 ? th.warm : th.primary;
  ctx.save();
  roundRectPath(ctx, 244, 36, 40, 92, 12);
  ctx.clip();
  const cGrad = ctx.createLinearGradient(0, 128 - fillH, 0, 128);
  cGrad.addColorStop(0, tCol);
  cGrad.addColorStop(1, hexToRgba(th.secondary, 0.8));
  ctx.fillStyle = cGrad;
  ctx.fillRect(244, 128 - fillH, 40, fillH);
  st.heatParticles.forEach((hp) => {
    hp.y -= hp.vy * (dt * 60);
    if (hp.y < 0) hp.y = 90;
    ctx.fillStyle = hexToRgba(th.text, 0.45);
    ctx.beginPath(); ctx.arc(244 + hp.x, 38 + hp.y, hp.r, 0, Math.PI * 2); ctx.fill();
  });
  ctx.restore();

  ctx.font = '700 15px "Space Grotesk", sans-serif';
  ctx.fillStyle = th.text;
  ctx.textAlign = "center";
  ctx.fillText(`${Math.round(st.liveTemp)}°C`, 264, 144);
  ctx.font = '600 8px "JetBrains Mono", monospace';
  ctx.fillStyle = tCol;
  ctx.fillText(st.liveTemp >= 78 ? "HOT" : st.liveTemp >= 60 ? "WARM" : "OPTIMAL", 264, 156);

  // Chamber 3: 2x16 Isometric Memory Matrix
  ctx.textAlign = "left";
  ctx.font = '700 9px "JetBrains Mono", monospace';
  ctx.fillStyle = th.muted;
  ctx.fillText(`MEMORY LATTICE  •  ${Math.round(st.liveRam)}% (${telem.ramUsedGb.toFixed(1)}/${telem.ramTotalGb.toFixed(0)}G)`, 16, 174);
  const actCells = Math.round((st.liveRam / 100) * 32);
  for (let i = 0; i < 32; i++) {
    const row = Math.floor(i / 16);
    const col = i % 16;
    const bx = 16 + col * 18.2;
    const by = 186 + row * 20;
    const on = i < actCells;
    roundRectPath(ctx, bx, by, 14, 14, 3);
    ctx.fillStyle = on ? (col > 11 ? th.secondary : th.primary) : hexToRgba(th.muted, 0.16);
    ctx.fill();
  }
}

export function renderMApexWidget320(
  ctx: CanvasRenderingContext2D,
  prefs: WidgetStudioPrefs,
  telem: PcTelemetryLive,
  st: AnimState,
  dt: number
): void {
  const W = 320;
  const H = 240;
  const pal = M_APEX_PALETTES.find((p) => p.id === prefs.mApexPalette) ?? M_APEX_PALETTES[0]!;
  st.liveCpu += (telem.cpuPercent - st.liveCpu) * Math.min(1, dt * 6);
  st.liveRam += (telem.ramPercent - st.liveRam) * Math.min(1, dt * 6);
  st.liveGpu += (telem.gpuPercent - st.liveGpu) * Math.min(1, dt * 6);
  st.peakCpu = Math.max(st.peakCpu - dt * 6.5, st.liveCpu);
  st.peakGpu = Math.max(st.peakGpu - dt * 6.5, st.liveGpu);

  const bg = ctx.createRadialGradient(W / 2, H / 2 - 10, 12, W / 2, H / 2, 195);
  bg.addColorStop(0, pal.bgInner);
  bg.addColorStop(1, pal.bg);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Diagonal Forged Carbon Weave
  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 0.8;
  for (let x = -H; x < W + H; x += 14) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + H * 0.55, H); ctx.stroke();
  }

  // Top Shift Header
  drawMStripe(ctx, 12, 10, pal.sky, pal.blue, pal.red);
  const comb = (st.liveCpu + st.liveRam + st.liveGpu) / 3;
  const modeLbl = comb > 76 ? "M-TRACK" : comb > 46 ? "SPORT" : comb > 20 ? "COMFORT" : "ECO";
  ctx.font = '700 10px "Rajdhani", "Space Grotesk", sans-serif';
  ctx.fillStyle = pal.text;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(modeLbl, 32, 16);

  const litShift = Math.round((comb / 100) * 12);
  const flash = comb > 88 && (Math.floor(performance.now() / 150) % 2 === 1);
  for (let i = 0; i < 12; i++) {
    const col = !flash && i < litShift ? (i < 4 ? pal.sky : i < 8 ? pal.blue : pal.red) : pal.grid;
    roundRectPath(ctx, 96 + i * 11, 11, 8, 8, 2);
    ctx.fillStyle = col;
    ctx.fill();
  }
  const effTemp = Math.max(telem.cpuTempC, telem.gpuTempC) || Math.round(38 + Math.max(st.liveCpu, st.liveGpu) * 0.44);
  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillStyle = effTemp >= 80 ? pal.red : pal.text;
  ctx.textAlign = "right";
  ctx.fillText(`${effTemp}°C`, W - 12, 16);

  // Swept Tachometer Wings (Left CPU / Right GPU, 18 blades)
  const drawWing = (side: "left" | "right", val: number, peak: number, col: string) => {
    const lit = Math.round((val / 100) * 18);
    const pkIdx = Math.round((peak / 100) * 18);
    for (let i = 0; i < 18; i++) {
      const y = 172 - i * 7.2;
      const curve = Math.sin((i / 17) * Math.PI) * 14;
      const bw = 20;
      const bx = side === "left" ? 12 + curve * 0.4 : W - 12 - bw - curve * 0.4;
      ctx.fillStyle = i < lit ? col : i === pkIdx ? "#FFFFFF" : pal.grid;
      roundRectPath(ctx, bx, y, bw, 4.4, 1.5);
      ctx.fill();
    }
  };
  drawWing("left", st.liveCpu, st.peakCpu, pal.sky);
  drawWing("right", st.liveGpu, st.peakGpu, pal.red);

  ctx.textAlign = "center";
  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.sky;
  ctx.fillText("CPU", 68, 88);
  ctx.font = '700 24px "Rajdhani", "Space Grotesk", sans-serif';
  ctx.fillStyle = pal.text;
  ctx.fillText(`${Math.round(st.liveCpu)}%`, 68, 110);
  ctx.font = '500 8.5px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.muted;
  ctx.fillText(`${telem.cpuGhz.toFixed(1)}G • ${telem.cpuTempC || effTemp}°`, 68, 132);

  ctx.font = '700 10px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.red;
  ctx.fillText("GPU", 252, 88);
  ctx.font = '700 24px "Rajdhani", "Space Grotesk", sans-serif';
  ctx.fillStyle = pal.text;
  ctx.fillText(`${Math.round(st.liveGpu)}%`, 252, 110);
  ctx.font = '500 8.5px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.muted;
  ctx.fillText(`${telem.gpuTempC || effTemp}° • ${telem.gpuPowerW}W`, 252, 132);

  // Center RAM M-Hex Core
  const hcx = 160, hcy = 111, hr = 42;
  const hexPath = (rad: number) => {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3 - Math.PI / 6;
      const hx = hcx + Math.cos(a) * rad;
      const hy = hcy + Math.sin(a) * (rad * 1.08);
      if (i === 0) ctx.moveTo(hx, hy);
      else ctx.lineTo(hx, hy);
    }
    ctx.closePath();
  };
  hexPath(hr + 5);
  ctx.strokeStyle = hexToRgba(pal.sky, 0.35);
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.save();
  hexPath(hr);
  ctx.fillStyle = pal.bgInner;
  ctx.fill();
  ctx.clip();
  const ramFrac = Math.max(0.05, Math.min(1, st.liveRam / 100));
  const topY = hcy + hr - ramFrac * (hr * 2);
  const tt = performance.now() * 0.004;
  ctx.fillStyle = pal.blue;
  ctx.beginPath();
  ctx.moveTo(hcx - hr, hcy + hr + 4);
  for (let x = hcx - hr; x <= hcx + hr; x += 4) {
    ctx.lineTo(x, topY + Math.sin(x * 0.1 + tt) * 3);
  }
  ctx.lineTo(hcx + hr, hcy + hr + 4);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  hexPath(hr);
  ctx.strokeStyle = pal.sky;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.font = '700 9px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.muted;
  ctx.fillText("RAM", hcx, hcy - 18);
  ctx.font = '700 22px "Rajdhani", "Space Grotesk", sans-serif';
  ctx.fillStyle = "#FFFFFF";
  ctx.fillText(`${Math.round(st.liveRam)}%`, hcx, hcy + 1);
  ctx.font = '500 8.5px "JetBrains Mono", monospace';
  ctx.fillStyle = pal.text;
  ctx.fillText(`${telem.ramUsedGb.toFixed(1)}/${telem.ramTotalGb.toFixed(0)}G`, hcx, hcy + 21);

  // Bottom Tri-Trace Horizon Ribbon
  roundRectPath(ctx, 14, 192, W - 28, 38, 6);
  ctx.fillStyle = pal.bgInner;
  ctx.fill();
  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.stroke();

  const drawTrace = (vals: number[], col: string) => {
    if (vals.length < 2) return;
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    vals.forEach((v, idx) => {
      const px = 20 + (idx / Math.max(1, vals.length - 1)) * (W - 40);
      const py = 226 - (Math.max(0, Math.min(100, v)) / 100) * 30;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
  };
  drawTrace(telem.history.ram, pal.blue);
  drawTrace(telem.history.cpu, pal.sky);
  drawTrace(telem.history.gpu, pal.red);
}

/**
 * Main entrypoint for 320x256 (160x128 2x scaled) or 160x128 thumbnail studio canvases.
 */
export function renderStudioWidgetOnCanvas(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  widgetId: string,
  prefs: WidgetStudioPrefs,
  telem: PcTelemetryLive,
  cacheKeyObj: object
): void {
  const st = getAnim(cacheKeyObj);
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const dt = Math.min(0.08, Math.max(0.004, (now - st.lastMs) / 1000));
  st.lastMs = now;

  ctx.save();
  // Map 320x240 studio coordinates smoothly inside the 160x128 (5:4) TFT aspect
  const sx = canvasW / 320;
  const sy = canvasH / 240;
  ctx.scale(sx, sy);

  if (widgetId === "widget-clock-01" || widgetId === "widget-analog-clock-01") {
    renderClockWidget320(ctx, prefs, telem, st, widgetId);
  } else if (widgetId === "widget-focus-04") {
    renderFocusWidget320(ctx, prefs, st, dt);
  } else if (widgetId === "widget-hydration-02") {
    renderHydrationWidget320(ctx, prefs, st, dt);
  } else if (widgetId === "widget-quote-05") {
    renderQuoteWidget320(ctx, prefs, st, dt);
  } else if (widgetId === "widget-aether-ferro-06") {
    renderAetherFerroWidget320(ctx, prefs, telem, st, dt);
  } else if (widgetId === "widget-m-apex-07") {
    renderMApexWidget320(ctx, prefs, telem, st, dt);
  }
  ctx.restore();
}
