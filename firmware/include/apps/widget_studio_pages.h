#pragma once

#include <cstdint>
#include <cstddef>
#include "apps/app_page.h"
#include "apps/builtin_pages.h"
#include "hal/psram_allocator.h"
#include "agentic/telemetry_types.h"

namespace petbot::firmware::apps {

using petbot::hal::Canvas128x160;

// ============================================================================
// Style & Theme Enumerations Matching HTML Studios & Companion App
// ============================================================================

enum class ClockFaceStyle : uint8_t {
    // 5 Digital Clock Studio Concepts + 3 Apex/Pulse/Cyber Digital+Timer Styles
    Phosphor    = 0,  // "phosphor" - VFD Fluorescent Grid (#40F9D2 / #FF6B4A)
    Mercury     = 1,  // "mercury"  - Liquid Bezier Morph (#7B6FFF / #F5F7FA)
    Kinetik     = 2,  // "kinetik"  - Swiss Brutalist 68/32 Split (#FF4D00)
    Quantum     = 3,  // "quantum"  - Champagne Gold Micro-Tile Matrix (#F2C97D)
    Chroma      = 4,  // "chroma"   - Optical Prism Cyan/Rose Refraction
    ApexDigital = 5,  // "apex"     - M-Telemetry Perimeter + RPM Bar
    PulseRoller = 6,  // "pulse"    - Split-Flap Telemetry Roller
    CyberRuler  = 7,  // "cyber"    - Minimal Digits + Optical Encoder Ruler
    // 5 Minimalist Analog Clock Concepts
    Orbita      = 8,  // "orbita"       - Planetary Eclipse Horology
    KineticDrum = 9,  // "kinetic_drum" - Rotating Concentric Vernier Drums
    Horizon     = 10, // "horizon"      - Proximity-Lit Blades + Sine Horizon
    Chromatic   = 11, // "chromatic"    - Klein Cobalt Sector + Coral Ring
    Squircle    = 12, // "squircle"     - Stadium Ripple + Champagne Gold Needles
};

enum class AnalogPhysicsMode : uint8_t {
    Silk = 0,
    SpringMech = 1,
    Chrono5Hz = 2,
};

enum class FocusTimerStyle : uint8_t {
    ChronoDial   = 0, // "chrono"
    OrbitalGauge = 1, // "orbital"
    AeroCockpit  = 2, // "aero"
    ApexDigital  = 3, // "apex"
    PulseRoller  = 4, // "pulse"
    CyberRuler   = 5, // "cyber"
};

enum class FocusThemeId : uint8_t {
    Stealth = 0, // "stealth" - Black / Crimson Red / Electric Blue
    Racing  = 1, // "racing"  - Dual-Zone Split Red & Blue Ticks
    Cobalt  = 2, // "cobalt"  - Deep Navy Track / Blue Focus
    Swiss   = 3, // "swiss"   - Light White Dial / High-Contrast Black
};

enum class QuoteAnimStyle : uint8_t {
    AetherRibbon = 0, // "aether"
    OrbitalHalo  = 1, // "orbital"
    ZenRipples   = 2, // "zen"
    EmberDrift   = 3, // "ember"
};

enum class QuotePaletteId : uint8_t {
    Amber = 0, // "amber" - #f5b873 / #d8e6f2
    Cyan  = 1, // "cyan"  - #67e8f9 / #e0f2fe
    Lunar = 2, // "lunar" - #e5e7eb / #9ca3af
    Sage  = 3, // "sage"  - #6ee7b7 / #a7f3d0
};

enum class TelemetryHudStyle : uint8_t {
    MApex       = 0, // "m_apex"       - BMW M Cockpit Wing Gauges + M-Hex RAM
    AetherFerro = 1, // "aether_ferro" - Ferrofluid Core + Thermal Tube + Matrix
    Classic     = 2, // "classic"      - Compact Monochrome Sparkline HUD
};

/**
 * Persistent Visual & Interactive Configuration for all Built-in Studios
 */
struct WidgetStudioConfig {
    uint32_t magic{0x57535432}; // "WST2"
    ClockFaceStyle clockStyle{ClockFaceStyle::Phosphor};
    bool clock24H{true};
    bool digitalTimerMode{false}; // false=Clock, true=Timer when using Apex/Pulse/Cyber
    AnalogPhysicsMode analogPhysics{AnalogPhysicsMode::Silk};

    FocusTimerStyle focusStyle{FocusTimerStyle::ChronoDial};
    FocusThemeId focusTheme{FocusThemeId::Stealth};
    bool focusQuartz1Hz{false};

    QuoteAnimStyle quoteAnim{QuoteAnimStyle::AetherRibbon};
    QuotePaletteId quotePalette{QuotePaletteId::Amber};
    uint16_t quoteCycleSec{10};

    TelemetryHudStyle telemetryStyle{TelemetryHudStyle::MApex};
    uint8_t telemetryPaletteIdx{0}; // 0..3 for M-Apex & Aether Ferro themes
};

class WidgetStudioConfigStore {
public:
    static WidgetStudioConfigStore& instance() noexcept;

    void init() noexcept;
    [[nodiscard]] const WidgetStudioConfig& get() const noexcept { return config_; }
    void update(const WidgetStudioConfig& next) noexcept;
    void save() noexcept;

    // String <-> Enum parsers matching HTML/Companion IDs
    static ClockFaceStyle parseClockStyle(const char* name) noexcept;
    static const char* clockStyleToName(ClockFaceStyle s) noexcept;
    static AnalogPhysicsMode parseAnalogPhysics(const char* name) noexcept;
    static FocusTimerStyle parseFocusStyle(const char* name) noexcept;
    static const char* focusStyleToName(FocusTimerStyle s) noexcept;
    static FocusThemeId parseFocusTheme(const char* name) noexcept;
    static const char* focusThemeToName(FocusThemeId t) noexcept;
    static QuoteAnimStyle parseQuoteAnim(const char* name) noexcept;
    static const char* quoteAnimToName(QuoteAnimStyle a) noexcept;
    static QuotePaletteId parseQuotePalette(const char* name) noexcept;
    static const char* quotePaletteToName(QuotePaletteId p) noexcept;
    static TelemetryHudStyle parseTelemetryStyle(const char* name) noexcept;
    static const char* telemetryStyleToName(TelemetryHudStyle s) noexcept;
    static uint8_t parseTelemetryPalette(const char* name) noexcept;

private:
    WidgetStudioConfigStore() noexcept = default;
    WidgetStudioConfig config_{};
    bool initialized_{false};
};

// ============================================================================
// High-Precision 160x128 RGB565 Vector & Animation Renderer
// ============================================================================
class WidgetStudioRenderer {
public:
    static void renderClockStudio(
        Canvas128x160& canvas,
        uint32_t nowMs,
        uint8_t hours24,
        uint8_t minutes,
        uint8_t seconds,
        uint16_t subMs,
        const char* dateLabel,
        int8_t weatherTempC,
        bool hasWeather,
        bool isPomodoroRunning,
        uint16_t pomoRemainingSec,
        uint16_t pomoTotalSec
    ) noexcept;

    static void renderFocusStudio(
        Canvas128x160& canvas,
        uint32_t nowMs,
        PomodoroPhase phase,
        uint16_t remainingSec,
        uint16_t totalPhaseSec,
        bool isRunning,
        uint8_t completedSessionsInSet,
        bool celebrationActive
    ) noexcept;

    static void renderTelemetryStudio(
        Canvas128x160& canvas,
        uint32_t nowMs,
        const petbot::firmware::agentic::PcTelemetryData& telem
    ) noexcept;
};

// ============================================================================
// New Built-in Page: Hydration Fluid Studio ("hydration")
// ============================================================================
struct HydrationStateFile {
    uint32_t magic{0x48594431}; // "HYD1"
    uint16_t totalMl{1000};
    uint16_t targetMl{3000};
    uint16_t cupMl{250};
    uint8_t reminderMin{45};
    uint32_t dateKey{0};
    uint16_t entryCount{0};
    uint16_t recentCups[12]{0};
};

class HydrationPage : public IAppPage {
public:
    HydrationPage() noexcept;
    ~HydrationPage() override = default;

    [[nodiscard]] const char* getPageId() const noexcept override { return "hydration"; }
    [[nodiscard]] const char* getPageTitle() const noexcept override { return "Hydration"; }

    void onEnter() override;
    void onExit() override;
    void onTouchGesture(TouchGestureType gesture) override;
    void update(uint32_t nowMs, float dt) override;
    void render(Canvas128x160& canvas) override;

    bool logCup(int16_t deltaMl = 0) noexcept;
    bool undoLast() noexcept;
    void resetToday() noexcept;
    void configure(uint16_t targetMl, uint16_t cupMl, uint8_t reminderMin, uint16_t totalMl, uint32_t dateKey = 0) noexcept;
    void setReminderActive(bool active) noexcept { reminderActive_ = active; }
    [[nodiscard]] const HydrationStateFile& getState() const noexcept { return state_; }

private:
    static constexpr size_t NUM_SPRINGS = 28;
    void triggerSplash(float xNorm, float impulse) noexcept;
    void loadState() noexcept;
    void saveState() noexcept;

    HydrationStateFile state_{};
    float levelRatio_{0.33f};
    float springsH_[NUM_SPRINGS]{0};
    float springsV_[NUM_SPRINGS]{0};
    float dropY_{-10.0f};
    float dropVy_{0.0f};
    bool dropActive_{false};
    bool reminderActive_{false};
    uint32_t lastDrinkMs_{0};
    uint32_t lastGoalChimeMs_{0};
};

// ============================================================================
// New Built-in Page: Aether Quote Studio ("quotes")
// ============================================================================
struct QuoteItem {
    char text[96]{0};
    char author[28]{0};
    char tag[24]{0};
};

struct QuoteStateFile {
    uint32_t magic{0x51555431}; // "QUT1"
    uint8_t count{4};
    uint8_t currentIndex{0};
    QuoteItem items[8]{};
};

class QuotePage : public IAppPage {
public:
    QuotePage() noexcept;
    ~QuotePage() override = default;

    [[nodiscard]] const char* getPageId() const noexcept override { return "quotes"; }
    [[nodiscard]] const char* getPageTitle() const noexcept override { return "Quotes"; }

    void onEnter() override;
    void onExit() override;
    void onTouchGesture(TouchGestureType gesture) override;
    void update(uint32_t nowMs, float dt) override;
    void render(Canvas128x160& canvas) override;

    void nextQuote() noexcept;
    void prevQuote() noexcept;
    void setIndex(uint8_t idx) noexcept;
    void syncQuotes(const QuoteItem* items, uint8_t count, uint8_t activeIdx) noexcept;
    [[nodiscard]] const QuoteStateFile& getState() const noexcept { return quotes_; }

private:
    void seedDefaults() noexcept;
    void loadState() noexcept;
    void saveState() noexcept;

    QuoteStateFile quotes_{};
    uint32_t lastSwitchMs_{0};
    float phase_{0.0f};
};

} // namespace petbot::firmware::apps
