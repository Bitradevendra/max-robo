package com.lobo.mobile

import org.msgpack.core.MessagePack
import org.msgpack.core.MessagePacker
import org.msgpack.core.MessageUnpacker
import org.msgpack.value.ValueType
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.CRC32
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Exact Kotlin port of brain/pb_protocol.py ('PB' binary WebSocket frame codec + HMAC-SHA256 2FA).
 */
object PbProtocol {
    const val FRAME_MAGIC: Int = 0x4250 // 'P','B' little-endian
    const val FRAME_VERSION: Int = 0x01
    const val FRAME_HEADER_SIZE: Int = 12
    const val FRAME_TRAILER_SIZE: Int = 4
    const val FRAME_OVERHEAD_SIZE: Int = FRAME_HEADER_SIZE + FRAME_TRAILER_SIZE
    const val MAX_WS_PAYLOAD_BYTES: Int = 65536

    const val AUDIO_SAMPLE_RATE_HZ: Int = 16000
    const val AUDIO_FRAME_BYTES: Int = 640 // 20ms @ 16kHz mono PCM16
    const val AUDIO_UPLINK_HEADER_SIZE: Int = 6
    const val AUDIO_DOWNLINK_HEADER_SIZE: Int = 8

    private val SIG_EXPANSION_BYTES = "PETBOT_2FA_SIG_EXPANSION_OK_2026".toByteArray(Charsets.UTF_8)

    object FrameType {
        const val HELLO_HANDSHAKE: Int = 0x01
        const val MODE_TRANSITION: Int = 0x02
        const val HEARTBEAT_PING: Int = 0x03
        const val HEARTBEAT_PONG: Int = 0x04

        const val AUDIO_UPLINK_FRAME: Int = 0x10
        const val AUDIO_DOWNLINK_FRAME: Int = 0x11

        const val HARNESS_RPC_REQ: Int = 0x40
        const val HARNESS_RPC_RES: Int = 0x41

        const val TOUCH_2FA_CHALLENGE: Int = 0x50
        const val TOUCH_2FA_RESPONSE: Int = 0x51
    }

    object EmotionId {
        const val IDLE: Int = 0x00
        const val HAPPY: Int = 0x01
        const val CURIOUS: Int = 0x02
        const val SLEEPY: Int = 0x03
        const val FOCUSED: Int = 0x04
        const val SPEAKING: Int = 0x05
        const val LISTENING: Int = 0x06
        const val ALERT: Int = 0x07
    }

    data class DecodedFrame(
        val frameType: Int,
        val flags: Int,
        val seqId: Int,
        val payload: ByteArray,
    )

    data class AudioUplink(
        val rmsEnergy: Int,
        val vadActive: Boolean,
        val codec: Int,
        val sampleCount: Int,
        val audioData: ByteArray,
    )

    fun crc32Ieee(data: ByteArray, offset: Int = 0, len: Int = data.size): Long {
        val crc = CRC32()
        crc.update(data, offset, len)
        return crc.value and 0xFFFFFFFFL
    }

    fun encodeFrame(
        frameType: Int,
        payload: ByteArray = ByteArray(0),
        seqId: Int = 0,
        flags: Int = 0,
        reserved: Int = 0,
    ): ByteArray {
        val total = FRAME_HEADER_SIZE + payload.size + FRAME_TRAILER_SIZE
        val buf = ByteBuffer.allocate(total).order(ByteOrder.LITTLE_ENDIAN)
        buf.putShort(FRAME_MAGIC.toShort())
        buf.put((FRAME_VERSION and 0xFF).toByte())
        buf.put((frameType and 0xFF).toByte())
        buf.put((flags and 0xFF).toByte())
        buf.put((reserved and 0xFF).toByte())
        buf.putShort((seqId and 0xFFFF).toShort())
        buf.putInt(payload.size)
        buf.put(payload)

        val arr = buf.array()
        val crc = crc32Ieee(arr, 0, FRAME_HEADER_SIZE + payload.size)
        buf.putInt(crc.toInt())
        return arr
    }

    fun decodeFrame(raw: ByteArray): DecodedFrame? {
        if (raw.size < FRAME_OVERHEAD_SIZE) return null
        val buf = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
        val magic = buf.short.toInt() and 0xFFFF
        val version = buf.get().toInt() and 0xFF
        val frameType = buf.get().toInt() and 0xFF
        val flags = buf.get().toInt() and 0xFF
        buf.get() // reserved
        val seqId = buf.short.toInt() and 0xFFFF
        val payloadLen = buf.int

        if (magic != FRAME_MAGIC || version != FRAME_VERSION) return null
        if (payloadLen < 0 || payloadLen > MAX_WS_PAYLOAD_BYTES) return null
        if (raw.size != FRAME_HEADER_SIZE + payloadLen + FRAME_TRAILER_SIZE) return null

        val expectedCrc = ByteBuffer.wrap(raw, FRAME_HEADER_SIZE + payloadLen, 4)
            .order(ByteOrder.LITTLE_ENDIAN).int.toLong() and 0xFFFFFFFFL
        val computedCrc = crc32Ieee(raw, 0, FRAME_HEADER_SIZE + payloadLen)
        if (expectedCrc != computedCrc) return null

        val payload = raw.copyOfRange(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + payloadLen)
        return DecodedFrame(frameType = frameType, flags = flags, seqId = seqId, payload = payload)
    }

    fun encodeControlFrame(frameType: Int, data: Map<String, Any?>, seqId: Int = 0, flags: Int = 0): ByteArray {
        return encodeFrame(frameType, encodeMsgPack(data), seqId = seqId, flags = flags)
    }

    fun encodeMsgPack(data: Any?): ByteArray {
        val out = ByteArrayOutputStream()
        MessagePack.newDefaultPacker(out).use { packer ->
            packAny(packer, data)
        }
        return out.toByteArray()
    }

    private fun packAny(packer: MessagePacker, value: Any?) {
        when (value) {
            null -> packer.packNil()
            is Boolean -> packer.packBoolean(value)
            is Int -> packer.packInt(value)
            is Long -> packer.packLong(value)
            is Float -> packer.packFloat(value)
            is Double -> packer.packDouble(value)
            is String -> packer.packString(value)
            is ByteArray -> {
                packer.packBinaryHeader(value.size)
                packer.writePayload(value)
            }
            is List<*> -> {
                packer.packArrayHeader(value.size)
                for (item in value) packAny(packer, item)
            }
            is Map<*, *> -> {
                packer.packMapHeader(value.size)
                for ((k, v) in value) {
                    packAny(packer, k?.toString() ?: "")
                    packAny(packer, v)
                }
            }
            else -> packer.packString(value.toString())
        }
    }

    fun decodeMsgPackMap(payload: ByteArray): Map<String, Any?> {
        if (payload.isEmpty()) return emptyMap()
        return try {
            MessagePack.newDefaultUnpacker(payload).use { unpacker ->
                val result = unpackAny(unpacker)
                @Suppress("UNCHECKED_CAST")
                (result as? Map<String, Any?>) ?: emptyMap()
            }
        } catch (_: Exception) {
            emptyMap()
        }
    }

    private fun unpackAny(unpacker: MessageUnpacker): Any? {
        if (!unpacker.hasNext()) return null
        val fmt = unpacker.nextFormat
        return when (fmt.valueType) {
            ValueType.NIL -> { unpacker.unpackNil(); null }
            ValueType.BOOLEAN -> unpacker.unpackBoolean()
            ValueType.INTEGER -> unpacker.unpackLong()
            ValueType.FLOAT -> unpacker.unpackDouble()
            ValueType.STRING -> unpacker.unpackString()
            ValueType.BINARY -> {
                val len = unpacker.unpackBinaryHeader()
                val bytes = ByteArray(len)
                unpacker.readPayload(bytes)
                bytes
            }
            ValueType.ARRAY -> {
                val len = unpacker.unpackArrayHeader()
                val list = ArrayList<Any?>(len)
                repeat(len) { list.add(unpackAny(unpacker)) }
                list
            }
            ValueType.MAP -> {
                val len = unpacker.unpackMapHeader()
                val map = LinkedHashMap<String, Any?>(len)
                repeat(len) {
                    val key = unpackAny(unpacker)?.toString() ?: ""
                    map[key] = unpackAny(unpacker)
                }
                map
            }
            else -> {
                unpacker.skipValue()
                null
            }
        }
    }

    fun decodeAudioUplinkPayload(payload: ByteArray): AudioUplink? {
        if (payload.size < AUDIO_UPLINK_HEADER_SIZE) return null
        val buf = ByteBuffer.wrap(payload).order(ByteOrder.LITTLE_ENDIAN)
        val rms = buf.short.toInt() and 0xFFFF
        val vad = (buf.get().toInt() and 0xFF) != 0
        val codec = buf.get().toInt() and 0xFF
        val sampleCount = buf.short.toInt() and 0xFFFF
        val audio = payload.copyOfRange(AUDIO_UPLINK_HEADER_SIZE, payload.size)
        return AudioUplink(rms, vad, codec, sampleCount, audio)
    }

    fun encodeAudioDownlinkPayload(
        audioData: ByteArray,
        emotionId: Int = EmotionId.SPEAKING,
        mouthOpen: Int = 0,
        eyeGazeX: Int = 0,
        eyeGazeY: Int = 0,
        audioCodec: Int = 0,
        flags: Int = 0,
    ): ByteArray {
        val out = ByteBuffer.allocate(AUDIO_DOWNLINK_HEADER_SIZE + audioData.size)
            .order(ByteOrder.LITTLE_ENDIAN)
        out.put((emotionId and 0xFF).toByte())
        out.put((mouthOpen.coerceIn(0, 255) and 0xFF).toByte())
        out.put(eyeGazeX.coerceIn(-128, 127).toByte())
        out.put(eyeGazeY.coerceIn(-128, 127).toByte())
        out.put((audioCodec and 0xFF).toByte())
        out.put((flags and 0xFF).toByte())
        out.putShort((audioData.size and 0xFFFF).toShort())
        out.put(audioData)
        return out.array()
    }

    fun parseSecretKey(secretHexOrUtf8: String): ByteArray {
        val clean = secretHexOrUtf8.trim()
        if (clean.length == 64 && clean.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
            return ByteArray(32) { idx ->
                clean.substring(idx * 2, idx * 2 + 2).toInt(16).toByte()
            }
        }
        val raw = clean.toByteArray(Charsets.UTF_8)
        return if (raw.size >= 32) raw.copyOf(32) else raw
    }

    fun verifyTouch2FaHmac(
        secretKey: ByteArray,
        challengeId: String,
        nonce: String,
        decision: String,
        touchTimestampMs: Long,
        signatureHex: String,
    ): Boolean {
        if (signatureHex.length != 128) return false
        val incoming = try {
            ByteArray(64) { i -> signatureHex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
        } catch (_: Exception) {
            return false
        }
        if (secretKey.isEmpty()) return false

        val mac = Mac.getInstance("HmacSHA256")
        val keySpec = SecretKeySpec(secretKey, "HmacSHA256")
        for (sep in listOf("|", ":", "")) {
            val msg = "$challengeId$sep$nonce$sep$decision$sep$touchTimestampMs".toByteArray(Charsets.UTF_8)
            mac.init(keySpec)
            val part1 = mac.doFinal(msg)

            val expBuf = ByteArray(part1.size + SIG_EXPANSION_BYTES.size)
            System.arraycopy(part1, 0, expBuf, 0, part1.size)
            System.arraycopy(SIG_EXPANSION_BYTES, 0, expBuf, part1.size, SIG_EXPANSION_BYTES.size)
            mac.init(keySpec)
            val part2 = mac.doFinal(expBuf)

            val expected = ByteArray(64)
            System.arraycopy(part1, 0, expected, 0, 32)
            System.arraycopy(part2, 0, expected, 32, 32)
            if (java.security.MessageDigest.isEqual(expected, incoming)) return true
        }
        return false
    }
}
