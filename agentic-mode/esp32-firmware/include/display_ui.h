#pragma once

#include <cstdint>

namespace lobo::ui {

enum class RobotState : uint8_t {
    IDLE = 0,
    LISTENING,
    THINKING,
    TOOL_CALL,
    SPEAKING,
    HAPPY,
    WAITING_2FA,
};

struct MediaOverlay {
    bool     active = false;
    bool     playing = false;
    char     title[64]{};
    char     artist[64]{};
    float    posSec = 0.0f;
    float    durSec = 0.0f;
    uint32_t updatedAtMs = 0;
};

struct ChallengeOverlay {
    bool     active = false;
    char     actionTitle[96]{};
    char     riskTier[32]{};
    uint32_t expiresInMs = 15000;
    uint32_t startMs = 0;
};

struct CustomWidgetOverlay {
    bool     active = false;
    char     title[32]{"WIDGET"};
    char     metric[32]{"OK"};
    char     icon[16]{"star"};
    uint16_t color = 0x07FF; // Cyan
};

enum class WidgetPrimOp : uint8_t {
    RECT = 0,
    FILL_RECT,
    LINE,
    CANDLE,
    BAR,
    TEXT,
};

struct WidgetPrimitive {
    WidgetPrimOp op = WidgetPrimOp::RECT;
    int16_t  x = 0;
    int16_t  y = 0;
    int16_t  w = 0;   // w (or x2 for LINE)
    int16_t  h = 0;   // h
    int16_t  o = 0;   // candle open_y
    int16_t  c = 0;   // candle close_y
    int16_t  hi = 0;  // candle high_y (or y1 for LINE)
    int16_t  lo = 0;  // candle low_y (or y2 for LINE)
    uint16_t color = 0xFFFF;
    uint8_t  size = 1;
    bool     bull = true;
    char     text[44]{};
};

static constexpr int MAX_WIDGET_PRIMS = 48;

struct WidgetFrameState {
    bool            active = false;
    uint16_t        bg = 0x08A5;
    uint8_t         count = 0;
    WidgetPrimitive prims[MAX_WIDGET_PRIMS]{};
};

class DisplayUI {
public:
    bool begin();
    void render(uint32_t nowMs);

    void setConnectionStatus(bool wifiConnected, bool brainConnected);
    void setRobotState(RobotState state, const char* detail = "");
    void setStateFromStrings(const char* stateOrEmotion, const char* detail = "");
    void setMouthOpen(uint8_t mouthOpen);

    void setMedia(const char* trackLabel, bool playing, float posSec, float durSec);
    void setChallenge(bool active, const char* actionTitle = "", const char* riskTier = "", uint32_t expiresInMs = 15000);
    void showResolutionBadge(bool approved, uint32_t durationMs = 1200);

    void setCustomWidget(const char* title, const char* metric, const char* icon, const char* hexColor);
    void clearCustomWidget();

    // JSON draw-frame primitives streamed directly from Laptop WidgetRuntime
    void beginWidgetFrame(const char* bgHex);
    void addWidgetPrimitive(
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
    );
    void commitWidgetFrame();
    void clearWidgetFrame();

    RobotState state() const noexcept { return m_state; }

private:
    void render2FAScreen(uint32_t nowMs);
    void renderResolutionScreen();
    void renderWidgetFrameScreen();
    void renderFaceScreen(uint32_t nowMs);
    void drawEye(int16_t cx, int16_t cy, int16_t w, int16_t h, int16_t r, RobotState mode, float blinkFactor);

    bool       m_wifiOk = false;
    bool       m_brainOk = false;
    RobotState m_state = RobotState::IDLE;
    char       m_detail[64]{"Booting..."};
    uint8_t    m_mouthOpen = 0;
    uint32_t   m_happyUntilMs = 0;
    uint32_t   m_lastRenderMs = 0;

    bool       m_showResolution = false;
    bool       m_resolutionApproved = false;
    uint32_t   m_resolutionUntilMs = 0;

    MediaOverlay        m_media{};
    ChallengeOverlay    m_challenge{};
    CustomWidgetOverlay m_widget{};
    WidgetFrameState    m_widgetFrame{};
};

} // namespace lobo::ui
