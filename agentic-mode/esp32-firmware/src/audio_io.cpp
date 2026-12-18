#include "audio_io.h"
#include "pins.h"

#include <Arduino.h>
#include <driver/i2s.h>
#include <esp_heap_caps.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

#include <algorithm>
#include <cmath>
#include <cstring>

namespace lobo::audio {

namespace {
portMUX_TYPE g_ringMux = portMUX_INITIALIZER_UNLOCKED;
constexpr size_t SAMPLE_RATE = lobo::proto::AUDIO_SAMPLE_RATE_HZ;
constexpr size_t FRAME_SAMPLES = lobo::proto::AUDIO_SAMPLES_PER_FRAME;
constexpr size_t FRAME_BYTES = lobo::proto::AUDIO_FRAME_BYTES;
constexpr uint32_t MAX_PTT_MS = 8500;
constexpr uint32_t SILENCE_TAIL_MS = 1200;
constexpr uint32_t INITIAL_WAIT_MS = 3500;
} // namespace

bool AudioIO::begin(SendUplinkFrameFn sendFn) {
    if (m_initialized) {
        return true;
    }
    m_sendFrame = std::move(sendFn);

#ifdef BOARD_HAS_PSRAM
    m_ring = static_cast<int16_t*>(
        heap_caps_malloc(RING_CAP_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
    );
#endif
    if (m_ring == nullptr) {
        m_ring = static_cast<int16_t*>(std::malloc(RING_CAP_SAMPLES * sizeof(int16_t)));
    }
    if (m_ring == nullptr) {
        Serial.println("[Audio] ERROR: Failed to allocate downlink ring buffer");
        return false;
    }
    std::memset(m_ring, 0, RING_CAP_SAMPLES * sizeof(int16_t));

    if (!initSpeakerI2S() || !initMicI2S()) {
        return false;
    }

    xTaskCreatePinnedToCore(
        speakerTaskEntry,
        "lobo_spk_i2s",
        4096,
        this,
        3,
        nullptr,
        0
    );

    m_initialized = true;
    Serial.println("[Audio] I2S0 (INMP441 Mic) + I2S1 (MAX98357A Speaker) ready @ 16kHz");
    return true;
}

bool AudioIO::initMicI2S() {
    i2s_config_t cfg{};
    cfg.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_RX);
    cfg.sample_rate = SAMPLE_RATE;
    cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT;
    cfg.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
    cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
    cfg.dma_buf_count = 6;
    cfg.dma_buf_len = FRAME_SAMPLES;
    cfg.use_apll = false;
    cfg.tx_desc_auto_clear = false;
    cfg.fixed_mclk = 0;

    i2s_pin_config_t pins{};
    pins.mck_io_num = I2S_PIN_NO_CHANGE;
    pins.bck_io_num = PIN_MIC_SCK;
    pins.ws_io_num = PIN_MIC_WS;
    pins.data_out_num = I2S_PIN_NO_CHANGE;
    pins.data_in_num = PIN_MIC_SD;

    if (i2s_driver_install(I2S_NUM_0, &cfg, 0, nullptr) != ESP_OK) {
        Serial.println("[Audio] ERROR: i2s_driver_install(I2S_NUM_0 Mic) failed");
        return false;
    }
    if (i2s_set_pin(I2S_NUM_0, &pins) != ESP_OK) {
        Serial.println("[Audio] ERROR: i2s_set_pin(I2S_NUM_0 Mic) failed");
        return false;
    }
    return true;
}

bool AudioIO::initSpeakerI2S() {
    i2s_config_t cfg{};
    cfg.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_TX);
    cfg.sample_rate = SAMPLE_RATE;
    cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
    cfg.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
    cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
    cfg.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
    cfg.dma_buf_count = 6;
    cfg.dma_buf_len = FRAME_SAMPLES;
    cfg.use_apll = false;
    cfg.tx_desc_auto_clear = true;
    cfg.fixed_mclk = 0;

    i2s_pin_config_t pins{};
    pins.mck_io_num = I2S_PIN_NO_CHANGE;
    pins.bck_io_num = PIN_SPK_BCLK;
    pins.ws_io_num = PIN_SPK_LRC;
    pins.data_out_num = PIN_SPK_DIN;
    pins.data_in_num = I2S_PIN_NO_CHANGE;

    if (i2s_driver_install(I2S_NUM_1, &cfg, 0, nullptr) != ESP_OK) {
        Serial.println("[Audio] ERROR: i2s_driver_install(I2S_NUM_1 Speaker) failed");
        return false;
    }
    if (i2s_set_pin(I2S_NUM_1, &pins) != ESP_OK) {
        Serial.println("[Audio] ERROR: i2s_set_pin(I2S_NUM_1 Speaker) failed");
        return false;
    }
    i2s_zero_dma_buffer(I2S_NUM_1);

    pinMode(PIN_SPK_SD_MODE, OUTPUT);
    digitalWrite(PIN_SPK_SD_MODE, HIGH);
    return true;
}

size_t AudioIO::pushMonoPcmToRing(const int16_t* samples, size_t count) {
    if (m_ring == nullptr || samples == nullptr || count == 0) {
        return 0;
    }
    portENTER_CRITICAL(&g_ringMux);
    const size_t avail = RING_CAP_SAMPLES - m_ringCount;
    const size_t toWrite = (count < avail) ? count : avail;
    if (toWrite > 0) {
        const size_t first = std::min(toWrite, RING_CAP_SAMPLES - m_ringHead);
        std::memcpy(m_ring + m_ringHead, samples, first * sizeof(int16_t));
        const size_t second = toWrite - first;
        if (second > 0) {
            std::memcpy(m_ring, samples + first, second * sizeof(int16_t));
        }
        m_ringHead = (m_ringHead + toWrite) % RING_CAP_SAMPLES;
        m_ringCount = m_ringCount + toWrite;
    }
    portEXIT_CRITICAL(&g_ringMux);
    return toWrite;
}

size_t AudioIO::popMonoPcmFromRing(int16_t* dest, size_t count) {
    if (m_ring == nullptr || dest == nullptr || count == 0) {
        return 0;
    }
    portENTER_CRITICAL(&g_ringMux);
    const size_t toRead = (count < m_ringCount) ? count : m_ringCount;
    if (toRead > 0) {
        const size_t first = std::min(toRead, RING_CAP_SAMPLES - m_ringTail);
        std::memcpy(dest, m_ring + m_ringTail, first * sizeof(int16_t));
        const size_t second = toRead - first;
        if (second > 0) {
            std::memcpy(dest + first, m_ring, second * sizeof(int16_t));
        }
        m_ringTail = (m_ringTail + toRead) % RING_CAP_SAMPLES;
        m_ringCount = m_ringCount - toRead;
    }
    portEXIT_CRITICAL(&g_ringMux);
    return toRead;
}

void AudioIO::speakerTaskEntry(void* arg) {
    static_cast<AudioIO*>(arg)->speakerTaskLoop();
}

void AudioIO::speakerTaskLoop() {
    int16_t mono[FRAME_SAMPLES]{};
    int16_t stereo[FRAME_SAMPLES * 2]{};
    bool flushedSilence = true;

    for (;;) {
        const size_t got = popMonoPcmFromRing(mono, FRAME_SAMPLES);
        if (got > 0) {
            flushedSilence = false;
            for (size_t i = 0; i < got; ++i) {
                stereo[i * 2] = mono[i];
                stereo[i * 2 + 1] = mono[i];
            }
            for (size_t i = got; i < FRAME_SAMPLES; ++i) {
                stereo[i * 2] = 0;
                stereo[i * 2 + 1] = 0;
            }
            size_t written = 0;
            i2s_write(I2S_NUM_1, stereo, sizeof(stereo), &written, pdMS_TO_TICKS(50));
        } else {
            if (!flushedSilence) {
                i2s_zero_dma_buffer(I2S_NUM_1);
                flushedSilence = true;
                m_mouthOpen = 0;
            }
            vTaskDelay(pdMS_TO_TICKS(10));
        }
    }
}

void AudioIO::handleDownlinkFrame(const uint8_t* payload, size_t len) {
    if (payload == nullptr || len < sizeof(lobo::proto::AudioDownlinkHeader)) {
        return;
    }
    lobo::proto::AudioDownlinkHeader hdr{};
    std::memcpy(&hdr, payload, sizeof(hdr));
    if (len < sizeof(hdr) + hdr.audioByteLen) {
        return;
    }

    m_mouthOpen = hdr.visemeMouthOpen;
    m_lastDownlinkMs = millis();

    const size_t sampleCount = hdr.audioByteLen / sizeof(int16_t);
    if (sampleCount > 0) {
        const int16_t* pcm = reinterpret_cast<const int16_t*>(payload + sizeof(hdr));
        pushMonoPcmToRing(pcm, sampleCount);
    }
}

bool AudioIO::isPlayingDownlink() const noexcept {
    return (m_ringCount > 0) || ((millis() - m_lastDownlinkMs) < 300);
}

void AudioIO::playTone(ToneKind kind) {
    if (!m_initialized) return;

    float f1 = 880.0f;
    float f2 = 1320.0f;
    size_t durationSamples = 1600; // 100ms
    float amp = 5500.0f;

    switch (kind) {
        case ToneKind::PTT_START:     f1 = 780.0f; f2 = 1180.0f; durationSamples = 1440; break;
        case ToneKind::PTT_END:       f1 = 980.0f; f2 = 640.0f;  durationSamples = 1440; break;
        case ToneKind::ALERT_2FA:     f1 = 880.0f; f2 = 660.0f;  durationSamples = 2880; amp = 8000.0f; break;
        case ToneKind::APPROVE_CHIME: f1 = 1046.0f; f2 = 1568.0f; durationSamples = 2400; break;
        case ToneKind::DENY_TONE:     f1 = 420.0f; f2 = 310.0f;  durationSamples = 2400; break;
        case ToneKind::HAPPY_CHIRP:   f1 = 900.0f; f2 = 1760.0f; durationSamples = 1920; break;
    }

    int16_t buf[320]{};
    size_t generated = 0;
    while (generated < durationSamples) {
        const size_t chunk = std::min<size_t>(320, durationSamples - generated);
        for (size_t i = 0; i < chunk; ++i) {
            const float tNorm = static_cast<float>(generated + i) / static_cast<float>(durationSamples);
            const float freq = f1 + (f2 - f1) * tNorm;
            const float env = std::sin(3.14159265f * tNorm);
            const float val = std::sin(2.0f * 3.14159265f * freq * static_cast<float>(generated + i) / SAMPLE_RATE);
            buf[i] = static_cast<int16_t>(val * amp * env);
        }
        pushMonoPcmToRing(buf, chunk);
        generated += chunk;
    }
}

bool AudioIO::readMicFrame(int16_t* outSamples, uint16_t& outRms, bool& outVad) {
    int32_t raw32[FRAME_SAMPLES]{};
    size_t bytesRead = 0;
    const esp_err_t err = i2s_read(
        I2S_NUM_0,
        raw32,
        sizeof(raw32),
        &bytesRead,
        pdMS_TO_TICKS(35)
    );
    if (err != ESP_OK || bytesRead < sizeof(raw32)) {
        return false;
    }

    int64_t dcSum = 0;
    for (size_t i = 0; i < FRAME_SAMPLES; ++i) {
        raw32[i] = raw32[i] >> 15;
        dcSum += raw32[i];
    }
    const int32_t dcMean = static_cast<int32_t>(dcSum / static_cast<int64_t>(FRAME_SAMPLES));

    uint64_t sqSum = 0;
    for (size_t i = 0; i < FRAME_SAMPLES; ++i) {
        const int32_t ac = std::max<int32_t>(-32767, std::min<int32_t>(32767, raw32[i] - dcMean));
        outSamples[i] = static_cast<int16_t>(ac);
        sqSum += static_cast<uint64_t>(ac * ac);
    }
    outRms = static_cast<uint16_t>(std::sqrt(sqSum / FRAME_SAMPLES));

    if (m_warmupFrames < 25) {
        m_noiseFloorRms = (m_warmupFrames == 0)
            ? static_cast<float>(outRms)
            : (m_noiseFloorRms * 0.85f + static_cast<float>(outRms) * 0.15f);
        m_warmupFrames++;
        outVad = false;
        return true;
    }

    if (static_cast<float>(outRms) < (m_noiseFloorRms * 2.0f + 220.0f)) {
        m_noiseFloorRms = m_noiseFloorRms * 0.98f + static_cast<float>(outRms) * 0.02f;
    }
    const float dynThresh = std::min(10000.0f, m_noiseFloorRms * 2.6f + 350.0f);
    outVad = (static_cast<float>(outRms) >= std::max(750.0f, dynThresh));
    return true;
}

bool AudioIO::startPttCapture() {
    if (!m_initialized || m_capturing) {
        return false;
    }
    playTone(ToneKind::PTT_START);
    m_capturing = true;
    m_speechSeen = false;
    m_pttStartMs = millis();
    m_lastSpeechMs = m_pttStartMs;
    m_lastFrameMs = 0;
    m_warmupFrames = 0;
    Serial.println("[Audio] PTT capture started -> streaming 16kHz PCM16 uplink");
    return true;
}

void AudioIO::stopPttCapture(bool sendEndMarker) {
    if (!m_capturing) {
        return;
    }
    m_capturing = false;
    if (sendEndMarker && m_sendFrame) {
        lobo::proto::AudioUplinkHeader endHdr{};
        endHdr.rmsEnergy = 0;
        endHdr.vadActive = 0;
        endHdr.codec = static_cast<uint8_t>(lobo::proto::AudioCodec::PCM16);
        endHdr.sampleCount = 0;
        m_sendFrame(
            lobo::proto::FrameType::AUDIO_UPLINK_FRAME,
            reinterpret_cast<const uint8_t*>(&endHdr),
            sizeof(endHdr)
        );
    }
    playTone(ToneKind::PTT_END);
    Serial.println("[Audio] PTT capture stopped (end-of-turn marker sent)");
}

void AudioIO::loop(uint32_t nowMs) {
    if (!m_capturing) {
        return;
    }
    if ((nowMs - m_pttStartMs) >= MAX_PTT_MS) {
        stopPttCapture(true);
        return;
    }
    if (!m_speechSeen && (nowMs - m_pttStartMs) >= INITIAL_WAIT_MS) {
        stopPttCapture(true);
        return;
    }
    if (m_speechSeen && (nowMs - m_lastSpeechMs) >= SILENCE_TAIL_MS) {
        stopPttCapture(true);
        return;
    }
    if ((nowMs - m_lastFrameMs) < 18) {
        return;
    }

    int16_t pcm[FRAME_SAMPLES]{};
    uint16_t rms = 0;
    bool vad = false;
    if (!readMicFrame(pcm, rms, vad)) {
        return;
    }
    m_lastFrameMs = nowMs;
    if (vad) {
        m_speechSeen = true;
        m_lastSpeechMs = nowMs;
    }

    uint8_t payload[sizeof(lobo::proto::AudioUplinkHeader) + FRAME_BYTES]{};
    lobo::proto::AudioUplinkHeader hdr{};
    hdr.rmsEnergy = rms;
    hdr.vadActive = vad ? 1 : 0;
    hdr.codec = static_cast<uint8_t>(lobo::proto::AudioCodec::PCM16);
    hdr.sampleCount = FRAME_SAMPLES;

    std::memcpy(payload, &hdr, sizeof(hdr));
    std::memcpy(payload + sizeof(hdr), pcm, FRAME_BYTES);

    if (m_sendFrame) {
        m_sendFrame(lobo::proto::FrameType::AUDIO_UPLINK_FRAME, payload, sizeof(payload));
    }
}

} // namespace lobo::audio
