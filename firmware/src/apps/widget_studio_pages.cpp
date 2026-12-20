#include "apps/widget_studio_pages.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>

#ifdef ESP32
#include <Arduino.h>
#else
#include <chrono>
#endif

#include "hal/audio_hal.h"
#include "hal/storage_hal.h"

namespace petbot::firmware::apps {

using petbot::hal::AudioHal;
using petbot::hal::SoundId;
using petbot::hal::StorageHal;
using petbot::hal::TouchGesture;
namespace colors = petbot::hal::colors;

namespace {

constexpr float kPi = 3.14159265358979323846f;
constexpr float kTwoPi = 6.28318530717958647692f;
constexpr int16_t kW = 160;
constexpr int16_t kH = 128;

inline uint32_t studioMillis() noexcept {
#ifdef ESP32
    return millis();
#else
    using namespace std::chrono;
    return static_cast<uint32_t>(
        duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count()
    );
#endif
}

inline uint16_t rgb(uint8_t r, uint8_t g, uint8_t b) noexcept {
    return Canvas128x160::colorRGB(r, g, b);
}

inline bool strEqCI(const char* a, const char* b) noexcept {
    if (!a || !b) return false;
    while (*a && *b) {
        char ca = *a;
        char cb = *b;
        if (ca >= 'A' && ca <= 'Z') ca = static_cast<char>(ca + 32);
        if (cb >= 'A' && cb <= 'Z') cb = static_cast<char>(cb + 32);
        if (ca != cb) return false;
        ++a;
        ++b;
    }
    return *a == '\0' && *b == '\0';
}

inline float clampF(float v, float lo, float hi) noexcept {
    return v < lo ? lo : (v > hi ? hi : v);
}

inline float lerpF(float a, float b, float t) noexcept {
    return a + (b - a) * t;
}

inline uint16_t lerpColor565(uint16_t c1, uint16_t c2, float t) noexcept {
    const float u = clampF(t, 0.0f, 1.0f);
    const uint8_t alpha = static_cast<uint8_t>(u * 255.0f + 0.5f);
    return Canvas128x160::blendAlpha(c2, c1, alpha);
}

// Fast triangle rasterizer for analog needles, sector wedges, and bevel strokes
void fillTriangle(
    Canvas128x160& c,
    float x0, float y0,
    float x1, float y1,
    float x2, float y2,
    uint16_t col
) noexcept {
    const int16_t minX = std::max<int16_t>(0, static_cast<int16_t>(std::floor(std::min({x0, x1, x2}))));
    const int16_t maxX = std::min<int16_t>(kW - 1, static_cast<int16_t>(std::ceil(std::max({x0, x1, x2}))));
    const int16_t minY = std::max<int16_t>(0, static_cast<int16_t>(std::floor(std::min({y0, y1, y2}))));
    const int16_t maxY = std::min<int16_t>(kH - 1, static_cast<int16_t>(std::ceil(std::max({y0, y1, y2}))));
    const float area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (std::fabs(area) < 0.01f) {
        c.drawLine(static_cast<int16_t>(x0), static_cast<int16_t>(y0),
                   static_cast<int16_t>(x1), static_cast<int16_t>(y1), col);
        return;
    }
    const float invArea = 1.0f / area;
    for (int16_t py = minY; py <= maxY; ++py) {
        const float fy = static_cast<float>(py) + 0.5f;
        for (int16_t px = minX; px <= maxX; ++px) {
            const float fx = static_cast<float>(px) + 0.5f;
            const float w0 = ((x1 - fx) * (y2 - fy) - (y1 - fy) * (x2 - fx)) * invArea;
            const float w1 = ((x2 - fx) * (y0 - fy) - (y2 - fy) * (x0 - fx)) * invArea;
            const float w2 = 1.0f - w0 - w1;
            if (w0 >= -0.001f && w1 >= -0.001f && w2 >= -0.001f) {
                c.drawPixel(px, py, col);
            }
        }
    }
}

void drawThickLine(
    Canvas128x160& c,
    float x0, float y0,
    float x1, float y1,
    float width,
    uint16_t col,
    uint8_t alpha = 255
) noexcept {
    const float dx = x1 - x0;
    const float dy = y1 - y0;
    const float len = std::sqrt(dx * dx + dy * dy);
    if (len < 0.5f) {
        c.blendPixel(static_cast<int16_t>(x0), static_cast<int16_t>(y0), col, alpha);
        return;
    }
    if (width <= 1.2f && alpha == 255) {
        c.drawLine(static_cast<int16_t>(std::lround(x0)), static_cast<int16_t>(std::lround(y0)),
                   static_cast<int16_t>(std::lround(x1)), static_cast<int16_t>(std::lround(y1)), col);
        return;
    }
    const float hw = width * 0.5f;
    const float nx = (-dy / len) * hw;
    const float ny = (dx / len) * hw;
    if (alpha == 255) {
        fillTriangle(c, x0 - nx, y0 - ny, x0 + nx, y0 + ny, x1 + nx, y1 + ny, col);
        fillTriangle(c, x0 - nx, y0 - ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, col);
        if (hw >= 1.2f) {
            c.fillCircle(static_cast<int16_t>(std::lround(x0)), static_cast<int16_t>(std::lround(y0)),
                         static_cast<int16_t>(hw * 0.8f), col);
            c.fillCircle(static_cast<int16_t>(std::lround(x1)), static_cast<int16_t>(std::lround(y1)),
                         static_cast<int16_t>(hw * 0.8f), col);
        }
    } else {
        const int steps = std::max(2, static_cast<int>(len * 1.5f));
        const int r = std::max(0, static_cast<int>(std::lround(hw - 0.3f)));
        for (int s = 0; s <= steps; ++s) {
            const float u = static_cast<float>(s) / static_cast<float>(steps);
            const int16_t px = static_cast<int16_t>(std::lround(lerpF(x0, x1, u)));
            const int16_t py = static_cast<int16_t>(std::lround(lerpF(y0, y1, u)));
            if (r <= 0) {
                c.blendPixel(px, py, col, alpha);
            } else {
                for (int oy = -r; oy <= r; ++oy) {
                    for (int ox = -r; ox <= r; ++ox) {
                        if (ox * ox + oy * oy <= r * r + 1) {
                            c.blendPixel(px + ox, py + oy, col, alpha);
                        }
                    }
                }
            }
        }
    }
}

void drawArc(
    Canvas128x160& c,
    float cx, float cy,
    float r,
    float startRad,
    float endRad,
    float width,
    uint16_t col,
    uint8_t alpha = 255
) noexcept {
    const float span = endRad - startRad;
    if (std::fabs(span) < 0.005f || r <= 1.0f) return;
    const int segs = std::max(10, static_cast<int>(std::ceil(std::fabs(span) * r * 0.45f)));
    float pxPrev = cx + std::cos(startRad) * r;
    float pyPrev = cy + std::sin(startRad) * r;
    for (int i = 1; i <= segs; ++i) {
        const float a = startRad + span * (static_cast<float>(i) / static_cast<float>(segs));
        const float px = cx + std::cos(a) * r;
        const float py = cy + std::sin(a) * r;
        drawThickLine(c, pxPrev, pyPrev, px, py, width, col, alpha);
        pxPrev = px;
        pyPrev = py;
    }
}

void drawRing(
    Canvas128x160& c,
    float cx, float cy,
    float r,
    float width,
    uint16_t col,
    uint8_t alpha = 255
) noexcept {
    drawArc(c, cx, cy, r, 0.0f, kTwoPi, width, col, alpha);
}

void drawTextCentered(
    Canvas128x160& c,
    int16_t centerX,
    int16_t y,
    const char* text,
    uint16_t col,
    uint8_t size = 1,
    uint16_t bg = colors::Black
) noexcept {
    if (!text) return;
    const int16_t textW = static_cast<int16_t>(std::strlen(text) * 6 * size);
    c.drawText(centerX - textW / 2, y, text, col, bg, size, true);
}

void drawTextRight(
    Canvas128x160& c,
    int16_t rightX,
    int16_t y,
    const char* text,
    uint16_t col,
    uint8_t size = 1
) noexcept {
    if (!text) return;
    const int16_t textW = static_cast<int16_t>(std::strlen(text) * 6 * size);
    c.drawText(rightX - textW, y, text, col, colors::Black, size, true);
}

// Chamfered 7-segment table matching Phosphor Grid (bits a..g)
constexpr uint8_t kSegTable[10] = {
    0b0111111, // 0
    0b0000110, // 1
    0b1011011, // 2
    0b1001111, // 3
    0b1100110, // 4
    0b1101101, // 5
    0b1111101, // 6
    0b0000111, // 7
    0b1111111, // 8
    0b1101111, // 9
};

void draw7SegDigit(
    Canvas128x160& c,
    int16_t x, int16_t y,
    int16_t w, int16_t h,
    int16_t thick,
    uint8_t digit,
    uint16_t onCol,
    uint16_t ghostCol
) noexcept {
    const uint8_t mask = (digit < 10) ? kSegTable[digit] : 0;
    const int16_t midY = y + h / 2;
    const int16_t segLenH = std::max<int16_t>(4, w - 2 * thick);
    const int16_t segLenV = std::max<int16_t>(4, (h / 2) - thick - 1);

    auto drawSeg = [&](bool active, int16_t sx, int16_t sy, int16_t sw, int16_t sh) {
        const uint16_t col = active ? onCol : ghostCol;
        if (col == colors::Black && !active) return;
        c.fillRoundRect(sx, sy, sw, sh, std::max<int16_t>(1, thick / 3), col);
    };

    // a (top), b (tr), c (br), d (bot), e (bl), f (tl), g (mid)
    drawSeg((mask & 0x01) != 0, x + thick, y, segLenH, thick);
    drawSeg((mask & 0x02) != 0, x + w - thick, y + thick, thick, segLenV);
    drawSeg((mask & 0x04) != 0, x + w - thick, midY + 1, thick, segLenV);
    drawSeg((mask & 0x08) != 0, x + thick, y + h - thick, segLenH, thick);
    drawSeg((mask & 0x10) != 0, x, midY + 1, thick, segLenV);
    drawSeg((mask & 0x20) != 0, x, y + thick, thick, segLenV);
    drawSeg((mask & 0x40) != 0, x + thick, midY - thick / 2, segLenH, thick);
}

// Crisp 5x7 matrix font for Quantum Grain, Kinetik Grid, and Big Readouts
constexpr uint8_t kMatrixDigits[10][7] = {
    {0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110}, // 0
    {0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110}, // 1
    {0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111}, // 2
    {0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110}, // 3
    {0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010}, // 4
    {0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110}, // 5
    {0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110}, // 6
    {0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000}, // 7
    {0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110}, // 8
    {0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100}, // 9
};

void drawMatrixDigit(
    Canvas128x160& c,
    int16_t x, int16_t y,
    int16_t cellSize,
    int16_t gap,
    uint8_t digit,
    uint16_t activeCol,
    uint16_t socketCol,
    uint16_t highlightTop = 0,
    bool drawHighlight = false
) noexcept {
    if (digit > 9) return;
    const int16_t step = cellSize + gap;
    for (int row = 0; row < 7; ++row) {
        const uint8_t bits = kMatrixDigits[digit][row];
        for (int col = 0; col < 5; ++col) {
            const bool on = ((bits >> (4 - col)) & 1) != 0;
            const int16_t px = x + col * step;
            const int16_t py = y + row * step;
            if (on) {
                const uint16_t shade = (drawHighlight && row < 3)
                    ? lerpColor565(highlightTop, activeCol, static_cast<float>(row) / 3.0f)
                    : activeCol;
                c.fillRoundRect(px, py, cellSize, cellSize, 1, shade);
            } else if (socketCol != colors::Black) {
                c.fillRect(px, py, cellSize, cellSize, socketCol);
            }
        }
    }
}

// 13-point cubic Bezier strokes matching Mercury Flow numerals at normalized [0..1]
constexpr float kMercuryPts[10][13][2] = {
    {{0.5f,0.06f},{0.88f,0.06f},{0.92f,0.28f},{0.92f,0.5f},{0.92f,0.72f},{0.88f,0.94f},{0.5f,0.94f},{0.12f,0.94f},{0.08f,0.72f},{0.08f,0.5f},{0.08f,0.28f},{0.12f,0.06f},{0.5f,0.06f}},
    {{0.24f,0.22f},{0.38f,0.14f},{0.48f,0.09f},{0.55f,0.07f},{0.55f,0.24f},{0.55f,0.38f},{0.55f,0.52f},{0.55f,0.68f},{0.55f,0.82f},{0.55f,0.93f},{0.55f,0.93f},{0.55f,0.93f},{0.55f,0.93f}},
    {{0.14f,0.24f},{0.18f,0.04f},{0.84f,0.04f},{0.86f,0.27f},{0.88f,0.48f},{0.42f,0.64f},{0.12f,0.92f},{0.36f,0.92f},{0.64f,0.92f},{0.90f,0.92f},{0.90f,0.92f},{0.90f,0.92f},{0.90f,0.92f}},
    {{0.16f,0.14f},{0.46f,0.02f},{0.88f,0.10f},{0.86f,0.29f},{0.84f,0.44f},{0.52f,0.48f},{0.34f,0.48f},{0.66f,0.48f},{0.90f,0.62f},{0.88f,0.78f},{0.86f,0.96f},{0.34f,0.96f},{0.14f,0.84f}},
    {{0.68f,0.93f},{0.68f,0.65f},{0.68f,0.35f},{0.68f,0.08f},{0.48f,0.30f},{0.26f,0.48f},{0.10f,0.66f},{0.34f,0.66f},{0.62f,0.66f},{0.90f,0.66f},{0.90f,0.66f},{0.90f,0.66f},{0.90f,0.66f}},
    {{0.84f,0.08f},{0.58f,0.08f},{0.34f,0.08f},{0.18f,0.08f},{0.16f,0.22f},{0.15f,0.34f},{0.16f,0.46f},{0.56f,0.40f},{0.90f,0.52f},{0.88f,0.74f},{0.86f,0.94f},{0.36f,0.96f},{0.14f,0.86f}},
    {{0.78f,0.08f},{0.32f,0.06f},{0.12f,0.34f},{0.12f,0.66f},{0.12f,0.92f},{0.88f,0.96f},{0.88f,0.70f},{0.88f,0.44f},{0.24f,0.42f},{0.12f,0.64f},{0.12f,0.64f},{0.12f,0.64f},{0.12f,0.64f}},
    {{0.14f,0.08f},{0.40f,0.08f},{0.66f,0.08f},{0.88f,0.08f},{0.72f,0.34f},{0.54f,0.62f},{0.36f,0.93f},{0.36f,0.93f},{0.36f,0.93f},{0.36f,0.93f},{0.36f,0.93f},{0.36f,0.93f},{0.36f,0.93f}},
    {{0.5f,0.48f},{0.88f,0.46f},{0.88f,0.06f},{0.5f,0.06f},{0.12f,0.06f},{0.12f,0.46f},{0.5f,0.48f},{0.92f,0.52f},{0.92f,0.94f},{0.5f,0.94f},{0.08f,0.94f},{0.08f,0.52f},{0.5f,0.48f}},
    {{0.86f,0.42f},{0.70f,0.64f},{0.12f,0.60f},{0.12f,0.30f},{0.12f,0.02f},{0.88f,0.02f},{0.88f,0.36f},{0.88f,0.68f},{0.66f,0.94f},{0.22f,0.92f},{0.22f,0.92f},{0.22f,0.92f},{0.22f,0.92f}},
};

void drawMercuryDigit(
    Canvas128x160& c,
    float x, float y, float w, float h,
    uint8_t digit,
    uint16_t glowCol,
    uint16_t coreCol
) noexcept {
    if (digit > 9) return;
    for (int pass = 0; pass < 2; ++pass) {
        const float thick = (pass == 0) ? 5.0f : 2.8f;
        const uint16_t col = (pass == 0) ? glowCol : coreCol;
        const uint8_t alpha = (pass == 0) ? 140 : 255;
        for (int s = 0; s < 4; ++s) {
            const int i0 = s * 3;
            const float x0 = x + kMercuryPts[digit][i0][0] * w;
            const float y0 = y + kMercuryPts[digit][i0][1] * h;
            const float x1 = x + kMercuryPts[digit][i0 + 1][0] * w;
            const float y1 = y + kMercuryPts[digit][i0 + 1][1] * h;
            const float x2 = x + kMercuryPts[digit][i0 + 2][0] * w;
            const float y2 = y + kMercuryPts[digit][i0 + 2][1] * h;
            const float x3 = x + kMercuryPts[digit][i0 + 3][0] * w;
            const float y3 = y + kMercuryPts[digit][i0 + 3][1] * h;
            float prevX = x0, prevY = y0;
            constexpr int steps = 8;
            for (int k = 1; k <= steps; ++k) {
                const float u = static_cast<float>(k) / static_cast<float>(steps);
                const float iu = 1.0f - u;
                const float b0 = iu * iu * iu;
                const float b1 = 3.0f * iu * iu * u;
                const float b2 = 3.0f * iu * u * u;
                const float b3 = u * u * u;
                const float px = b0 * x0 + b1 * x1 + b2 * x2 + b3 * x3;
                const float py = b0 * y0 + b1 * y1 + b2 * y2 + b3 * y3;
                if (std::fabs(px - prevX) + std::fabs(py - prevY) > 0.25f) {
                    drawThickLine(c, prevX, prevY, px, py, thick, col, alpha);
                }
                prevX = px;
                prevY = py;
            }
        }
    }
}

void drawMStripeEmblem(Canvas128x160& c, int16_t x, int16_t y, uint16_t sky, uint16_t blue, uint16_t red) noexcept {
    const uint16_t cols[3] = {sky, blue, red};
    for (int i = 0; i < 3; ++i) {
        const float sx = static_cast<float>(x + i * 4);
        fillTriangle(c, sx + 2.0f, static_cast<float>(y),
                     sx + 4.5f, static_cast<float>(y),
                     sx + 2.0f, static_cast<float>(y + 7), cols[i]);
        fillTriangle(c, sx + 2.0f, static_cast<float>(y),
                     sx + 2.0f, static_cast<float>(y + 7),
                     sx - 0.5f, static_cast<float>(y + 7), cols[i]);
    }
}

// Compute analog hand angle (radians where -PI/2 is 12 o'clock)
inline float computeSecondAngle(uint8_t seconds, uint16_t subMs, AnalogPhysicsMode phys) noexcept {
    const float sec = static_cast<float>(seconds);
    const float sub = static_cast<float>(subMs) / 1000.0f;
    float s = sec + sub;
    if (phys == AnalogPhysicsMode::Chrono5Hz) {
        s = sec + std::floor(sub * 5.0f) / 5.0f;
    } else if (phys == AnalogPhysicsMode::SpringMech) {
        if (sub < 0.14f) {
            const float p = sub / 0.14f;
            const float bounce = 1.0f - std::exp(-p * 6.5f) * std::cos(p * 11.0f);
            s = sec + clampF(bounce, 0.0f, 1.18f) * 0.14f;
        }
    }
    return -kPi * 0.5f + (s / 60.0f) * kTwoPi;
}

} // namespace

// ============================================================================
// WidgetStudioConfigStore Implementation
// ============================================================================

WidgetStudioConfigStore& WidgetStudioConfigStore::instance() noexcept {
    static WidgetStudioConfigStore store;
    return store;
}

void WidgetStudioConfigStore::init() noexcept {
    if (initialized_) return;
    initialized_ = true;
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/widget_cfg.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(WidgetStudioConfig)) {
        WidgetStudioConfig loaded{};
        std::memcpy(&loaded, buf, sizeof(WidgetStudioConfig));
        StorageHal::instance().freeBuffer(buf);
        if (loaded.magic == 0x57535432) {
            config_ = loaded;
            return;
        }
    }
    save();
}

void WidgetStudioConfigStore::update(const WidgetStudioConfig& next) noexcept {
    if (!initialized_) init();
    config_ = next;
    config_.magic = 0x57535432;
    save();
}

void WidgetStudioConfigStore::save() noexcept {
    StorageHal::instance().writeFileAtomic(
        "/state/widget_cfg.bin",
        reinterpret_cast<const uint8_t*>(&config_),
        sizeof(WidgetStudioConfig),
        true
    );
}

ClockFaceStyle WidgetStudioConfigStore::parseClockStyle(const char* name) noexcept {
    if (!name) return ClockFaceStyle::Phosphor;
    if (strEqCI(name, "phosphor")) return ClockFaceStyle::Phosphor;
    if (strEqCI(name, "mercury")) return ClockFaceStyle::Mercury;
    if (strEqCI(name, "kinetik") || strEqCI(name, "kinetik_grid")) return ClockFaceStyle::Kinetik;
    if (strEqCI(name, "quantum")) return ClockFaceStyle::Quantum;
    if (strEqCI(name, "chroma")) return ClockFaceStyle::Chroma;
    if (strEqCI(name, "apex") || strEqCI(name, "apex_chrono")) return ClockFaceStyle::ApexDigital;
    if (strEqCI(name, "pulse") || strEqCI(name, "pulse_roller")) return ClockFaceStyle::PulseRoller;
    if (strEqCI(name, "cyber") || strEqCI(name, "cyber_ruler")) return ClockFaceStyle::CyberRuler;
    if (strEqCI(name, "orbita") || strEqCI(name, "analog")) return ClockFaceStyle::Orbita;
    if (strEqCI(name, "kinetic_drum") || strEqCI(name, "kinetic")) return ClockFaceStyle::KineticDrum;
    if (strEqCI(name, "horizon")) return ClockFaceStyle::Horizon;
    if (strEqCI(name, "chromatic")) return ClockFaceStyle::Chromatic;
    if (strEqCI(name, "squircle")) return ClockFaceStyle::Squircle;
    return ClockFaceStyle::Phosphor;
}

const char* WidgetStudioConfigStore::clockStyleToName(ClockFaceStyle s) noexcept {
    switch (s) {
        case ClockFaceStyle::Phosphor: return "phosphor";
        case ClockFaceStyle::Mercury: return "mercury";
        case ClockFaceStyle::Kinetik: return "kinetik";
        case ClockFaceStyle::Quantum: return "quantum";
        case ClockFaceStyle::Chroma: return "chroma";
        case ClockFaceStyle::ApexDigital: return "apex";
        case ClockFaceStyle::PulseRoller: return "pulse";
        case ClockFaceStyle::CyberRuler: return "cyber";
        case ClockFaceStyle::Orbita: return "orbita";
        case ClockFaceStyle::KineticDrum: return "kinetic_drum";
        case ClockFaceStyle::Horizon: return "horizon";
        case ClockFaceStyle::Chromatic: return "chromatic";
        case ClockFaceStyle::Squircle: return "squircle";
    }
    return "phosphor";
}

AnalogPhysicsMode WidgetStudioConfigStore::parseAnalogPhysics(const char* name) noexcept {
    if (!name) return AnalogPhysicsMode::Silk;
    if (strEqCI(name, "spring")) return AnalogPhysicsMode::SpringMech;
    if (strEqCI(name, "chrono5hz") || strEqCI(name, "5hz")) return AnalogPhysicsMode::Chrono5Hz;
    return AnalogPhysicsMode::Silk;
}

FocusTimerStyle WidgetStudioConfigStore::parseFocusStyle(const char* name) noexcept {
    if (!name) return FocusTimerStyle::ChronoDial;
    if (strEqCI(name, "orbital")) return FocusTimerStyle::OrbitalGauge;
    if (strEqCI(name, "aero")) return FocusTimerStyle::AeroCockpit;
    if (strEqCI(name, "apex")) return FocusTimerStyle::ApexDigital;
    if (strEqCI(name, "pulse")) return FocusTimerStyle::PulseRoller;
    if (strEqCI(name, "cyber")) return FocusTimerStyle::CyberRuler;
    return FocusTimerStyle::ChronoDial;
}

const char* WidgetStudioConfigStore::focusStyleToName(FocusTimerStyle s) noexcept {
    switch (s) {
        case FocusTimerStyle::ChronoDial: return "chrono";
        case FocusTimerStyle::OrbitalGauge: return "orbital";
        case FocusTimerStyle::AeroCockpit: return "aero";
        case FocusTimerStyle::ApexDigital: return "apex";
        case FocusTimerStyle::PulseRoller: return "pulse";
        case FocusTimerStyle::CyberRuler: return "cyber";
    }
    return "chrono";
}

FocusThemeId WidgetStudioConfigStore::parseFocusTheme(const char* name) noexcept {
    if (!name) return FocusThemeId::Stealth;
    if (strEqCI(name, "racing")) return FocusThemeId::Racing;
    if (strEqCI(name, "cobalt")) return FocusThemeId::Cobalt;
    if (strEqCI(name, "swiss")) return FocusThemeId::Swiss;
    return FocusThemeId::Stealth;
}

const char* WidgetStudioConfigStore::focusThemeToName(FocusThemeId t) noexcept {
    switch (t) {
        case FocusThemeId::Stealth: return "stealth";
        case FocusThemeId::Racing: return "racing";
        case FocusThemeId::Cobalt: return "cobalt";
        case FocusThemeId::Swiss: return "swiss";
    }
    return "stealth";
}

QuoteAnimStyle WidgetStudioConfigStore::parseQuoteAnim(const char* name) noexcept {
    if (!name) return QuoteAnimStyle::AetherRibbon;
    if (strEqCI(name, "orbital")) return QuoteAnimStyle::OrbitalHalo;
    if (strEqCI(name, "zen")) return QuoteAnimStyle::ZenRipples;
    if (strEqCI(name, "ember")) return QuoteAnimStyle::EmberDrift;
    return QuoteAnimStyle::AetherRibbon;
}

const char* WidgetStudioConfigStore::quoteAnimToName(QuoteAnimStyle a) noexcept {
    switch (a) {
        case QuoteAnimStyle::AetherRibbon: return "aether";
        case QuoteAnimStyle::OrbitalHalo: return "orbital";
        case QuoteAnimStyle::ZenRipples: return "zen";
        case QuoteAnimStyle::EmberDrift: return "ember";
    }
    return "aether";
}

QuotePaletteId WidgetStudioConfigStore::parseQuotePalette(const char* name) noexcept {
    if (!name) return QuotePaletteId::Amber;
    if (strEqCI(name, "cyan")) return QuotePaletteId::Cyan;
    if (strEqCI(name, "lunar")) return QuotePaletteId::Lunar;
    if (strEqCI(name, "sage")) return QuotePaletteId::Sage;
    return QuotePaletteId::Amber;
}

const char* WidgetStudioConfigStore::quotePaletteToName(QuotePaletteId p) noexcept {
    switch (p) {
        case QuotePaletteId::Amber: return "amber";
        case QuotePaletteId::Cyan: return "cyan";
        case QuotePaletteId::Lunar: return "lunar";
        case QuotePaletteId::Sage: return "sage";
    }
    return "amber";
}

TelemetryHudStyle WidgetStudioConfigStore::parseTelemetryStyle(const char* name) noexcept {
    if (!name) return TelemetryHudStyle::MApex;
    if (strEqCI(name, "aether_ferro") || strEqCI(name, "ferro") || strEqCI(name, "aether")) {
        return TelemetryHudStyle::AetherFerro;
    }
    if (strEqCI(name, "classic")) return TelemetryHudStyle::Classic;
    return TelemetryHudStyle::MApex;
}

const char* WidgetStudioConfigStore::telemetryStyleToName(TelemetryHudStyle s) noexcept {
    switch (s) {
        case TelemetryHudStyle::MApex: return "m_apex";
        case TelemetryHudStyle::AetherFerro: return "aether_ferro";
        case TelemetryHudStyle::Classic: return "classic";
    }
    return "m_apex";
}

uint8_t WidgetStudioConfigStore::parseTelemetryPalette(const char* name) noexcept {
    if (!name) return 0;
    if (strEqCI(name, "alpine_white") || strEqCI(name, "mthermal") || strEqCI(name, "1")) return 1;
    if (strEqCI(name, "gt3_night") || strEqCI(name, "flir") || strEqCI(name, "2")) return 2;
    if (strEqCI(name, "csl_titanium") || strEqCI(name, "arctic") || strEqCI(name, "3")) return 3;
    return 0;
}

// ============================================================================
// WidgetStudioRenderer — All 13 Clocks + 6 Focus Timer Styles + 2 Telemetry HUDs
// ============================================================================

void WidgetStudioRenderer::renderClockStudio(
    Canvas128x160& c,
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
) noexcept {
    const WidgetStudioConfig& cfg = WidgetStudioConfigStore::instance().get();
    const bool use12 = !cfg.clock24H;
    const bool isPm = hours24 >= 12;
    uint8_t dispH = hours24;
    if (use12) {
        dispH = hours24 % 12;
        if (dispH == 0) dispH = 12;
    }
    const char* amPmBadge = cfg.clock24H ? "24H" : (isPm ? "PM" : "AM");
    const uint8_t d0 = dispH / 10;
    const uint8_t d1 = dispH % 10;
    const uint8_t d2 = minutes / 10;
    const uint8_t d3 = minutes % 10;
    const char* safeDate = (dateLabel && dateLabel[0] != '\0') ? dateLabel : "LOCAL";
    const float secFloat = static_cast<float>(seconds) + static_cast<float>(subMs) / 1000.0f;
    const float timeSec = static_cast<float>(nowMs) * 0.001f;

    switch (cfg.clockStyle) {
        case ClockFaceStyle::Phosphor: {
            const uint16_t bg = rgb(4, 6, 8);
            const uint16_t teal = rgb(64, 249, 210);
            const uint16_t coral = rgb(255, 107, 74);
            const uint16_t ghost = rgb(13, 28, 26);
            const uint16_t mesh = rgb(16, 33, 31);
            c.clear(bg);

            c.drawText(6, 5, safeDate, teal, bg, 1, true);
            if (hasWeather) {
                char wx[10];
                std::snprintf(wx, sizeof(wx), "%dC", static_cast<int>(weatherTempC));
                drawTextCentered(c, 108, 5, wx, rgb(120, 210, 195), 1, bg);
            }
            c.fillRoundRect(131, 4, 23, 11, 2, coral);
            c.drawText(134, 6, amPmBadge, colors::Black, coral, 1, true);
            c.drawFastHLine(6, 18, 148, mesh);

            // Large 7-seg HH:MM
            draw7SegDigit(c, 6, 26, 23, 48, 4, d0, teal, ghost);
            draw7SegDigit(c, 33, 26, 23, 48, 4, d1, teal, ghost);
            if ((subMs < 520)) {
                c.fillRect(60, 40, 4, 4, teal);
                c.fillRect(60, 56, 4, 4, teal);
            } else {
                c.fillRect(60, 40, 4, 4, ghost);
                c.fillRect(60, 56, 4, 4, ghost);
            }
            draw7SegDigit(c, 68, 26, 23, 48, 4, d2, teal, ghost);
            draw7SegDigit(c, 95, 26, 23, 48, 4, d3, teal, ghost);

            // Right SS mini 7-seg
            draw7SegDigit(c, 127, 46, 11, 22, 2, seconds / 10, coral, ghost);
            draw7SegDigit(c, 141, 46, 11, 22, 2, seconds % 10, coral, ghost);
            c.drawText(131, 35, "SEC", rgb(90, 150, 140), bg, 1, true);

            // Dual-phase harmonic wave (y=93)
            int16_t prevY = 93;
            for (int16_t x = 8; x <= 152; x += 2) {
                const float nx = static_cast<float>(x - 8) / 144.0f;
                const float wy = std::sin(nx * kTwoPi * 2.5f + timeSec * 5.0f) * 5.5f * std::sin(nx * kPi);
                const int16_t py = static_cast<int16_t>(93.0f + wy);
                if (x > 8) c.drawLine(x - 2, prevY, x, py, teal);
                prevY = py;
            }

            // 60-tick bar at bottom (y=112..118)
            for (int i = 0; i < 60; ++i) {
                const int16_t tx = 6 + (i * 148) / 60;
                const bool lit = i <= static_cast<int>(seconds);
                const uint16_t tc = (i == static_cast<int>(seconds)) ? coral : (lit ? teal : mesh);
                c.drawFastVLine(tx, (i % 5 == 0) ? 109 : 112, (i % 5 == 0) ? 9 : 6, tc);
            }
            // Subtle 3px VFD mesh scanlines
            for (int16_t y = 20; y < kH; y += 4) {
                c.drawFastHLine(0, y, kW, Canvas128x160::blendAlpha(bg, colors::Black, 48));
            }
            break;
        }

        case ClockFaceStyle::Mercury: {
            const uint16_t violet = rgb(123, 111, 255);
            const uint16_t silver = rgb(245, 247, 250);
            const uint16_t lav = rgb(180, 174, 255);
            c.clear(colors::Black);

            // Liquid Bezier HH:MM numerals
            drawMercuryDigit(c, 12.0f, 22.0f, 26.0f, 48.0f, d0, violet, silver);
            drawMercuryDigit(c, 44.0f, 22.0f, 26.0f, 48.0f, d1, violet, silver);
            const int16_t dropR = (subMs < 400) ? 3 : 2;
            c.fillCircle(80, 38, dropR, lav);
            c.fillCircle(80, 56, dropR, lav);
            drawMercuryDigit(c, 90.0f, 22.0f, 26.0f, 48.0f, d2, violet, silver);
            drawMercuryDigit(c, 122.0f, 22.0f, 26.0f, 48.0f, d3, violet, silver);

            // Rippling tension ribbon (y=90)
            const float rippleAmp = 2.0f + 4.5f * std::exp(-(static_cast<float>(subMs) / 320.0f));
            int16_t pyPrev = 90;
            for (int16_t x = 10; x <= 150; x += 2) {
                const float u = static_cast<float>(x - 10) / 140.0f;
                const float env = std::sin(u * kPi);
                const float wy = (std::sin(u * 10.0f - timeSec * 4.5f) * 2.2f +
                                  std::sin(u * 16.0f - timeSec * 8.0f) * rippleAmp) * env;
                const int16_t py = static_cast<int16_t>(90.0f + wy);
                if (x > 10) {
                    drawThickLine(c, static_cast<float>(x - 2), static_cast<float>(pyPrev),
                                  static_cast<float>(x), static_cast<float>(py), 2.0f, lerpColor565(violet, lav, env));
                }
                pyPrev = py;
            }

            c.drawText(10, 112, safeDate, rgb(140, 145, 165), colors::Black, 1, true);
            char footR[16];
            std::snprintf(footR, sizeof(footR), "%02ds %s", static_cast<int>(seconds), amPmBadge);
            drawTextRight(c, 150, 112, footR, lav, 1);
            break;
        }

        case ClockFaceStyle::Kinetik: {
            const uint16_t bg = rgb(8, 8, 10);
            const uint16_t paper = rgb(244, 241, 234);
            const uint16_t orange = rgb(255, 77, 0);
            const uint16_t charcoal = rgb(30, 30, 34);
            const uint16_t muted = rgb(140, 148, 162);
            c.clear(bg);

            const int16_t splitX = 108;
            c.drawFastVLine(splitX, 0, kH, charcoal);
            c.drawFastHLine(0, 64, splitX, charcoal);
            c.drawFastHLine(splitX, 36, kW - splitX, charcoal);
            c.drawFastHLine(splitX, 68, kW - splitX, charcoal);

            // Stacked HH / MM on left 68%
            c.drawText(5, 6, "HR", muted, bg, 1, true);
            drawMatrixDigit(c, 16, 12, 6, 1, d0, paper, colors::Black);
            drawMatrixDigit(c, 58, 12, 6, 1, d1, paper, colors::Black);

            c.drawText(5, 70, "MN", muted, bg, 1, true);
            drawMatrixDigit(c, 16, 75, 6, 1, d2, paper, colors::Black);
            drawMatrixDigit(c, 58, 75, 6, 1, d3, paper, colors::Black);

            // Shutter flash accent on second 0
            if (seconds == 0 && subMs < 360) {
                const int16_t flashY = 64;
                c.fillRect(4, flashY - 1, splitX - 8, 3, orange);
            }

            // Top right: Big Orange SS
            char ssStr[4];
            std::snprintf(ssStr, sizeof(ssStr), "%02d", static_cast<int>(seconds));
            drawTextCentered(c, splitX + (kW - splitX) / 2, 10, ssStr, orange, 3, bg);

            // Mid right: Date + 24H/AM badge
            c.drawText(splitX + 5, 42, safeDate, muted, bg, 1, true);
            c.fillRoundRect(splitX + 5, 53, 24, 11, 2, charcoal);
            c.drawText(splitX + 8, 55, amPmBadge, paper, charcoal, 1, true);

            // Bottom right: 6x10 60-cell second matrix
            for (int idx = 0; idx < 60; ++idx) {
                const int col = idx % 6;
                const int row = 9 - (idx / 6); // fill bottom-to-top
                const int16_t cx = splitX + 5 + col * 8;
                const int16_t cy = 74 + row * 5;
                const bool filled = idx <= static_cast<int>(seconds);
                const uint16_t colCell = (idx == static_cast<int>(seconds)) ? orange
                    : (filled ? paper : charcoal);
                c.fillRect(cx, cy, 6, 3, colCell);
            }
            break;
        }

        case ClockFaceStyle::Quantum: {
            const uint16_t bg = rgb(5, 7, 11);
            const uint16_t gold = rgb(242, 201, 125);
            const uint16_t ivory = rgb(255, 253, 247);
            const uint16_t socket = rgb(15, 21, 34);
            const uint16_t slate = rgb(122, 139, 168);
            c.clear(bg);

            c.drawText(8, 8, safeDate, slate, bg, 1, true);
            drawTextRight(c, 152, 8, amPmBadge, gold, 1);

            // 5x7 micro-tile digits at y=36
            drawMatrixDigit(c, 10, 36, 5, 1, d0, gold, socket, ivory, true);
            drawMatrixDigit(c, 44, 36, 5, 1, d1, gold, socket, ivory, true);
            // Chamfered diamond colon
            if (subMs < 600) {
                c.fillCircle(80, 48, 2, ivory);
                c.fillCircle(80, 64, 2, ivory);
            } else {
                c.fillCircle(80, 48, 2, socket);
                c.fillCircle(80, 64, 2, socket);
            }
            drawMatrixDigit(c, 87, 36, 5, 1, d2, gold, socket, ivory, true);
            drawMatrixDigit(c, 121, 36, 5, 1, d3, gold, socket, ivory, true);

            // Bottom 34-particle golden seconds stream (y=108..116)
            const float fillX = 12.0f + (secFloat / 60.0f) * 136.0f;
            c.drawFastHLine(12, 111, 136, rgb(28, 36, 54));
            c.drawFastHLine(12, 111, static_cast<int16_t>(fillX - 12.0f), gold);
            c.fillCircle(static_cast<int16_t>(fillX), 111, 3, ivory);
            for (int p = 0; p < 12; ++p) {
                const float drift = std::fmod(timeSec * 14.0f + p * 11.3f, 136.0f);
                const int16_t px = 12 + static_cast<int16_t>(drift);
                const int16_t py = 108 + ((p * 3) % 7);
                c.drawPixel(px, py, (px < static_cast<int16_t>(fillX)) ? ivory : rgb(28, 36, 54));
            }
            break;
        }

        case ClockFaceStyle::Chroma: {
            const uint16_t cyan = rgb(0, 229, 255);
            const uint16_t rose = rgb(255, 42, 133);
            const uint16_t glass = rgb(10, 19, 36);
            c.clear(colors::Black);
            c.fillCircle(80, 56, 62, glass);

            char hmStr[8];
            std::snprintf(hmStr, sizeof(hmStr), "%02d:%02d", static_cast<int>(dispH), static_cast<int>(minutes));
            // 1s chromatic prism beam sweeping left->right
            const float beamNorm = static_cast<float>(subMs) / 1000.0f;
            const int16_t off = static_cast<int16_t>(2.0f + std::sin(beamNorm * kTwoPi) * 1.5f);

            // Chromatic RGB split shadow layers
            drawTextCentered(c, 80 - off, 36, hmStr, cyan, 4, colors::Black);
            drawTextCentered(c, 80 + off, 36, hmStr, rose, 4, colors::Black);
            drawTextCentered(c, 80, 36, hmStr, colors::White, 4, colors::Black);

            // Glowing glass footer pill (y=94..116)
            c.fillRoundRect(14, 94, 132, 22, 11, glass);
            c.drawRoundRect(14, 94, 132, 22, 11, lerpColor565(cyan, rose, beamNorm));
            char foot[26];
            std::snprintf(foot, sizeof(foot), "%s | %02ds %s", safeDate, static_cast<int>(seconds), amPmBadge);
            drawTextCentered(c, 80, 101, foot, rgb(203, 213, 225), 1, glass);
            break;
        }

        case ClockFaceStyle::ApexDigital:
        case ClockFaceStyle::PulseRoller:
        case ClockFaceStyle::CyberRuler: {
            const uint16_t mSky = rgb(0, 180, 255);
            const uint16_t mBlue = rgb(0, 136, 255);
            const uint16_t mRed = rgb(255, 30, 50);
            const uint16_t muted = rgb(90, 107, 130);
            const uint16_t cardBg = rgb(11, 15, 23);
            c.clear(colors::Black);

            const bool useTimer = cfg.digitalTimerMode;
            const uint16_t rem = useTimer ? pomoRemainingSec : 0;
            const uint16_t tot = useTimer ? std::max<uint16_t>(1, pomoTotalSec) : 60;
            const float prog = useTimer
                ? clampF(static_cast<float>(rem) / static_cast<float>(tot), 0.0f, 1.0f)
                : (secFloat / 60.0f);
            const bool critical = useTimer && (prog <= 0.20f || rem <= 10);
            const uint16_t accent = critical ? mRed : (useTimer && prog <= 0.50f ? colors::White : mSky);

            // Top micro-header with BMW M tri-bar
            drawMStripeEmblem(c, 7, 7, mSky, colors::White, mRed);
            if (useTimer) {
                c.drawText(22, 7, isPomodoroRunning ? "TIMER RUN" : "TIMER HOLD", muted, colors::Black, 1, true);
                char miniClock[8];
                std::snprintf(miniClock, sizeof(miniClock), "%02d:%02d", static_cast<int>(dispH), static_cast<int>(minutes));
                drawTextRight(c, 152, 7, miniClock, accent, 1);
            } else {
                c.drawText(22, 7, safeDate, muted, colors::Black, 1, true);
                drawTextRight(c, 152, 7, amPmBadge, mSky, 1);
            }

            // Center digits: Pulse draws recessed split-flap cards; Apex/Cyber draws crisp giant readout
            const uint8_t leftVal = useTimer ? static_cast<uint8_t>(rem / 60) : dispH;
            const uint8_t rightVal = useTimer ? static_cast<uint8_t>(rem % 60) : minutes;
            if (cfg.clockStyle == ClockFaceStyle::PulseRoller) {
                const int16_t xs[4] = {12, 42, 86, 116};
                const uint8_t digs[4] = {static_cast<uint8_t>(leftVal / 10), static_cast<uint8_t>(leftVal % 10),
                                         static_cast<uint8_t>(rightVal / 10), static_cast<uint8_t>(rightVal % 10)};
                for (int i = 0; i < 4; ++i) {
                    c.fillRoundRect(xs[i], 28, 28, 52, 4, cardBg);
                    c.drawRoundRect(xs[i], 28, 28, 52, 4, rgb(28, 38, 56));
                    char dch[2] = {static_cast<char>('0' + digs[i]), '\0'};
                    c.drawText(xs[i] + 5, 42, dch, colors::White, cardBg, 3, true);
                    c.drawFastHLine(xs[i] + 2, 54, 24, colors::Black);
                }
                if (subMs < 550) {
                    c.fillCircle(78, 46, 2, accent);
                    c.fillCircle(78, 62, 2, accent);
                }
            } else {
                char mainStr[8];
                std::snprintf(mainStr, sizeof(mainStr), "%02d:%02d", static_cast<int>(leftVal), static_cast<int>(rightVal));
                drawTextCentered(c, 80, 38, mainStr, colors::White, 4, colors::Black);
            }

            // Footer telemetry status + SEC / sub-readout
            c.fillCircle(10, 96, 2, accent);
            c.drawText(16, 93, useTimer ? (critical ? "FINAL BURN" : "COUNTDOWN") : "TELEMETRY", muted, colors::Black, 1, true);
            char subStr[12];
            if (useTimer) {
                std::snprintf(subStr, sizeof(subStr), ".%02d", static_cast<int>((1000 - subMs) / 10));
            } else {
                std::snprintf(subStr, sizeof(subStr), "SEC %02d", static_cast<int>(seconds));
            }
            drawTextRight(c, 150, 93, subStr, accent, 1);

            // Bottom gauge: Cyber uses optical encoder ruler; Apex/Pulse uses 24-segment RPM bar
            if (cfg.clockStyle == ClockFaceStyle::CyberRuler) {
                c.fillRoundRect(10, 105, 140, 14, 2, rgb(5, 7, 11));
                const float scroll = prog * 60.0f;
                for (int px = 14; px < 146; px += 6) {
                    const int16_t tickIdx = static_cast<int16_t>(px + static_cast<int>(scroll * 4)) / 6;
                    const bool major = (tickIdx % 5) == 0;
                    c.drawFastVLine(px, major ? 107 : 110, major ? 9 : 5, major ? mSky : rgb(44, 56, 76));
                }
                c.drawFastVLine(80, 105, 14, mRed);
            } else {
                const int litSegs = static_cast<int>(std::lround(prog * 24.0f));
                for (int i = 0; i < 24; ++i) {
                    const int16_t bx = 10 + i * 6;
                    const uint16_t sc = (i >= litSegs) ? rgb(18, 24, 36)
                        : (i >= 20 ? mRed : (i >= 15 ? mSky : mBlue));
                    c.fillRect(bx, 107, 4, 8, sc);
                }
            }

            // Perimeter progress border trace (x=1,y=1,w=158,h=126)
            const float perim = 2.0f * (156.0f + 124.0f);
            const float drawLen = perim * prog;
            const uint16_t borderDim = rgb(16, 22, 34);
            c.drawRoundRect(1, 1, 158, 126, 4, borderDim);
            // Draw clockwise from top center:
            float remPx = drawLen;
            auto segDraw = [&](int16_t x0, int16_t y0, int16_t x1, int16_t y1, uint16_t col) {
                if (remPx <= 0.0f) return;
                const float d = std::fabs(static_cast<float>(x1 - x0)) + std::fabs(static_cast<float>(y1 - y0));
                const float f = std::min(1.0f, remPx / std::max(1.0f, d));
                drawThickLine(c, static_cast<float>(x0), static_cast<float>(y0),
                              lerpF(static_cast<float>(x0), static_cast<float>(x1), f),
                              lerpF(static_cast<float>(y0), static_cast<float>(y1), f), 2.0f, col);
                remPx -= d;
            };
            segDraw(80, 2, 157, 2, mSky);
            segDraw(157, 2, 157, 125, mBlue);
            segDraw(157, 125, 2, 125, lerpColor565(mBlue, mRed, 0.5f));
            segDraw(2, 125, 2, 2, mRed);
            segDraw(2, 2, 80, 2, mRed);
            break;
        }

        // ---- 5 MINIMALIST ANALOG WATCH CONCEPTS ----
        case ClockFaceStyle::Orbita: {
            const uint16_t bg = rgb(7, 8, 11);
            const uint16_t bone = rgb(243, 239, 230);
            const uint16_t amber = rgb(255, 107, 43);
            const uint16_t slate = rgb(28, 32, 41);
            c.clear(bg);
            const float cx = 80.0f, cy = 64.0f;
            const float aSec = computeSecondAngle(seconds, subMs, cfg.analogPhysics);
            const float aMin = -kPi * 0.5f + ((static_cast<float>(minutes) + secFloat / 60.0f) / 60.0f) * kTwoPi;
            const float aHr = -kPi * 0.5f + ((static_cast<float>(hours24 % 12) + static_cast<float>(minutes) / 60.0f) / 12.0f) * kTwoPi;

            // 3 concentric slate rings + 12 outer markers
            drawRing(c, cx, cy, 22.0f, 1.0f, slate);
            drawRing(c, cx, cy, 36.0f, 1.0f, slate);
            drawRing(c, cx, cy, 51.0f, 1.0f, slate);
            for (int h = 0; h < 12; ++h) {
                const float ha = (h * kTwoPi) / 12.0f - kPi * 0.5f;
                c.drawPixel(static_cast<int16_t>(cx + std::cos(ha) * 55.0f),
                            static_cast<int16_t>(cy + std::sin(ha) * 55.0f), rgb(58, 65, 82));
            }
            c.fillCircle(80, 64, 3, rgb(42, 48, 60));

            // Hour moon disc + eclipse crescent
            const int16_t hx = static_cast<int16_t>(cx + std::cos(aHr) * 22.0f);
            const int16_t hy = static_cast<int16_t>(cy + std::sin(aHr) * 22.0f);
            c.fillCircle(hx, hy, 5, bone);
            c.fillCircle(hx + 2, hy - 1, 3, bg);

            // Minute tangential pill + tether
            const float mx = cx + std::cos(aMin) * 36.0f;
            const float my = cy + std::sin(aMin) * 36.0f;
            c.drawLine(80, 64, static_cast<int16_t>(mx), static_cast<int16_t>(my), rgb(58, 65, 82));
            drawThickLine(c, mx - std::sin(aMin) * 5.0f, my + std::cos(aMin) * 5.0f,
                          mx + std::sin(aMin) * 5.0f, my - std::cos(aMin) * 5.0f, 3.0f, bone);

            // Second comet trail (48 deg arc) + glowing spark
            drawArc(c, cx, cy, 51.0f, aSec - 0.84f, aSec, 2.0f, amber, 180);
            c.fillCircle(static_cast<int16_t>(cx + std::cos(aSec) * 51.0f),
                         static_cast<int16_t>(cy + std::sin(aSec) * 51.0f), 3, rgb(255, 245, 238));

            c.drawText(6, 56, safeDate, rgb(135, 145, 162), bg, 1, true);
            drawTextRight(c, 155, 52, amPmBadge, rgb(135, 145, 162), 1);
            c.drawRect(149, 64, 3, 22, slate);
            const int16_t dayH = static_cast<int16_t>((hours24 / 24.0f) * 20.0f);
            c.fillRect(149, 85 - dayH, 3, dayH + 1, amber);
            break;
        }

        case ClockFaceStyle::KineticDrum: {
            const uint16_t bg = rgb(16, 18, 21);
            const uint16_t ringOut = rgb(21, 24, 29);
            const uint16_t discHr = rgb(27, 31, 38);
            const uint16_t vermilion = rgb(255, 59, 48);
            c.clear(bg);
            const int16_t cx = 56, cy = 64;
            c.fillCircle(cx, cy, 54, ringOut);
            c.drawCircle(cx, cy, 54, rgb(48, 54, 64));
            c.fillCircle(cx, cy, 34, discHr);
            c.drawCircle(cx, cy, 34, rgb(56, 63, 75));
            c.fillCircle(cx, cy, 14, bg);
            c.drawCircle(cx, cy, 14, rgb(56, 63, 75));

            // Rotating minute drum aligned to 3 o'clock (angle = 0)
            const float minRot = -(static_cast<float>(minutes) + secFloat / 60.0f) * 6.0f * (kPi / 180.0f);
            for (int m = 0; m < 60; ++m) {
                const float a = minRot + m * 6.0f * (kPi / 180.0f);
                const float rIn = (m % 5 == 0) ? 45.0f : 49.0f;
                c.drawLine(static_cast<int16_t>(cx + std::cos(a) * rIn), static_cast<int16_t>(cy + std::sin(a) * rIn),
                           static_cast<int16_t>(cx + std::cos(a) * 53.0f), static_cast<int16_t>(cy + std::sin(a) * 53.0f),
                           (m % 10 == 0) ? colors::White : rgb(92, 100, 114));
            }
            // Rotating hour ticks
            const float hrRot = -(static_cast<float>(hours24 % 12) + static_cast<float>(minutes) / 60.0f) * 30.0f * (kPi / 180.0f);
            for (int h = 0; h < 12; ++h) {
                const float a = hrRot + h * 30.0f * (kPi / 180.0f);
                c.drawLine(static_cast<int16_t>(cx + std::cos(a) * 26.0f), static_cast<int16_t>(cy + std::sin(a) * 26.0f),
                           static_cast<int16_t>(cx + std::cos(a) * 32.0f), static_cast<int16_t>(cy + std::sin(a) * 32.0f),
                           colors::White);
            }
            c.fillCircle(cx, cy, 3, vermilion);

            // Fixed Vernier Aperture reading window at 3 o'clock
            c.fillRoundRect(74, 52, 52, 24, 3, rgb(12, 14, 18));
            c.drawRoundRect(74, 52, 52, 24, 3, vermilion);
            char readStr[8];
            std::snprintf(readStr, sizeof(readStr), "%02d:%02d", static_cast<int>(dispH), static_cast<int>(minutes));
            drawTextCentered(c, 100, 60, readStr, colors::White, 1, rgb(12, 14, 18));

            // Right sliding seconds vernier strip
            c.drawRect(131, 18, 23, 92, rgb(48, 54, 64));
            for (int ds = -3; ds <= 3; ++ds) {
                const int sVal = (static_cast<int>(seconds) + ds + 60) % 60;
                const int16_t yPos = 64 + ds * 12;
                if (yPos > 22 && yPos < 100) {
                    char sBuf[4];
                    std::snprintf(sBuf, sizeof(sBuf), "%02d", sVal);
                    c.drawText(136, yPos - 4, sBuf, (ds == 0) ? vermilion : rgb(150, 158, 172), bg, 1, true);
                }
            }
            c.drawFastHLine(129, 64, 27, vermilion);
            c.drawText(120, 6, safeDate, rgb(150, 158, 172), bg, 1, true);
            break;
        }

        case ClockFaceStyle::Horizon: {
            const uint16_t bg = rgb(5, 18, 22);
            const uint16_t mint = rgb(91, 242, 168);
            const uint16_t ocean = rgb(20, 45, 53);
            const uint16_t ice = rgb(235, 248, 244);
            c.clear(bg);
            const float cx = 80.0f, cy = 56.0f, rad = 44.0f;
            const float aSec = computeSecondAngle(seconds, subMs, cfg.analogPhysics);
            const float aMin = -kPi * 0.5f + ((static_cast<float>(minutes) + secFloat / 60.0f) / 60.0f) * kTwoPi;
            const float aHr = -kPi * 0.5f + ((static_cast<float>(hours24 % 12) + static_cast<float>(minutes) / 60.0f) / 12.0f) * kTwoPi;

            // Proximity-lit 12 batons
            for (int i = 0; i < 12; ++i) {
                const float ba = -kPi * 0.5f + (static_cast<float>(i) / 12.0f) * kTwoPi;
                auto nearAng = [&](float target) {
                    float d = std::fabs(ba - target);
                    if (d > kPi) d = kTwoPi - d;
                    return d < 0.63f ? (0.5f + 0.5f * std::cos(d * (kPi / 0.63f))) : 0.0f;
                };
                const float glow = std::max({nearAng(aHr), nearAng(aMin), nearAng(aSec)});
                const uint16_t bCol = lerpColor565(ocean, mint, glow);
                drawThickLine(c, cx + std::cos(ba) * (rad - 8.0f), cy + std::sin(ba) * (rad - 8.0f),
                              cx + std::cos(ba) * rad, cy + std::sin(ba) * rad, 2.0f, bCol);
            }

            // Tapered Hour blade & twin-rail Minute bridge
            drawThickLine(c, cx + std::cos(aHr) * 5.0f, cy + std::sin(aHr) * 5.0f,
                          cx + std::cos(aHr) * 27.0f, cy + std::sin(aHr) * 27.0f, 3.0f, ice);
            drawThickLine(c, cx + std::cos(aMin) * 5.0f, cy + std::sin(aMin) * 5.0f,
                          cx + std::cos(aMin) * 38.0f, cy + std::sin(aMin) * 38.0f, 2.0f, mint);
            c.drawCircle(80, 56, 5, ice);
            c.fillCircle(80, 56, 3, bg);
            c.fillCircle(static_cast<int16_t>(cx + std::cos(aSec) * (rad + 4.0f)),
                         static_cast<int16_t>(cy + std::sin(aSec) * (rad + 4.0f)), 2, mint);

            c.drawText(6, 6, safeDate, rgb(56, 99, 110), bg, 1, true);
            drawTextRight(c, 154, 6, amPmBadge, rgb(56, 99, 110), 1);

            // Harmonic dual-sine horizon at bottom (y=115)
            int16_t pyPrev = 115;
            for (int16_t x = 10; x <= 150; x += 2) {
                const float u = static_cast<float>(x - 10) / 140.0f;
                const float yVal = 115.0f + (std::sin(u * 9.0f + timeSec * 4.0f) * 3.0f +
                                             std::sin(u * 17.0f - timeSec * 6.0f) * 1.5f) * std::sin(u * kPi);
                const int16_t py = static_cast<int16_t>(yVal);
                if (x > 10) c.drawLine(x - 2, pyPrev, x, py, mint);
                pyPrev = py;
            }
            break;
        }

        case ClockFaceStyle::Chromatic: {
            const uint16_t cobalt = rgb(29, 91, 255);
            const uint16_t sand = rgb(237, 227, 210);
            const uint16_t coral = rgb(255, 77, 90);
            c.clear(rgb(5, 5, 7));
            const float cx = 63.0f, cy = 64.0f, rField = 44.0f, rRing = 50.0f;
            c.fillCircle(static_cast<int16_t>(cx), static_cast<int16_t>(cy), static_cast<int16_t>(rField), rgb(13, 14, 20));

            const float aHr = -kPi * 0.5f + ((static_cast<float>(hours24 % 12) + static_cast<float>(minutes) / 60.0f) / 12.0f) * kTwoPi;
            // Filled Klein Cobalt pie sector from 12 o'clock
            const int sectorSteps = 24;
            for (int i = 0; i < sectorSteps; ++i) {
                const float a0 = lerpF(-kPi * 0.5f, aHr, static_cast<float>(i) / sectorSteps);
                const float a1 = lerpF(-kPi * 0.5f, aHr, static_cast<float>(i + 1) / sectorSteps);
                fillTriangle(c, cx, cy, cx + std::cos(a0) * rField, cy + std::sin(a0) * rField,
                             cx + std::cos(a1) * rField, cy + std::sin(a1) * rField, cobalt);
            }
            // Outer Fill/Drain coral seconds ring
            const bool isFill = (minutes % 2) == 0;
            const float sAngle = -kPi * 0.5f + (secFloat / 60.0f) * kTwoPi;
            if (isFill) {
                drawArc(c, cx, cy, rRing, -kPi * 0.5f, sAngle, 2.5f, coral);
            } else {
                drawArc(c, cx, cy, rRing, sAngle, kPi * 1.5f, 2.5f, coral);
            }
            // Minute Warm Sand baton with hollow oculus tip
            const float aMin = -kPi * 0.5f + ((static_cast<float>(minutes) + secFloat / 60.0f) / 60.0f) * kTwoPi;
            drawThickLine(c, cx - std::cos(aMin) * 6.0f, cy - std::sin(aMin) * 6.0f,
                          cx + std::cos(aMin) * 34.0f, cy + std::sin(aMin) * 34.0f, 3.0f, sand);
            c.fillCircle(static_cast<int16_t>(cx + std::cos(aMin) * 34.0f),
                         static_cast<int16_t>(cy + std::sin(aMin) * 34.0f), 3, rgb(13, 14, 20));
            c.drawCircle(static_cast<int16_t>(cx + std::cos(aMin) * 34.0f),
                         static_cast<int16_t>(cy + std::sin(aMin) * 34.0f), 3, sand);

            c.drawFastVLine(118, 12, 104, rgb(32, 34, 44));
            c.drawText(124, 18, safeDate, rgb(180, 186, 200), rgb(5, 5, 7), 1, true);
            c.drawText(124, 34, amPmBadge, colors::White, rgb(5, 5, 7), 1, true);
            c.drawText(124, 96, isFill ? "FILL" : "DRAIN", coral, rgb(5, 5, 7), 1, true);
            c.drawRect(138, 48, 4, 44, rgb(32, 34, 44));
            const int16_t bh = static_cast<int16_t>((secFloat / 60.0f) * 42.0f);
            c.fillRect(138, 91 - bh, 4, bh + 1, coral);
            break;
        }

        case ClockFaceStyle::Squircle: {
            const uint16_t bg = rgb(11, 11, 13);
            const uint16_t gold = rgb(230, 194, 122);
            const uint16_t snow = rgb(247, 247, 247);
            const uint16_t ash = rgb(43, 43, 50);
            c.clear(bg);
            const float cx = 80.0f, cy = 64.0f;

            // 60 stadium perimeter ticks with Gaussian wave toward second pointer
            for (int i = 0; i < 60; ++i) {
                const float a = -kPi * 0.5f + (static_cast<float>(i) / 60.0f) * kTwoPi;
                float dist = std::fabs(static_cast<float>(i) - secFloat);
                if (dist > 30.0f) dist = 60.0f - dist;
                const float wave = std::exp(-(dist * dist) / 7.2f);
                // Superellipse stadium radius ~ r(|cos|^4 + |sin|^4)^-0.25 scaled to 160x128
                const float ca = std::cos(a);
                const float sa = std::sin(a);
                const float normR = std::pow(std::pow(std::fabs(ca) / 72.0f, 4.0f) +
                                             std::pow(std::fabs(sa) / 56.0f, 4.0f), -0.25f);
                const float rOuter = normR;
                const float rInner = rOuter - 4.0f - wave * 7.0f;
                const uint16_t tCol = lerpColor565(ash, gold, wave);
                drawThickLine(c, cx + ca * rInner, cy + sa * rInner,
                              cx + ca * rOuter, cy + sa * rOuter, (i % 5 == 0) ? 2.0f : 1.0f, tCol);
            }

            const float aMin = -kPi * 0.5f + ((static_cast<float>(minutes) + secFloat / 60.0f) / 60.0f) * kTwoPi;
            const float aHr = -kPi * 0.5f + ((static_cast<float>(hours24 % 12) + static_cast<float>(minutes) / 60.0f) / 12.0f) * kTwoPi;
            drawThickLine(c, cx + std::cos(aHr) * 7.0f, cy + std::sin(aHr) * 7.0f,
                          cx + std::cos(aHr) * 32.0f, cy + std::sin(aHr) * 32.0f, 3.2f, gold);
            drawThickLine(c, cx + std::cos(aMin) * 8.0f, cy + std::sin(aMin) * 8.0f,
                          cx + std::cos(aMin) * 44.0f, cy + std::sin(aMin) * 44.0f, 2.0f, snow);
            c.drawCircle(80, 64, 4, gold);
            c.fillCircle(80, 64, 2, gold);
            drawTextCentered(c, 80, 96, safeDate, rgb(82, 82, 92), 1, bg);
            break;
        }
    }
}

void WidgetStudioRenderer::renderFocusStudio(
    Canvas128x160& c,
    uint32_t nowMs,
    PomodoroPhase phase,
    uint16_t remainingSec,
    uint16_t totalPhaseSec,
    bool isRunning,
    uint8_t completedSessionsInSet,
    bool celebrationActive
) noexcept {
    const WidgetStudioConfig& cfg = WidgetStudioConfigStore::instance().get();
    const bool isBreak = (phase != PomodoroPhase::Focus);
    const float progress = (totalPhaseSec > 0)
        ? clampF(1.0f - static_cast<float>(remainingSec) / static_cast<float>(totalPhaseSec), 0.0f, 1.0f)
        : 1.0f;
    const float remainFrac = 1.0f - progress;

    // Digital Telemetry Styles delegate cleanly to the shared M-Telemetry countdown engine
    if (cfg.focusStyle == FocusTimerStyle::ApexDigital ||
        cfg.focusStyle == FocusTimerStyle::PulseRoller ||
        cfg.focusStyle == FocusTimerStyle::CyberRuler) {
        const uint16_t mSky = rgb(0, 180, 255);
        const uint16_t mBlue = rgb(0, 136, 255);
        const uint16_t mRed = rgb(255, 30, 50);
        const uint16_t muted = rgb(90, 107, 130);
        const uint16_t accent = (remainFrac <= 0.20f || remainingSec <= 10)
            ? mRed : (remainFrac <= 0.50f ? colors::White : mSky);
        c.clear(colors::Black);
        drawMStripeEmblem(c, 7, 7, mSky, colors::White, mRed);
        c.drawText(22, 7, isBreak ? "BREAK" : (isRunning ? "FOCUS RUN" : "FOCUS HOLD"), muted, colors::Black, 1, true);
        char cyc[8];
        std::snprintf(cyc, sizeof(cyc), "C%d/4", static_cast<int>(completedSessionsInSet % 4 + 1));
        drawTextRight(c, 152, 7, cyc, accent, 1);

        const uint16_t m = remainingSec / 60;
        const uint16_t s = remainingSec % 60;
        if (cfg.focusStyle == FocusTimerStyle::PulseRoller) {
            const int16_t xs[4] = {12, 42, 86, 116};
            const uint8_t digs[4] = {static_cast<uint8_t>(m / 10), static_cast<uint8_t>(m % 10),
                                     static_cast<uint8_t>(s / 10), static_cast<uint8_t>(s % 10)};
            for (int i = 0; i < 4; ++i) {
                c.fillRoundRect(xs[i], 28, 28, 52, 4, rgb(11, 15, 23));
                c.drawRoundRect(xs[i], 28, 28, 52, 4, rgb(30, 42, 62));
                char dch[2] = {static_cast<char>('0' + digs[i]), '\0'};
                c.drawText(xs[i] + 5, 42, dch, colors::White, rgb(11, 15, 23), 3, true);
                c.drawFastHLine(xs[i] + 2, 54, 24, colors::Black);
            }
            c.fillCircle(78, 46, 2, accent);
            c.fillCircle(78, 62, 2, accent);
        } else {
            char mmss[8];
            std::snprintf(mmss, sizeof(mmss), "%02u:%02u", static_cast<unsigned>(m), static_cast<unsigned>(s));
            drawTextCentered(c, 80, 38, mmss, colors::White, 4, colors::Black);
        }

        if (cfg.focusStyle == FocusTimerStyle::CyberRuler) {
            c.fillRoundRect(10, 105, 140, 14, 2, rgb(5, 7, 11));
            for (int px = 14; px < 146; px += 6) {
                const bool maj = ((px / 6) % 5) == 0;
                c.drawFastVLine(px, maj ? 107 : 110, maj ? 9 : 5, maj ? mSky : rgb(44, 56, 76));
            }
            c.drawFastVLine(static_cast<int16_t>(10 + remainFrac * 140.0f), 105, 14, mRed);
        } else {
            const int lit = static_cast<int>(std::lround(remainFrac * 24.0f));
            for (int i = 0; i < 24; ++i) {
                c.fillRect(10 + i * 6, 107, 4, 8, (i >= lit) ? rgb(18, 24, 36) : (i >= 20 ? mRed : (i >= 15 ? mSky : mBlue)));
            }
        }
        if (celebrationActive && ((nowMs / 180) % 2 == 0)) {
            c.drawRoundRect(2, 2, 156, 124, 4, mSky);
        }
        return;
    }

    // Color themes from robot_focus_timer_widget_studio.html
    uint16_t bg = colors::Black, panelBg = rgb(10, 10, 13), track = rgb(29, 34, 43);
    uint16_t txt = colors::White, muted = rgb(142, 153, 168);
    uint16_t tickMin = rgb(58, 66, 80), tickMaj = colors::White;
    uint16_t accent = isBreak ? rgb(0, 132, 255) : rgb(255, 42, 60);
    uint16_t secondary = isBreak ? rgb(255, 42, 60) : rgb(0, 132, 255);
    uint16_t needleCol = accent;
    bool dualZone = false;

    if (cfg.focusTheme == FocusThemeId::Racing) {
        dualZone = true;
        needleCol = colors::White;
    } else if (cfg.focusTheme == FocusThemeId::Cobalt) {
        bg = colors::Black;
        panelBg = rgb(6, 10, 18);
        track = rgb(22, 34, 54);
        accent = rgb(0, 132, 255);
        needleCol = isBreak ? colors::White : rgb(255, 42, 60);
    } else if (cfg.focusTheme == FocusThemeId::Swiss) {
        bg = colors::White;
        panelBg = rgb(242, 244, 248);
        track = rgb(220, 225, 232);
        txt = colors::Black;
        muted = rgb(75, 85, 99);
        tickMin = rgb(156, 163, 175);
        tickMaj = colors::Black;
    }

    c.clear(bg);
    char mmss[8];
    std::snprintf(mmss, sizeof(mmss), "%02u:%02u",
                  static_cast<unsigned>(remainingSec / 60), static_cast<unsigned>(remainingSec % 60));

    if (cfg.focusStyle == FocusTimerStyle::ChronoDial) {
        const float cx = 52.0f, cy = 64.0f, outerR = 46.0f, arcR = 39.0f, secR = 27.0f;
        drawRing(c, cx, cy, outerR + 2.0f, 1.0f, track);
        for (int i = 0; i < 60; ++i) {
            const float a = -kPi * 0.5f + (static_cast<float>(i) / 60.0f) * kTwoPi;
            const bool isMaj = (i % 5 == 0);
            const float rIn = (i % 15 == 0) ? (outerR - 6.0f) : (isMaj ? outerR - 4.0f : outerR - 2.5f);
            const uint16_t tc = (dualZone && isMaj) ? (i < 30 ? rgb(255, 42, 60) : rgb(0, 132, 255))
                                                    : (isMaj ? tickMaj : tickMin);
            drawThickLine(c, cx + std::cos(a) * rIn, cy + std::sin(a) * rIn,
                          cx + std::cos(a) * outerR, cy + std::sin(a) * outerR, isMaj ? 1.5f : 1.0f, tc);
        }
        drawRing(c, cx, cy, arcR, 4.0f, track);
        if (progress > 0.005f) {
            drawArc(c, cx, cy, arcR, -kPi * 0.5f, -kPi * 0.5f + progress * kTwoPi, 4.0f, accent);
        }
        drawRing(c, cx, cy, secR, 1.0f, track);
        const float sMod = cfg.focusQuartz1Hz ? static_cast<float>(remainingSec % 60)
            : (static_cast<float>(remainingSec % 60) - static_cast<float>(nowMs % 1000) * 0.001f);
        const float secA = -kPi * 0.5f + (sMod / 60.0f) * kTwoPi;
        c.fillCircle(static_cast<int16_t>(cx + std::cos(secA) * secR),
                     static_cast<int16_t>(cy + std::sin(secA) * secR), 2, secondary);

        const float nA = -kPi * 0.5f + progress * kTwoPi;
        drawThickLine(c, cx - std::cos(nA) * 8.0f, cy - std::sin(nA) * 8.0f,
                      cx + std::cos(nA) * (arcR + 1.0f), cy + std::sin(nA) * (arcR + 1.0f), 2.5f, needleCol);
        c.fillCircle(52, 64, 3, txt);

        // Right telemetry card
        c.drawFastVLine(101, 10, 108, track);
        c.fillRoundRect(105, 10, 50, 14, 3, panelBg);
        c.drawText(112, 13, isBreak ? "BREAK" : "FOCUS", accent, panelBg, 1, true);
        c.drawText(105, 38, mmss, txt, bg, 2, true);
        char tgt[12];
        std::snprintf(tgt, sizeof(tgt), "TGT %um", static_cast<unsigned>(totalPhaseSec / 60));
        c.drawText(106, 62, tgt, muted, bg, 1, true);
        for (int i = 0; i < 4; ++i) {
            c.fillCircle(110 + i * 10, 84, 3, (i < static_cast<int>(completedSessionsInSet % 4)) ? accent : track);
        }
        // Mini blinking robot status face (y=102)
        c.fillRoundRect(106, 98, 22, 12, 3, panelBg);
        const bool blink = ((nowMs % 4200) < 150);
        if (!blink) {
            c.fillRect(111, 102, 3, 4, accent);
            c.fillRect(120, 102, 3, 4, accent);
        } else {
            c.drawFastHLine(111, 104, 3, accent);
            c.drawFastHLine(120, 104, 3, accent);
        }
        c.drawText(131, 100, isRunning ? "ACT" : "HOLD", isRunning ? accent : muted, bg, 1, true);
    } else if (cfg.focusStyle == FocusTimerStyle::OrbitalGauge) {
        const float cx = 80.0f, cy = 64.0f;
        drawRing(c, cx, cy, 52.0f, 5.0f, track);
        if (progress > 0.005f) {
            drawArc(c, cx, cy, 52.0f, -kPi * 0.5f, -kPi * 0.5f + progress * kTwoPi, 5.0f, accent);
        }
        drawRing(c, cx, cy, 42.0f, 1.0f, track);
        for (int i = 0; i < 24; ++i) {
            const float a = (static_cast<float>(i) / 24.0f) * kTwoPi + (progress * 0.5f);
            c.drawPixel(static_cast<int16_t>(cx + std::cos(a) * 42.0f),
                        static_cast<int16_t>(cy + std::sin(a) * 42.0f), (i % 2 == 0) ? tickMaj : tickMin);
        }
        c.fillCircle(80, 64, 33, panelBg);
        drawTextCentered(c, 80, 56, mmss, txt, 2, panelBg);
        drawTextCentered(c, 80, 76, isBreak ? "BREAK" : "FOCUS", accent, 1, panelBg);
        // 4 Corner pills
        c.fillRoundRect(4, 4, 34, 12, 3, panelBg);
        c.drawText(7, 6, isBreak ? "BRK" : "FOC", accent, panelBg, 1, true);
        char cyc[8];
        std::snprintf(cyc, sizeof(cyc), "C%d/4", static_cast<int>(completedSessionsInSet % 4 + 1));
        c.fillRoundRect(4, 112, 34, 12, 3, panelBg);
        c.drawText(7, 114, cyc, muted, panelBg, 1, true);
        char dur[8];
        std::snprintf(dur, sizeof(dur), "%um", static_cast<unsigned>(totalPhaseSec / 60));
        c.fillRoundRect(122, 4, 34, 12, 3, panelBg);
        drawTextRight(c, 152, 6, dur, muted, 1);
    } else {
        // Aero Cockpit: Wide top arc + huge MM:SS + bottom progress bar
        const float cx = 80.0f, cy = 72.0f, r = 57.0f;
        const float a0 = 1.05f * kPi, a1 = 1.95f * kPi;
        drawArc(c, cx, cy, r, a0, a1, 5.0f, track);
        drawArc(c, cx, cy, r, a0, lerpF(a0, a1, progress), 5.0f, accent);
        for (int i = 0; i <= 24; ++i) {
            const float u = static_cast<float>(i) / 24.0f;
            const float a = lerpF(a0, a1, u);
            const uint16_t tc = (u < 0.25f) ? rgb(255, 42, 60) : (u > 0.75f ? rgb(0, 132, 255) : tickMin);
            c.drawLine(static_cast<int16_t>(cx + std::cos(a) * (r - 6.0f)),
                       static_cast<int16_t>(cy + std::sin(a) * (r - 6.0f)),
                       static_cast<int16_t>(cx + std::cos(a) * r),
                       static_cast<int16_t>(cy + std::sin(a) * r), tc);
        }
        drawTextCentered(c, 80, 48, mmss, txt, 3, bg);
        char pct[16];
        std::snprintf(pct, sizeof(pct), "%u%% LEFT", static_cast<unsigned>(std::lround(remainFrac * 100.0f)));
        c.drawText(10, 96, isBreak ? "BREAK" : "FOCUS", accent, bg, 1, true);
        drawTextRight(c, 150, 96, pct, muted, 1);
        c.fillRoundRect(10, 108, 140, 8, 4, track);
        const int16_t barW = static_cast<int16_t>(140.0f * progress);
        if (barW > 2) c.fillRoundRect(10, 108, barW, 8, 4, accent);
    }

    if (celebrationActive && ((nowMs / 180) % 2 == 0)) {
        c.drawRect(1, 1, 158, 126, accent);
        c.drawRect(2, 2, 156, 124, secondary);
    }
}

void WidgetStudioRenderer::renderTelemetryStudio(
    Canvas128x160& c,
    uint32_t nowMs,
    const petbot::firmware::agentic::PcTelemetryData& telem
) noexcept {
    const WidgetStudioConfig& cfg = WidgetStudioConfigStore::instance().get();
    const uint8_t palIdx = cfg.telemetryPaletteIdx % 4;
    const float timeSec = static_cast<float>(nowMs) * 0.001f;

    const uint8_t cpu = telem.cpuPercent;
    const uint8_t ram = telem.ramPercent;
    const uint8_t gpu = telem.gpuPercent;
    const uint8_t temp = std::max(telem.cpuTempC, telem.gpuTempC);
    const uint8_t effTemp = (temp > 0) ? temp : static_cast<uint8_t>(36 + std::max(cpu, gpu) * 44 / 100);

    if (cfg.telemetryStyle == TelemetryHudStyle::AetherFerro) {
        // ---- AETHER FERRO-KINETIC HARDWARE CHAMBER ----
        uint16_t bg = rgb(6, 8, 14), txt = rgb(248, 250, 252), muted = rgb(124, 140, 168);
        uint16_t pri = rgb(0, 229, 255), sec = rgb(41, 98, 255), hot = rgb(255, 42, 95);
        if (palIdx == 1) { // M-Thermal
            bg = rgb(9, 11, 16); pri = rgb(0, 160, 227); sec = rgb(0, 66, 157); hot = rgb(227, 24, 55);
        } else if (palIdx == 2) { // FLIR Noir
            bg = rgb(6, 4, 12); pri = rgb(139, 92, 246); sec = rgb(245, 158, 11); hot = rgb(244, 63, 94);
        } else if (palIdx == 3) { // Arctic Ceramic
            bg = rgb(243, 246, 250); txt = rgb(15, 23, 42); muted = rgb(100, 116, 139);
            pri = rgb(0, 72, 255); sec = rgb(14, 165, 233); hot = rgb(225, 29, 72);
        }
        c.clear(bg);

        // Top micro-header
        const uint8_t combined = static_cast<uint8_t>((cpu + ram + gpu) / 3);
        const char* modeLbl = (effTemp >= 82 || combined > 80) ? "PEAK" : (combined > 52 ? "GAMING" : (combined > 22 ? "STUDIO" : "IDLE"));
        c.fillCircle(7, 8, 2, pri);
        c.drawText(13, 5, "FERRO", txt, bg, 1, true);
        c.fillRoundRect(48, 3, 40, 11, 3, Canvas128x160::blendAlpha(sec, bg, 90));
        c.drawText(51, 5, modeLbl, pri, bg, 1, true);
        char fanStr[12];
        const float fanK = (telem.fanRpm > 0) ? (static_cast<float>(telem.fanRpm) / 1000.0f) : (0.9f + (static_cast<float>(effTemp - 30) / 70.0f) * 2.4f);
        std::snprintf(fanStr, sizeof(fanStr), "%.1fk", fanK);
        drawTextRight(c, 155, 5, fanStr, txt, 1);

        // Chamber 1 (Left): GPU Ferrofluid Core (cx=50, cy=56)
        const float gcx = 50.0f, gcy = 56.0f;
        const float gpuFrac = static_cast<float>(gpu) / 100.0f;
        drawRing(c, gcx, gcy, 33.0f, 1.0f, muted, 100);
        // 4 corner hairlines
        c.drawFastHLine(16, 22, 6, pri); c.drawFastVLine(16, 22, 6, pri);
        c.drawFastHLine(78, 22, 6, pri); c.drawFastVLine(84, 22, 6, pri);
        // Ferrofluid harmonic polar-spline orb
        const float baseR = 13.0f + gpuFrac * 10.0f;
        float px0 = 0.0f, py0 = 0.0f, pxPrev = 0.0f, pyPrev = 0.0f;
        const uint16_t orbCol = gpu > 82 ? lerpColor565(pri, hot, 0.55f) : pri;
        for (int i = 0; i <= 36; ++i) {
            const float a = (static_cast<float>(i) / 36.0f) * kTwoPi;
            const float amp = 1.5f + gpuFrac * 4.5f;
            const float harmonic = std::sin(a * 5.0f + timeSec * 4.0f) * 0.5f +
                                   std::sin(a * 8.0f - timeSec * 5.5f) * 0.35f +
                                   std::sin(a * 3.0f + timeSec * 2.2f) * 0.15f;
            const float rr = baseR + harmonic * amp;
            const float px = gcx + std::cos(a) * rr;
            const float py = gcy + std::sin(a) * rr;
            if (i > 0) {
                fillTriangle(c, gcx, gcy, pxPrev, pyPrev, px, py, Canvas128x160::blendAlpha(sec, bg, 175));
                drawThickLine(c, pxPrev, pyPrev, px, py, 1.5f, orbCol);
            } else {
                px0 = px; py0 = py;
            }
            pxPrev = px; pyPrev = py;
        }
        (void)px0; (void)py0;
        // Gyro ellipses
        const float spin = timeSec * (1.2f + gpuFrac * 2.5f);
        drawThickLine(c, gcx + std::cos(spin) * 28.0f, gcy + std::sin(spin) * 10.0f,
                      gcx - std::cos(spin) * 28.0f, gcy - std::sin(spin) * 10.0f, 1.0f, sec, 120);
        c.fillCircle(static_cast<int16_t>(gcx + std::cos(spin) * 28.0f),
                     static_cast<int16_t>(gcy + std::sin(spin) * 10.0f), 2, txt);

        char gpuPctStr[8];
        std::snprintf(gpuPctStr, sizeof(gpuPctStr), "%u%%", static_cast<unsigned>(gpu));
        drawTextCentered(c, 50, 50, gpuPctStr, txt, 1, bg);
        drawTextCentered(c, 50, 60, "GPU", muted, 1, bg);

        // Chamber 2 (Right): Thermal Convection Capsule (x=110..138, y=22..84)
        const int16_t capX = 112, capY = 22, capW = 24, capH = 56;
        c.drawRoundRect(capX, capY, capW, capH, 10, muted);
        const float tempRatio = clampF((static_cast<float>(effTemp) - 30.0f) / 70.0f, 0.05f, 1.0f);
        const int16_t fillH = static_cast<int16_t>(tempRatio * (capH - 4));
        const uint16_t thCol = (effTemp >= 78) ? hot : (effTemp >= 60 ? rgb(245, 158, 11) : pri);
        c.fillRoundRect(capX + 2, capY + capH - 2 - fillH, capW - 4, fillH, 6, thCol);
        char tempStr[10];
        std::snprintf(tempStr, sizeof(tempStr), "%uC", static_cast<unsigned>(effTemp));
        drawTextCentered(c, 124, 82, tempStr, txt, 1, bg);

        // Chamber 3 (Bottom): 2x12 Isometric RAM Crystal Lattice (y=96..122)
        const int totalCrystals = 24;
        const int activeCrystals = (ram * totalCrystals + 50) / 100;
        for (int idx = 0; idx < totalCrystals; ++idx) {
            const int row = idx / 12;
            const int col = idx % 12;
            const int16_t bx = 8 + col * 12;
            const int16_t by = 98 + row * 12;
            const bool isAct = idx < activeCrystals;
            const uint16_t cc = isAct ? lerpColor565(pri, sec, static_cast<float>(col) / 11.0f) : rgb(24, 30, 44);
            c.fillRoundRect(bx, by, 10, 8, 2, cc);
        }
        char ramLbl[16];
        std::snprintf(ramLbl, sizeof(ramLbl), "RAM %u%%", static_cast<unsigned>(ram));
        c.drawText(8, 88, ramLbl, muted, bg, 1, true);
        return;
    }

    // ---- BMW M APEX TELEMETRY COCKPIT (DEFAULT) ----
    uint16_t bg = rgb(7, 9, 15), bgInner = rgb(13, 18, 31), txt = rgb(248, 250, 252), muted = rgb(123, 139, 166);
    uint16_t sky = rgb(0, 168, 232), blue = rgb(37, 84, 255), red = rgb(231, 34, 46);
    uint16_t grid = rgb(20, 26, 40);
    if (palIdx == 1) { // Alpine White
        bg = rgb(242, 245, 250); bgInner = colors::White; txt = rgb(15, 23, 42); muted = rgb(100, 116, 139);
        sky = rgb(0, 144, 212); blue = rgb(29, 78, 216); red = rgb(220, 20, 60); grid = rgb(222, 228, 238);
    } else if (palIdx == 2) { // GT3 Night
        bg = rgb(3, 4, 7); bgInner = rgb(7, 9, 16); txt = colors::White; muted = rgb(107, 122, 148);
        sky = rgb(36, 196, 255); blue = rgb(51, 102, 255); red = rgb(255, 34, 54);
    } else if (palIdx == 3) { // CSL Titanium
        bg = rgb(20, 24, 33); bgInner = rgb(27, 33, 46); txt = rgb(241, 245, 249); muted = rgb(138, 153, 179);
        sky = rgb(56, 189, 248); blue = rgb(37, 99, 235); red = rgb(244, 63, 94);
    }
    c.clear(bg);

    // Subtle diagonal forged-carbon weave
    for (int16_t x = -64; x < kW + 64; x += 12) {
        c.drawLine(x, 0, x + 44, kH, grid);
    }

    // Top Shift-Light Header (y=0..16)
    drawMStripeEmblem(c, 6, 5, sky, blue, red);
    const uint8_t combinedLoad = static_cast<uint8_t>((cpu + ram + gpu) / 3);
    const int litShift = (combinedLoad * 12) / 100;
    const bool shiftFlash = (combinedLoad > 88) && ((nowMs / 160) % 2 == 1);
    for (int i = 0; i < 12; ++i) {
        const int16_t sx = 46 + i * 6;
        const bool on = !shiftFlash && (i < litShift);
        const uint16_t lc = !on ? grid : (i < 4 ? sky : (i < 8 ? blue : red));
        c.fillRect(sx, 5, 4, 5, lc);
    }
    char peakStr[8];
    std::snprintf(peakStr, sizeof(peakStr), "%uC", static_cast<unsigned>(effTemp));
    drawTextRight(c, 154, 4, peakStr, effTemp >= 80 ? red : txt, 1);

    // Left Swept CPU Tachometer Wing (14 aerodynamic blades, y=24..92)
    const int cpuBlades = (cpu * 14 + 50) / 100;
    for (int b = 0; b < 14; ++b) {
        const int16_t by = 88 - b * 4;
        const int16_t bx = 6 + (b < 7 ? (6 - b) : (b - 7));
        const uint16_t bc = (b < cpuBlades) ? sky : grid;
        c.fillRect(bx, by, 14, 3, bc);
    }
    c.drawText(26, 36, "CPU", sky, bg, 1, true);
    char cpuPctStr[8];
    std::snprintf(cpuPctStr, sizeof(cpuPctStr), "%2u%%", static_cast<unsigned>(cpu));
    c.drawText(24, 47, cpuPctStr, txt, bg, 2, true);
    char cpuSub[12];
    const float ghz = telem.cpuGhzX10 > 0 ? (static_cast<float>(telem.cpuGhzX10) / 10.0f) : (2.0f + cpu * 0.028f);
    std::snprintf(cpuSub, sizeof(cpuSub), "%.1fG", ghz);
    c.drawText(26, 67, cpuSub, muted, bg, 1, true);

    // Right Swept GPU Tachometer Wing (14 blades)
    const int gpuBlades = (gpu * 14 + 50) / 100;
    for (int b = 0; b < 14; ++b) {
        const int16_t by = 88 - b * 4;
        const int16_t bx = 140 - (b < 7 ? (6 - b) : (b - 7));
        const uint16_t bc = (b < gpuBlades) ? red : grid;
        c.fillRect(bx, by, 14, 3, bc);
    }
    drawTextRight(c, 134, 36, "GPU", red, 1);
    char gpuPctStr[8];
    std::snprintf(gpuPctStr, sizeof(gpuPctStr), "%2u%%", static_cast<unsigned>(gpu));
    drawTextRight(c, 136, 47, gpuPctStr, txt, 2);
    char gpuSub[12];
    std::snprintf(gpuSub, sizeof(gpuSub), "%uW", static_cast<unsigned>(telem.gpuPowerW > 0 ? telem.gpuPowerW : (18 + gpu * 2)));
    drawTextRight(c, 134, 67, gpuSub, muted, 1);

    // Center Chamfered M-Hex RAM Core (cx=80, cy=56, rx=22, ry=26)
    const int16_t hcx = 80, hcy = 56;
    const float hx[6] = {80.0f, 100.0f, 100.0f, 80.0f, 60.0f, 60.0f};
    const float hy[6] = {30.0f, 42.0f, 70.0f, 82.0f, 70.0f, 42.0f};
    for (int i = 0; i < 6; ++i) {
        fillTriangle(c, static_cast<float>(hcx), static_cast<float>(hcy),
                     hx[i], hy[i], hx[(i + 1) % 6], hy[(i + 1) % 6], bgInner);
    }
    // Dual-layer liquid RAM fill clipped inside hex
    const int16_t fluidTop = 78 - static_cast<int16_t>((static_cast<float>(ram) / 100.0f) * 44.0f);
    for (int16_t py = fluidTop; py <= 78; ++py) {
        const float distY = std::fabs(static_cast<float>(py - hcy));
        const int16_t halfW = (distY < 13.0f) ? 18 : std::max<int16_t>(2, static_cast<int16_t>(18.0f * (1.0f - (distY - 13.0f) / 13.0f)));
        const int16_t wave = static_cast<int16_t>(std::sin(timeSec * 4.0f + py * 0.25f) * 1.5f);
        const uint16_t colF = (py <= fluidTop + 1) ? sky : blue;
        c.drawFastHLine(hcx - halfW + wave, py, halfW * 2, colF);
    }
    for (int i = 0; i < 6; ++i) {
        drawThickLine(c, hx[i], hy[i], hx[(i + 1) % 6], hy[(i + 1) % 6], 1.5f, lerpColor565(sky, red, static_cast<float>(i) / 5.0f));
    }
    drawTextCentered(c, 80, 40, "RAM", txt, 1, bgInner);
    char ramPctStr[8];
    std::snprintf(ramPctStr, sizeof(ramPctStr), "%u%%", static_cast<unsigned>(ram));
    drawTextCentered(c, 80, 51, ramPctStr, colors::White, 2, bgInner);
    char ramGbStr[12];
    const float rUsed = telem.ramUsedX10 > 0 ? static_cast<float>(telem.ramUsedX10) / 10.0f : (ram * 0.16f);
    std::snprintf(ramGbStr, sizeof(ramGbStr), "%.1fG", rUsed);
    drawTextCentered(c, 80, 69, ramGbStr, txt, 1, bgInner);

    // Bottom Tri-Trace Sparkline Horizon Ribbon (y=96..123)
    c.fillRoundRect(7, 96, 146, 28, 4, bgInner);
    c.drawRoundRect(7, 96, 146, 28, 4, grid);
    const size_t cnt = std::min<size_t>(telem.historyCount, petbot::firmware::agentic::SPARKLINE_POINTS);
    if (cnt >= 2) {
        const size_t start = petbot::firmware::agentic::SPARKLINE_POINTS - cnt;
        const float stepX = 140.0f / static_cast<float>(cnt - 1);
        for (size_t i = start + 1; i < petbot::firmware::agentic::SPARKLINE_POINTS; ++i) {
            const int16_t x0 = 10 + static_cast<int16_t>((i - 1 - start) * stepX);
            const int16_t x1 = 10 + static_cast<int16_t>((i - start) * stepX);
            auto mapY = [](uint8_t v) -> int16_t { return 121 - static_cast<int16_t>((v * 22) / 100); };
            c.drawLine(x0, mapY(telem.ramHistory[i - 1]), x1, mapY(telem.ramHistory[i]), blue);
            c.drawLine(x0, mapY(telem.cpuHistory[i - 1]), x1, mapY(telem.cpuHistory[i]), sky);
            c.drawLine(x0, mapY(telem.gpuHistory[i - 1]), x1, mapY(telem.gpuHistory[i]), red);
        }
    } else {
        drawTextCentered(c, 80, 106, "M-APEX LIVE", muted, 1, bgInner);
    }
}

// ============================================================================
// HydrationPage Implementation ("hydration") — 1D Shallow Water Physics
// ============================================================================

HydrationPage::HydrationPage() noexcept {
    loadState();
    levelRatio_ = clampF(static_cast<float>(state_.totalMl) / std::max<uint16_t>(500, state_.targetMl), 0.0f, 1.0f);
}

void HydrationPage::onEnter() {
    triggerSplash(0.5f, 4.5f);
}

void HydrationPage::onExit() {
    saveState();
}

void HydrationPage::triggerSplash(float xNorm, float impulse) noexcept {
    const size_t idx = std::min<size_t>(NUM_SPRINGS - 1, static_cast<size_t>(clampF(xNorm, 0.05f, 0.95f) * NUM_SPRINGS));
    springsV_[idx] += impulse;
    if (idx > 0) springsV_[idx - 1] += impulse * 0.6f;
    if (idx + 1 < NUM_SPRINGS) springsV_[idx + 1] += impulse * 0.6f;
}

bool HydrationPage::logCup(int16_t deltaMl) noexcept {
    const int16_t add = (deltaMl > 0) ? deltaMl : static_cast<int16_t>(state_.cupMl);
    const uint32_t prev = state_.totalMl;
    const uint32_t next = std::min<uint32_t>(9950, prev + static_cast<uint32_t>(add));
    state_.totalMl = static_cast<uint16_t>(next);
    if (state_.entryCount < 12) {
        state_.recentCups[state_.entryCount++] = static_cast<uint16_t>(add);
    } else {
        for (int i = 0; i < 11; ++i) state_.recentCups[i] = state_.recentCups[i + 1];
        state_.recentCups[11] = static_cast<uint16_t>(add);
    }
    dropY_ = 12.0f;
    dropVy_ = 1.5f;
    dropActive_ = true;
    reminderActive_ = false;
    lastDrinkMs_ = studioMillis();
    saveState();

    if (prev < state_.targetMl && state_.totalMl >= state_.targetMl) {
        AudioHal::instance().playProceduralSound(SoundId::HappyTrill);
        lastGoalChimeMs_ = lastDrinkMs_;
    } else {
        AudioHal::instance().playProceduralSound(SoundId::Chirp);
    }
    return true;
}

bool HydrationPage::undoLast() noexcept {
    if (state_.entryCount == 0 && state_.totalMl == 0) return false;
    const uint16_t sub = (state_.entryCount > 0) ? state_.recentCups[--state_.entryCount] : state_.cupMl;
    state_.totalMl = (state_.totalMl > sub) ? (state_.totalMl - sub) : 0;
    triggerSplash(0.5f, -3.5f);
    saveState();
    AudioHal::instance().playProceduralSound(SoundId::Tick);
    return true;
}

void HydrationPage::resetToday() noexcept {
    state_.totalMl = 0;
    state_.entryCount = 0;
    std::memset(state_.recentCups, 0, sizeof(state_.recentCups));
    triggerSplash(0.5f, -2.5f);
    saveState();
}

void HydrationPage::configure(
    uint16_t targetMl, uint16_t cupMl, uint8_t reminderMin, uint16_t totalMl, uint32_t dateKey
) noexcept {
    state_.targetMl = std::clamp<uint16_t>(targetMl, 1000, 5000);
    state_.cupMl = std::clamp<uint16_t>(cupMl, 100, 750);
    state_.reminderMin = reminderMin;
    state_.totalMl = std::min<uint16_t>(9950, totalMl);
    if (dateKey != 0) state_.dateKey = dateKey;
    saveState();
}

void HydrationPage::onTouchGesture(TouchGestureType gesture) {
    if (gesture == TouchGesture::LongPress) {
        undoLast();
    } else if (gesture == TouchGesture::SingleTap || gesture == TouchGesture::RightTap || gesture == TouchGesture::SideTap) {
        logCup(0);
    }
}

void HydrationPage::update(uint32_t nowMs, float dt) {
    (void)nowMs;
    (void)dt;
    const float targetRatio = clampF(static_cast<float>(state_.totalMl) / std::max<uint16_t>(500, state_.targetMl), 0.0f, 1.0f);
    levelRatio_ += (targetRatio - levelRatio_) * 0.07f;

    // 1D Shallow-water spring propagation
    constexpr float kTension = 0.028f;
    constexpr float kDamping = 0.036f;
    constexpr float kSpread = 0.22f;
    for (size_t i = 0; i < NUM_SPRINGS; ++i) {
        const float force = -kTension * springsH_[i] - kDamping * springsV_[i];
        springsV_[i] += force;
        springsH_[i] += springsV_[i];
    }
    float leftD[NUM_SPRINGS]{0}, rightD[NUM_SPRINGS]{0};
    for (int pass = 0; pass < 2; ++pass) {
        for (size_t i = 0; i < NUM_SPRINGS; ++i) {
            if (i > 0) {
                leftD[i] = kSpread * (springsH_[i] - springsH_[i - 1]);
                springsV_[i - 1] += leftD[i];
            }
            if (i + 1 < NUM_SPRINGS) {
                rightD[i] = kSpread * (springsH_[i] - springsH_[i + 1]);
                springsV_[i + 1] += rightD[i];
            }
        }
        for (size_t i = 0; i < NUM_SPRINGS; ++i) {
            if (i > 0) springsH_[i - 1] += leftD[i];
            if (i + 1 < NUM_SPRINGS) springsH_[i + 1] += rightD[i];
        }
    }

    const float surfY = static_cast<float>(kH - 10) - levelRatio_ * 92.0f;
    if (dropActive_) {
        dropVy_ += 0.52f;
        dropY_ += dropVy_;
        if (dropY_ >= surfY) {
            dropActive_ = false;
            triggerSplash(0.68f, 9.5f);
        }
    }
}

void HydrationPage::render(Canvas128x160& c) {
    const uint16_t bgDeep = rgb(3, 8, 18);
    const uint16_t bgMid = rgb(7, 20, 38);
    const uint16_t cyan = rgb(0, 242, 254);
    const uint16_t azure = rgb(0, 153, 255);
    const uint16_t ocean = rgb(0, 71, 179);
    const uint16_t mint = rgb(56, 249, 215);
    const uint16_t crest = rgb(232, 255, 255);
    const uint16_t slate = rgb(139, 184, 214);
    const uint16_t coral = rgb(255, 138, 101);
    const bool goalMet = state_.totalMl >= state_.targetMl;
    const float timeSec = static_cast<float>(studioMillis()) * 0.001f;

    // 1. Deep Glacier background gradient
    for (int16_t y = 0; y < kH; ++y) {
        c.drawFastHLine(0, y, kW, lerpColor565(bgDeep, bgMid, static_cast<float>(y) / static_cast<float>(kH)));
    }

    // 2. Live 1D Spring Fluid surface (min 10px floor, max 102px height)
    const float baseY = static_cast<float>(kH - 10) - levelRatio_ * 92.0f;
    for (int16_t x = 0; x < kW; ++x) {
        const float springF = (static_cast<float>(x) / static_cast<float>(kW - 1)) * static_cast<float>(NUM_SPRINGS - 1);
        const size_t i0 = std::min<size_t>(NUM_SPRINGS - 2, static_cast<size_t>(springF));
        const float frac = springF - static_cast<float>(i0);
        const float hSpring = lerpF(springsH_[i0], springsH_[i0 + 1], frac);
        const float idleWave = std::sin(static_cast<float>(x) * 0.06f + timeSec * 3.0f) * 2.0f;
        const int16_t wy = std::clamp<int16_t>(static_cast<int16_t>(baseY + hSpring + idleWave), 16, kH - 2);
        const uint16_t topCol = goalMet ? mint : cyan;
        const uint16_t midCol = goalMet ? cyan : azure;
        c.drawPixel(x, wy, crest);
        c.drawPixel(x, wy + 1, topCol);
        const int16_t span = kH - wy - 2;
        if (span > 0) {
            const int16_t h1 = span / 2;
            c.drawFastVLine(x, wy + 2, h1, midCol);
            c.drawFastVLine(x, wy + 2 + h1, span - h1, ocean);
        }
    }

    // Bubbles + falling water droplet
    for (int b = 0; b < 8; ++b) {
        const float cycle = std::fmod(timeSec * (16.0f + b * 4.0f) + b * 17.0f, std::max(10.0f, static_cast<float>(kH) - baseY));
        const int16_t bx = 18 + ((b * 37) % 124);
        const int16_t by = kH - 3 - static_cast<int16_t>(cycle);
        if (by > static_cast<int16_t>(baseY) + 4) c.drawCircle(bx, by, (b % 3 == 0) ? 2 : 1, crest);
    }
    if (dropActive_) {
        c.fillCircle(108, static_cast<int16_t>(dropY_), 3, cyan);
        c.drawPixel(108, static_cast<int16_t>(dropY_ - 1), crest);
    }

    // 3. Top Header HUD
    c.drawText(7, 6, "HYDRATION", slate, bgDeep, 1, true);
    if (goalMet) {
        c.fillRoundRect(92, 4, 62, 12, 3, rgb(12, 46, 44));
        c.drawText(97, 6, "GOAL MET", mint, rgb(12, 46, 44), 1, true);
    } else if (reminderActive_) {
        c.fillRoundRect(90, 4, 64, 12, 3, rgb(42, 18, 12));
        c.drawText(95, 6, "SIP WATER", coral, rgb(42, 18, 12), 1, true);
    }

    // 4. Primary ml Readout + Cup Pips
    char mlStr[12];
    std::snprintf(mlStr, sizeof(mlStr), "%u ml", static_cast<unsigned>(state_.totalMl));
    c.drawText(8, 28, mlStr, colors::White, bgDeep, 2, true);
    char sub[24];
    const uint16_t pct = static_cast<uint16_t>(std::min<uint32_t>(999, (static_cast<uint32_t>(state_.totalMl) * 100) / std::max<uint16_t>(1, state_.targetMl)));
    std::snprintf(sub, sizeof(sub), "of %u ml (%u%%)", static_cast<unsigned>(state_.targetMl), static_cast<unsigned>(pct));
    c.drawText(8, 50, sub, slate, bgDeep, 1, true);

    const uint16_t totalCups = std::max<uint16_t>(1, state_.targetMl / std::max<uint16_t>(50, state_.cupMl));
    const uint16_t drankCups = state_.totalMl / std::max<uint16_t>(50, state_.cupMl);
    for (uint16_t i = 0; i < 8; ++i) {
        const bool filled = i < drankCups;
        c.fillRoundRect(8 + i * 8, 64, 5, 10, 1, filled ? (goalMet ? mint : cyan) : rgb(18, 36, 62));
    }

    char tapHint[32];
    std::snprintf(tapHint, sizeof(tapHint), "TAP +%uml | %u/%u",
                  static_cast<unsigned>(state_.cupMl), static_cast<unsigned>(drankCups), static_cast<unsigned>(totalCups));
    c.fillRoundRect(8, 104, 144, 18, 6, bgDeep);
    c.drawRoundRect(8, 104, 144, 18, 6, goalMet ? mint : azure);
    drawTextCentered(c, 80, 109, tapHint, crest, 1, bgDeep);
}

void HydrationPage::loadState() noexcept {
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/hydration.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(HydrationStateFile)) {
        HydrationStateFile loaded{};
        std::memcpy(&loaded, buf, sizeof(HydrationStateFile));
        StorageHal::instance().freeBuffer(buf);
        if (loaded.magic == 0x48594431) {
            state_ = loaded;
            return;
        }
    }
    state_ = HydrationStateFile{};
    saveState();
}

void HydrationPage::saveState() noexcept {
    StorageHal::instance().writeFileAtomic(
        "/state/hydration.bin",
        reinterpret_cast<const uint8_t*>(&state_),
        sizeof(HydrationStateFile),
        true
    );
}

// ============================================================================
// QuotePage Implementation ("quotes") — Aether Ambient Quote Studio
// ============================================================================

QuotePage::QuotePage() noexcept {
    loadState();
    lastSwitchMs_ = studioMillis();
}

void QuotePage::onEnter() {
    lastSwitchMs_ = studioMillis();
}

void QuotePage::onExit() {
    saveState();
}

void QuotePage::nextQuote() noexcept {
    if (quotes_.count == 0) return;
    quotes_.currentIndex = static_cast<uint8_t>((quotes_.currentIndex + 1) % quotes_.count);
    lastSwitchMs_ = studioMillis();
    saveState();
}

void QuotePage::prevQuote() noexcept {
    if (quotes_.count == 0) return;
    quotes_.currentIndex = static_cast<uint8_t>((quotes_.currentIndex + quotes_.count - 1) % quotes_.count);
    lastSwitchMs_ = studioMillis();
    saveState();
}

void QuotePage::setIndex(uint8_t idx) noexcept {
    if (quotes_.count == 0) return;
    quotes_.currentIndex = idx % quotes_.count;
    lastSwitchMs_ = studioMillis();
    saveState();
}

void QuotePage::syncQuotes(const QuoteItem* items, uint8_t count, uint8_t activeIdx) noexcept {
    if (!items || count == 0) return;
    quotes_.count = std::min<uint8_t>(8, count);
    for (uint8_t i = 0; i < quotes_.count; ++i) {
        quotes_.items[i] = items[i];
        quotes_.items[i].text[sizeof(QuoteItem::text) - 1] = '\0';
        quotes_.items[i].author[sizeof(QuoteItem::author) - 1] = '\0';
        quotes_.items[i].tag[sizeof(QuoteItem::tag) - 1] = '\0';
    }
    quotes_.currentIndex = activeIdx % quotes_.count;
    lastSwitchMs_ = studioMillis();
    saveState();
}

void QuotePage::onTouchGesture(TouchGestureType gesture) {
    if (gesture == TouchGesture::LeftTap) {
        prevQuote();
        AudioHal::instance().playProceduralSound(SoundId::Tick);
    } else {
        nextQuote();
        AudioHal::instance().playProceduralSound(SoundId::Chirp);
    }
}

void QuotePage::update(uint32_t nowMs, float dt) {
    phase_ += dt;
    const uint16_t cycleSec = WidgetStudioConfigStore::instance().get().quoteCycleSec;
    if (cycleSec > 0 && quotes_.count > 1) {
        if ((nowMs - lastSwitchMs_) >= static_cast<uint32_t>(cycleSec) * 1000u) {
            nextQuote();
        }
    }
}

void QuotePage::render(Canvas128x160& c) {
    const WidgetStudioConfig& cfg = WidgetStudioConfigStore::instance().get();
    uint16_t pri = rgb(245, 184, 115), sec = rgb(216, 230, 242), bgTop = rgb(8, 7, 10), bgBot = rgb(5, 6, 8);
    if (cfg.quotePalette == QuotePaletteId::Cyan) {
        pri = rgb(103, 232, 249); sec = rgb(224, 242, 254); bgTop = rgb(5, 9, 13); bgBot = rgb(4, 6, 9);
    } else if (cfg.quotePalette == QuotePaletteId::Lunar) {
        pri = rgb(229, 231, 235); sec = rgb(156, 163, 175); bgTop = rgb(9, 9, 11); bgBot = rgb(5, 5, 7);
    } else if (cfg.quotePalette == QuotePaletteId::Sage) {
        pri = rgb(110, 231, 183); sec = rgb(167, 243, 208); bgTop = rgb(5, 10, 8); bgBot = rgb(4, 7, 6);
    }

    for (int16_t y = 0; y < kH; ++y) {
        c.drawFastHLine(0, y, kW, lerpColor565(bgTop, bgBot, static_cast<float>(y) / static_cast<float>(kH)));
    }

    const float t = static_cast<float>(studioMillis()) * 0.001f;
    // Ambient background layer matching HTML animations
    if (cfg.quoteAnim == QuoteAnimStyle::OrbitalHalo) {
        drawRing(c, 80.0f, 64.0f, 44.0f + std::sin(t * 1.4f) * 3.0f, 1.0f, pri, 80);
        drawRing(c, 80.0f, 64.0f, 28.0f + std::cos(t * 1.8f) * 2.0f, 1.0f, sec, 60);
    } else if (cfg.quoteAnim == QuoteAnimStyle::ZenRipples) {
        for (int i = 0; i < 3; ++i) {
            const float rr = std::fmod(t * 14.0f + i * 20.0f, 60.0f);
            drawRing(c, 80.0f, 64.0f, 8.0f + rr, 1.0f, pri, static_cast<uint8_t>((1.0f - rr / 60.0f) * 110));
        }
    } else if (cfg.quoteAnim == QuoteAnimStyle::EmberDrift) {
        for (int i = 0; i < 14; ++i) {
            const int16_t ex = 10 + ((i * 29 + static_cast<int>(std::sin(t + i) * 6)) % 140);
            const int16_t ey = kH - static_cast<int16_t>(std::fmod(t * (10.0f + (i % 4) * 4.0f) + i * 19.0f, 128.0f));
            c.fillCircle(ex, ey, (i % 3 == 0) ? 2 : 1, pri);
        }
    } else { // Aether harmonic ribbons
        int16_t pyPrev = 64;
        for (int16_t x = 0; x <= kW; x += 4) {
            const float u = static_cast<float>(x) / static_cast<float>(kW);
            const int16_t py = static_cast<int16_t>(64.0f + std::sin(u * kTwoPi + t * 1.5f) * 16.0f + std::cos(u * 4.0f - t) * 8.0f);
            if (x > 0) drawThickLine(c, static_cast<float>(x - 4), static_cast<float>(pyPrev), static_cast<float>(x), static_cast<float>(py), 1.5f, pri, 70);
            pyPrev = py;
        }
    }

    const uint8_t idx = (quotes_.count > 0) ? (quotes_.currentIndex % quotes_.count) : 0;
    const QuoteItem& q = quotes_.items[idx];

    // Top micro-HUD
    const int16_t dotR = (std::sin(t * 2.2f) > 0.2f) ? 3 : 2;
    c.fillCircle(10, 10, dotR, pri);
    c.drawText(17, 6, q.tag[0] ? q.tag : "AETHER", sec, bgTop, 1, true);
    char cnt[10];
    std::snprintf(cnt, sizeof(cnt), "%02u/%02u", static_cast<unsigned>(idx + 1), static_cast<unsigned>(std::max<uint8_t>(1, quotes_.count)));
    drawTextRight(c, 152, 6, cnt, pri, 1);

    // Word-wrapped center quote (max 22 chars/line, up to 5 lines centered cleanly)
    const char* txt = q.text[0] ? q.text : "Quiet minds hear the signals others miss.";
    char lines[5][26]{};
    int numLines = 0;
    size_t pos = 0;
    const size_t totalLen = std::strlen(txt);
    while (pos < totalLen && numLines < 5) {
        size_t lineLen = 0;
        size_t lastSpace = 0;
        while (pos + lineLen < totalLen && lineLen < 22) {
            if (txt[pos + lineLen] == ' ') lastSpace = lineLen;
            lineLen++;
        }
        if (pos + lineLen < totalLen && lastSpace > 0) lineLen = lastSpace;
        const size_t copyLen = std::min<size_t>(lineLen, 24);
        std::memcpy(lines[numLines], txt + pos, copyLen);
        lines[numLines][copyLen] = '\0';
        numLines++;
        pos += lineLen;
        while (pos < totalLen && txt[pos] == ' ') pos++;
    }
    const int16_t startY = 58 - (numLines * 11) / 2;
    for (int l = 0; l < numLines; ++l) {
        drawTextCentered(c, 80, startY + l * 11, lines[l], colors::White, 1, bgTop);
    }

    // Author flanked by hairlines
    const char* author = q.author[0] ? q.author : "Aether Companion";
    c.drawFastHLine(16, 102, 12, pri);
    c.drawFastHLine(132, 102, 12, pri);
    drawTextCentered(c, 80, 99, author, sec, 1, bgTop);

    // Bottom auto-cycle progress hairline
    c.drawFastHLine(16, 118, 128, rgb(28, 32, 42));
    if (cfg.quoteCycleSec > 0) {
        const float elap = static_cast<float>(studioMillis() - lastSwitchMs_) / (static_cast<float>(cfg.quoteCycleSec) * 1000.0f);
        const int16_t barW = static_cast<int16_t>(128.0f * clampF(elap, 0.0f, 1.0f));
        c.drawFastHLine(16, 118, barW, pri);
    }
}

void QuotePage::seedDefaults() noexcept {
    quotes_.magic = 0x51555431;
    quotes_.count = 4;
    quotes_.currentIndex = 0;
    std::strncpy(quotes_.items[0].text, "Quiet minds hear the signals others miss.", 95);
    std::strncpy(quotes_.items[0].author, "Aether Companion", 27);
    std::strncpy(quotes_.items[0].tag, "MIND * CALM", 23);

    std::strncpy(quotes_.items[1].text, "Build slowly, think clearly, stay curious.", 95);
    std::strncpy(quotes_.items[1].author, "Workshop Note", 27);
    std::strncpy(quotes_.items[1].tag, "FOCUS * FLOW", 23);

    std::strncpy(quotes_.items[2].text, "Small sparks illuminate the darkest circuits.", 95);
    std::strncpy(quotes_.items[2].author, "Unit 01", 27);
    std::strncpy(quotes_.items[2].tag, "SPARK * AWAKE", 23);

    std::strncpy(quotes_.items[3].text, "Stillness is where the next breakthrough begins.", 95);
    std::strncpy(quotes_.items[3].author, "Studio Log", 27);
    std::strncpy(quotes_.items[3].tag, "ZEN * IDLE", 23);
}

void QuotePage::loadState() noexcept {
    size_t len = 0;
    uint8_t* buf = StorageHal::instance().readFileToPsram("/state/quotes.bin", &len, nullptr, false);
    if (buf != nullptr && len >= sizeof(QuoteStateFile)) {
        QuoteStateFile loaded{};
        std::memcpy(&loaded, buf, sizeof(QuoteStateFile));
        StorageHal::instance().freeBuffer(buf);
        if (loaded.magic == 0x51555431 && loaded.count > 0 && loaded.count <= 8) {
            quotes_ = loaded;
            return;
        }
    }
    seedDefaults();
    saveState();
}

void QuotePage::saveState() noexcept {
    StorageHal::instance().writeFileAtomic(
        "/state/quotes.bin",
        reinterpret_cast<const uint8_t*>(&quotes_),
        sizeof(QuoteStateFile),
        true
    );
}

} // namespace petbot::firmware::apps
