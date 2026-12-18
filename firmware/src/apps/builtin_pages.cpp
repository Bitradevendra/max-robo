/**
 * Built-In Offline Applications for 128x160 Display Carousel
 * 
 * 100% complete C++20 implementation of:
 * - PetHomePage
 * - ClockWeatherPage
 * - PomodoroPage
 * - QuickNotesPage
 * - HabitTrackerPage
 */
#include "apps/builtin_pages.h"
#include "ui/ui_manager.h"
#include <cstdio>
#include <cstring>
#include <cctype>
#include <cmath>
#include <algorithm>

#ifdef ESP32
#include <Arduino.h>
#else
#include <ctime>
inline uint32_t millis() { return 0; }
#endif

namespace petbot::firmware::apps {

// ============================================================================
// Helper Utilities
// ============================================================================

namespace {

inline void formatTimeDigits(uint32_t totalSec, char* outBuffer, size_t maxLen) noexcept {
    const uint32_t m = totalSec / 60;
    const uint32_t s = totalSec % 60;
    snprintf(outBuffer, maxLen, "%02u:%02u", static_cast<unsigned>(m), static_cast<unsigned>(s));
}

inline bool containsIgnoreCase(const char* haystack, const char* needle) noexcept {
    if (haystack == nullptr || needle == nullptr || needle[0] == '\0') return false;
    const size_t hLen = std::strlen(haystack);
    const size_t nLen = std::strlen(needle);
    if (nLen > hLen) return false;

    for (size_t i = 0; i <= hLen - nLen; ++i) {
        size_t j = 0;
        while (j < nLen &&
               std::tolower(static_cast<unsigned char>(haystack[i + j])) ==
               std::tolower(static_cast<unsigned char>(needle[j]))) {
            ++j;
        }
        if (j == nLen) return true;
    }
    return false;
}

inline bool equalsIgnoreCase(const char* a, const char* b) noexcept {
    if (a == nullptr || b == nullptr) return false;
    while (*a && *b) {
        if (std::tolower(static_cast<unsigned char>(*a)) != std::tolower(static_cast<unsigned char>(*b))) {
            return false;
        }
        ++a;
        ++b;
    }
    return *a == *b;
}

} // namespace

// ============================================================================
// Page 1: PetHomePage Implementation
// ============================================================================

void PetHomePage::onEnter() {
    showStatusOverlay_ = false;
    winkExpiresMs_ = 0;
    ExpressionEngine::instance().setEmotion(EmotionId::Idle);
}

void PetHomePage::onExit() {
    showStatusOverlay_ = false;
    winkExpiresMs_ = 0;
}

void PetHomePage::onTouchGesture(TouchGestureType gesture) {
    if (showStatusOverlay_) {
        // Any tap closes the status overlay
        showStatusOverlay_ = false;
        AudioHal::instance().playProceduralSound(SoundId::Tick);
        return;
    }

    if (gesture == TouchGesture::LeftTap) {
        // Left Ear Tap: Playful left wink
        winkExpiresMs_ = millis() + 320;
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::RightTap) {
        // Right Ear Tap: Curious head tilt and beep
        ExpressionEngine::instance().setEmotion(EmotionId::Curious);
        AudioHal::instance().playProceduralSound(SoundId::CuriousBeep);
    } else if (gesture == TouchGesture::SideTap) {
        // Side Flank Tap: Toggle mood summary card
        showStatusOverlay_ = true;
        statusOverlayStartMs_ = millis();
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::SideLongPress) {
        // Side Flank Hold: Toggle Sleep mode
        if (ExpressionEngine::instance().getEmotion() == EmotionId::Sleepy) {
            ExpressionEngine::instance().setEmotion(EmotionId::Happy);
        } else {
            ExpressionEngine::instance().setEmotion(EmotionId::Sleepy);
        }
        AudioHal::instance().playProceduralSound(SoundId::Chirp);
    } else if (gesture == TouchGesture::RightPinchTap) {
        // Right Pinch (Ear + Flank): Playful petting chuckling
        ExpressionEngine::instance().onPettingGesture();
        AudioHal::instance().playProceduralSound(SoundId::Purr);
    } else if (gesture == TouchGesture::SingleTap) {
        // Cycle playful micro-interactions
        microInteractionIndex_ = (microInteractionIndex_ + 1) % 3;

        switch (microInteractionIndex_) {
            case 0: {
                // Playful wink: close left eyelid briefly, smile warmly
                winkExpiresMs_ = millis() + 320;
                AudioHal::instance().playProceduralSound(SoundId::Tick);
                break;
            }
            case 1: {
                // Curious tilt: head tilt and inquisitive beep
                ExpressionEngine::instance().setEmotion(EmotionId::Curious);
                AudioHal::instance().playProceduralSound(SoundId::CuriousBeep);
                break;
            }
            case 2:
            default: {
                // Happy bounce + chirp
                ExpressionEngine::instance().setEmotion(EmotionId::Happy);
                AudioHal::instance().playProceduralSound(SoundId::HappyTrill);
                AudioHal::instance().playProceduralSound(SoundId::Chirp);
                break;
            }
        }
    } else if (gesture == TouchGesture::LongPress ||
               gesture == TouchGesture::LeftLongPress ||
               gesture == TouchGesture::RightLongPress) {
        // Open quick OFFLINE status/mood summary overlay (long-press only; clean Pet Face on startup)
        showStatusOverlay_ = true;
        statusOverlayStartMs_ = millis();
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    }
}

void PetHomePage::update(uint32_t nowMs, float dt) {
    (void)dt;

    if (winkExpiresMs_ > 0 && nowMs >= winkExpiresMs_) {
        winkExpiresMs_ = 0;
        ExpressionEngine::instance().setEmotion(EmotionId::Idle);
    }

    if (showStatusOverlay_ && (nowMs - statusOverlayStartMs_ >= 5000)) {
        showStatusOverlay_ = false;
    }
}

void PetHomePage::render(Canvas128x160& canvas) {
    // 1. Clean full-screen living expression engine face (White background, black eyes/mouth, pink blush)
    canvas.clear(colors::White);
    ExpressionEngine::instance().render(canvas);

    // Apply active playful wink if active
    if (winkExpiresMs_ > 0) {
        // Wink left eye: erase eye with white and draw crisp black horizontal slit
        constexpr int16_t lx = 52;
        constexpr int16_t ly = 56;
        canvas.fillRect(lx - 15, ly - 17, 30, 34, colors::White);
        canvas.drawFastHLine(lx - 11, ly, 22, colors::Black);
        canvas.drawFastHLine(lx - 9, ly + 1, 18, colors::Black);
    }

    // 2. Quick status/mood summary card only if explicitly triggered via Side Tap / Long Press
    if (showStatusOverlay_) {
        renderStatusSummaryOverlay(canvas, millis());
    }
}

void PetHomePage::renderTopStatusBar(Canvas128x160& canvas, uint32_t nowMs) noexcept {
    // Preserved helper (intentionally not drawn on PetHomePage so face stays clean)
    ui::UIManager::instance().drawTopStatusBar(canvas, nowMs);
}

void PetHomePage::renderStatusSummaryOverlay(Canvas128x160& canvas, uint32_t nowMs) noexcept {
    (void)nowMs;
    constexpr int16_t CARD_X = 20;
    constexpr int16_t CARD_Y = 14;
    constexpr int16_t CARD_W = 120;
    constexpr int16_t CARD_H = 100;

    // Classic crisp white modal card with black border
    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 6, colors::White);
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 6, colors::Black);

    // Card Header
    canvas.drawText(CARD_X + 26, CARD_Y + 8, "LOBO MOOD", colors::Black, colors::White, 1, true);
    canvas.drawFastHLine(CARD_X + 8, CARD_Y + 18, CARD_W - 16, colors::LightGray);

    // 1. Affection Metric
    const uint8_t aff = ExpressionEngine::instance().getAffectionLevel();
    char affStr[24]{0};
    snprintf(affStr, sizeof(affStr), "Affection: %u%%", aff);
    canvas.drawText(CARD_X + 10, CARD_Y + 24, affStr, colors::Black, colors::White, 1, true);
    // Gauge bar (Pure B&W)
    canvas.drawRect(CARD_X + 10, CARD_Y + 34, 100, 5, colors::LightGray);
    canvas.fillRect(CARD_X + 11, CARD_Y + 35, static_cast<int16_t>((aff * 98) / 100), 3, colors::Black);

    // 2. Energy Metric
    const uint8_t nrg = ExpressionEngine::instance().getEnergyLevel();
    char nrgStr[24]{0};
    snprintf(nrgStr, sizeof(nrgStr), "Energy:    %u%%", nrg);
    canvas.drawText(CARD_X + 10, CARD_Y + 44, nrgStr, colors::Black, colors::White, 1, true);
    canvas.drawRect(CARD_X + 10, CARD_Y + 54, 100, 5, colors::LightGray);
    canvas.fillRect(CARD_X + 11, CARD_Y + 55, static_cast<int16_t>((nrg * 98) / 100), 3, colors::Black);

    // 3. Uptime & Focus State
    const uint32_t uptimeM = millis() / 60000;
    char upStr[24]{0};
    snprintf(upStr, sizeof(upStr), "Uptime:    %u min", static_cast<unsigned>(uptimeM));
    canvas.drawText(CARD_X + 10, CARD_Y + 61, upStr, colors::DarkGray, colors::White, 1, true);
    canvas.drawText(CARD_X + 10, CARD_Y + 72, "Focus:     Ready", colors::DarkGray, colors::White, 1, true);

    // Dismiss footer
    canvas.drawText(CARD_X + 20, CARD_Y + 87, "[ Tap: Close ]", colors::Gray, colors::White, 1, true);
}

// ============================================================================
// Page 2: ClockWeatherPage Implementation
// ============================================================================

ClockWeatherPage::ClockWeatherPage() noexcept {
    loadWeatherState();
}

void ClockWeatherPage::onEnter() {
}

void ClockWeatherPage::onExit() {
}

void ClockWeatherPage::onTouchGesture(TouchGestureType gesture) {
    if (gesture == TouchGesture::SingleTap ||
        gesture == TouchGesture::SideTap ||
        gesture == TouchGesture::LeftTap) {
        // Toggle Minimalist Digital vs Swiss Analog Watch Face
        clockMode_ = (clockMode_ == 0) ? 1 : 0;
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::RightTap ||
               gesture == TouchGesture::DualTap ||
               gesture == TouchGesture::LongPress ||
               gesture == TouchGesture::RightLongPress ||
               gesture == TouchGesture::SideLongPress) {
        // Right Tap / Dual Tap: Cycle weather condition
        const uint8_t nextCond = (static_cast<uint8_t>(weather_.condition) + 1) % 4;
        weather_.condition = static_cast<WeatherCondition>(nextCond);
        saveWeatherState();
        AudioHal::instance().playProceduralSound(SoundId::Chirp);
    }
}

void ClockWeatherPage::update(uint32_t nowMs, float dt) {
    (void)nowMs;
    (void)dt;
}

void ClockWeatherPage::render(Canvas128x160& canvas) {
    canvas.clear(colors::Black);

    if (clockMode_ == 0) {
        renderDigitalClock(canvas, millis());
    } else {
        renderAnalogClock(canvas, millis());
    }
}

void ClockWeatherPage::renderDigitalClock(Canvas128x160& canvas, uint32_t nowMs) noexcept {
    const int64_t rawSec = static_cast<int64_t>(nowMs / 1000) + static_cast<int64_t>(epochOffsetSec_) + static_cast<int64_t>(tzOffsetSec_);
    const uint32_t totalSec = static_cast<uint32_t>((rawSec % 86400 + 86400) % 86400);
    const uint32_t hh = (totalSec / 3600) % 24;
    const uint32_t mm = (totalSec / 60) % 60;
    const uint32_t ss = totalSec % 60;

    // 1. Editorial header strip (City right-aligned)
    canvas.drawText(10, 8, "CLOCK", colors::Gray, colors::Black, 1, true);
    const size_t cityLen = std::strlen(weather_.city);
    const int16_t cityX = std::max<int16_t>(64, 150 - static_cast<int16_t>(cityLen * 6));
    canvas.drawText(cityX, 8, weather_.city, colors::LightGray, colors::Black, 1, true);

    // 2. Hero Typography HH:MM (scale 3 = 90x24px)
    char hmStr[8]{0};
    snprintf(hmStr, sizeof(hmStr), "%02u:%02u", static_cast<unsigned>(hh), static_cast<unsigned>(mm));
    canvas.drawText(10, 20, hmStr, colors::White, colors::Black, 3, true);

    // 3. Crisp seconds badge on right of hero clock
    char secStr[6]{0};
    snprintf(secStr, sizeof(secStr), ":%02u", static_cast<unsigned>(ss));
    canvas.drawRoundRect(110, 21, 36, 15, 2, Canvas128x160::colorRGB(64, 64, 64));
    canvas.drawText(119, 25, secStr, colors::White, colors::Black, 1, true);
    canvas.drawText(113, 39, "L:DIAL", colors::Gray, colors::Black, 1, true);

    // 4. Date strip & hairline divider
    canvas.drawText(10, 50, dateLabel_, colors::LightGray, colors::Black, 1, true);
    canvas.drawFastHLine(10, 62, 140, Canvas128x160::colorRGB(44, 44, 44));

    // 5. Monochrome Bento Weather Card
    renderWeatherCard(canvas, 68);
}

void ClockWeatherPage::renderAnalogClock(Canvas128x160& canvas, uint32_t nowMs) noexcept {
    constexpr int16_t CX = 52;
    constexpr int16_t CY = 64;
    constexpr int16_t R  = 42;

    // Swiss monochrome watch dial & bezel
    canvas.fillCircle(CX, CY, R, Canvas128x160::colorRGB(14, 14, 14));
    canvas.drawCircle(CX, CY, R, colors::White);
    canvas.drawCircle(CX, CY, R - 1, Canvas128x160::colorRGB(56, 56, 56));

    // 12 precision hour tick marks
    for (int h = 0; h < 12; ++h) {
        const float angle = static_cast<float>(h) * (3.14159265f / 6.0f);
        const int16_t x1 = CX + static_cast<int16_t>(cosf(angle) * static_cast<float>(R - 2));
        const int16_t y1 = CY + static_cast<int16_t>(sinf(angle) * static_cast<float>(R - 2));
        const bool cardinal = (h % 3 == 0);
        const int16_t tickLen = cardinal ? 6 : 2;
        const int16_t x2 = CX + static_cast<int16_t>(cosf(angle) * static_cast<float>(R - 2 - tickLen));
        const int16_t y2 = CY + static_cast<int16_t>(sinf(angle) * static_cast<float>(R - 2 - tickLen));
        canvas.drawLine(x1, y1, x2, y2, cardinal ? colors::White : colors::Gray);
    }

    const int64_t rawSec = static_cast<int64_t>(nowMs / 1000) + static_cast<int64_t>(epochOffsetSec_) + static_cast<int64_t>(tzOffsetSec_);
    const uint32_t totalSec = static_cast<uint32_t>((rawSec % 86400 + 86400) % 86400);
    const uint32_t hh24 = (totalSec / 3600) % 24;
    const uint32_t mm = (totalSec / 60) % 60;
    const float secFrac = static_cast<float>((totalSec % 60)) + (static_cast<float>(nowMs % 1000) / 1000.0f);
    const float minVal  = static_cast<float>(mm) + secFrac / 60.0f;
    const float hourVal = static_cast<float>((totalSec / 3600) % 12) + minVal / 60.0f;

    // Hour hand (length 20px, pure white)
    const float hAngle = (hourVal * (3.14159265f / 6.0f)) - 1.5707963f;
    const int16_t hx = CX + static_cast<int16_t>(cosf(hAngle) * 20.0f);
    const int16_t hy = CY + static_cast<int16_t>(sinf(hAngle) * 20.0f);
    canvas.drawLine(CX, CY, hx, hy, colors::White);
    canvas.drawLine(CX + 1, CY, hx + 1, hy, colors::White);

    // Minute hand (length 31px, crisp white)
    const float mAngle = (minVal * (3.14159265f / 30.0f)) - 1.5707963f;
    const int16_t mx = CX + static_cast<int16_t>(cosf(mAngle) * 31.0f);
    const int16_t my = CY + static_cast<int16_t>(sinf(mAngle) * 31.0f);
    canvas.drawLine(CX, CY, mx, my, colors::White);

    // Sweeping second hand (length 35px, silver-gray)
    const float sAngle = (secFrac * (3.14159265f / 30.0f)) - 1.5707963f;
    const int16_t sx = CX + static_cast<int16_t>(cosf(sAngle) * 35.0f);
    const int16_t sy = CY + static_cast<int16_t>(sinf(sAngle) * 35.0f);
    canvas.drawLine(CX, CY, sx, sy, colors::LightGray);

    // Minimalist white hub with black pin
    canvas.fillCircle(CX, CY, 3, colors::White);
    canvas.drawPixel(CX, CY, colors::Black);

    // Right Column: Compact digital time + weather readout
    char hmMini[8]{0};
    snprintf(hmMini, sizeof(hmMini), "%02u:%02u", static_cast<unsigned>(hh24), static_cast<unsigned>(mm));
    canvas.drawText(104, 22, hmMini, colors::LightGray, colors::Black, 1, true);
    canvas.drawFastHLine(104, 34, 46, Canvas128x160::colorRGB(44, 44, 44));

    char wthrBrief[24]{0};
    snprintf(wthrBrief, sizeof(wthrBrief), "%dC", weather_.temperatureC);
    canvas.drawText(104, 44, wthrBrief, colors::White, colors::Black, 2, true);
    canvas.drawText(104, 68, weather_.city, colors::LightGray, colors::Black, 1, true);

    const char* condShort = "SUNNY";
    switch (weather_.condition) {
        case WeatherCondition::Cloudy: condShort = "CLOUD"; break;
        case WeatherCondition::Rain:   condShort = "RAINY"; break;
        case WeatherCondition::Night:  condShort = "CLEAR"; break;
        default: break;
    }
    canvas.drawText(104, 82, condShort, colors::Gray, colors::Black, 1, true);
    canvas.drawText(104, 110, "L:DIG", colors::Gray, colors::Black, 1, true);
}

void ClockWeatherPage::renderWeatherCard(Canvas128x160& canvas, int16_t y) noexcept {
    constexpr int16_t CARD_X = 10;
    constexpr int16_t CARD_W = 140;
    constexpr int16_t CARD_H = 50;

    // Minimalist monochrome card frame
    canvas.fillRoundRect(CARD_X, y, CARD_W, CARD_H, 5, Canvas128x160::colorRGB(18, 18, 18));
    canvas.drawRoundRect(CARD_X, y, CARD_W, CARD_H, 5, Canvas128x160::colorRGB(56, 56, 56));

    // Geometric weather icon on left
    renderWeatherIcon(canvas, CARD_X + 22, y + 25, weather_.condition);
    canvas.drawFastVLine(CARD_X + 46, y + 8, CARD_H - 16, Canvas128x160::colorRGB(44, 44, 44));

    // Temperature readout
    char tempStr[12]{0};
    snprintf(tempStr, sizeof(tempStr), "%dC", weather_.temperatureC);
    canvas.drawText(CARD_X + 56, y + 8, tempStr, colors::White, colors::Black, 2, true);

    // Condition label & humidity
    const char* condName = "SUNNY";
    switch (weather_.condition) {
        case WeatherCondition::Cloudy: condName = "CLOUDY"; break;
        case WeatherCondition::Rain:   condName = "RAINY";  break;
        case WeatherCondition::Night:  condName = "CLEAR";  break;
        default: break;
    }
    canvas.drawText(CARD_X + 56, y + 28, condName, colors::LightGray, colors::Black, 1, true);

    char humStr[16]{0};
    snprintf(humStr, sizeof(humStr), "HUM %u%%", weather_.humidityPct);
    canvas.drawText(CARD_X + 56, y + 38, humStr, colors::Gray, colors::Black, 1, true);
}

void ClockWeatherPage::renderWeatherIcon(Canvas128x160& canvas, int16_t cx, int16_t cy, WeatherCondition cond) noexcept {
    switch (cond) {
        case WeatherCondition::Sunny: {
            // Crisp monochrome sun disc + geometric rays
            canvas.fillCircle(cx, cy, 6, colors::White);
            for (int r = 0; r < 8; ++r) {
                const float a = static_cast<float>(r) * (3.14159265f / 4.0f);
                const int16_t x1 = cx + static_cast<int16_t>(cosf(a) * 9.0f);
                const int16_t y1 = cy + static_cast<int16_t>(sinf(a) * 9.0f);
                const int16_t x2 = cx + static_cast<int16_t>(cosf(a) * 12.0f);
                const int16_t y2 = cy + static_cast<int16_t>(sinf(a) * 12.0f);
                canvas.drawLine(x1, y1, x2, y2, colors::LightGray);
            }
            break;
        }

        case WeatherCondition::Cloudy: {
            // Sharp monochrome cloud
            canvas.fillCircle(cx - 5, cy + 2, 4, colors::LightGray);
            canvas.fillCircle(cx, cy - 2, 6, colors::White);
            canvas.fillCircle(cx + 6, cy + 2, 4, colors::LightGray);
            canvas.fillRect(cx - 5, cy + 1, 11, 5, colors::White);
            break;
        }

        case WeatherCondition::Rain: {
            // Cloud + crisp white/gray rain strokes
            canvas.fillCircle(cx - 5, cy - 3, 4, colors::LightGray);
            canvas.fillCircle(cx, cy - 6, 5, colors::White);
            canvas.fillCircle(cx + 5, cy - 3, 4, colors::LightGray);
            canvas.fillRect(cx - 5, cy - 3, 10, 4, colors::White);

            canvas.drawLine(cx - 5, cy + 4, cx - 7, cy + 9, colors::LightGray);
            canvas.drawLine(cx, cy + 5, cx - 2, cy + 10, colors::White);
            canvas.drawLine(cx + 5, cy + 4, cx + 3, cy + 9, colors::LightGray);
            break;
        }

        case WeatherCondition::Night: {
            // Crescent moon & stars in pure white/gray
            canvas.fillCircle(cx, cy, 8, colors::White);
            canvas.fillCircle(cx + 4, cy - 2, 7, Canvas128x160::colorRGB(18, 18, 18));
            canvas.drawPixel(cx + 8, cy + 5, colors::LightGray);
            canvas.drawPixel(cx - 9, cy - 6, colors::Gray);
            break;
        }
    }
}

void ClockWeatherPage::loadWeatherState() noexcept {
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/weather.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(WeatherCache)) {
        std::memcpy(&weather_, buf, sizeof(WeatherCache));
        StorageHal::instance().freeBuffer(buf);
    } else {
        weather_.temperatureC = 23;
        weather_.humidityPct  = 48;
        weather_.condition    = WeatherCondition::Sunny;
        strncpy(weather_.city, "Home", sizeof(weather_.city) - 1);
        saveWeatherState();
    }
}

void ClockWeatherPage::saveWeatherState() noexcept {
    StorageHal::instance().writeFileAtomic(
        "/state/weather.bin",
        reinterpret_cast<const uint8_t*>(&weather_),
        sizeof(WeatherCache),
        true
    );
}

void ClockWeatherPage::updateWeather(int8_t tempC, uint8_t humidity, WeatherCondition cond, const char* city) noexcept {
    weather_.temperatureC = tempC;
    weather_.humidityPct = humidity;
    weather_.condition = cond;
    if (city != nullptr) {
        strncpy(weather_.city, city, sizeof(weather_.city) - 1);
    }
    saveWeatherState();
}

void ClockWeatherPage::setClockMode(uint8_t mode) noexcept {
    clockMode_ = (mode == 0) ? 0 : 1;
}

void ClockWeatherPage::syncTime(uint32_t unixSec, int32_t tzOffsetSec, const char* dateLabel) noexcept {
    const uint32_t upSec = millis() / 1000;
    epochOffsetSec_ = (unixSec >= upSec) ? (unixSec - upSec) : unixSec;
    tzOffsetSec_ = tzOffsetSec;
    if (dateLabel != nullptr && dateLabel[0] != '\0') {
        strncpy(dateLabel_, dateLabel, sizeof(dateLabel_) - 1);
        dateLabel_[sizeof(dateLabel_) - 1] = '\0';
    }
}

// ============================================================================
// Page 3: PomodoroPage Implementation
// ============================================================================

PomodoroPage::PomodoroPage() noexcept {
    loadStats();
}

void PomodoroPage::onEnter() {
    lastSecondTickMs_ = millis();
}

void PomodoroPage::onExit() {
    // Keep running in background if active
}

void PomodoroPage::startFocus() noexcept {
    phase_ = PomodoroPhase::Focus;
    if (!isRunning_) {
        isRunning_ = true;
        lastSecondTickMs_ = millis();
    }
}

void PomodoroPage::startCustomFocus(uint16_t minutes) noexcept {
    const uint16_t clamped = std::clamp<uint16_t>(minutes, 1, 180);
    phase_ = PomodoroPhase::Focus;
    totalPhaseSeconds_ = clamped * 60;
    remainingSeconds_ = totalPhaseSeconds_;
    isRunning_ = true;
    lastSecondTickMs_ = millis();
    showCelebration_ = false;
    saveStats();
}

void PomodoroPage::startBreak(bool longBreak) noexcept {
    phase_ = longBreak ? PomodoroPhase::LongBreak : PomodoroPhase::ShortBreak;
    totalPhaseSeconds_ = longBreak ? (15 * 60) : (5 * 60);
    remainingSeconds_ = totalPhaseSeconds_;
    isRunning_ = true;
    lastSecondTickMs_ = millis();
    showCelebration_ = false;
    saveStats();
}

void PomodoroPage::pauseFocus() noexcept {
    isRunning_ = false;
}

void PomodoroPage::toggleFocus() noexcept {
    isRunning_ = !isRunning_;
    lastSecondTickMs_ = millis();
}

void PomodoroPage::resetFocus() noexcept {
    resetCurrentPhase();
}

void PomodoroPage::onTouchGesture(TouchGestureType gesture) {
    if (gesture == TouchGesture::RightTap || gesture == TouchGesture::SingleTap) {
        // Right Head Tap: Start or Resume countdown
        isRunning_ = !isRunning_;
        lastSecondTickMs_ = millis();
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::LeftTap) {
        // Left Head Tap: Pause countdown
        isRunning_ = false;
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::SideTap || gesture == TouchGesture::DualTap) {
        // Side Flank or 2-Sensor Dual Tap: Cycle Pomodoro Phase (Focus -> Short Break -> Long Break)
        advancePhase();
        AudioHal::instance().playProceduralSound(SoundId::Chirp);
    } else if (gesture == TouchGesture::LongPress ||
               gesture == TouchGesture::LeftLongPress ||
               gesture == TouchGesture::RightLongPress ||
               gesture == TouchGesture::SideLongPress) {
        // Reset or skip current phase
        resetCurrentPhase();
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    }
}

void PomodoroPage::update(uint32_t nowMs, float dt) {
    (void)dt;

    if (isRunning_) {
        if (nowMs - lastSecondTickMs_ >= 1000) {
            lastSecondTickMs_ = nowMs;
            if (remainingSeconds_ > 0) {
                remainingSeconds_--;
            }

            if (remainingSeconds_ == 0) {
                // Phase completed!
                AudioHal::instance().playProceduralSound(SoundId::AlarmChime);
                showCelebration_ = true;
                celebrationExpiresMs_ = nowMs + 2800;
                advancePhase();
            }
        }
    }

    if (showCelebration_ && nowMs >= celebrationExpiresMs_) {
        showCelebration_ = false;
    }
}

void PomodoroPage::advancePhase() noexcept {
    if (phase_ == PomodoroPhase::Focus) {
        completedSessionsInSet_++;
        stats_.totalFocusMinutesToday += (totalPhaseSeconds_ / 60);
        stats_.completedSessionsTotal++;
        saveStats();

        if (completedSessionsInSet_ >= 4) {
            completedSessionsInSet_ = 0;
            phase_ = PomodoroPhase::LongBreak;
            totalPhaseSeconds_ = 15 * 60; // 15 min long rest
        } else {
            phase_ = PomodoroPhase::ShortBreak;
            totalPhaseSeconds_ = 5 * 60;  // 5 min short break
        }
    } else {
        phase_ = PomodoroPhase::Focus;
        totalPhaseSeconds_ = 25 * 60;     // 25 min focus
    }

    remainingSeconds_ = totalPhaseSeconds_;
    isRunning_ = false; // Require user tap to begin next phase
}

void PomodoroPage::resetCurrentPhase() noexcept {
    isRunning_ = false;
    remainingSeconds_ = totalPhaseSeconds_;
}

void PomodoroPage::loadStats() noexcept {
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/pomodoro.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(PomodoroStats)) {
        std::memcpy(&stats_, buf, sizeof(PomodoroStats));
        StorageHal::instance().freeBuffer(buf);
    } else {
        stats_.totalFocusMinutesToday = 0;
        stats_.completedSessionsTotal = 0;
        stats_.currentPhase = 0;
        saveStats();
    }
}

void PomodoroPage::saveStats() noexcept {
    stats_.currentPhase = static_cast<uint16_t>(phase_);
    StorageHal::instance().writeFileAtomic(
        "/state/pomodoro.bin",
        reinterpret_cast<const uint8_t*>(&stats_),
        sizeof(PomodoroStats),
        true
    );
}

void PomodoroPage::render(Canvas128x160& canvas) {
    canvas.clear(colors::Black);

    constexpr int16_t CX = 44;
    constexpr int16_t CY = 58;
    constexpr int16_t R  = 32;

    const float progress = (totalPhaseSeconds_ > 0)
        ? (1.0f - (static_cast<float>(remainingSeconds_) / static_cast<float>(totalPhaseSeconds_)))
        : 0.0f;

    // 1. Minimalist Circular Progress Chronograph (Left)
    renderArcProgressGauge(canvas, CX, CY, R, progress);

    // Inner ring geometric Play / Pause symbol + percentage (ZERO pet eyes)
    if (isRunning_) {
        // Minimalist right-pointing triangle play icon
        for (int16_t dx = 0; dx <= 8; ++dx) {
            const int16_t halfH = std::max<int16_t>(0, (8 - dx) / 2);
            canvas.drawFastVLine(CX - 3 + dx, CY - 9 - halfH, halfH * 2 + 1, colors::White);
        }
    } else {
        // Crisp pause twin bars
        canvas.fillRect(CX - 5, CY - 14, 3, 10, colors::LightGray);
        canvas.fillRect(CX + 2, CY - 14, 3, 10, colors::LightGray);
    }
    char pctStr[8]{0};
    snprintf(pctStr, sizeof(pctStr), "%u%%", static_cast<unsigned>(std::clamp(progress * 100.0f, 0.0f, 100.0f)));
    canvas.drawText(CX - static_cast<int16_t>(strlen(pctStr) * 3), CY + 4, pctStr, colors::Gray, colors::Black, 1, true);

    // 2. Swiss Split Right Column (Phase Pill, Hero Digits, Status, Session Pips)
    char phaseBuf[16]{0};
    const uint16_t phaseMins = std::max<uint16_t>(1, totalPhaseSeconds_ / 60);
    if (phase_ == PomodoroPhase::ShortBreak) {
        snprintf(phaseBuf, sizeof(phaseBuf), "BREAK %02uM", static_cast<unsigned>(phaseMins));
    } else if (phase_ == PomodoroPhase::LongBreak) {
        snprintf(phaseBuf, sizeof(phaseBuf), "REST %02uM", static_cast<unsigned>(phaseMins));
    } else {
        snprintf(phaseBuf, sizeof(phaseBuf), "FOCUS %02uM", static_cast<unsigned>(phaseMins));
    }
    canvas.fillRoundRect(86, 16, 66, 14, 2, colors::White);
    canvas.drawText(86 + std::max<int16_t>(3, (66 - static_cast<int16_t>(strlen(phaseBuf) * 6)) / 2),
                    19, phaseBuf, colors::Black, colors::White, 1, true);

    // Large MM:SS Countdown (scale 2 -> 60x16px, cleanly inside x=86..146)
    char timeStr[12]{0};
    formatTimeDigits(remainingSeconds_, timeStr, sizeof(timeStr));
    canvas.drawText(86, 38, timeStr, colors::White, colors::Black, 2, true);

    // Running / Paused Label
    const char* statusStr = isRunning_ ? "RUNNING" : "PAUSED";
    canvas.drawText(86, 59, statusStr, isRunning_ ? colors::White : colors::Gray, colors::Black, 1, true);

    // 4 Completed Session Bars
    for (int i = 0; i < 4; ++i) {
        const int16_t bx = 86 + (i * 15);
        if (i < completedSessionsInSet_) {
            canvas.fillRect(bx, 74, 11, 4, colors::White);
        } else {
            canvas.drawRect(bx, 74, 11, 4, Canvas128x160::colorRGB(64, 64, 64));
        }
    }

    // Today's total focus minutes
    char totalStr[24]{0};
    snprintf(totalStr, sizeof(totalStr), "TODAY %um", static_cast<unsigned>(stats_.totalFocusMinutesToday));
    canvas.drawText(86, 86, totalStr, colors::LightGray, colors::Black, 1, true);

    // Bottom interaction footer
    canvas.drawFastHLine(8, 105, 144, Canvas128x160::colorRGB(40, 40, 40));
    canvas.drawText(14, 112, "L:PAUSE  R:GO  HOLD:RST", colors::Gray, colors::Black, 1, true);

    // 3. Monochrome Celebration Overlay if phase finished
    if (showCelebration_) {
        renderCelebrationOverlay(canvas, millis());
    }
}

void PomodoroPage::renderArcProgressGauge(Canvas128x160& canvas, int16_t cx, int16_t cy, int16_t r, float progress) noexcept {
    // Subtle dark monochrome track ring
    canvas.drawCircle(cx, cy, r, Canvas128x160::colorRGB(48, 48, 48));
    canvas.drawCircle(cx, cy, r - 1, Canvas128x160::colorRGB(36, 36, 36));

    // Crisp pure white progress arc (3px thickness)
    const int maxDegrees = static_cast<int>(std::clamp(progress, 0.0f, 1.0f) * 360.0f);
    for (int deg = 0; deg <= maxDegrees; deg += 3) {
        const float rad = (static_cast<float>(deg) - 90.0f) * (3.14159265f / 180.0f);
        const float c = cosf(rad);
        const float s = sinf(rad);
        for (int16_t dr = 0; dr <= 2; ++dr) {
            const int16_t px = cx + static_cast<int16_t>(c * static_cast<float>(r - dr));
            const int16_t py = cy + static_cast<int16_t>(s * static_cast<float>(r - dr));
            canvas.drawPixel(px, py, colors::White);
        }
    }
}

void PomodoroPage::renderCelebrationOverlay(Canvas128x160& canvas, uint32_t nowMs) noexcept {
    (void)nowMs;
    constexpr int16_t CARD_X = 20;
    constexpr int16_t CARD_Y = 26;
    constexpr int16_t CARD_W = 120;
    constexpr int16_t CARD_H = 74;

    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, colors::Black);
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, colors::White);

    canvas.fillRect(CARD_X + 10, CARD_Y + 8, CARD_W - 20, 14, colors::White);
    canvas.drawText(CARD_X + 27, CARD_Y + 11, "PHASE DONE!", colors::Black, colors::White, 1, true);

    // Geometric checkmark medallion (pure B&W)
    const int16_t cx = CARD_X + CARD_W / 2;
    const int16_t cy = CARD_Y + 41;
    canvas.fillCircle(cx, cy, 11, colors::White);
    canvas.drawLine(cx - 5, cy, cx - 1, cy + 4, colors::Black);
    canvas.drawLine(cx - 1, cy + 4, cx + 6, cy - 4, colors::Black);
    canvas.drawLine(cx - 5, cy + 1, cx - 1, cy + 5, colors::Black);
    canvas.drawLine(cx - 1, cy + 5, cx + 6, cy - 3, colors::Black);

    canvas.drawText(CARD_X + 15, CARD_Y + 59, "[Tap: Continue]", colors::LightGray, colors::Black, 1, true);
}

// ============================================================================
// Page 4: QuickNotesPage Implementation
// ============================================================================

QuickNotesPage::QuickNotesPage() noexcept {
    loadNotes();
}

void QuickNotesPage::onEnter() {
    // Loaded in constructor and synced on updates; avoid blocking SPI flash reads during slide transitions
}

void QuickNotesPage::onExit() {
}

void QuickNotesPage::onTouchGesture(TouchGestureType gesture) {
    if (gesture == TouchGesture::RightTap || gesture == TouchGesture::SingleTap) {
        // Right Head Tap: Next note (forward scroll)
        if (notes_.count > 0) {
            activeNoteIndex_ = (activeNoteIndex_ + 1) % notes_.count;
        }
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::LeftTap) {
        // Left Head Tap: Previous note (backward scroll)
        if (notes_.count > 0) {
            activeNoteIndex_ = (activeNoteIndex_ == 0) ? (notes_.count - 1) : (activeNoteIndex_ - 1);
        }
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::SideTap ||
               gesture == TouchGesture::DualTap ||
               gesture == TouchGesture::LongPress ||
               gesture == TouchGesture::LeftLongPress ||
               gesture == TouchGesture::RightLongPress ||
               gesture == TouchGesture::SideLongPress) {
        // Toggle Pinned / Starred status
        if (notes_.count > 0 && activeNoteIndex_ < notes_.count) {
            notes_.items[activeNoteIndex_].pinned = !notes_.items[activeNoteIndex_].pinned;
            saveNotes();
            AudioHal::instance().playProceduralSound(SoundId::Chirp);
        }
    }
}

void QuickNotesPage::update(uint32_t nowMs, float dt) {
    (void)nowMs;
    (void)dt;
}

void QuickNotesPage::render(Canvas128x160& canvas) {
    canvas.clear(colors::Black);

    constexpr int16_t CARD_X = 8;
    constexpr int16_t CARD_Y = 10;
    constexpr int16_t CARD_W = 144;
    constexpr int16_t CARD_H = 110;

    if (notes_.count == 0) {
        canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, Canvas128x160::colorRGB(16, 16, 16));
        canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, Canvas128x160::colorRGB(56, 56, 56));
        canvas.drawText(CARD_X + 36, CARD_Y + 48, "No Notes Yet", colors::LightGray, colors::Black, 1, true);
        return;
    }

    const auto& note = notes_.items[activeNoteIndex_];

    // Minimalist monochrome card (crisp white rim when pinned)
    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, Canvas128x160::colorRGB(16, 16, 16));
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5,
                         note.pinned ? colors::White : Canvas128x160::colorRGB(64, 64, 64));

    // Card Header: Counter pill [1/3] and Inverted PINNED badge
    char counterStr[12]{0};
    snprintf(counterStr, sizeof(counterStr), "%u/%u", activeNoteIndex_ + 1, notes_.count);
    canvas.drawText(CARD_X + 8, CARD_Y + 7, counterStr, colors::Gray, colors::Black, 1, true);

    if (note.pinned) {
        canvas.fillRoundRect(CARD_X + 92, CARD_Y + 5, 44, 11, 2, colors::White);
        canvas.drawText(CARD_X + 96, CARD_Y + 7, "PINNED", colors::Black, colors::White, 1, true);
    }

    // Crisp Note Title
    canvas.drawText(CARD_X + 8, CARD_Y + 20, note.title, colors::White, colors::Black, 1, true);
    canvas.drawFastHLine(CARD_X + 8, CARD_Y + 31, CARD_W - 16, Canvas128x160::colorRGB(48, 48, 48));

    // Word-wrapped body text
    renderWordWrappedBody(canvas, note.body, CARD_X + 8, CARD_Y + 36, CARD_W - 16);

    // Bottom Navigation Hint
    canvas.drawFastHLine(CARD_X + 8, CARD_Y + 92, CARD_W - 16, Canvas128x160::colorRGB(40, 40, 40));
    canvas.drawText(CARD_X + 16, CARD_Y + 97, "L/R:Nav | Hold R:Pin", colors::Gray, colors::Black, 1, true);
}

void QuickNotesPage::renderWordWrappedBody(
    Canvas128x160& canvas,
    const char* text,
    int16_t startX,
    int16_t startY,
    int16_t maxW
) noexcept {
    if (text == nullptr || maxW < 12) return;

    constexpr int16_t CHAR_W = 6;
    constexpr int16_t LINE_H = 9;
    const int16_t maxCharsPerLine = maxW / CHAR_W;

    int16_t curX = startX;
    int16_t curY = startY;
    const size_t len = strlen(text);
    size_t i = 0;

    char lineBuf[24]{0};
    int lineCharCount = 0;

    while (i < len && curY < startY + 70) {
        // Collect next word
        size_t wordStart = i;
        while (i < len && text[i] != ' ' && text[i] != '\n') {
            i++;
        }
        const size_t wordLen = i - wordStart;

        // Check if word fits on current line
        if (lineCharCount + static_cast<int>(wordLen) + (lineCharCount > 0 ? 1 : 0) <= maxCharsPerLine) {
            if (lineCharCount > 0) {
                lineBuf[lineCharCount++] = ' ';
            }
            std::memcpy(&lineBuf[lineCharCount], &text[wordStart], wordLen);
            lineCharCount += static_cast<int>(wordLen);
            lineBuf[lineCharCount] = '\0';
        } else {
            // Flush current line
            if (lineCharCount > 0) {
                canvas.drawText(curX, curY, lineBuf, colors::White, colors::Black, 1, true);
                curY += LINE_H;
            }
            // Start next line with this word
            lineCharCount = std::min<int>(static_cast<int>(wordLen), maxCharsPerLine);
            std::memcpy(lineBuf, &text[wordStart], static_cast<size_t>(lineCharCount));
            lineBuf[lineCharCount] = '\0';
        }

        if (i < len && text[i] == '\n') {
            canvas.drawText(curX, curY, lineBuf, colors::White, colors::Black, 1, true);
            curY += LINE_H;
            lineCharCount = 0;
            lineBuf[0] = '\0';
        }

        if (i < len && text[i] == ' ') {
            i++;
        }
    }

    if (lineCharCount > 0 && curY < startY + 70) {
        canvas.drawText(curX, curY, lineBuf, colors::White, colors::Black, 1, true);
    }
}

void QuickNotesPage::seedStarterNotes() noexcept {
    notes_.magic = 0x4E4F5445;
    notes_.count = 3;

    strncpy(notes_.items[0].title, "Welcome PetBot", sizeof(notes_.items[0].title) - 1);
    strncpy(notes_.items[0].body,  "Double-tap top sensor to switch between apps and living pet face.", sizeof(notes_.items[0].body) - 1);
    notes_.items[0].pinned = true;

    strncpy(notes_.items[1].title, "Voice Assistant", sizeof(notes_.items[1].title) - 1);
    strncpy(notes_.items[1].body,  "Connect companion app via BLE or WiFi to start real-time speech streaming.", sizeof(notes_.items[1].body) - 1);
    notes_.items[1].pinned = false;

    strncpy(notes_.items[2].title, "Daily Routine", sizeof(notes_.items[2].title) - 1);
    strncpy(notes_.items[2].body,  "Drink 2L water, 2h deep focus work, and 30m exercise every day.", sizeof(notes_.items[2].body) - 1);
    notes_.items[2].pinned = false;
}

void QuickNotesPage::loadNotes() noexcept {
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/notes.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(NotesFile)) {
        std::memcpy(&notes_, buf, sizeof(NotesFile));
        StorageHal::instance().freeBuffer(buf);
    } else {
        seedStarterNotes();
        saveNotes();
    }
}

void QuickNotesPage::saveNotes() noexcept {
    StorageHal::instance().writeFileAtomic(
        "/state/notes.bin",
        reinterpret_cast<const uint8_t*>(&notes_),
        sizeof(NotesFile),
        true
    );
}

void QuickNotesPage::syncNotes(const NoteItem* items, uint8_t count) noexcept {
    notes_.count = (count > 8) ? 8 : count;
    for (uint8_t i = 0; i < notes_.count; ++i) {
        notes_.items[i] = items[i];
        notes_.items[i].title[sizeof(notes_.items[0].title) - 1] = '\0';
        notes_.items[i].body[sizeof(notes_.items[0].body) - 1] = '\0';
    }
    for (uint8_t i = notes_.count; i < 8; ++i) {
        notes_.items[i] = NoteItem{};
    }
    if (notes_.count == 0) {
        activeNoteIndex_ = 0;
    } else if (activeNoteIndex_ >= notes_.count) {
        activeNoteIndex_ = notes_.count - 1;
    }
    saveNotes();
}

void QuickNotesPage::addOrUpdateNote(const char* title, const char* body, bool pinned) noexcept {
    if (title == nullptr || title[0] == '\0') return;

    // 1. Update matching note if same title already exists
    for (uint8_t i = 0; i < notes_.count && i < 8; ++i) {
        if (equalsIgnoreCase(notes_.items[i].title, title)) {
            strncpy(notes_.items[i].body, body != nullptr ? body : "", sizeof(notes_.items[0].body) - 1);
            notes_.items[i].body[sizeof(notes_.items[0].body) - 1] = '\0';
            notes_.items[i].pinned = pinned;
            activeNoteIndex_ = i;
            saveNotes();
            return;
        }
    }

    // 2. Append if space remains; otherwise overwrite oldest non-pinned slot (or index 0)
    if (notes_.count < 8) {
        const uint8_t idx = notes_.count;
        strncpy(notes_.items[idx].title, title, sizeof(notes_.items[0].title) - 1);
        notes_.items[idx].title[sizeof(notes_.items[0].title) - 1] = '\0';
        strncpy(notes_.items[idx].body, body != nullptr ? body : "", sizeof(notes_.items[0].body) - 1);
        notes_.items[idx].body[sizeof(notes_.items[0].body) - 1] = '\0';
        notes_.items[idx].pinned = pinned;
        notes_.count++;
        activeNoteIndex_ = idx;
    } else {
        uint8_t replaceIdx = 0;
        for (uint8_t i = 0; i < 8; ++i) {
            if (!notes_.items[i].pinned) {
                replaceIdx = i;
                break;
            }
        }
        strncpy(notes_.items[replaceIdx].title, title, sizeof(notes_.items[0].title) - 1);
        notes_.items[replaceIdx].title[sizeof(notes_.items[0].title) - 1] = '\0';
        strncpy(notes_.items[replaceIdx].body, body != nullptr ? body : "", sizeof(notes_.items[0].body) - 1);
        notes_.items[replaceIdx].body[sizeof(notes_.items[0].body) - 1] = '\0';
        notes_.items[replaceIdx].pinned = pinned;
        activeNoteIndex_ = replaceIdx;
    }
    saveNotes();
}

bool QuickNotesPage::setNotePinnedByTitle(const char* query, bool pinned) noexcept {
    if (query == nullptr || query[0] == '\0') return false;
    for (uint8_t i = 0; i < notes_.count && i < 8; ++i) {
        if (containsIgnoreCase(notes_.items[i].title, query) || containsIgnoreCase(notes_.items[i].body, query)) {
            notes_.items[i].pinned = pinned;
            activeNoteIndex_ = i;
            saveNotes();
            return true;
        }
    }
    return false;
}

bool QuickNotesPage::deleteNoteByTitle(const char* query) noexcept {
    if (query == nullptr || query[0] == '\0' || notes_.count == 0) return false;
    for (uint8_t i = 0; i < notes_.count && i < 8; ++i) {
        if (containsIgnoreCase(notes_.items[i].title, query) || containsIgnoreCase(notes_.items[i].body, query)) {
            for (uint8_t j = i; j + 1 < notes_.count; ++j) {
                notes_.items[j] = notes_.items[j + 1];
            }
            notes_.count--;
            if (notes_.count > 0 && activeNoteIndex_ >= notes_.count) {
                activeNoteIndex_ = notes_.count - 1;
            } else if (notes_.count == 0) {
                activeNoteIndex_ = 0;
            }
            saveNotes();
            return true;
        }
    }
    return false;
}

// ============================================================================
// Page 5: HabitTrackerPage Implementation
// ============================================================================

HabitTrackerPage::HabitTrackerPage() noexcept {
    loadHabits();
}

void HabitTrackerPage::onEnter() {
    showCelebration_ = false;
}

void HabitTrackerPage::onExit() {
    showCelebration_ = false;
}

void HabitTrackerPage::onTouchGesture(TouchGestureType gesture) {
    if (gesture == TouchGesture::RightTap || gesture == TouchGesture::SingleTap) {
        // Right Head Tap: Move selection cursor forward
        if (habits_.count > 0) {
            selectedIndex_ = (selectedIndex_ + 1) % habits_.count;
        }
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::LeftTap) {
        // Left Head Tap: Move selection cursor backward
        if (habits_.count > 0) {
            selectedIndex_ = (selectedIndex_ == 0) ? (habits_.count - 1) : (selectedIndex_ - 1);
        }
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else if (gesture == TouchGesture::SideTap ||
               gesture == TouchGesture::DualTap ||
               gesture == TouchGesture::LongPress ||
               gesture == TouchGesture::LeftLongPress ||
               gesture == TouchGesture::RightLongPress ||
               gesture == TouchGesture::SideLongPress) {
        // Side Tap or Long Press: Toggle completion checkmark on selected habit
        if (habits_.count > 0 && selectedIndex_ < habits_.count) {
            auto& h = habits_.items[selectedIndex_];
            h.completedToday = !h.completedToday;

            if (h.completedToday) {
                h.streakDays++;
                saveHabits();
                AudioHal::instance().playProceduralSound(SoundId::HappyTrill);
                showCelebration_ = true;
                celebrationExpiresMs_ = millis() + 1200; // 1.2s celebratory overlay
            } else {
                if (h.streakDays > 0) h.streakDays--;
                saveHabits();
                AudioHal::instance().playProceduralSound(SoundId::Tick);
            }
        }
    }
}

void HabitTrackerPage::update(uint32_t nowMs, float dt) {
    (void)dt;

    if (showCelebration_ && nowMs >= celebrationExpiresMs_) {
        showCelebration_ = false;
    }
}

void HabitTrackerPage::render(Canvas128x160& canvas) {
    canvas.clear(colors::Black);

    // 1. Minimalist Monochrome Header (160x128 landscape)
    canvas.drawText(8, 10, "DAILY HABITS", colors::White, colors::Black, 1, true);

    uint8_t doneCount = 0;
    for (uint8_t i = 0; i < habits_.count; ++i) {
        if (habits_.items[i].completedToday) doneCount++;
    }

    char ratioStr[12]{0};
    snprintf(ratioStr, sizeof(ratioStr), "%u/%u", doneCount, habits_.count);
    canvas.fillRoundRect(124, 8, 28, 11, 2, (doneCount == habits_.count && habits_.count > 0) ? colors::White : Canvas128x160::colorRGB(36, 36, 36));
    canvas.drawText(129, 10, ratioStr,
                    (doneCount == habits_.count && habits_.count > 0) ? colors::Black : colors::White,
                    colors::Black, 1, true);
    canvas.drawFastHLine(8, 22, 144, Canvas128x160::colorRGB(44, 44, 44));

    // 2. Habit rows (scrollable 3-row viewport)
    constexpr int16_t ROW_START_Y = 26;
    constexpr int16_t ROW_H = 25;

    uint8_t windowStart = 0;
    if (habits_.count > 3 && selectedIndex_ >= 2) {
        windowStart = std::min<uint8_t>(static_cast<uint8_t>(selectedIndex_ - 1), static_cast<uint8_t>(habits_.count - 3));
    }

    for (uint8_t slot = 0; slot < 3 && (windowStart + slot) < habits_.count; ++slot) {
        const uint8_t i = static_cast<uint8_t>(windowStart + slot);
        const int16_t ry = ROW_START_Y + static_cast<int16_t>(slot * ROW_H);
        const bool isSelected = (i == selectedIndex_);
        const auto& item = habits_.items[i];

        // Active selection monochrome frame
        if (isSelected) {
            canvas.fillRoundRect(6, ry, 148, ROW_H - 2, 3, Canvas128x160::colorRGB(22, 22, 22));
            canvas.drawRoundRect(6, ry, 148, ROW_H - 2, 3, colors::White);
        }

        // Pure B&W Checkbox: solid white square + crisp black check when done
        constexpr int16_t BOX_X = 12;
        const int16_t boxY = ry + 4;
        if (item.completedToday) {
            canvas.fillRoundRect(BOX_X, boxY, 13, 13, 2, colors::White);
            canvas.drawLine(BOX_X + 3, boxY + 6, BOX_X + 5, boxY + 9, colors::Black);
            canvas.drawLine(BOX_X + 5, boxY + 9, BOX_X + 10, boxY + 3, colors::Black);
            canvas.drawLine(BOX_X + 3, boxY + 7, BOX_X + 5, boxY + 10, colors::Black);
            canvas.drawLine(BOX_X + 5, boxY + 10, BOX_X + 10, boxY + 4, colors::Black);
        } else {
            canvas.drawRoundRect(BOX_X, boxY, 13, 13, 2, isSelected ? colors::White : colors::Gray);
        }

        // Habit Title text
        char dispTitle[16]{0};
        strncpy(dispTitle, item.title, sizeof(dispTitle) - 1);
        const uint16_t textCol = item.completedToday ? colors::Gray : colors::White;
        canvas.drawText(BOX_X + 18, boxY + 3, dispTitle, textCol, colors::Black, 1, true);

        // Streak Count Badge
        char streakStr[12]{0};
        snprintf(streakStr, sizeof(streakStr), "%ud", item.streakDays);
        canvas.drawText(132, boxY + 3, streakStr, isSelected ? colors::White : colors::LightGray, colors::Black, 1, true);
    }

    // 3. Navigation hint at bottom
    canvas.drawFastHLine(8, 105, 144, Canvas128x160::colorRGB(40, 40, 40));
    canvas.drawText(14, 111, "L/R:Sel | Hold R:Done", colors::Gray, colors::Black, 1, true);

    // 4. Clean 1.2-second Monochrome Completion Overlay
    if (showCelebration_) {
        renderCelebrationOverlay(canvas, millis());
    }
}

void HabitTrackerPage::renderCelebrationOverlay(Canvas128x160& canvas, uint32_t nowMs) noexcept {
    (void)nowMs;
    constexpr int16_t CARD_X = 24;
    constexpr int16_t CARD_Y = 26;
    constexpr int16_t CARD_W = 112;
    constexpr int16_t CARD_H = 74;

    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, colors::Black);
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, colors::White);

    canvas.fillRect(CARD_X + 10, CARD_Y + 8, CARD_W - 20, 14, colors::White);
    canvas.drawText(CARD_X + 26, CARD_Y + 11, "STREAK +1!", colors::Black, colors::White, 1, true);

    canvas.drawText(CARD_X + 32, CARD_Y + 28, "AWESOME!", colors::White, colors::Black, 1, true);

    // Geometric checkmark emblem (NO smiling eyes / confetti)
    const int16_t cx = CARD_X + CARD_W / 2;
    const int16_t cy = CARD_Y + 52;
    canvas.fillCircle(cx, cy, 11, colors::White);
    canvas.drawLine(cx - 5, cy, cx - 1, cy + 4, colors::Black);
    canvas.drawLine(cx - 1, cy + 4, cx + 6, cy - 4, colors::Black);
    canvas.drawLine(cx - 5, cy + 1, cx - 1, cy + 5, colors::Black);
    canvas.drawLine(cx - 1, cy + 5, cx + 6, cy - 3, colors::Black);
}

bool HabitTrackerPage::addHabit(const char* title) noexcept {
    if (title == nullptr || title[0] == '\0') return false;

    // 1. Check for existing habit with same/similar title
    for (uint8_t i = 0; i < habits_.count && i < 8; ++i) {
        if (equalsIgnoreCase(habits_.items[i].title, title)) {
            selectedIndex_ = i;
            return true;
        }
    }

    // 2. Append new habit (up to 8 slots) or replace last completed item if full
    uint8_t targetIdx = habits_.count;
    if (habits_.count < 8) {
        targetIdx = habits_.count;
        habits_.count++;
    } else {
        targetIdx = 7;
        for (uint8_t i = 0; i < 8; ++i) {
            if (habits_.items[i].completedToday) {
                targetIdx = i;
                break;
            }
        }
    }

    strncpy(habits_.items[targetIdx].title, title, sizeof(habits_.items[0].title) - 1);
    habits_.items[targetIdx].title[sizeof(habits_.items[0].title) - 1] = '\0';
    habits_.items[targetIdx].streakDays = 0;
    habits_.items[targetIdx].completedToday = false;
    selectedIndex_ = targetIdx;

    saveHabits();
    AudioHal::instance().playProceduralSound(SoundId::Chirp);
    return true;
}

void HabitTrackerPage::syncHabits(const HabitItem* items, uint8_t count) noexcept {
    habits_.count = (count > 8) ? 8 : count;
    for (uint8_t i = 0; i < habits_.count; ++i) {
        habits_.items[i] = items[i];
        habits_.items[i].title[sizeof(habits_.items[0].title) - 1] = '\0';
    }
    for (uint8_t i = habits_.count; i < 8; ++i) {
        habits_.items[i] = HabitItem{};
    }
    if (habits_.count == 0) {
        selectedIndex_ = 0;
    } else if (selectedIndex_ >= habits_.count) {
        selectedIndex_ = habits_.count - 1;
    }
    saveHabits();
}

bool HabitTrackerPage::setHabitCompletedByName(const char* query, bool completed) noexcept {
    if (habits_.count == 0) return false;

    int foundIdx = -1;
    if (query == nullptr || query[0] == '\0') {
        foundIdx = selectedIndex_;
    } else {
        for (uint8_t i = 0; i < habits_.count && i < 8; ++i) {
            if (containsIgnoreCase(habits_.items[i].title, query)) {
                foundIdx = static_cast<int>(i);
                break;
            }
        }
    }

    if (foundIdx < 0 || foundIdx >= static_cast<int>(habits_.count)) {
        return false;
    }

    auto& h = habits_.items[foundIdx];
    selectedIndex_ = static_cast<uint8_t>(foundIdx);

    if (h.completedToday != completed) {
        h.completedToday = completed;
        if (completed) {
            h.streakDays++;
            saveHabits();
            AudioHal::instance().playProceduralSound(SoundId::HappyTrill);
            showCelebration_ = true;
            celebrationExpiresMs_ = millis() + 1800;
        } else {
            if (h.streakDays > 0) h.streakDays--;
            saveHabits();
            AudioHal::instance().playProceduralSound(SoundId::Tick);
        }
    } else if (completed) {
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    }

    return true;
}

bool HabitTrackerPage::removeHabitByName(const char* query) noexcept {
    if (query == nullptr || query[0] == '\0' || habits_.count == 0) return false;

    for (uint8_t i = 0; i < habits_.count && i < 8; ++i) {
        if (containsIgnoreCase(habits_.items[i].title, query)) {
            for (uint8_t j = i; j + 1 < habits_.count; ++j) {
                habits_.items[j] = habits_.items[j + 1];
            }
            habits_.count--;
            if (habits_.count > 0 && selectedIndex_ >= habits_.count) {
                selectedIndex_ = habits_.count - 1;
            } else if (habits_.count == 0) {
                selectedIndex_ = 0;
            }
            saveHabits();
            AudioHal::instance().playProceduralSound(SoundId::Tick);
            return true;
        }
    }
    return false;
}

void HabitTrackerPage::seedDefaultHabits() noexcept {
    habits_.magic = 0x48414254;
    habits_.count = 4;

    strncpy(habits_.items[0].title, "Drink 2.5L Water", sizeof(habits_.items[0].title) - 1);
    habits_.items[0].streakDays = 5;
    habits_.items[0].completedToday = false;

    strncpy(habits_.items[1].title, "15min Screen Break", sizeof(habits_.items[1].title) - 1);
    habits_.items[1].streakDays = 3;
    habits_.items[1].completedToday = false;

    strncpy(habits_.items[2].title, "Posture Check", sizeof(habits_.items[2].title) - 1);
    habits_.items[2].streakDays = 7;
    habits_.items[2].completedToday = false;

    strncpy(habits_.items[3].title, "Deep Work Sprint (45m)", sizeof(habits_.items[3].title) - 1);
    habits_.items[3].streakDays = 2;
    habits_.items[3].completedToday = false;
}

void HabitTrackerPage::loadHabits() noexcept {
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/habits.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(HabitsFile)) {
        std::memcpy(&habits_, buf, sizeof(HabitsFile));
        StorageHal::instance().freeBuffer(buf);
    } else {
        seedDefaultHabits();
        saveHabits();
    }
}

void HabitTrackerPage::saveHabits() noexcept {
    StorageHal::instance().writeFileAtomic(
        "/state/habits.bin",
        reinterpret_cast<const uint8_t*>(&habits_),
        sizeof(HabitsFile),
        true
    );
}

} // namespace petbot::firmware::apps
