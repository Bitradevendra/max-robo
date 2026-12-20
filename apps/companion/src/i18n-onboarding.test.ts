import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  I18N_STORAGE_KEY,
  LOCALE_BY_LANGUAGE,
  ONBOARDING_STORAGE_KEY,
  ONBOARDING_TOUR_STEPS,
  REMINDERS_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  TRANSLATIONS,
  clearOnboardingCompleted,
  getLocaleForLanguage,
  normalizeLanguage,
  readOnboardingCompleted,
  readReminderPreferences,
  readStoredLanguage,
  translate,
  writeOnboardingCompleted,
  writeReminderPreferences,
  writeStoredLanguage,
  type TranslationKey,
} from "./i18n.js";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("i18n & onboarding tour", () => {
  const hadLocalStorage = "localStorage" in globalThis;
  const previousLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;

  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = createMemoryStorage();
  });

  afterEach(() => {
    if (hadLocalStorage && previousLocalStorage !== undefined) {
      (globalThis as { localStorage?: Storage }).localStorage = previousLocalStorage;
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it("provides complete non-empty translations for en, te, and hi", () => {
    expect(SUPPORTED_LANGUAGES).toEqual(["en", "te", "hi"]);
    const enKeys = Object.keys(TRANSLATIONS.en) as TranslationKey[];
    expect(enKeys.length).toBeGreaterThan(40);

    for (const lang of SUPPORTED_LANGUAGES) {
      const langKeys = Object.keys(TRANSLATIONS[lang]);
      expect(langKeys.sort()).toEqual([...enKeys].sort());
      for (const key of enKeys) {
        expect(TRANSLATIONS[lang][key].trim().length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }

    // Confirm genuine Telugu and Hindi scripts are present
    expect(TRANSLATIONS.te["nav.home"]).toMatch(/[\u0C00-\u0C7F]/);
    expect(TRANSLATIONS.hi["nav.home"]).toMatch(/[\u0900-\u097F]/);
  });

  it("switches languages live, persists to localStorage, and maps speech locales", () => {
    expect(readStoredLanguage()).toBe("en");
    expect(getLocaleForLanguage("en")).toBe("en-US");
    expect(LOCALE_BY_LANGUAGE.te).toBe("te-IN");
    expect(LOCALE_BY_LANGUAGE.hi).toBe("hi-IN");

    writeStoredLanguage("te");
    expect(globalThis.localStorage.getItem(I18N_STORAGE_KEY)).toBe("te");
    expect(readStoredLanguage()).toBe("te");
    expect(translate("te", "nav.voice")).not.toBe(translate("en", "nav.voice"));

    writeStoredLanguage("hi");
    expect(globalThis.localStorage.getItem(I18N_STORAGE_KEY)).toBe("hi");
    expect(readStoredLanguage()).toBe("hi");
    expect(normalizeLanguage("hi-IN")).toBe("hi");
    expect(normalizeLanguage("te-IN")).toBe("te");
    expect(normalizeLanguage("fr")).toBe("en");

    expect(translate("en", "tour.stepCounter", { current: 2, total: 4 })).toBe("Step 2 of 4");
  });

  it("keeps onboarding tour <= 5 steps and supports completion + replay", () => {
    expect(ONBOARDING_TOUR_STEPS.length).toBeGreaterThan(0);
    expect(ONBOARDING_TOUR_STEPS.length).toBeLessThanOrEqual(5);

    for (const step of ONBOARDING_TOUR_STEPS) {
      expect(translate("en", step.titleKey).length).toBeGreaterThan(0);
      expect(translate("te", step.titleKey).length).toBeGreaterThan(0);
      expect(translate("hi", step.titleKey).length).toBeGreaterThan(0);
      expect(translate("en", step.bodyKey).length).toBeGreaterThan(0);
    }

    expect(readOnboardingCompleted()).toBe(false);
    writeOnboardingCompleted(true);
    expect(globalThis.localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe("1");
    expect(readOnboardingCompleted()).toBe(true);

    clearOnboardingCompleted();
    expect(readOnboardingCompleted()).toBe(false);
  });

  it("persists and clamps reminder preferences safely", () => {
    const saved = writeReminderPreferences({
      intervalMinutes: 300,
      breakRemindersEnabled: false,
      notificationSummaryEnabled: true,
    });
    expect(saved.intervalMinutes).toBe(180);
    expect(globalThis.localStorage.getItem(REMINDERS_STORAGE_KEY)).toBeTruthy();

    const loaded = readReminderPreferences();
    expect(loaded).toEqual({
      intervalMinutes: 180,
      breakRemindersEnabled: false,
      notificationSummaryEnabled: true,
    });
  });
});
