#include "ui/ui_manager.h"
#include "apps/builtin_pages.h"
#include "apps/widget_studio_pages.h"
#include "agentic/agentic_transport.h"
#include "agentic/touch_2fa.h"
#include "agentic/voice_streamer.h"
#include "agentic/sd_vault.h"
#include "hal/display_hal.h"
#include <Arduino.h>
#include <cstring>
#include <algorithm>

namespace petbot::firmware::ui {

UIManager::UIManager() {
#ifdef ESP32
    m_mutex = xSemaphoreCreateMutex();
#endif
}

UIManager::~UIManager() {
    if (m_transitionScratchBuffer != nullptr) {
        petbot::hal::PsramMemoryManager::freePsram(m_transitionScratchBuffer);
        m_transitionScratchBuffer = nullptr;
    }
#ifdef ESP32
    if (m_mutex != nullptr) {
        vSemaphoreDelete(m_mutex);
        m_mutex = nullptr;
    }
#endif
}

void UIManager::init() {
#ifdef ESP32
    if (m_mutex == nullptr) {
        m_mutex = xSemaphoreCreateMutex();
    }
#endif

    // Pre-allocate 40,960 Bytes PSRAM scratch buffer for 2-page transition composition
    if (m_transitionScratchBuffer == nullptr) {
        m_transitionScratchBuffer = static_cast<uint16_t*>(
            petbot::hal::PsramMemoryManager::allocatePsram(petbot::hal::LCD_FRAME_BYTES, 16)
        );
        if (m_transitionScratchBuffer != nullptr) {
            m_transitionCanvas.setTargetBuffer(m_transitionScratchBuffer);
            Serial.printf("[UIManager] Allocated %u bytes PSRAM scratch buffer for 60FPS slide transitions.\n",
                          petbot::hal::LCD_FRAME_BYTES);
        } else {
            Serial.println("[UIManager] WARNING: Failed to allocate PSRAM transition scratch buffer!");
        }
    }

    ExpressionEngine::instance().init();
    apps::WidgetStudioConfigStore::instance().init();

    // Register built-in carousel pages (Home, Clock Studio, Focus Timer Studio, Hydration, Quotes, Notes, Habits)
    registerPage(std::make_shared<apps::PetHomePage>());
    registerPage(std::make_shared<apps::ClockWeatherPage>());
    registerPage(std::make_shared<apps::PomodoroPage>());
    registerPage(std::make_shared<apps::HydrationPage>());
    registerPage(std::make_shared<apps::QuotePage>());
    registerPage(std::make_shared<apps::QuickNotesPage>());
    registerPage(std::make_shared<apps::HabitTrackerPage>());

    Serial.println("[UIManager] UI Subsystem initialized for Core 1 60FPS loop with 7 built-in studio pages.");
}

void UIManager::showToast(const char* message, uint32_t durationMs) {
    if (message == nullptr) return;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return;
    }
#endif

    strncpy(m_toast.message, message, sizeof(m_toast.message) - 1);
    m_toast.message[sizeof(m_toast.message) - 1] = '\0';
    m_toast.showTimestampMs = millis();
    m_toast.durationMs = durationMs;
    m_toast.active = true;
    m_toast.opacity = 0.0f;

#ifdef ESP32
    if (m_mutex != nullptr) {
        xSemaphoreGive(m_mutex);
    }
#endif

    Serial.printf("[UIManager] Toast queued: \"%s\" (duration: %u ms)\n", message, durationMs);
}

bool UIManager::getActiveToast(char* outBuffer, size_t maxLen, float* outOpacity) {
    if (outBuffer == nullptr || maxLen == 0) return false;

    bool hasToast = false;
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        if (m_toast.active) {
            strncpy(outBuffer, m_toast.message, maxLen - 1);
            outBuffer[maxLen - 1] = '\0';
            if (outOpacity != nullptr) {
                *outOpacity = m_toast.opacity;
            }
            hasToast = true;
        }
#ifdef ESP32
        if (m_mutex != nullptr) {
            xSemaphoreGive(m_mutex);
        }
#endif
    }
    return hasToast;
}

void UIManager::setRobotMode(RobotMode mode) {
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return;
    }
#endif

    m_currentMode = mode;

#ifdef ESP32
    if (m_mutex != nullptr) {
        xSemaphoreGive(m_mutex);
    }
#endif
    Serial.printf("[UIManager] Robot Mode set to: %s\n",
                  mode == RobotMode::AgenticConnected ? "AGENTIC_CONNECTED" : "NORMAL_OFFLINE");
}

RobotMode UIManager::getRobotMode() const {
    RobotMode mode = RobotMode::NormalOffline;
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        mode = m_currentMode;
#ifdef ESP32
        if (m_mutex != nullptr) {
            xSemaphoreGive(m_mutex);
        }
#endif
    }
    return mode;
}

bool UIManager::registerPage(std::shared_ptr<IAppPage> page) {
    if (!page) return false;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif

    const char* newId = page->getPageId();

    // Check for existing page with same ID
    for (size_t i = 0; i < m_pages.size(); ++i) {
        if (strcmp(m_pages[i]->getPageId(), newId) == 0) {
            const bool wasActive = (i == m_activePageIndex);
            if (wasActive) {
                m_pages[i]->onExit();
            }
            m_pages[i] = page;
            if (wasActive) {
                page->onEnter();
            }
#ifdef ESP32
            if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
            Serial.printf("[UIManager] Replaced existing page: %s\n", newId);
            return true;
        }
    }

    // New page
    m_pages.push_back(page);
    if (m_pages.size() == 1) {
        m_activePageIndex = 0;
        page->onEnter();
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    Serial.printf("[UIManager] Registered new page: %s (\"%s\")\n", newId, page->getPageTitle());
    return true;
}

bool UIManager::unregisterPage(const char* pageId) {
    if (pageId == nullptr) return false;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif

    for (auto it = m_pages.begin(); it != m_pages.end(); ++it) {
        if (strcmp((*it)->getPageId(), pageId) == 0) {
            const size_t removedIdx = std::distance(m_pages.begin(), it);
            if (removedIdx == m_activePageIndex) {
                (*it)->onExit();
            }
            m_pages.erase(it);

            if (m_pages.empty()) {
                m_activePageIndex = 0;
            } else if (m_activePageIndex >= m_pages.size()) {
                m_activePageIndex = m_pages.size() - 1;
                m_pages[m_activePageIndex]->onEnter();
            }
#ifdef ESP32
            if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
            Serial.printf("[UIManager] Unregistered page: %s\n", pageId);
            return true;
        }
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    return false;
}

bool UIManager::registerWidgetPage(std::shared_ptr<IAppPage> page) {
    if (!page) return false;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif

    const char* newId = page->getPageId();

    // Check if already registered in widget slots
    for (size_t i = 0; i < m_widgetSlots.size(); ++i) {
        if (strcmp(m_widgetSlots[i]->getPageId(), newId) == 0) {
            m_widgetSlots[i] = page;
            for (size_t p = 0; p < m_pages.size(); ++p) {
                if (strcmp(m_pages[p]->getPageId(), newId) == 0) {
                    m_pages[p] = page;
                    break;
                }
            }
#ifdef ESP32
            if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
            return true;
        }
    }

    m_widgetSlots.push_back(page);
    m_pages.push_back(page);

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    Serial.printf("[UIManager] Registered dynamic widget page: %s (\"%s\")\n", newId, page->getPageTitle());
    return true;
}

bool UIManager::unregisterWidgetPage(const char* pageId) {
    if (pageId == nullptr) return false;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif

    for (auto it = m_widgetSlots.begin(); it != m_widgetSlots.end(); ++it) {
        if (strcmp((*it)->getPageId(), pageId) == 0) {
            m_widgetSlots.erase(it);
            break;
        }
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    return unregisterPage(pageId);
}

bool UIManager::reorderWidgetPages(const std::vector<std::string>& orderedIds) {
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif

    if (m_widgetSlots.empty()) {
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
        return true;
    }

    std::shared_ptr<IAppPage> prevActive =
        (m_activePageIndex < m_pages.size()) ? m_pages[m_activePageIndex] : nullptr;

    std::vector<std::shared_ptr<IAppPage>> reorderedWidgets;
    reorderedWidgets.reserve(m_widgetSlots.size());
    for (const auto& targetId : orderedIds) {
        for (const auto& slot : m_widgetSlots) {
            if (slot && targetId == slot->getPageId()) {
                bool alreadyAdded = false;
                for (const auto& added : reorderedWidgets) {
                    if (added == slot) {
                        alreadyAdded = true;
                        break;
                    }
                }
                if (!alreadyAdded) {
                    reorderedWidgets.push_back(slot);
                }
            }
        }
    }
    for (const auto& slot : m_widgetSlots) {
        if (!slot) continue;
        bool alreadyAdded = false;
        for (const auto& added : reorderedWidgets) {
            if (added == slot) {
                alreadyAdded = true;
                break;
            }
        }
        if (!alreadyAdded) {
            reorderedWidgets.push_back(slot);
        }
    }

    // Preserve built-in pages in their relative order before appending reordered widgets
    std::vector<std::shared_ptr<IAppPage>> rebuiltPages;
    rebuiltPages.reserve(m_pages.size());
    for (const auto& page : m_pages) {
        bool isWidget = false;
        for (const auto& w : m_widgetSlots) {
            if (w == page) {
                isWidget = true;
                break;
            }
        }
        if (!isWidget && page) {
            rebuiltPages.push_back(page);
        }
    }
    for (const auto& w : reorderedWidgets) {
        rebuiltPages.push_back(w);
    }

    m_widgetSlots = std::move(reorderedWidgets);
    m_pages = std::move(rebuiltPages);

    if (prevActive) {
        for (size_t i = 0; i < m_pages.size(); ++i) {
            if (m_pages[i] == prevActive) {
                m_activePageIndex = i;
                break;
            }
        }
    }
    if (m_activePageIndex >= m_pages.size() && !m_pages.empty()) {
        m_activePageIndex = 0;
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    return true;
}

size_t UIManager::getBuiltinPageCount() const {
    size_t count = 0;
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        const size_t total = m_pages.size();
        const size_t widgets = m_widgetSlots.size();
        count = (total >= widgets) ? (total - widgets) : total;
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }
    return count;
}

size_t UIManager::getWidgetPageCount() const {
    size_t count = 0;
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        count = m_widgetSlots.size();
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }
    return count;
}

namespace {
inline const char* resolvePageIdAlias(const char* pageId) noexcept {
    if (pageId == nullptr) return nullptr;
    if (strcmp(pageId, "pet_home") == 0 || strcmp(pageId, "pet") == 0 || strcmp(pageId, "widget-pet-face-00") == 0) return "home";
    if (strcmp(pageId, "widget-clock-01") == 0 || strcmp(pageId, "widget-analog-clock-01") == 0 ||
        strcmp(pageId, "analog") == 0 || strcmp(pageId, "digital") == 0) return "clock";
    if (strcmp(pageId, "timer") == 0 || strcmp(pageId, "focus") == 0 || strcmp(pageId, "widget-focus-04") == 0) return "pomodoro";
    if (strcmp(pageId, "hydrate") == 0 || strcmp(pageId, "water") == 0 || strcmp(pageId, "widget-hydration-02") == 0) return "hydration";
    if (strcmp(pageId, "quote") == 0 || strcmp(pageId, "widget-quote-05") == 0) return "quotes";
    if ((pageId[0] == 't' && pageId[1] == 'o' && pageId[2] == 'd' && pageId[3] == 'o' && pageId[4] == '\0') ||
        strcmp(pageId, "note") == 0 || strcmp(pageId, "widget-note-03") == 0) return "notes";
    if (strcmp(pageId, "habit") == 0 || strcmp(pageId, "routine") == 0 || strcmp(pageId, "widget-habits-02") == 0) return "habits";
    if (strcmp(pageId, "pc") == 0 || strcmp(pageId, "monitor") == 0 || strcmp(pageId, "telemetry") == 0 ||
        strcmp(pageId, "ferro") == 0 || strcmp(pageId, "aether_ferro") == 0 || strcmp(pageId, "m_apex") == 0 ||
        strcmp(pageId, "widget-aether-ferro-06") == 0 || strcmp(pageId, "widget-m-apex-07") == 0) return "pc_telemetry";
    if (strcmp(pageId, "vault") == 0) return "sd_vault";
    return pageId;
}
} // namespace

std::shared_ptr<IAppPage> UIManager::getPageById(const char* pageId) const {
    const char* resolvedId = resolvePageIdAlias(pageId);
    if (resolvedId == nullptr) return nullptr;

    std::shared_ptr<IAppPage> foundPage{nullptr};
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        for (const auto& page : m_pages) {
            if (page && strcmp(page->getPageId(), resolvedId) == 0) {
                foundPage = page;
                break;
            }
        }
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }
    return foundPage;
}

bool UIManager::navigateToPage(const char* pageId, bool animate) {
    const char* resolvedId = resolvePageIdAlias(pageId);
    if (resolvedId == nullptr) return false;

    std::shared_ptr<IAppPage> oldPage;
    std::shared_ptr<IAppPage> newPage;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif

    for (size_t i = 0; i < m_pages.size(); ++i) {
        if (strcmp(m_pages[i]->getPageId(), resolvedId) == 0) {
            if (i == m_activePageIndex) {
#ifdef ESP32
                if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
                return true; // Already on this page
            }

            const size_t oldIdx = m_activePageIndex;
            m_activePageIndex = i;
            oldPage = m_pages[oldIdx];
            newPage = m_pages[i];
            const char* targetTitle = newPage->getPageTitle();

            if (animate) {
                m_transition.active = true;
                m_transition.startMs = millis();
                m_transition.durationMs = 200; // Deterministic 200ms
                m_transition.fromIdx = oldIdx;
                m_transition.toIdx = i;
                m_transition.direction = (i > oldIdx) ? 1 : -1;
            } else {
                m_transition.active = false;
            }

            if (targetTitle != nullptr) {
                strncpy(m_toast.message, targetTitle, sizeof(m_toast.message) - 1);
                m_toast.message[sizeof(m_toast.message) - 1] = '\0';
                m_toast.showTimestampMs = millis();
                m_toast.durationMs = 1200;
                m_toast.active = true;
                m_toast.opacity = 0.0f;
            }

#ifdef ESP32
            if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
            // Run page lifecycle hooks OUTSIDE m_mutex so SPI/storage work never stalls Core 1 render
            if (oldPage) oldPage->onExit();
            if (newPage) newPage->onEnter();
            Serial.printf("[UIManager] Navigated to page: %s\n", pageId);
            return true;
        }
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    return false;
}

void UIManager::nextPage() {
    std::shared_ptr<IAppPage> oldPage;
    std::shared_ptr<IAppPage> newPage;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return;
    }
#endif

    if (m_pages.size() > 1) {
        const size_t oldIdx = m_activePageIndex;
        const size_t newIdx = (oldIdx + 1) % m_pages.size();
        m_activePageIndex = newIdx;
        oldPage = m_pages[oldIdx];
        newPage = m_pages[newIdx];

        m_transition.active = true;
        m_transition.startMs = millis();
        m_transition.durationMs = 200;
        m_transition.fromIdx = oldIdx;
        m_transition.toIdx = newIdx;
        m_transition.direction = 1;

        const char* title = newPage->getPageTitle();
        if (title != nullptr) {
            strncpy(m_toast.message, title, sizeof(m_toast.message) - 1);
            m_toast.message[sizeof(m_toast.message) - 1] = '\0';
            m_toast.showTimestampMs = millis();
            m_toast.durationMs = 1200;
            m_toast.active = true;
            m_toast.opacity = 0.0f;
        }
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    if (oldPage) oldPage->onExit();
    if (newPage) newPage->onEnter();
}

void UIManager::prevPage() {
    std::shared_ptr<IAppPage> oldPage;
    std::shared_ptr<IAppPage> newPage;

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return;
    }
#endif

    if (m_pages.size() > 1) {
        const size_t oldIdx = m_activePageIndex;
        const size_t newIdx = (oldIdx == 0) ? (m_pages.size() - 1) : (oldIdx - 1);
        m_activePageIndex = newIdx;
        oldPage = m_pages[oldIdx];
        newPage = m_pages[newIdx];

        m_transition.active = true;
        m_transition.startMs = millis();
        m_transition.durationMs = 200;
        m_transition.fromIdx = oldIdx;
        m_transition.toIdx = newIdx;
        m_transition.direction = -1;

        const char* title = newPage->getPageTitle();
        if (title != nullptr) {
            strncpy(m_toast.message, title, sizeof(m_toast.message) - 1);
            m_toast.message[sizeof(m_toast.message) - 1] = '\0';
            m_toast.showTimestampMs = millis();
            m_toast.durationMs = 1200;
            m_toast.active = true;
            m_toast.opacity = 0.0f;
        }
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    if (oldPage) oldPage->onExit();
    if (newPage) newPage->onEnter();
}

std::shared_ptr<IAppPage> UIManager::getActivePage() const {
    std::shared_ptr<IAppPage> page{nullptr};
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        if (!m_pages.empty() && m_activePageIndex < m_pages.size()) {
            page = m_pages[m_activePageIndex];
        }
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }
    return page;
}

size_t UIManager::getPageCount() const {
    size_t count = 0;
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        count = m_pages.size();
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }
    return count;
}

size_t UIManager::getActivePageIndex() const {
    size_t idx = 0;
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        idx = m_activePageIndex;
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }
    return idx;
}

void UIManager::handleTouch(const TouchGestureEvent& evt) {
    if (petbot::firmware::agentic::Touch2FAManager::instance().isModalActive()) {
        if (petbot::firmware::agentic::Touch2FAManager::instance().handleTouch(evt)) {
            return;
        }
    }

    if (petbot::firmware::agentic::VoiceStreamer::instance().isUpsellPromptActive()) {
        if (evt.gesture == petbot::hal::TouchGesture::SingleTap ||
            evt.gesture == petbot::hal::TouchGesture::LeftTap ||
            evt.gesture == petbot::hal::TouchGesture::RightTap ||
            evt.gesture == petbot::hal::TouchGesture::DualTap ||
            evt.gesture == petbot::hal::TouchGesture::SideTap) {
            petbot::firmware::agentic::VoiceStreamer::instance().dismissUpsellPrompt();
            return;
        }
    }

    std::shared_ptr<IAppPage> page{nullptr};
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE)
#endif
    {
        if (!m_pages.empty() && m_activePageIndex < m_pages.size()) {
            page = m_pages[m_activePageIndex];
        }
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }

    if (page) {
        page->handleTouch(evt);
    }
}

void UIManager::update(uint32_t nowMs) {
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, 0) != pdTRUE) {
        return;
    }
#endif

    // Update toast notification
    if (m_toast.active) {
        const uint32_t elapsed = nowMs - m_toast.showTimestampMs;
        constexpr uint32_t FADE_MS = 250;

        if (elapsed < FADE_MS) {
            m_toast.opacity = static_cast<float>(elapsed) / static_cast<float>(FADE_MS);
        } else if (m_toast.durationMs > FADE_MS && elapsed < m_toast.durationMs - FADE_MS) {
            m_toast.opacity = 1.0f;
        } else if (elapsed < m_toast.durationMs) {
            const uint32_t remaining = m_toast.durationMs - elapsed;
            m_toast.opacity = static_cast<float>(remaining) / static_cast<float>(FADE_MS);
        } else {
            m_toast.active = false;
            m_toast.opacity = 0.0f;
        }
    }

    // Update transition
    if (m_transition.active) {
        const uint32_t elapsed = nowMs - m_transition.startMs;
        if (elapsed >= m_transition.durationMs) {
            m_transition.active = false;
        }
    }

    // Update live Task Progress HUD smoothing & auto-expiry
    if (m_taskHud.active) {
        if (m_taskHud.expireAtMs != 0 && static_cast<int32_t>(nowMs - m_taskHud.expireAtMs) >= 0) {
            m_taskHud.active = false;
            m_taskHud.targetPct = 0;
            m_taskHud.smoothPct = 0.0f;
            m_taskHud.startMs = 0;
        } else {
            const float diff = static_cast<float>(m_taskHud.targetPct) - m_taskHud.smoothPct;
            m_taskHud.smoothPct += diff * 0.22f;
            if (std::fabs(diff) < 0.4f) {
                m_taskHud.smoothPct = static_cast<float>(m_taskHud.targetPct);
            }
        }
    }

    // Auto-expire Listening HUD once window finishes
    if (m_listenHud.active && m_listenHud.durationMs > 0) {
        if (nowMs - m_listenHud.startMs >= m_listenHud.durationMs) {
            m_listenHud.active = false;
        }
    }

    // Update active page
    std::shared_ptr<IAppPage> page{nullptr};
    if (!m_pages.empty() && m_activePageIndex < m_pages.size()) {
        page = m_pages[m_activePageIndex];
    }

    m_lastUpdateMs = nowMs;

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif

    ExpressionEngine::instance().update(nowMs);
    ExpressionEngine::instance().updatePersonality(nowMs, false, 12);
    petbot::firmware::agentic::Touch2FAManager::instance().update(nowMs);

    if (page) {
        page->update(nowMs);
    }
}

void UIManager::render(Canvas128x160& canvas) {
    // 0a. Preemption: Hardware Touch 2FA Modal Screen
    if (petbot::firmware::agentic::Touch2FAManager::instance().isModalActive()) {
        petbot::firmware::agentic::Touch2FAManager::instance().render(canvas);
        return;
    }

    // 0b. Preemption: SD Card Vault Transfer Overlay
    if (petbot::firmware::agentic::SdVaultEngine::instance().isTransferActive()) {
        petbot::firmware::agentic::SdVaultEngine::instance().renderTransferOverlay(canvas);
        return;
    }

    std::shared_ptr<IAppPage> activePage{nullptr};
    std::shared_ptr<IAppPage> fromPage{nullptr};
    std::shared_ptr<IAppPage> toPage{nullptr};
    bool showToast = false;
    char toastText[64]{0};
    float toastAlpha = 0.0f;
    TaskProgressHud taskHudCopy{};
    ListeningHud listenHudCopy{};
    size_t pageCount = 0;
    size_t activeIdxCopy = 0;
    SlideTransition transCopy{};

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(16)) == pdTRUE)
#endif
    {
        pageCount = m_pages.size();
        activeIdxCopy = m_activePageIndex;
        if (!m_pages.empty() && m_activePageIndex < m_pages.size()) {
            activePage = m_pages[m_activePageIndex];
        }

        transCopy = m_transition;
        if (transCopy.active) {
            if (transCopy.fromIdx < m_pages.size()) {
                fromPage = m_pages[transCopy.fromIdx];
            }
            if (transCopy.toIdx < m_pages.size()) {
                toPage = m_pages[transCopy.toIdx];
            }
        }

        if (m_toast.active) {
            showToast = true;
            strncpy(toastText, m_toast.message, sizeof(toastText) - 1);
            toastAlpha = m_toast.opacity;
        }
        taskHudCopy = m_taskHud;
        listenHudCopy = m_listenHud;
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }

    // 1. Render active page or 2-page cubicOut slide transition
    if (transCopy.active && fromPage && toPage) {
        const uint32_t now = millis();
        const uint32_t elapsed = now - transCopy.startMs;
        if (elapsed < transCopy.durationMs) {
            const float t = static_cast<float>(elapsed) / static_cast<float>(transCopy.durationMs);
            const float easedT = easeCubicOut(t);
            const int16_t D = std::clamp<int16_t>(
                static_cast<int16_t>(easedT * static_cast<float>(Canvas128x160::width())),
                0,
                Canvas128x160::width()
            );

            if (m_transitionScratchBuffer != nullptr && canvas.getTargetBuffer() != nullptr) {
                // Render outgoing page into PSRAM scratch buffer
                fromPage->render(m_transitionCanvas);
                // Render incoming page into active canvas
                toPage->render(canvas);

                // Horizontally compose both pages row-by-row
                uint16_t rowBuf[Canvas128x160::width()];
                const uint16_t* fromPixels = m_transitionScratchBuffer;
                uint16_t* toPixels = canvas.getTargetBuffer();

                constexpr int16_t W = Canvas128x160::width();
                constexpr int16_t H = Canvas128x160::height();

                for (int16_t y = 0; y < H; ++y) {
                    const uint16_t* fromRow = fromPixels + (y * W);
                    const uint16_t* toRow = toPixels + (y * W);
                    uint16_t* dstRow = toPixels + (y * W);

                    if (transCopy.direction >= 0) { // Slide Left (Next)
                        const int16_t seam = W - D;
                        for (int16_t x = 0; x < seam; ++x) {
                            rowBuf[x] = fromRow[x + D];
                        }
                        for (int16_t x = seam; x < W; ++x) {
                            rowBuf[x] = toRow[x - seam];
                        }
                    } else { // Slide Right (Prev)
                        const int16_t seam = D;
                        for (int16_t x = 0; x < seam; ++x) {
                            rowBuf[x] = toRow[x + (W - D)];
                        }
                        for (int16_t x = seam; x < W; ++x) {
                            rowBuf[x] = fromRow[x - D];
                        }
                    }
                    std::memcpy(dstRow, rowBuf, W * sizeof(uint16_t));
                }

                // Crisp monochrome 1px vertical seam line
                const int16_t seamX = (transCopy.direction >= 0) ? (W - D) : D;
                if (seamX >= 0 && seamX < W) {
                    canvas.drawFastVLine(seamX, 0, H, petbot::hal::colors::White);
                }
            } else {
                // Fallback wipe if PSRAM scratch buffer was not fitted
                activePage->render(canvas);
                const int16_t wipeX = static_cast<int16_t>(easedT * static_cast<float>(Canvas128x160::width()));
                canvas.drawFastVLine(wipeX, 0, Canvas128x160::height(), petbot::hal::colors::White);
            }
        } else {
#ifdef ESP32
            if (m_mutex != nullptr) {
                if (xSemaphoreTake(m_mutex, pdMS_TO_TICKS(5)) == pdTRUE) {
                    if (m_transition.active && m_transition.startMs == transCopy.startMs) {
                        m_transition.active = false;
                    }
                    xSemaphoreGive(m_mutex);
                }
            } else {
                m_transition.active = false;
            }
#else
            m_transition.active = false;
#endif
            if (activePage) {
                activePage->render(canvas);
            }
        }
    } else {
        if (activePage) {
            activePage->render(canvas);
        } else {
            canvas.clear(petbot::hal::colors::White);
            ExpressionEngine::instance().render(canvas);
        }
    }

    // 2. Render subtle top page-indicator pill bar on utility pages (keep Pet Home pure & uncluttered)
    if (pageCount > 1 && (activeIdxCopy > 0 || transCopy.active)) {
        drawPageIndicators(canvas, pageCount, activeIdxCopy);
    }

    // 3. Render Top HUD Toast Overlay if active
    if (showToast && toastAlpha > 0.01f) {
        drawToastOverlay(canvas, toastText, toastAlpha);
    }

    // 3b. Render synced live Listening HUD or Task Progress HUD card at bottom
    const uint32_t hudNowMs = millis();
    if (listenHudCopy.active) {
        drawListeningHud(canvas, listenHudCopy, hudNowMs);
    } else if (taskHudCopy.active) {
        drawTaskProgressHud(canvas, taskHudCopy, hudNowMs);
    }

    // 4. Render Voice AI Pro Upsell Prompt Modal if active
    if (petbot::firmware::agentic::VoiceStreamer::instance().isUpsellPromptActive()) {
        petbot::firmware::agentic::VoiceStreamer::instance().renderUpsellPrompt(canvas);
    }

    // 5. Render Telemetry & FPS Diagnostic Overlay if enabled
    if (m_telemetryEnabled) {
        renderTelemetryOverlay(canvas);
    }
}

void UIManager::drawPageIndicators(Canvas128x160& canvas, size_t count, size_t activeIndex) {
    if (count <= 1) return;

    // Subtle monochrome top page-indicator pill bar at y = 2
    constexpr int16_t PILL_Y = 2;
    constexpr int16_t PILL_H = 2;
    constexpr int16_t PILL_W = 10;
    constexpr int16_t PILL_GAP = 4;

    const int16_t totalW = static_cast<int16_t>(count * PILL_W + (count - 1) * PILL_GAP);
    const int16_t startX = (Canvas128x160::width() - totalW) / 2;

    for (size_t i = 0; i < count; ++i) {
        const int16_t px = startX + static_cast<int16_t>(i * (PILL_W + PILL_GAP));
        if (i == activeIndex) {
            canvas.fillRect(px, PILL_Y, PILL_W, PILL_H, petbot::hal::colors::White);
        } else {
            canvas.fillRect(px, PILL_Y, PILL_W, PILL_H, petbot::hal::colors::DarkGray);
        }
    }
}

void UIManager::drawToastOverlay(Canvas128x160& canvas, const char* toastText, float toastAlpha) {
    if (!toastText || toastText[0] == '\0' || toastAlpha <= 0.0f) return;

    const uint8_t alpha = static_cast<uint8_t>(std::clamp(toastAlpha, 0.0f, 1.0f) * 255.0f);
    constexpr int16_t TOAST_H = 16;
    constexpr int16_t TOAST_Y = 6;
    constexpr int16_t TOAST_W = 128;
    constexpr int16_t TOAST_X = (Canvas128x160::width() - TOAST_W) / 2; // Centered on 160px landscape

    // Pure monochrome pill with sharp 1px white outline
    const uint16_t toastBg = petbot::hal::Canvas128x160::blendAlpha(
        Canvas128x160::colorRGB(20, 20, 20), petbot::hal::colors::Black, alpha
    );
    const uint16_t toastBorder = petbot::hal::Canvas128x160::blendAlpha(
        petbot::hal::colors::White, petbot::hal::colors::Black, alpha
    );
    const uint16_t toastTextCol = petbot::hal::Canvas128x160::blendAlpha(
        petbot::hal::colors::White, petbot::hal::colors::Black, alpha
    );

    canvas.fillRoundRect(TOAST_X, TOAST_Y, TOAST_W, TOAST_H, 3, toastBg);
    canvas.drawRoundRect(TOAST_X, TOAST_Y, TOAST_W, TOAST_H, 3, toastBorder);

    // Center text inside top HUD toast
    const size_t len = strlen(toastText);
    const int16_t textW = static_cast<int16_t>(len * 6);
    const int16_t textX = std::max<int16_t>(TOAST_X + 4, TOAST_X + (TOAST_W - textW) / 2);
    const int16_t textY = TOAST_Y + 4;

    canvas.drawText(textX, textY, toastText, toastTextCol, toastBg, 1, true);
}

void UIManager::setTaskProgressHud(
    bool active,
    uint8_t progressPct,
    uint8_t iteration,
    uint8_t maxIterations,
    const char* label,
    uint32_t holdMs
) {
    const uint32_t nowMs = millis();
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(16)) != pdTRUE) {
        return;
    }
#endif
    if (!active && progressPct >= 100) {
        // Show "100% Done" briefly before auto-clearing smoothly
        m_listenHud.active = false;
        m_taskHud.active = true;
        m_taskHud.targetPct = 100;
        m_taskHud.iteration = iteration;
        m_taskHud.maxIterations = maxIterations > 0 ? maxIterations : 24;
        std::snprintf(m_taskHud.label, sizeof(m_taskHud.label), "%s", (label && label[0] != '\0') ? label : "Done");
        m_taskHud.lastUpdateMs = nowMs;
        m_taskHud.expireAtMs = nowMs + (holdMs > 0 ? holdMs : 1200u);
    } else if (!active) {
        m_taskHud.active = false;
        m_taskHud.targetPct = 0;
        m_taskHud.smoothPct = 0.0f;
        m_taskHud.startMs = 0;
        m_taskHud.expireAtMs = 0;
    } else {
        m_listenHud.active = false;
        if (!m_taskHud.active || m_taskHud.startMs == 0) {
            m_taskHud.startMs = nowMs;
        }
        m_taskHud.active = true;
        m_taskHud.targetPct = std::min<uint8_t>(100, progressPct);
        m_taskHud.iteration = iteration;
        m_taskHud.maxIterations = maxIterations > 0 ? maxIterations : 24;
        std::snprintf(m_taskHud.label, sizeof(m_taskHud.label), "%s", (label && label[0] != '\0') ? label : "Working...");
        m_taskHud.lastUpdateMs = nowMs;
        m_taskHud.expireAtMs = nowMs + (holdMs > 0 ? holdMs : 60000u);
    }
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
}

void UIManager::setListeningHud(bool active, uint32_t durationMs, const char* label) {
    const uint32_t nowMs = millis();
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(16)) != pdTRUE) {
        return;
    }
#endif
    if (active) {
        m_taskHud.active = false;
        m_taskHud.targetPct = 0;
        m_taskHud.smoothPct = 0.0f;
        m_taskHud.startMs = 0;
        m_taskHud.expireAtMs = 0;
        m_listenHud.active = true;
        m_listenHud.startMs = nowMs;
        m_listenHud.durationMs = (durationMs >= 500u && durationMs <= 30000u) ? durationMs : 6000u;
        std::snprintf(m_listenHud.label, sizeof(m_listenHud.label), "%s",
                      (label && label[0] != '\0') ? label : "LISTENING...");
    } else {
        m_listenHud.active = false;
    }
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
}

void UIManager::drawListeningHud(Canvas128x160& canvas, const ListeningHud& hud, uint32_t nowMs) {
    constexpr int16_t CARD_X = 6;
    constexpr int16_t CARD_Y = 89;
    constexpr int16_t CARD_W = 148;
    constexpr int16_t CARD_H = 35;

    const uint16_t bgCol = petbot::hal::colors::Black;
    const uint16_t borderCol = petbot::hal::colors::White;
    const uint16_t trackCol = Canvas128x160::colorRGB(48, 48, 48);

    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, bgCol);
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 5, borderCol);

    // Pulsing recording dot
    const bool dotBright = ((nowMs / 220u) % 2u) == 0u;
    canvas.fillCircle(CARD_X + 10, CARD_Y + 11, dotBright ? 3 : 2,
                      dotBright ? petbot::hal::colors::White : petbot::hal::colors::LightGray);

    // Label
    char shortLbl[16]{0};
    std::strncpy(shortLbl, hud.label[0] ? hud.label : "LISTENING", sizeof(shortLbl) - 1);
    canvas.drawText(CARD_X + 18, CARD_Y + 7, shortLbl, petbot::hal::colors::White, bgCol, 1, true);

    // Animated 5-bar waveform equalizer (reacts to live mic energy when available, smooth wave for host mic)
    const uint16_t micRms = ExpressionEngine::instance().getLiveMicEnergy();
    const float ampBase = (micRms > 80u)
        ? std::min(1.0f, static_cast<float>(micRms) / 1800.0f)
        : 0.65f;
    for (int i = 0; i < 5; ++i) {
        const int16_t bx = CARD_X + CARD_W - 34 + i * 6;
        const float phase = static_cast<float>(nowMs) * 0.014f + static_cast<float>(i) * 1.15f;
        const float wave = 0.25f + 0.75f * std::fabs(sinf(phase));
        const int16_t bh = 3 + static_cast<int16_t>(wave * ampBase * 12.0f);
        canvas.fillRect(bx, CARD_Y + 12 - bh / 2, 3, bh, petbot::hal::colors::White);
    }

    // Countdown progress bar
    const uint32_t elapsed = (nowMs >= hud.startMs) ? (nowMs - hud.startMs) : 0u;
    const float remain = (hud.durationMs > 0 && elapsed < hud.durationMs)
        ? (1.0f - static_cast<float>(elapsed) / static_cast<float>(hud.durationMs))
        : 0.0f;
    constexpr int16_t BAR_X = CARD_X + 6;
    constexpr int16_t BAR_Y = CARD_Y + 25;
    constexpr int16_t BAR_W = CARD_W - 12;
    constexpr int16_t BAR_H = 5;
    canvas.fillRoundRect(BAR_X, BAR_Y, BAR_W, BAR_H, 2, trackCol);
    const int16_t fillW = static_cast<int16_t>(remain * static_cast<float>(BAR_W));
    if (fillW >= 3) {
        canvas.fillRoundRect(BAR_X, BAR_Y, fillW, BAR_H, 2, petbot::hal::colors::White);
    }
}

void UIManager::drawTaskProgressHud(Canvas128x160& canvas, const TaskProgressHud& hud, uint32_t nowMs) {
    constexpr int16_t CARD_X = 6;
    constexpr int16_t CARD_Y = 89;
    constexpr int16_t CARD_W = 148;
    constexpr int16_t CARD_H = 35;

    const uint16_t bgCol = Canvas128x160::colorRGB(12, 12, 12);
    const uint16_t borderCol = (hud.targetPct >= 100) ? petbot::hal::colors::White : Canvas128x160::colorRGB(120, 120, 120);
    const uint16_t trackCol = Canvas128x160::colorRGB(44, 44, 44);
    const uint16_t shimmerCol = Canvas128x160::colorRGB(210, 210, 210);

    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 4, bgCol);
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 4, borderCol);

    // Animated 4-phase loading spinner dot (stops on 100% done)
    const int16_t spinCx = CARD_X + 9;
    const int16_t spinCy = CARD_Y + 8;
    if (hud.targetPct < 100) {
        const uint8_t phase = static_cast<uint8_t>((nowMs / 130u) & 0x03u);
        static constexpr int8_t dx[4] = {0, 3, 0, -3};
        static constexpr int8_t dy[4] = {-3, 0, 3, 0};
        for (uint8_t i = 0; i < 4; ++i) {
            const uint16_t col = (i == phase) ? petbot::hal::colors::White : Canvas128x160::colorRGB(70, 70, 70);
            canvas.fillRect(spinCx + dx[i], spinCy + dy[i], 2, 2, col);
        }
    } else {
        canvas.drawLine(spinCx - 3, spinCy, spinCx - 1, spinCy + 2, petbot::hal::colors::White);
        canvas.drawLine(spinCx - 1, spinCy + 2, spinCx + 3, spinCy - 2, petbot::hal::colors::White);
    }

    char leftHdr[20]{0};
    const uint32_t elapsedSec = (hud.startMs > 0 && nowMs >= hud.startMs) ? ((nowMs - hud.startMs) / 1000u) : 0u;
    if (hud.iteration > 0) {
        std::snprintf(leftHdr, sizeof(leftHdr), "STEP %u/%u",
                      static_cast<unsigned>(hud.iteration),
                      static_cast<unsigned>(hud.maxIterations > 0 ? hud.maxIterations : 24));
    } else if (hud.targetPct < 100 && elapsedSec > 0) {
        std::snprintf(leftHdr, sizeof(leftHdr), "WORKING %us", static_cast<unsigned>(elapsedSec));
    } else {
        std::snprintf(leftHdr, sizeof(leftHdr), hud.targetPct >= 100 ? "DONE" : "WORKING");
    }
    char pctBuf[8]{0};
    const unsigned dispPct = static_cast<unsigned>(std::clamp<int>(static_cast<int>(hud.smoothPct + 0.5f), 0, 100));
    std::snprintf(pctBuf, sizeof(pctBuf), "%u%%", dispPct);

    canvas.drawText(CARD_X + 16, CARD_Y + 4, leftHdr, petbot::hal::colors::LightGray, bgCol, 1, true);
    const int16_t pctX = CARD_X + CARD_W - 6 - static_cast<int16_t>(std::strlen(pctBuf) * 6);
    canvas.drawText(pctX, CARD_Y + 4, pctBuf, petbot::hal::colors::White, bgCol, 1, true);

    char shortLbl[23]{0};
    std::strncpy(shortLbl, hud.label, sizeof(shortLbl) - 1);
    canvas.drawText(CARD_X + 6, CARD_Y + 14, shortLbl, petbot::hal::colors::White, bgCol, 1, true);

    constexpr int16_t BAR_X = CARD_X + 6;
    constexpr int16_t BAR_Y = CARD_Y + 25;
    constexpr int16_t BAR_W = CARD_W - 12;
    constexpr int16_t BAR_H = 5;
    canvas.fillRoundRect(BAR_X, BAR_Y, BAR_W, BAR_H, 2, trackCol);
    const int16_t fillW = static_cast<int16_t>((std::clamp(hud.smoothPct, 0.0f, 100.0f) / 100.0f) * BAR_W);
    if (fillW >= 3) {
        canvas.fillRoundRect(BAR_X, BAR_Y, fillW, BAR_H, 2, petbot::hal::colors::White);
    }
    // Live moving loading shimmer segment while task is still running
    if (hud.targetPct < 100) {
        constexpr int16_t SEG_W = 24;
        const int16_t travel = BAR_W - SEG_W;
        const int16_t pos = static_cast<int16_t>((nowMs / 16u) % static_cast<uint32_t>(travel * 2));
        const int16_t segX = BAR_X + ((pos <= travel) ? pos : (travel * 2 - pos));
        canvas.fillRoundRect(segX, BAR_Y + 1, SEG_W, BAR_H - 2, 1, shimmerCol);
    }
}

void UIManager::updateTelemetry(uint32_t frameTimeUs) noexcept {
    m_frameTimeUs = frameTimeUs;
    // Use actual presented SPI DMA flush FPS from DisplayHal rather than 1000 / render_work_ms
    m_fpsFiltered = petbot::hal::DisplayHal::instance().getMeasuredFps();
    m_renderedFramesCount++;
}

void UIManager::renderTelemetryOverlay(Canvas128x160& canvas) noexcept {
    if (!m_telemetryEnabled) return;

    constexpr int16_t HUD_X = 8;
    constexpr int16_t HUD_Y = 86;
    constexpr int16_t HUD_W = 144;
    constexpr int16_t HUD_H = 38;

    // Crisp monochrome diagnostic card
    canvas.fillRoundRect(HUD_X, HUD_Y, HUD_W, HUD_H, 3, petbot::hal::colors::Black);
    canvas.drawRoundRect(HUD_X, HUD_Y, HUD_W, HUD_H, 3, petbot::hal::colors::White);

    const size_t freeSramKb = petbot::hal::PsramMemoryManager::getFreeDmaHeap() / 1024;
    const size_t freePsramKb = petbot::hal::PsramMemoryManager::getFreePsram() / 1024;
    const float presentedFps = petbot::hal::DisplayHal::instance().getMeasuredFps();
    m_fpsFiltered = presentedFps;

    char line1[32];
    snprintf(line1, sizeof(line1), "FPS:%.1f (%luus)", presentedFps, static_cast<unsigned long>(m_frameTimeUs));
    char line2[32];
    snprintf(line2, sizeof(line2), "SRAM: %lu KB free", static_cast<unsigned long>(freeSramKb));
    char line3[32];
    snprintf(line3, sizeof(line3), "PSRAM: %lu KB free", static_cast<unsigned long>(freePsramKb));

    canvas.drawText(HUD_X + 4, HUD_Y + 4, line1, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
    canvas.drawText(HUD_X + 4, HUD_Y + 14, line2, petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
    canvas.drawText(HUD_X + 4, HUD_Y + 24, line3, petbot::hal::colors::Gray, petbot::hal::colors::Black, 1, true);
}

void UIManager::drawTopStatusBar(Canvas128x160& canvas, uint32_t nowMs) {
    if (nowMs == 0) nowMs = millis();

    // Crisp monochrome top bar
    canvas.fillRect(0, 0, Canvas128x160::width(), 12, Canvas128x160::colorRGB(16, 16, 16));
    canvas.drawFastHLine(0, 12, Canvas128x160::width(), Canvas128x160::colorRGB(44, 44, 44));

    const RobotMode mode = getRobotMode();
    const bool isAgentic = (mode == RobotMode::AgenticConnected);

    // 1. Left: Mode indicator (OFFLINE vs ONLINE)
    if (isAgentic) {
        canvas.fillCircle(5, 6, 2, petbot::hal::colors::White);
        canvas.drawText(9, 2, "LINK", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

        const bool wifiConnected = petbot::firmware::agentic::AgenticTransport::instance().isWifiConnected();
        const int8_t rssi = wifiConnected ? WiFi.RSSI() : -100;

        const uint16_t bar1Col = (wifiConnected && rssi >= -85) ? petbot::hal::colors::White : petbot::hal::colors::DarkGray;
        const uint16_t bar2Col = (wifiConnected && rssi >= -70) ? petbot::hal::colors::White : petbot::hal::colors::DarkGray;
        const uint16_t bar3Col = (wifiConnected && rssi >= -55) ? petbot::hal::colors::White : petbot::hal::colors::DarkGray;

        canvas.drawFastVLine(36, 7, 3, bar1Col);
        canvas.drawFastVLine(38, 5, 5, bar2Col);
        canvas.drawFastVLine(40, 3, 7, bar3Col);
    } else {
        canvas.drawCircle(5, 6, 2, petbot::hal::colors::Gray);
        canvas.drawText(9, 2, "LOCAL", petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
    }

    // 2. Voice Active Mic Indicator
    if (petbot::firmware::agentic::VoiceStreamer::instance().isVoiceStreaming()) {
        const bool pulse = ((nowMs / 300) % 2) == 0;
        const uint16_t micCol = pulse ? petbot::hal::colors::White : petbot::hal::colors::Gray;
        canvas.fillCircle(51, 6, 2, micCol);
        canvas.drawText(55, 2, "MIC", micCol, petbot::hal::colors::Black, 1, true);
    }

    // 3. Clock HH:MM
    const uint32_t totalSec = (nowMs / 1000);
    const uint32_t hh = (totalSec / 3600) % 24;
    const uint32_t mm = (totalSec / 60) % 60;
    char timeStr[8]{0};
    snprintf(timeStr, sizeof(timeStr), "%02u:%02u", static_cast<unsigned>(hh), static_cast<unsigned>(mm));
    canvas.drawText(98, 2, timeStr, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

    // 4. Right: Battery icon (12x6)
    const int16_t batX = Canvas128x160::width() - 18;
    canvas.drawRect(batX, 3, 12, 6, petbot::hal::colors::LightGray);
    canvas.fillRect(batX + 2, 4, 7, 4, petbot::hal::colors::White);
    canvas.drawFastVLine(batX + 12, 4, 4, petbot::hal::colors::LightGray);
}

} // namespace petbot::firmware::ui