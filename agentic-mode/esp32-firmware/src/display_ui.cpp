#include "display_ui.h"
#include "config.h"
#include "pins.h"

#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include <Arduino.h>
#include <SPI.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace lobo::ui {

namespace {
constexpr int16_t TFT_W = 160;
constexpr int16_t TFT_H = 128;

uint16_t parseHexRgb565(const char* hexColor, uint16_t fallback) {
    if (hexColor && hexColor[0] == '#' && std::strlen(hexColor) >= 7) {
        long c = std::strtol(hexColor + 1, nullptr, 16);
        uint8_t r = (c >> 16) & 0xFF;
        uint8_t g = (c >> 8) & 0xFF;
        uint8_t b = c & 0xFF;
        return static_cast<uint16_t>(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
    }
    return fallback;
}

// RGB565 Palette matching Virtual ESP32 simulator
constexpr uint16_t C_BLACK     = 0x0000;
constexpr uint16_t C_WHITE     = 0xFFFF;
constexpr uint16_t C_NAVY      = 0x08A5; // #0F172A
constexpr uint16_t C_SLATE     = 0x1907; // #1E293B
constexpr uint16_t C_MUTED     = 0x63AC; // #64748B
constexpr uint16_t C_LGRAY     = 0xCE79; // #CBD5E1
constexpr uint16_t C_CYAN      = 0x3DFD; // #38BDF8
constexpr uint16_t C_SKY       = 0x0419; // #0284C7
constexpr uint16_t C_GREEN     = 0x262B; // #22C55E
constexpr uint16_t C_DARKGREEN = 0x1285; // #14532D
constexpr uint16_t C_RED       = 0xEA28; // #EF4444
constexpr uint16_t C_CRIMSON   = 0xD924; // #DC2626
constexpr uint16_t C_MAROON    = 0x78E3; // #7F1D1D
constexpr uint16_t C_AMBER     = 0xFCE1; // #F59E0B
constexpr uint16_t C_YELLOW    = 0xFE62; // #FACC15
constexpr uint16_t C_PINK      = 0xFBDC; // Cheek blush

SPIClass g_tftSpi(FSPI);
Adafruit_ST7735 g_tft(&g_tftSpi, PIN_TFT_CS, PIN_TFT_DC, PIN_TFT_RST);
GFXcanvas16 g_canvas(TFT_W, TFT_H);

const char* stateLabel(RobotState s) {
    switch (s) {
        case RobotState::IDLE:        return "IDLE";
        case RobotState::LISTENING:   return "LISTENING";
        case RobotState::THINKING:    return "THINKING";
        case RobotState::TOOL_CALL:   return "TOOL_CALL";
        case RobotState::SPEAKING:    return "SPEAKING";
        case RobotState::HAPPY:       return "HAPPY";
        case RobotState::WAITING_2FA: return "2FA";
    }
    return "IDLE";
}
} // namespace

bool DisplayUI::begin() {
    ledcSetup(0, 5000, 8);
    ledcAttachPin(PIN_TFT_BL, 0);
    ledcWrite(0, 255);

    g_tftSpi.begin(PIN_TFT_SCLK, -1, PIN_TFT_MOSI, PIN_TFT_CS);
    g_tft.initR(TFT_IS_RED_TAB ? INITR_REDTAB : INITR_BLACKTAB);
    g_tft.setSPISpeed(40000000);
    g_tft.setRotation(1); // 160x128 Landscape

    render(millis());
    Serial.println("[Display] ST7735 160x128 RGB565 UI ready");
    return true;
}

void DisplayUI::setConnectionStatus(bool wifiConnected, bool brainConnected) {
    m_wifiOk = wifiConnected;
    m_brainOk = brainConnected;
}

void DisplayUI::setRobotState(RobotState state, const char* detail) {
    m_state = state;
    if (detail != nullptr && detail[0] != '\0') {
        std::strncpy(m_detail, detail, sizeof(m_detail) - 1);
        m_detail[sizeof(m_detail) - 1] = '\0';
    }
    if (state == RobotState::HAPPY) {
        m_happyUntilMs = millis() + 2400;
    }
}

void DisplayUI::setStateFromStrings(const char* stateOrEmotion, const char* detail) {
    if (stateOrEmotion == nullptr) return;
    if (strcasecmp(stateOrEmotion, "WAITING_2FA") == 0 || strcasecmp(stateOrEmotion, "ALERT") == 0) {
        setRobotState(RobotState::WAITING_2FA, detail);
    } else if (strcasecmp(stateOrEmotion, "LISTENING") == 0) {
        setRobotState(RobotState::LISTENING, detail);
    } else if (strcasecmp(stateOrEmotion, "TOOL_CALL") == 0) {
        setRobotState(RobotState::TOOL_CALL, detail);
    } else if (strcasecmp(stateOrEmotion, "THINKING") == 0 || strcasecmp(stateOrEmotion, "FOCUSED") == 0) {
        setRobotState(RobotState::THINKING, detail);
    } else if (strcasecmp(stateOrEmotion, "SPEAKING") == 0) {
        setRobotState(RobotState::SPEAKING, detail);
    } else if (strcasecmp(stateOrEmotion, "HAPPY") == 0) {
        setRobotState(RobotState::HAPPY, detail);
    } else {
        setRobotState(RobotState::IDLE, detail);
    }
}

void DisplayUI::setMouthOpen(uint8_t mouthOpen) {
    m_mouthOpen = mouthOpen;
}

void DisplayUI::setMedia(const char* trackLabel, bool playing, float posSec, float durSec) {
    m_media.playing = playing;
    m_media.posSec = (posSec >= 0.0f) ? posSec : 0.0f;
    m_media.durSec = (durSec >= 0.0f) ? durSec : 0.0f;
    m_media.updatedAtMs = millis();

    if (trackLabel == nullptr || trackLabel[0] == '\0') {
        m_media.active = false;
        m_media.title[0] = '\0';
        m_media.artist[0] = '\0';
        return;
    }

    m_media.active = true;
    const char* sep = std::strstr(trackLabel, " - ");
    if (sep != nullptr) {
        const size_t tLen = std::min<size_t>(static_cast<size_t>(sep - trackLabel), sizeof(m_media.title) - 1);
        std::memcpy(m_media.title, trackLabel, tLen);
        m_media.title[tLen] = '\0';
        std::strncpy(m_media.artist, sep + 3, sizeof(m_media.artist) - 1);
        m_media.artist[sizeof(m_media.artist) - 1] = '\0';
    } else {
        std::strncpy(m_media.title, trackLabel, sizeof(m_media.title) - 1);
        m_media.title[sizeof(m_media.title) - 1] = '\0';
        m_media.artist[0] = '\0';
    }
}

void DisplayUI::setChallenge(bool active, const char* actionTitle, const char* riskTier, uint32_t expiresInMs) {
    m_challenge.active = active;
    if (active) {
        std::strncpy(m_challenge.actionTitle, actionTitle ? actionTitle : "System Action", sizeof(m_challenge.actionTitle) - 1);
        m_challenge.actionTitle[sizeof(m_challenge.actionTitle) - 1] = '\0';
        std::strncpy(m_challenge.riskTier, riskTier ? riskTier : "TIER_3_2FA_REQUIRED", sizeof(m_challenge.riskTier) - 1);
        m_challenge.riskTier[sizeof(m_challenge.riskTier) - 1] = '\0';
        m_challenge.expiresInMs = expiresInMs > 0 ? expiresInMs : 15000;
        m_challenge.startMs = millis();
        m_state = RobotState::WAITING_2FA;
    } else if (m_state == RobotState::WAITING_2FA) {
        m_state = RobotState::IDLE;
    }
}

void DisplayUI::setCustomWidget(const char* title, const char* metric, const char* icon, const char* hexColor) {
    m_widget.active = true;
    std::strncpy(m_widget.title, title ? title : "WIDGET", sizeof(m_widget.title) - 1);
    m_widget.title[sizeof(m_widget.title) - 1] = '\0';
    std::strncpy(m_widget.metric, metric ? metric : "", sizeof(m_widget.metric) - 1);
    m_widget.metric[sizeof(m_widget.metric) - 1] = '\0';
    std::strncpy(m_widget.icon, icon ? icon : "star", sizeof(m_widget.icon) - 1);
    m_widget.icon[sizeof(m_widget.icon) - 1] = '\0';

    if (hexColor && hexColor[0] == '#' && std::strlen(hexColor) >= 7) {
        long c = strtol(hexColor + 1, nullptr, 16);
        uint8_t r = (c >> 16) & 0xFF;
        uint8_t g = (c >> 8) & 0xFF;
        uint8_t b = c & 0xFF;
        m_widget.color = ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3);
    } else {
        m_widget.color = 0x07FF; // Default Cyan
    }
}

void DisplayUI::clearCustomWidget() {
    m_widget.active = false;
}

void DisplayUI::beginWidgetFrame(const char* bgHex) {
    m_widgetFrame.bg = parseHexRgb565(bgHex, C_NAVY);
    m_widgetFrame.count = 0;
}

void DisplayUI::addWidgetPrimitive(
    const char* op,
    int16_t x,
    int16_t y,
    int16_t w,
    int16_t h,
    int16_t o,
    int16_t c,
    int16_t hi,
    int16_t lo,
    bool bull,
    const char* colorHex,
    const char* text,
    uint8_t size
) {
    if (!op || m_widgetFrame.count >= MAX_WIDGET_PRIMS) {
        return;
    }
    WidgetPrimitive& p = m_widgetFrame.prims[m_widgetFrame.count++];
    p.x = x;
    p.y = y;
    p.w = w;
    p.h = h;
    p.o = o;
    p.c = c;
    p.hi = hi;
    p.lo = lo;
    p.bull = bull;
    p.size = (size >= 2) ? 2 : 1;

    if (std::strcmp(op, "fill_rect") == 0) {
        p.op = WidgetPrimOp::FILL_RECT;
        p.color = parseHexRgb565(colorHex, C_SLATE);
    } else if (std::strcmp(op, "bar") == 0) {
        p.op = WidgetPrimOp::BAR;
        p.color = parseHexRgb565(colorHex, C_CYAN);
    } else if (std::strcmp(op, "line") == 0) {
        p.op = WidgetPrimOp::LINE;
        p.color = parseHexRgb565(colorHex, C_MUTED);
    } else if (std::strcmp(op, "candle") == 0) {
        p.op = WidgetPrimOp::CANDLE;
        p.color = parseHexRgb565(colorHex, bull ? C_GREEN : C_RED);
    } else if (std::strcmp(op, "text") == 0) {
        p.op = WidgetPrimOp::TEXT;
        p.color = parseHexRgb565(colorHex, C_WHITE);
        std::strncpy(p.text, text ? text : "", sizeof(p.text) - 1);
        p.text[sizeof(p.text) - 1] = '\0';
    } else {
        p.op = WidgetPrimOp::RECT;
        p.color = parseHexRgb565(colorHex, C_CYAN);
    }
}

void DisplayUI::commitWidgetFrame() {
    m_widgetFrame.active = (m_widgetFrame.count > 0);
}

void DisplayUI::clearWidgetFrame() {
    m_widgetFrame.active = false;
    m_widgetFrame.count = 0;
}

void DisplayUI::renderWidgetFrameScreen() {
    g_canvas.fillScreen(m_widgetFrame.bg);
    for (uint8_t i = 0; i < m_widgetFrame.count; ++i) {
        const WidgetPrimitive& p = m_widgetFrame.prims[i];
        switch (p.op) {
            case WidgetPrimOp::RECT:
                g_canvas.drawRect(p.x, p.y, p.w, p.h, p.color);
                break;
            case WidgetPrimOp::FILL_RECT:
            case WidgetPrimOp::BAR:
                g_canvas.fillRect(p.x, p.y, p.w, p.h, p.color);
                break;
            case WidgetPrimOp::LINE:
                g_canvas.drawLine(p.x, p.hi, p.w, p.lo, p.color);
                break;
            case WidgetPrimOp::CANDLE: {
                const int16_t midX = p.x + p.w / 2;
                g_canvas.drawLine(midX, p.hi, midX, p.lo, p.color);
                const int16_t topY = std::min(p.o, p.c);
                const int16_t bodyH = std::max<int16_t>(2, std::abs(p.c - p.o));
                g_canvas.fillRect(p.x, topY, p.w, bodyH, p.color);
                break;
            }
            case WidgetPrimOp::TEXT:
                g_canvas.setTextSize(p.size);
                g_canvas.setTextColor(p.color);
                g_canvas.setCursor(p.x, p.y);
                g_canvas.print(p.text);
                break;
        }
    }
}

void DisplayUI::showResolutionBadge(bool approved, uint32_t durationMs) {
    m_showResolution = true;
    m_resolutionApproved = approved;
    m_resolutionUntilMs = millis() + durationMs;
}

void DisplayUI::drawEye(int16_t cx, int16_t cy, int16_t w, int16_t h, int16_t r, RobotState mode, float blinkFactor) {
    if (mode == RobotState::HAPPY) {
        const int16_t rad = static_cast<int16_t>(w * 0.45f);
        for (int deg = 200; deg <= 340; deg += 4) {
            const float a = deg * 0.0174532925f;
            const int16_t px = cx + static_cast<int16_t>(std::cos(a) * rad);
            const int16_t py = (cy + 5) + static_cast<int16_t>(std::sin(a) * rad);
            g_canvas.fillCircle(px, py, 1, C_BLACK);
        }
        return;
    }

    const int16_t effH = std::max<int16_t>(2, static_cast<int16_t>(h * (1.0f - blinkFactor)));
    const int16_t effR = std::min<int16_t>(r, effH / 2);
    g_canvas.fillRoundRect(cx - w / 2, cy - effH / 2, w, effH, effR, C_BLACK);

    if (mode == RobotState::LISTENING) {
        g_canvas.drawRoundRect(cx - w / 2 - 1, cy - effH / 2 - 1, w + 2, effH + 2, effR + 1, C_SKY);
    } else if (mode == RobotState::THINKING || mode == RobotState::TOOL_CALL) {
        g_canvas.drawRoundRect(cx - w / 2 - 1, cy - effH / 2 - 1, w + 2, effH + 2, effR + 1, C_AMBER);
    }

    if (effH > 10) {
        g_canvas.fillCircle(cx + 3, cy - 4, 2, C_WHITE);
        g_canvas.fillCircle(cx - 3, cy + 4, 1, C_WHITE);
    }
}

void DisplayUI::renderResolutionScreen() {
    g_canvas.fillScreen(C_BLACK);
    const uint16_t bg = m_resolutionApproved ? C_DARKGREEN : C_MAROON;
    const uint16_t border = m_resolutionApproved ? C_GREEN : C_RED;

    g_canvas.fillRoundRect(16, 20, 128, 88, 6, bg);
    g_canvas.drawRoundRect(16, 20, 128, 88, 6, border);

    if (m_resolutionApproved) {
        g_canvas.drawLine(62, 50, 74, 62, C_WHITE);
        g_canvas.drawLine(74, 62, 98, 38, C_WHITE);
        g_canvas.setTextColor(C_WHITE);
        g_canvas.setTextSize(2);
        g_canvas.setCursor(32, 72);
        g_canvas.print("APPROVED");
    } else {
        g_canvas.drawLine(66, 38, 94, 64, C_WHITE);
        g_canvas.drawLine(94, 38, 66, 64, C_WHITE);
        g_canvas.setTextColor(C_WHITE);
        g_canvas.setTextSize(2);
        g_canvas.setCursor(42, 72);
        g_canvas.print("DENIED");
    }
}

void DisplayUI::render2FAScreen(uint32_t nowMs) {
    g_canvas.fillScreen(C_BLACK);

    const bool flash = ((nowMs / 250) % 2) == 0;
    const uint16_t hdrBg = flash ? C_CRIMSON : C_AMBER;
    g_canvas.fillRoundRect(6, 4, 148, 16, 3, hdrBg);
    g_canvas.setTextColor(flash ? C_WHITE : C_BLACK);
    g_canvas.setTextSize(1);
    g_canvas.setCursor(26, 8);
    g_canvas.print("2FA SECURITY ALERT");

    g_canvas.fillRoundRect(8, 24, 144, 42, 4, C_SLATE);
    g_canvas.drawRoundRect(8, 24, 144, 42, 4, flash ? C_AMBER : C_RED);

    char line1[23]{};
    char line2[23]{};
    const size_t len = std::strlen(m_challenge.actionTitle);
    std::strncpy(line1, m_challenge.actionTitle, 22);
    if (len > 22) {
        std::strncpy(line2, m_challenge.actionTitle + 22, 22);
    }

    g_canvas.setTextColor(C_WHITE);
    g_canvas.setCursor(14, line2[0] ? 32 : 41);
    g_canvas.print(line1);
    if (line2[0]) {
        g_canvas.setTextColor(C_YELLOW);
        g_canvas.setCursor(14, 46);
        g_canvas.print(line2);
    }

    const uint32_t elapsed = (nowMs >= m_challenge.startMs) ? (nowMs - m_challenge.startMs) : 0;
    const uint32_t total = (m_challenge.expiresInMs > 0) ? m_challenge.expiresInMs : 15000;
    const float pct = (elapsed < total) ? (1.0f - static_cast<float>(elapsed) / static_cast<float>(total)) : 0.0f;

    g_canvas.drawRect(12, 70, 136, 5, C_MUTED);
    const int16_t fillW = static_cast<int16_t>(134.0f * pct);
    if (fillW > 0) {
        g_canvas.fillRect(13, 71, fillW, 3, C_RED);
    }

    const uint32_t remSec = (total > elapsed) ? ((total - elapsed + 999) / 1000) : 0;
    char secBuf[24];
    std::snprintf(secBuf, sizeof(secBuf), "Expires in %us", static_cast<unsigned>(remSec));
    g_canvas.setTextColor(C_LGRAY);
    g_canvas.setCursor(40, 79);
    g_canvas.print(secBuf);

    // Bottom physical touch prompts
    g_canvas.fillRoundRect(8, 93, 68, 30, 4, C_MAROON);
    g_canvas.drawRoundRect(8, 93, 68, 30, 4, C_RED);
    g_canvas.setTextColor(C_WHITE);
    g_canvas.setCursor(16, 97);
    g_canvas.print("LEFT EAR");
    g_canvas.setTextColor(C_RED);
    g_canvas.setCursor(28, 109);
    g_canvas.print("DENY");

    g_canvas.fillRoundRect(84, 93, 68, 30, 4, C_DARKGREEN);
    g_canvas.drawRoundRect(84, 93, 68, 30, 4, C_GREEN);
    g_canvas.setTextColor(C_WHITE);
    g_canvas.setCursor(90, 97);
    g_canvas.print("RIGHT EAR");
    g_canvas.setTextColor(C_GREEN);
    g_canvas.setCursor(97, 109);
    g_canvas.print("APPROVE");
}

void DisplayUI::renderFaceScreen(uint32_t nowMs) {
    g_canvas.fillScreen(C_WHITE);

    RobotState mode = m_state;
    if (mode == RobotState::HAPPY && nowMs > m_happyUntilMs) {
        mode = RobotState::IDLE;
        m_state = RobotState::IDLE;
    }

    // Top status bar (y = 0..13)
    g_canvas.fillRect(0, 0, TFT_W, 13, C_NAVY);
    const uint16_t dotColor = !m_wifiOk ? C_RED : (!m_brainOk ? C_AMBER : C_GREEN);
    g_canvas.fillRect(3, 4, 5, 5, dotColor);

    char ticker[25]{};
    if (!m_wifiOk) {
        std::snprintf(ticker, sizeof(ticker), "WIFI: Connecting...");
    } else if (!m_brainOk) {
        std::snprintf(ticker, sizeof(ticker), "BUS: Connecting %d", BRAIN_PORT);
    } else {
        std::snprintf(ticker, sizeof(ticker), "%s: %s", stateLabel(mode), m_detail);
    }
    g_canvas.setTextColor(C_WHITE);
    g_canvas.setTextSize(1);
    g_canvas.setCursor(11, 3);
    g_canvas.print(ticker);

    // Periodic blink & breathing bob
    const uint32_t blinkCycle = nowMs % 3800;
    const float blinkFactor = (blinkCycle < 140)
        ? std::sin((static_cast<float>(blinkCycle) / 140.0f) * 3.14159f)
        : 0.0f;
    const int16_t bob = static_cast<int16_t>(std::sin(nowMs * 0.003f) * 1.5f);

    // Cheek blush
    g_canvas.fillCircle(22, 67 + bob, 6, C_PINK);
    g_canvas.fillCircle(138, 67 + bob, 6, C_PINK);

    int16_t ew = 24, eh = 30, er = 10, gazeX = 0;
    if (mode == RobotState::LISTENING) {
        ew = 26; eh = 32; er = 12;
    } else if (mode == RobotState::THINKING || mode == RobotState::TOOL_CALL) {
        ew = 26; eh = 17; er = 5;
        gazeX = static_cast<int16_t>(std::sin(nowMs * 0.005f) * 4.0f);
    }

    drawEye(52 + gazeX, 49 + bob, ew, eh, er, mode, blinkFactor);
    drawEye(108 + gazeX, 49 + bob, ew, eh, er, mode, blinkFactor);

    if (mode == RobotState::THINKING || mode == RobotState::TOOL_CALL) {
        const uint16_t brk = (mode == RobotState::TOOL_CALL) ? C_AMBER : C_MUTED;
        g_canvas.drawFastHLine(8, 17, 10, brk);
        g_canvas.drawFastVLine(8, 17, 8, brk);
        g_canvas.drawFastHLine(142, 17, 10, brk);
        g_canvas.drawFastVLine(152, 17, 8, brk);
    }

    // Mouth / audio visualizer
    if (mode == RobotState::LISTENING || mode == RobotState::SPEAKING) {
        const uint16_t barColor = (mode == RobotState::LISTENING) ? C_SKY : C_BLACK;
        const float ampScale = (mode == RobotState::SPEAKING && m_mouthOpen > 0)
            ? (0.4f + (static_cast<float>(m_mouthOpen) / 255.0f) * 0.9f)
            : 0.9f;
        for (int i = -2; i <= 2; ++i) {
            const float wave = std::abs(std::sin(nowMs * 0.014f + i * 1.1f));
            const int16_t bh = std::max<int16_t>(3, static_cast<int16_t>((3.0f + wave * 9.0f) * ampScale));
            g_canvas.fillRect(79 + i * 6, 84 - bh / 2, 2, bh, barColor);
        }
    } else if (mode == RobotState::THINKING || mode == RobotState::TOOL_CALL) {
        g_canvas.fillRect(72, 78 + bob, 16, 2, C_BLACK);
    } else {
        for (int deg = 25; deg <= 155; deg += 5) {
            const float a = deg * 0.0174532925f;
            const int16_t mx = 80 + static_cast<int16_t>(std::cos(a) * 9.0f);
            const int16_t my = 73 + bob + static_cast<int16_t>(std::sin(a) * 9.0f);
            g_canvas.fillRect(mx, my, 2, 2, C_BLACK);
        }
    }

    // Bottom Live Spotify / YouTube Media Card or Custom Widget Card (y = 97..125)
    const uint16_t cardBorder = m_media.active
        ? (m_media.playing ? C_GREEN : C_CYAN)
        : (m_widget.active ? m_widget.color : C_SLATE);
    g_canvas.fillRoundRect(4, 97, 152, 28, 4, C_NAVY);
    g_canvas.drawRoundRect(4, 97, 152, 28, 4, cardBorder);

    g_canvas.setTextSize(1);
    if (m_media.active) {
        g_canvas.setTextColor(m_media.playing ? C_GREEN : C_CYAN);
        g_canvas.setCursor(9, 100);
        g_canvas.print(m_media.playing ? "NOW PLAYING" : "PAUSED");

        char trackBuf[25]{};
        if (m_media.artist[0] != '\0') {
            std::snprintf(trackBuf, sizeof(trackBuf), "%s - %s", m_media.title, m_media.artist);
        } else {
            std::snprintf(trackBuf, sizeof(trackBuf), "%s", m_media.title);
        }
        g_canvas.setTextColor(C_WHITE);
        g_canvas.setCursor(9, 109);
        g_canvas.print(trackBuf);

        float livePos = m_media.posSec;
        if (m_media.playing && m_media.updatedAtMs > 0) {
            livePos += static_cast<float>(nowMs - m_media.updatedAtMs) / 1000.0f;
        }
        const float prog = (m_media.durSec > 0.0f)
            ? std::max(0.0f, std::min(1.0f, livePos / m_media.durSec))
            : 0.0f;
        g_canvas.fillRect(9, 119, 142, 3, C_SLATE);
        const int16_t fillPx = static_cast<int16_t>(142.0f * prog);
        if (fillPx > 0) {
            g_canvas.fillRect(9, 119, fillPx, 3, m_media.playing ? C_GREEN : C_CYAN);
        }
    } else if (m_widget.active) {
        g_canvas.setTextColor(m_widget.color);
        g_canvas.setCursor(9, 101);
        g_canvas.print(m_widget.title);
        g_canvas.setTextColor(C_WHITE);
        g_canvas.setCursor(9, 112);
        g_canvas.print(m_widget.metric);
    } else {
        g_canvas.setTextColor(C_MUTED);
        g_canvas.setCursor(9, 101);
        g_canvas.print("LOBO COMPANION");
        g_canvas.setTextColor(C_LGRAY);
        g_canvas.setCursor(9, 112);
        g_canvas.print("L-Ear: Talk | R-Ear: Pet");
    }
}

void DisplayUI::render(uint32_t nowMs) {
    if ((nowMs - m_lastRenderMs) < 33) {
        return; // ~30 FPS cap
    }
    m_lastRenderMs = nowMs;

    if (m_showResolution) {
        if (nowMs <= m_resolutionUntilMs) {
            renderResolutionScreen();
        } else {
            m_showResolution = false;
            renderFaceScreen(nowMs);
        }
    } else if (m_challenge.active || m_state == RobotState::WAITING_2FA) {
        render2FAScreen(nowMs);
    } else if (m_widgetFrame.active && m_state == RobotState::IDLE) {
        renderWidgetFrameScreen();
    } else {
        renderFaceScreen(nowMs);
    }

    g_tft.startWrite();
    g_tft.setAddrWindow(0, 0, TFT_W, TFT_H);
    g_tft.writePixels(g_canvas.getBuffer(), static_cast<uint32_t>(TFT_W) * TFT_H);
    g_tft.endWrite();
}

} // namespace lobo::ui
