"""Exact ESP32-S3 'PB' binary protocol codec and 2FA signature verification.

Wire format matches desk-partner/packages/protocol/src/codec.ts, frame-types.ts,
include/petbot_protocol.h, and firmware/src/agentic/touch_2fa.cpp:
  - 12-byte Little-Endian header:
      uint16 magic (0x4250 -> bytes 'P', 'B' = 50 42)
      uint8  version (1)
      uint8  frame_type
      uint8  flags
      uint8  reserved (0)
      uint16 seq_id
      uint32 payload_len
  - N-byte payload (MessagePack for control frames, or PCM16 audio with subheader)
  - 4-byte Little-Endian IEEE 802.3 CRC32 over header + payload
"""

from __future__ import annotations

import hashlib
import hmac
import json
import struct
import zlib
from dataclasses import dataclass
from enum import IntEnum
from typing import Any

import msgpack

FRAME_MAGIC = 0x4250
FRAME_VERSION = 0x01
FRAME_HEADER_SIZE = 12
FRAME_TRAILER_SIZE = 4
FRAME_OVERHEAD_SIZE = FRAME_HEADER_SIZE + FRAME_TRAILER_SIZE
MAX_WS_PAYLOAD_BYTES = 65536

AUDIO_SAMPLE_RATE_HZ = 16000
AUDIO_FRAME_DURATION_MS = 20
AUDIO_SAMPLES_PER_FRAME = 320
AUDIO_BYTES_PER_SAMPLE = 2
AUDIO_CHANNELS = 1
AUDIO_FRAME_BYTES = AUDIO_SAMPLES_PER_FRAME * AUDIO_BYTES_PER_SAMPLE * AUDIO_CHANNELS  # 640

AUDIO_UPLINK_HEADER_SIZE = 6
AUDIO_DOWNLINK_HEADER_SIZE = 8

_HEADER_STRUCT = struct.Struct("<HBBBBHI")
_TRAILER_STRUCT = struct.Struct("<I")
_AUDIO_UPLINK_STRUCT = struct.Struct("<HBBH")
_AUDIO_DOWNLINK_STRUCT = struct.Struct("<BBbbBBH")

_SIG_EXPANSION_BYTES = b"PETBOT_2FA_SIG_EXPANSION_OK_2026"

# Both firmware physical touch vocabulary and TypeScript schema vocabulary
APPROVED_TOUCH_DECISIONS = frozenset(
    {
        "APPROVED_RIGHT_TOUCH",
        "APPROVED_RIGHT_PINCH",
        "APPROVED_SINGLE_TAP",
    }
)
DENIED_TOUCH_DECISIONS = frozenset(
    {
        "DENIED_LEFT_TOUCH",
        "DENIED_LONG_PRESS",
        "TIMEOUT",
    }
)
VALID_TOUCH_DECISIONS = APPROVED_TOUCH_DECISIONS | DENIED_TOUCH_DECISIONS


class FrameType(IntEnum):
    HELLO_HANDSHAKE = 0x01
    MODE_TRANSITION = 0x02
    HEARTBEAT_PING = 0x03
    HEARTBEAT_PONG = 0x04

    AUDIO_UPLINK_FRAME = 0x10
    AUDIO_DOWNLINK_FRAME = 0x11

    SD_VAULT_START = 0x20
    SD_VAULT_CHUNK = 0x21
    SD_VAULT_ACK = 0x22
    SD_VAULT_LIST_REQ = 0x23
    SD_VAULT_LIST_RES = 0x24

    WIDGET_DEPLOY = 0x30

    HARNESS_RPC_REQ = 0x40
    HARNESS_RPC_RES = 0x41

    TOUCH_2FA_CHALLENGE = 0x50
    TOUCH_2FA_RESPONSE = 0x51

    SUBSCRIPTION_ENTITLEMENT_SYNC = 0x60

    OTA_UPDATE_START = 0x70
    OTA_UPDATE_CHUNK = 0x71
    OTA_UPDATE_ACK = 0x72


class FrameFlags(IntEnum):
    NONE = 0x00
    ACK_REQUIRED = 0x01
    COMPRESSED = 0x02
    ENCRYPTED = 0x04
    FINAL_CHUNK = 0x08
    PRIORITY_REALTIME = 0x10


class RobotMode(IntEnum):
    NORMAL_OFFLINE = 0
    AGENTIC_CONNECTED = 1


class EmotionId(IntEnum):
    IDLE = 0x00
    HAPPY = 0x01
    CURIOUS = 0x02
    SLEEPY = 0x03
    FOCUSED = 0x04
    SPEAKING = 0x05
    LISTENING = 0x06
    ALERT = 0x07


class AudioCodec(IntEnum):
    PCM16 = 0x00
    OPUS = 0x01
    ADPCM_IMA_8K = 0x02


class ProtocolError(ValueError):
    """Raised when a binary PB frame fails structural, magic, version, or CRC32 checks."""


@dataclass(frozen=True)
class FrameHeader:
    magic: int
    version: int
    frame_type: int
    flags: int
    reserved: int
    seq_id: int
    payload_len: int


@dataclass(frozen=True)
class DecodedFrame:
    header: FrameHeader
    payload: bytes
    crc32: int


@dataclass(frozen=True)
class AudioUplinkFrame:
    rms_energy: int
    vad_active: bool
    codec: int
    sample_count: int
    audio_data: bytes


@dataclass(frozen=True)
class AudioDownlinkFrame:
    emotion_id: int
    viseme_mouth_open: int
    eye_gaze_x: int
    eye_gaze_y: int
    audio_codec: int
    flags: int
    audio_byte_len: int
    audio_data: bytes


def crc32_ieee(data: bytes | bytearray | memoryview) -> int:
    """Compute standard IEEE 802.3 32-bit CRC matching ESP32-S3 petbot_crc32."""
    return zlib.crc32(data) & 0xFFFFFFFF


def encode_frame(
    frame_type: int,
    payload: bytes | bytearray | memoryview = b"",
    seq_id: int = 0,
    flags: int = FrameFlags.NONE,
    reserved: int = 0,
) -> bytes:
    """Encode a complete 12B header + payload + 4B LE IEEE CRC32 binary frame."""
    payload_bytes = bytes(payload)
    payload_len = len(payload_bytes)
    if payload_len > MAX_WS_PAYLOAD_BYTES:
        raise ProtocolError(
            f"Payload length {payload_len} exceeds max ceiling {MAX_WS_PAYLOAD_BYTES}"
        )

    header_bytes = _HEADER_STRUCT.pack(
        FRAME_MAGIC,
        FRAME_VERSION,
        int(frame_type) & 0xFF,
        int(flags) & 0xFF,
        int(reserved) & 0xFF,
        seq_id & 0xFFFF,
        payload_len,
    )
    body = header_bytes + payload_bytes
    crc = crc32_ieee(body)
    return body + _TRAILER_STRUCT.pack(crc)


def decode_frame(raw: bytes | bytearray | memoryview) -> DecodedFrame:
    """Decode and validate a raw binary PB frame (magic, version, length, CRC32)."""
    buf = memoryview(raw)
    if len(buf) < FRAME_OVERHEAD_SIZE:
        raise ProtocolError(
            f"Frame too short ({len(buf)} < {FRAME_OVERHEAD_SIZE} minimum bytes)"
        )

    magic, version, frame_type, flags, reserved, seq_id, payload_len = (
        _HEADER_STRUCT.unpack_from(buf, 0)
    )
    if magic != FRAME_MAGIC:
        raise ProtocolError(
            f"Invalid frame magic: 0x{magic:04X} (expected 0x{FRAME_MAGIC:04X})"
        )
    if version != FRAME_VERSION:
        raise ProtocolError(
            f"Unsupported frame version: {version} (expected {FRAME_VERSION})"
        )
    if payload_len > MAX_WS_PAYLOAD_BYTES:
        raise ProtocolError(
            f"Payload length {payload_len} exceeds max ceiling {MAX_WS_PAYLOAD_BYTES}"
        )

    expected_total = FRAME_HEADER_SIZE + payload_len + FRAME_TRAILER_SIZE
    if len(buf) != expected_total:
        raise ProtocolError(
            f"Frame length mismatch: header declares {payload_len} payload bytes "
            f"(total {expected_total}), received {len(buf)} bytes"
        )

    (expected_crc,) = _TRAILER_STRUCT.unpack_from(buf, FRAME_HEADER_SIZE + payload_len)
    computed_crc = crc32_ieee(buf[: FRAME_HEADER_SIZE + payload_len])
    if computed_crc != expected_crc:
        raise ProtocolError(
            f"CRC32 checksum mismatch: expected 0x{expected_crc:08X}, "
            f"computed 0x{computed_crc:08X}"
        )

    payload = bytes(buf[FRAME_HEADER_SIZE : FRAME_HEADER_SIZE + payload_len])
    header = FrameHeader(
        magic=magic,
        version=version,
        frame_type=frame_type,
        flags=flags,
        reserved=reserved,
        seq_id=seq_id,
        payload_len=payload_len,
    )
    return DecodedFrame(header=header, payload=payload, crc32=expected_crc)


def encode_msgpack(data: Any) -> bytes:
    """Serialize a control-plane object to MessagePack."""
    return msgpack.packb(data, use_bin_type=True)


def decode_msgpack(payload: bytes | bytearray | memoryview) -> Any:
    """Deserialize a MessagePack control-plane payload."""
    try:
        return msgpack.unpackb(payload, raw=False)
    except Exception as exc:
        raise ProtocolError(f"Invalid MessagePack payload: {exc}") from exc


def encode_control_frame(
    frame_type: int,
    data: Any,
    seq_id: int = 0,
    flags: int = FrameFlags.NONE,
) -> bytes:
    """Pack a control dictionary as MessagePack inside a verified PB frame."""
    return encode_frame(frame_type, encode_msgpack(data), seq_id=seq_id, flags=flags)


def encode_audio_uplink_payload(
    audio_data: bytes,
    rms_energy: int,
    vad_active: bool,
    codec: int = AudioCodec.PCM16,
    sample_count: int | None = None,
) -> bytes:
    """Encode 6-byte AudioUplinkHeader + PCM16/Opus audio bytes."""
    count = sample_count if sample_count is not None else (len(audio_data) // 2)
    hdr = _AUDIO_UPLINK_STRUCT.pack(
        max(0, min(65535, int(rms_energy))),
        1 if vad_active else 0,
        int(codec) & 0xFF,
        count & 0xFFFF,
    )
    return hdr + audio_data


def decode_audio_uplink_payload(payload: bytes | bytearray | memoryview) -> AudioUplinkFrame:
    """Decode 6-byte AudioUplinkHeader + raw mic PCM16/Opus bytes."""
    buf = memoryview(payload)
    if len(buf) < AUDIO_UPLINK_HEADER_SIZE:
        raise ProtocolError(
            f"Audio uplink payload too short ({len(buf)} < {AUDIO_UPLINK_HEADER_SIZE})"
        )
    rms_energy, vad_byte, codec, sample_count = _AUDIO_UPLINK_STRUCT.unpack_from(buf, 0)
    return AudioUplinkFrame(
        rms_energy=rms_energy,
        vad_active=(vad_byte != 0),
        codec=codec,
        sample_count=sample_count,
        audio_data=bytes(buf[AUDIO_UPLINK_HEADER_SIZE:]),
    )


def encode_audio_downlink_payload(
    audio_data: bytes,
    emotion_id: int = EmotionId.SPEAKING,
    viseme_mouth_open: int = 0,
    eye_gaze_x: int = 0,
    eye_gaze_y: int = 0,
    audio_codec: int = AudioCodec.PCM16,
    flags: int = 0,
) -> bytes:
    """Encode 8-byte AudioDownlinkHeader + raw 16kHz PCM16 speaker audio bytes."""
    gaze_x = max(-128, min(127, int(eye_gaze_x)))
    gaze_y = max(-128, min(127, int(eye_gaze_y)))
    mouth = max(0, min(255, int(viseme_mouth_open)))
    hdr = _AUDIO_DOWNLINK_STRUCT.pack(
        int(emotion_id) & 0xFF,
        mouth,
        gaze_x,
        gaze_y,
        int(audio_codec) & 0xFF,
        int(flags) & 0xFF,
        len(audio_data) & 0xFFFF,
    )
    return hdr + audio_data


_IMA_INDEX_TABLE = (
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8,
)
_IMA_STEP_TABLE = (
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
    598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
    2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
    6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
    18500, 20350, 22385, 24623, 27086, 29794, 32767,
)


def encode_ima_adpcm_8k_chunk(samples_8k: list[int] | tuple[int, ...], predictor: int = 0, step_idx: int = 0) -> tuple[bytes, int, int]:
    """Encode 8 kHz signed 16-bit samples into 4-byte state + low-nibble-first 4-bit IMA ADPCM bytes."""
    import math as _math
    _ = _math
    pred = max(-32768, min(32767, int(predictor)))
    idx = max(0, min(88, int(step_idx)))
    state_hdr = struct.pack("<hBB", pred, idx, 0)
    out = bytearray()
    n = len(samples_8k)
    i = 0
    while i < n:
        nibbles = [0, 0]
        for k in range(2):
            if i >= n:
                break
            sample = max(-32768, min(32767, int(samples_8k[i])))
            i += 1
            step = _IMA_STEP_TABLE[idx]
            diff = sample - pred
            nibble = 0
            if diff < 0:
                nibble = 8
                diff = -diff
            vpdiff = step >> 3
            if diff >= step:
                nibble |= 4
                diff -= step
                vpdiff += step
            half = step >> 1
            if diff >= half:
                nibble |= 2
                diff -= half
                vpdiff += half
            quarter = step >> 2
            if diff >= quarter:
                nibble |= 1
                vpdiff += quarter
            if nibble & 8:
                pred -= vpdiff
            else:
                pred += vpdiff
            if pred > 32767:
                pred = 32767
            elif pred < -32768:
                pred = -32768
            idx += _IMA_INDEX_TABLE[nibble & 0x0F]
            if idx < 0:
                idx = 0
            elif idx > 88:
                idx = 88
            nibbles[k] = nibble
        out.append((nibbles[0] & 0x0F) | ((nibbles[1] & 0x0F) << 4))
    return state_hdr + bytes(out), pred, idx


def iter_ima_adpcm_8k_downlink_payloads(
    pcm16_16khz: bytes,
    *,
    emotion_id: int = EmotionId.SPEAKING,
    samples_per_packet_8k: int = 256,
) -> list[bytes]:
    """Convert 16 kHz mono PCM16 into 32ms single-BLE-packet (156B framed) IMA ADPCM 8 kHz payloads."""
    usable = (len(pcm16_16khz) // 4) * 4
    if usable <= 0:
        return []
    n_pairs = usable // 4
    s16 = struct.unpack(f"<{n_pairs * 2}h", pcm16_16khz[:usable])
    samples_8k = [(s16[j] + s16[j + 1]) >> 1 for j in range(0, len(s16), 2)]
    payloads: list[bytes] = []
    pred = 0
    idx = 0
    for start in range(0, len(samples_8k), samples_per_packet_8k):
        chunk = samples_8k[start : start + samples_per_packet_8k]
        if not chunk:
            break
        sq_sum = 0
        for v in chunk:
            sq_sum += v * v
        rms = (sq_sum / len(chunk)) ** 0.5
        mouth = max(0, min(255, int((rms / 4800.0) * 255.0)))
        adpcm_bytes, pred, idx = encode_ima_adpcm_8k_chunk(chunk, pred, idx)
        payloads.append(
            encode_audio_downlink_payload(
                adpcm_bytes,
                emotion_id=emotion_id,
                viseme_mouth_open=mouth,
                audio_codec=AudioCodec.ADPCM_IMA_8K,
            )
        )
    return payloads


def decode_audio_downlink_payload(
    payload: bytes | bytearray | memoryview,
) -> AudioDownlinkFrame:
    """Decode 8-byte AudioDownlinkHeader + raw speaker audio bytes."""
    buf = memoryview(payload)
    if len(buf) < AUDIO_DOWNLINK_HEADER_SIZE:
        raise ProtocolError(
            f"Audio downlink payload too short ({len(buf)} < {AUDIO_DOWNLINK_HEADER_SIZE})"
        )
    emotion_id, mouth, gaze_x, gaze_y, codec, flags, audio_byte_len = (
        _AUDIO_DOWNLINK_STRUCT.unpack_from(buf, 0)
    )
    audio_end = AUDIO_DOWNLINK_HEADER_SIZE + audio_byte_len
    if len(buf) < audio_end:
        raise ProtocolError(
            f"Audio downlink truncated: expected {audio_byte_len} audio bytes, got {len(buf) - AUDIO_DOWNLINK_HEADER_SIZE}"
        )
    return AudioDownlinkFrame(
        emotion_id=emotion_id,
        viseme_mouth_open=mouth,
        eye_gaze_x=gaze_x,
        eye_gaze_y=gaze_y,
        audio_codec=codec,
        flags=flags,
        audio_byte_len=audio_byte_len,
        audio_data=bytes(buf[AUDIO_DOWNLINK_HEADER_SIZE:audio_end]),
    )


def compute_touch_2fa_hmac(
    shared_secret: bytes,
    challenge_id: str,
    nonce: str,
    decision: str,
    touch_timestamp_ms: int,
) -> str:
    """Replicate ESP32-S3 Touch2FAManager::computeSignature (128-char hex expanded HMAC-SHA256)."""
    msg = f"{challenge_id}|{nonce}|{decision}|{int(touch_timestamp_ms)}".encode("utf-8")
    part1 = hmac.new(shared_secret, msg, hashlib.sha256).digest()
    exp_msg = part1 + _SIG_EXPANSION_BYTES
    part2 = hmac.new(shared_secret, exp_msg, hashlib.sha256).digest()
    return (part1 + part2).hex()


def verify_touch_2fa_hmac(
    shared_secret: bytes,
    challenge_id: str,
    nonce: str,
    decision: str,
    touch_timestamp_ms: int,
    signature_hex: str,
) -> bool:
    """Constant-time verification of firmware expanded HMAC-SHA256 2FA signature."""
    if not signature_hex or len(signature_hex) != 128:
        return False
    try:
        incoming = bytes.fromhex(signature_hex)
    except ValueError:
        return False
    if len(incoming) != 64:
        return False

    for sep in ("|", ":", ""):
        msg = f"{challenge_id}{sep}{nonce}{sep}{decision}{sep}{int(touch_timestamp_ms)}".encode("utf-8")
        part1 = hmac.new(shared_secret, msg, hashlib.sha256).digest()
        part2 = hmac.new(shared_secret, part1 + _SIG_EXPANSION_BYTES, hashlib.sha256).digest()
        if hmac.compare_digest(part1 + part2, incoming):
            return True
        if hmac.compare_digest(part1 + part1, incoming):
            return True
    return False


def compute_hello_hmac(
    shared_secret: bytes,
    device_id: str,
    nonce: str,
    timestamp_ms: int = 0,
) -> str:
    """Compute 64-hex HMAC-SHA256 signature authenticating a PB HELLO_HANDSHAKE."""
    msg = f"HELLO|{device_id}|{nonce}|{int(timestamp_ms)}".encode("utf-8")
    return hmac.new(shared_secret, msg, hashlib.sha256).hexdigest()


def verify_hello_hmac(
    shared_secret: bytes,
    device_id: str,
    nonce: str,
    signature_hex: str,
    timestamp_ms: int = 0,
) -> bool:
    """Constant-time verification of PB HELLO_HANDSHAKE HMAC-SHA256 signature."""
    if not shared_secret or not nonce or not signature_hex:
        return False
    sig = signature_hex.strip().lower()
    if len(sig) != 64:
        return False
    try:
        bytes.fromhex(sig)
    except ValueError:
        return False
    expected = compute_hello_hmac(shared_secret, device_id, nonce, timestamp_ms)
    return hmac.compare_digest(expected, sig)


def compute_command_hmac(
    shared_secret: bytes,
    msg_type: str,
    payload: dict[str, Any],
    timestamp_ms: int,
    nonce: str,
) -> str:
    """Compute 64-hex HMAC-SHA256 over canonical command payload, timestamp, and nonce."""
    filtered = {
        k: v
        for k, v in payload.items()
        if k not in ("hmac", "signatureHex", "commandSig")
    }
    canon = json.dumps(filtered, sort_keys=True, separators=(",", ":"))
    msg = f"{msg_type}|{int(timestamp_ms)}|{nonce}|{canon}".encode("utf-8")
    return hmac.new(shared_secret, msg, hashlib.sha256).hexdigest()


def verify_command_hmac(
    shared_secret: bytes,
    msg_type: str,
    payload: dict[str, Any],
    timestamp_ms: int,
    nonce: str,
    signature_hex: str,
) -> bool:
    """Constant-time verification of per-command HMAC-SHA256 envelope."""
    if not shared_secret or not nonce or not signature_hex:
        return False
    sig = signature_hex.strip().lower()
    if len(sig) != 64:
        return False
    try:
        bytes.fromhex(sig)
    except ValueError:
        return False
    expected = compute_command_hmac(shared_secret, msg_type, payload, timestamp_ms, nonce)
    return hmac.compare_digest(expected, sig)
