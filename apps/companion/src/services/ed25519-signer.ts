/**
 * Zero-dependency pure-TypeScript RFC 8032 Ed25519 signer & persistent Companion identity.
 * Works identically across insecure HTTP LAN Android WebViews (where crypto.subtle may
 * be undefined), older Chromium WebViews, and Node.js / Vitest.
 */
import {
  isNativeSecureStorageAvailable,
  secureGetItem,
  secureSetItem,
} from "./secure-storage.js";

export interface CompanionIdentity {
  readonly deviceId: string;
  readonly privateSeedHex: string;
  readonly publicKeyHex: string;
}

export interface Ed25519KeyPair {
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly privateSeedHex: string;
  readonly publicKeyHex: string;
}

const IDENTITY_STORAGE_KEY = "petbot_companion_ed25519_identity_v1";
let inMemoryIdentity: CompanionIdentity | null = null;

// --- Pure-TS FIPS 180-4 SHA-512 (BigInt 64-bit) ---

const M64 = 0xffffffffffffffffn;

const SHA512_K: readonly bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

const SHA512_IV: readonly bigint[] = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & M64;
}

function sha512(data: Uint8Array): Uint8Array {
  const byteLen = data.byteLength;
  const paddedLen = Math.ceil((byteLen + 17) / 128) * 128;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[byteLen] = 0x80;

  const bitLen = BigInt(byteLen) * 8n;
  const dv = new DataView(padded.buffer);
  dv.setBigUint64(paddedLen - 16, bitLen >> 64n, false);
  dv.setBigUint64(paddedLen - 8, bitLen & M64, false);

  const H = [...SHA512_IV];
  const W = new Array<bigint>(80).fill(0n);

  for (let offset = 0; offset < paddedLen; offset += 128) {
    for (let i = 0; i < 16; i++) {
      W[i] = dv.getBigUint64(offset + i * 8, false);
    }
    for (let i = 16; i < 80; i++) {
      const w15 = W[i - 15]!;
      const w2 = W[i - 2]!;
      const s0 = rotr64(w15, 1n) ^ rotr64(w15, 8n) ^ (w15 >> 7n);
      const s1 = rotr64(w2, 19n) ^ rotr64(w2, 61n) ^ (w2 >> 6n);
      W[i] = (W[i - 16]! + s0 + W[i - 7]! + s1) & M64;
    }

    let [a, b, c, d, e, f, g, h] = H as [
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];

    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = g ^ (e & (f ^ g));
      const temp1 = (h + S1 + ch + SHA512_K[i]! + W[i]!) & M64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & M64;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & M64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & M64;
    }

    H[0] = (H[0]! + a) & M64;
    H[1] = (H[1]! + b) & M64;
    H[2] = (H[2]! + c) & M64;
    H[3] = (H[3]! + d) & M64;
    H[4] = (H[4]! + e) & M64;
    H[5] = (H[5]! + f) & M64;
    H[6] = (H[6]! + g) & M64;
    H[7] = (H[7]! + h) & M64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    outView.setBigUint64(i * 8, H[i]!, false);
  }
  return out;
}

// --- RFC 8032 Ed25519 Curve Arithmetic ---

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

function modP(a: bigint): bigint {
  const r = a % P;
  return r >= 0n ? r : r + P;
}

function modInverse(a: bigint, m: bigint): bigint {
  let oldR = ((a % m) + m) % m;
  let r = m;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1n) {
    throw new Error("Modular inverse does not exist");
  }
  return ((oldS % m) + m) % m;
}

const D = modP(-121665n * modInverse(121666n, P));
const K2D = modP(2n * D);
const BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const BY = modP(4n * modInverse(5n, P));

interface ExtPoint {
  readonly x: bigint;
  readonly y: bigint;
  readonly z: bigint;
  readonly t: bigint;
}

const NEUTRAL_POINT: ExtPoint = { x: 0n, y: 1n, z: 1n, t: 0n };
const BASE_POINT: ExtPoint = { x: BX, y: BY, z: 1n, t: modP(BX * BY) };

function pointAdd(p1: ExtPoint, p2: ExtPoint): ExtPoint {
  const A = modP((p1.y - p1.x) * (p2.y - p2.x));
  const B = modP((p1.y + p1.x) * (p2.y + p2.x));
  const C = modP(p1.t * K2D * p2.t);
  const D2 = modP(p1.z * 2n * p2.z);
  const E = modP(B - A);
  const F = modP(D2 - C);
  const G = modP(D2 + C);
  const H = modP(B + A);
  return {
    x: modP(E * F),
    y: modP(G * H),
    z: modP(F * G),
    t: modP(E * H),
  };
}

function scalarMultBase(scalar: bigint): ExtPoint {
  let k = ((scalar % L) + L) % L;
  let acc = NEUTRAL_POINT;
  let base = BASE_POINT;
  while (k > 0n) {
    if ((k & 1n) === 1n) {
      acc = pointAdd(acc, base);
    }
    base = pointAdd(base, base);
    k >>= 1n;
  }
  return acc;
}

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    result = (result << 8n) | BigInt(bytes[i]!);
  }
  return result;
}

function bigIntToBytesLE(num: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let v = num;
  for (let i = 0; i < len; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function encodePoint(pt: ExtPoint): Uint8Array {
  const zInv = modInverse(pt.z, P);
  const x = modP(pt.x * zInv);
  const y = modP(pt.y * zInv);
  const encoded = bigIntToBytesLE(y, 32);
  if ((x & 1n) === 1n) {
    encoded[31] = encoded[31]! | 0x80;
  }
  return encoded;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function expandSeed(seed: Uint8Array): { a: bigint; prefix: Uint8Array } {
  if (seed.byteLength !== 32) {
    throw new Error(`Ed25519 seed must be 32 bytes (got ${seed.byteLength})`);
  }
  const h = sha512(seed);
  const scalarBytes = h.slice(0, 32);
  scalarBytes[0] = scalarBytes[0]! & 248;
  scalarBytes[31] = (scalarBytes[31]! & 127) | 64;
  return {
    a: bytesToBigIntLE(scalarBytes),
    prefix: h.subarray(32, 64),
  };
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < length; i++) {
    out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

/**
 * Derives the 32-byte RFC 8032 Ed25519 public key from a 32-byte private seed.
 */
export function ed25519GetPublicKey(seed: Uint8Array): Uint8Array {
  const { a } = expandSeed(seed);
  return encodePoint(scalarMultBase(a));
}

/**
 * Generates a fresh 32-byte Ed25519 seed and public key pair.
 */
export function generateEd25519KeyPair(): Ed25519KeyPair {
  const seed = randomBytes(32);
  const publicKey = ed25519GetPublicKey(seed);
  return {
    seed,
    publicKey,
    privateSeedHex: bytesToHex(seed),
    publicKeyHex: bytesToHex(publicKey),
  };
}

/**
 * Signs a message with an RFC 8032 Ed25519 32-byte seed, returning the 64-byte signature.
 */
export function ed25519Sign(message: Uint8Array | string, seed: Uint8Array): Uint8Array {
  const { a, prefix } = expandSeed(seed);
  const msgBytes = typeof message === "string" ? new TextEncoder().encode(message) : message;
  const pubKeyBytes = encodePoint(scalarMultBase(a));

  const r = bytesToBigIntLE(sha512(concatBytes(prefix, msgBytes))) % L;
  const rBytes = encodePoint(scalarMultBase(r));
  const k = bytesToBigIntLE(sha512(concatBytes(rBytes, pubKeyBytes, msgBytes))) % L;
  const s = (r + k * a) % L;
  const sBytes = bigIntToBytesLE(s, 32);

  return concatBytes(rBytes, sBytes);
}

function parseValidatedIdentity(raw: string | null): CompanionIdentity | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CompanionIdentity>;
    if (
      typeof parsed.deviceId === "string" &&
      parsed.deviceId.length > 0 &&
      typeof parsed.privateSeedHex === "string" &&
      /^[0-9a-fA-F]{64}$/.test(parsed.privateSeedHex) &&
      typeof parsed.publicKeyHex === "string" &&
      /^[0-9a-fA-F]{64}$/.test(parsed.publicKeyHex)
    ) {
      const derivedPubHex = bytesToHex(ed25519GetPublicKey(hexToBytes(parsed.privateSeedHex)));
      if (derivedPubHex === parsed.publicKeyHex.toLowerCase()) {
        return {
          deviceId: parsed.deviceId,
          privateSeedHex: parsed.privateSeedHex.toLowerCase(),
          publicKeyHex: derivedPubHex,
        };
      }
    }
  } catch {
    // Ignore storage read/parse error
  }
  return null;
}

function readLegacyLocalStorageIdentity(): CompanionIdentity | null {
  if (typeof localStorage === "undefined") return null;
  try {
    return parseValidatedIdentity(localStorage.getItem(IDENTITY_STORAGE_KEY));
  } catch {
    return null;
  }
}

function removeLegacyLocalStorageIdentity(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(IDENTITY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

function createFreshIdentity(): CompanionIdentity {
  const kp = generateEd25519KeyPair();
  return {
    deviceId: `companion-${kp.publicKeyHex.slice(0, 12)}`,
    privateSeedHex: kp.privateSeedHex,
    publicKeyHex: kp.publicKeyHex,
  };
}

export function resetCompanionIdentityCacheForTest(): void {
  inMemoryIdentity = null;
}

/**
 * Hydrates the persistent Companion Ed25519 identity from Android Keystore AES-256-GCM
 * on native devices, migrating any legacy plaintext `localStorage` entry cleanly.
 */
export async function hydrateCompanionIdentityFromSecureStorage(): Promise<CompanionIdentity> {
  if (!isNativeSecureStorageAvailable()) {
    return getOrCreateCompanionIdentity();
  }

  const ksIdentity = parseValidatedIdentity(await secureGetItem(IDENTITY_STORAGE_KEY));
  if (ksIdentity) {
    inMemoryIdentity = ksIdentity;
    removeLegacyLocalStorageIdentity();
    return ksIdentity;
  }

  const legacyIdentity = readLegacyLocalStorageIdentity();
  if (legacyIdentity) {
    inMemoryIdentity = legacyIdentity;
    const saved = await secureSetItem(IDENTITY_STORAGE_KEY, JSON.stringify(legacyIdentity));
    if (saved) {
      removeLegacyLocalStorageIdentity();
    }
    return legacyIdentity;
  }

  const identity = inMemoryIdentity ?? createFreshIdentity();
  inMemoryIdentity = identity;
  const saved = await secureSetItem(IDENTITY_STORAGE_KEY, JSON.stringify(identity));
  if (saved) {
    removeLegacyLocalStorageIdentity();
  }
  return identity;
}

/**
 * Loads or creates a persistent Companion Ed25519 identity backed by Keystore cache
 * on native Android or localStorage on web, with a clean in-memory fallback.
 */
export function getOrCreateCompanionIdentity(): CompanionIdentity {
  if (isNativeSecureStorageAvailable()) {
    if (inMemoryIdentity) {
      return inMemoryIdentity;
    }
    const legacy = readLegacyLocalStorageIdentity();
    if (legacy) {
      inMemoryIdentity = legacy;
      void secureSetItem(IDENTITY_STORAGE_KEY, JSON.stringify(legacy)).then((ok) => {
        if (ok) removeLegacyLocalStorageIdentity();
      });
      return legacy;
    }
    const created = createFreshIdentity();
    inMemoryIdentity = created;
    void secureSetItem(IDENTITY_STORAGE_KEY, JSON.stringify(created)).then((ok) => {
      if (ok) removeLegacyLocalStorageIdentity();
    });
    return created;
  }

  const stored = readLegacyLocalStorageIdentity();
  if (stored) {
    inMemoryIdentity = stored;
    return stored;
  }

  if (inMemoryIdentity) {
    if (typeof localStorage !== "undefined") {
      try {
        if (!localStorage.getItem(IDENTITY_STORAGE_KEY)) {
          localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(inMemoryIdentity));
        }
      } catch {
        // Ignore storage write errors in restricted contexts
      }
    }
    return inMemoryIdentity;
  }

  const created = createFreshIdentity();
  inMemoryIdentity = created;

  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(created));
    } catch {
      // Ignore storage write errors in restricted contexts
    }
  }

  return created;
}

/**
 * Signs a Desktop Harness WebSocket handshake challenge matching CryptoVault's
 * `${harnessDeviceId}|${nonce}|${peerDeviceId}|${peerPublicKeyHex}` message format.
 */
export async function signHandshakeChallenge(
  harnessDeviceId: string,
  nonce: string,
  peerDeviceId: string,
  peerPublicKeyHex: string,
  seedHex?: string
): Promise<string> {
  const effectiveSeedHex = seedHex ?? getOrCreateCompanionIdentity().privateSeedHex;
  const seed = hexToBytes(effectiveSeedHex);
  const message = `${harnessDeviceId}|${nonce}|${peerDeviceId}|${peerPublicKeyHex}`;
  return bytesToHex(ed25519Sign(message, seed));
}
