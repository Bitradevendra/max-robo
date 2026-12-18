import { Capacitor } from "@capacitor/core";
import { mobilePartnerBridge } from "../mobile-harness/mobile-partner-bridge.js";

interface SecureStoreBridgeContract {
  isNative?: () => boolean;
  secureStoreSet?: (
    key: string,
    value: string
  ) => Promise<{ success: boolean; error?: string }>;
  secureStoreGet?: (
    key: string
  ) => Promise<{ success: boolean; value: string | null; error?: string }>;
  secureStoreRemove?: (
    key: string
  ) => Promise<{ success: boolean; error?: string }>;
}

function isNativePlatformRuntime(): boolean {
  try {
    if (typeof Capacitor?.isNativePlatform === "function" && Capacitor.isNativePlatform()) {
      return true;
    }
  } catch {
    // ignore Capacitor detection errors in non-browser runtimes
  }
  try {
    if (typeof mobilePartnerBridge?.isNative === "function" && mobilePartnerBridge.isNative()) {
      return true;
    }
  } catch {
    // ignore bridge detection errors
  }
  return false;
}

/**
 * Returns true only when running on native Android/iOS with WS-2's Android Keystore
 * AES-256-GCM bridge methods exposed on `mobilePartnerBridge`.
 */
export function isNativeSecureStorageAvailable(): boolean {
  if (!isNativePlatformRuntime()) {
    return false;
  }
  const bridge = mobilePartnerBridge as unknown as SecureStoreBridgeContract;
  return (
    typeof bridge.secureStoreGet === "function" &&
    typeof bridge.secureStoreSet === "function" &&
    typeof bridge.secureStoreRemove === "function"
  );
}

/**
 * Reads a secret string from Android Keystore AES-256-GCM on native devices,
 * falling back cleanly to web `localStorage` in browsers and Vitest.
 */
export async function secureGetItem(key: string): Promise<string | null> {
  const cleanKey = key.trim();
  if (!cleanKey) return null;

  if (isNativeSecureStorageAvailable()) {
    const bridge = mobilePartnerBridge as unknown as SecureStoreBridgeContract;
    try {
      const res = await bridge.secureStoreGet!(cleanKey);
      if (res?.success) {
        return typeof res.value === "string" ? res.value : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(cleanKey);
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

/**
 * Persists a secret string to Android Keystore AES-256-GCM on native devices,
 * falling back cleanly to web `localStorage` in browsers and Vitest.
 */
export async function secureSetItem(key: string, value: string): Promise<boolean> {
  const cleanKey = key.trim();
  if (!cleanKey) return false;

  if (isNativeSecureStorageAvailable()) {
    const bridge = mobilePartnerBridge as unknown as SecureStoreBridgeContract;
    try {
      const res = await bridge.secureStoreSet!(cleanKey, value);
      return Boolean(res?.success);
    } catch {
      return false;
    }
  }

  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(cleanKey, value);
      return true;
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

/**
 * Removes a secret string from Android Keystore storage on native devices,
 * or from web `localStorage` in browsers and Vitest.
 */
export async function secureRemoveItem(key: string): Promise<boolean> {
  const cleanKey = key.trim();
  if (!cleanKey) return false;

  if (isNativeSecureStorageAvailable()) {
    const bridge = mobilePartnerBridge as unknown as SecureStoreBridgeContract;
    try {
      const res = await bridge.secureStoreRemove!(cleanKey);
      return Boolean(res?.success);
    } catch {
      return false;
    }
  }

  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(cleanKey);
      return true;
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

/**
 * Hydrates both API credentials (NVIDIA / Gemini) and the Ed25519 companion identity
 * from Android Keystore into module in-memory caches at startup, migrating any legacy
 * plaintext `localStorage` entries cleanly.
 */
export async function hydrateSecureCredentials(): Promise<{
  nvidiaApiKey: string;
  geminiApiKey: string;
  deviceId: string;
}> {
  const [{ hydrateVoiceApiKeysFromSecureStorage }, { hydrateCompanionIdentityFromSecureStorage }] =
    await Promise.all([
      import("./gemini-voice-client.js"),
      import("./ed25519-signer.js"),
    ]);

  const [keys, identity] = await Promise.all([
    hydrateVoiceApiKeysFromSecureStorage(),
    hydrateCompanionIdentityFromSecureStorage(),
  ]);

  return {
    nvidiaApiKey: keys.nvidiaApiKey,
    geminiApiKey: keys.geminiApiKey,
    deviceId: identity.deviceId,
  };
}
