import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

export type SupportedLanguage = "en" | "te" | "hi";
export type SpeechLocale = "en-US" | "te-IN" | "hi-IN";

export const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = ["en", "te", "hi"];
export const I18N_STORAGE_KEY = "lobo_companion_language";
export const ONBOARDING_STORAGE_KEY = "lobo_companion_onboarding_done_v1";
export const REMINDERS_STORAGE_KEY = "lobo_companion_reminders_v1";
export const REPLAY_TOUR_EVENT = "loboReplayTour";

export const LOCALE_BY_LANGUAGE: Record<SupportedLanguage, SpeechLocale> = {
  en: "en-US",
  te: "te-IN",
  hi: "hi-IN",
};

export interface LanguageOption {
  code: SupportedLanguage;
  nativeLabel: string;
  shortLabel: string;
}

export const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { code: "en", nativeLabel: "English", shortLabel: "EN" },
  { code: "te", nativeLabel: "తెలుగు", shortLabel: "తె" },
  { code: "hi", nativeLabel: "हिन्दी", shortLabel: "हि" },
];

export interface ReminderPreferences {
  intervalMinutes: number;
  breakRemindersEnabled: boolean;
  notificationSummaryEnabled: boolean;
}

export const DEFAULT_REMINDER_PREFERENCES: ReminderPreferences = {
  intervalMinutes: 45,
  breakRemindersEnabled: true,
  notificationSummaryEnabled: true,
};

const EN_MESSAGES = {
  "brand.companion": "Companion",
  "brand.desktopCompanion": "Desktop & Mobile Companion",
  "nav.primaryLabel": "Primary navigation",
  "nav.mobileLabel": "Mobile navigation",
  "nav.home": "Home",
  "nav.studio": "Studio",
  "nav.files": "Files",
  "nav.voice": "Voice",

  "header.wifi": "Wi-Fi",
  "header.wifiTitle": "Wi-Fi and connection setup",
  "header.pair": "Pair",
  "header.language": "Language",
  "header.replayTour": "Replay Tour",

  "pill.connected": "Connected",
  "pill.pairing": "Pairing...",
  "pill.preview": "Preview",
  "pill.notConnected": "Not Connected",
  "pill.wake": "Wake",
  "pill.wakeTitle": "Wake or pet Lobo",
  "pill.exit": "Exit",
  "pill.retry": "Retry connection",

  "hub.activeDisplay": "Active Display",
  "hub.modeOffline": "Offline",
  "hub.modePreview": "Preview",
  "hub.modeConnected": "Connected",
  "hub.modeStandalone": "Standalone",
  "hub.toggleOperatingMode": "Toggle operating mode",
  "hub.petLobo": "Pet Lobo",
  "hub.expression": "Expression",
  "hub.showFace": "Show Face",
  "hub.sectionScreens": "Screens",
  "hub.sectionHabits": "Habits",
  "hub.sectionNotes": "Notes",
  "hub.sectionSettings": "Settings",
  "hub.dailyHabits": "Daily Habits",
  "hub.done": "done",
  "hub.addHabitPlaceholder": "Add daily task or habit...",
  "hub.add": "Add",
  "hub.quickNotes": "Quick Notes",
  "hub.notesPlaceholder": "Write a note or reminder for Lobo...",
  "hub.syncToLobo": "Sync to Lobo",
  "hub.syncing": "Syncing...",
  "hub.wifiNetwork": "Wi-Fi Network",
  "hub.wifiDesc": "Push new Wi-Fi credentials to Lobo over Bluetooth",
  "hub.setWifi": "Set Wi-Fi",
  "hub.firmware": "Device Firmware",
  "hub.firmwareDesc": "Signed over-the-air updates",
  "hub.update": "Update",
  "hub.moveEarlier": "Move earlier",
  "hub.moveLater": "Move later",
  "hub.showOnLobo": "Show on Lobo",
  "hub.editInStudio": "Edit in Studio",
  "hub.removeScreen": "Remove screen",
  "hub.deleteHabit": "Delete habit",

  "settings.languageTitle": "Interface Language",
  "settings.languageDesc": "Switch live between English, తెలుగు, and हिन्दी without reloading. Voice and TTS calls follow this locale.",
  "settings.tourTitle": "Onboarding Walkthrough",
  "settings.tourDesc": "Replay the 4-step introduction to Home, Studio, Files, Voice, and Reminders anytime.",

  "reminders.title": "Reminder Preferences",
  "reminders.intervalLabel": "Focus / Break Interval (minutes)",
  "reminders.breakToggle": "Enable break reminders",
  "reminders.summaryToggle": "Enable notification summaries",
  "reminders.save": "Save Reminders",
  "reminders.saved": "Reminder preferences saved",

  "studio.automations": "Automations",
  "studio.screenBuilder": "Screen Builder",
  "studio.notConnectedPair": "Not Connected · Pair",
  "studio.preview": "Preview",
  "studio.undo": "Undo",
  "studio.redo": "Redo",
  "studio.saveToLobo": "Save to Lobo",
  "studio.save": "Save",
  "studio.build": "Build",
  "studio.promptPlaceholder": "Describe a screen or change (e.g. Pomodoro with battery)...",
  "studio.templates": "Templates",
  "studio.tweaks": "Quick Tweaks",
  "studio.history": "History",
  "studio.slots": "Slots",

  "vault.title": "MicroSD File Manager",
  "vault.mounted": "Mounted",
  "vault.previewStorage": "Preview Storage",
  "vault.disconnected": "Disconnected",
  "vault.upload": "Upload",
  "vault.import": "Import",
  "vault.search": "Filter by filename",
  "vault.refresh": "Refresh MicroSD directory",
  "vault.all": "All",
  "vault.folders": "Folders",
  "vault.on": "On",
  "vault.flat": "Flat",
  "vault.notConnected": "Lobo Not Connected",
  "vault.notConnectedDesc": "Pair Lobo over Wi-Fi or Bluetooth to browse or transfer MicroSD files.",
  "vault.connect": "Connect",
  "vault.showOnScreen": "Show on Lobo screen",
  "vault.saveToPhone": "Save to phone",
  "vault.deleteFile": "Delete file",

  "voice.title": "Voice & Commands",
  "voice.subtitleDesktop": "Speak or type commands for Lobo, widgets, or desktop Hermes tasks",
  "voice.subtitleMobile": "Speak or type commands for Lobo, widgets, or phone actions",
  "voice.stop": "Stop",
  "voice.speak": "Speak",
  "voice.stopMic": "Stop Mic",
  "voice.listening": "Listening...",
  "voice.stopped": "Stopped.",
  "voice.running": "Running...",
  "voice.run": "Run",
  "voice.examples": "Examples:",
  "voice.apiKeys": "API Keys",
  "voice.micAndWake": "Mic & Wake",
  "voice.activity": "Activity",
  "voice.localeLabel": "Voice Locale",

  "pair.title": "Wi-Fi & Connection",
  "pair.close": "Close",
  "pair.showPassword": "Show Password",
  "pair.hidePassword": "Hide Password",

  "tour.badge": "GUIDED TOUR",
  "tour.stepCounter": "Step {current} of {total}",
  "tour.back": "Back",
  "tour.skip": "Skip Tour",
  "tour.next": "Next",
  "tour.finish": "Finish",
  "tour.close": "Close tour",
  "tour.step1.title": "Welcome to Lobo Home",
  "tour.step1.body": "Preview Lobo's live display, switch screens, trigger expressions, and toggle operating mode right from the Home hub.",
  "tour.step2.title": "Voice & Multilingual Commands",
  "tour.step2.body": "Switch between English, తెలుగు, and हिन्दी anytime. Voice recognition and spoken replies automatically use your selected locale.",
  "tour.step3.title": "Studio & MicroSD Files",
  "tour.step3.body": "Design custom 160×128 screens, build automations, and upload or organize files on Lobo's MicroSD card.",
  "tour.step4.title": "Pairing, Reminders & Replay",
  "tour.step4.body": "Tap Wi-Fi or Pair to link Lobo, configure break/summary reminders in Settings, and replay this 4-step tour whenever you like.",
} as const;

export type TranslationKey = keyof typeof EN_MESSAGES;

export const TRANSLATIONS: Record<SupportedLanguage, Record<TranslationKey, string>> = {
  en: EN_MESSAGES,
  te: {
    "brand.companion": "కంపానియన్",
    "brand.desktopCompanion": "డెస్క్‌టాప్ & మొబైల్ కంపానియన్",
    "nav.primaryLabel": "ప్రధాన నావిగేషన్",
    "nav.mobileLabel": "మొబైల్ నావిగేషన్",
    "nav.home": "హోమ్",
    "nav.studio": "స్టూడియో",
    "nav.files": "ఫైళ్లు",
    "nav.voice": "వాయిస్",

    "header.wifi": "Wi-Fi",
    "header.wifiTitle": "Wi-Fi మరియు కనెక్షన్ సెటప్",
    "header.pair": "పెయిర్",
    "header.language": "భాష",
    "header.replayTour": "టూర్ మళ్లీ చూడండి",

    "pill.connected": "కనెక్ట్ అయింది",
    "pill.pairing": "పెయిర్ అవుతోంది...",
    "pill.preview": "ప్రివ్యూ",
    "pill.notConnected": "కనెక్ట్ కాలేదు",
    "pill.wake": "మేల్కొలుపు",
    "pill.wakeTitle": "లోబోను మేల్కొలపండి లేదా పెట్ చేయండి",
    "pill.exit": "బయటకు",
    "pill.retry": "మళ్లీ కనెక్ట్ చేయండి",

    "hub.activeDisplay": "యాక్టివ్ డిస్‌ప్లే",
    "hub.modeOffline": "ఆఫ్‌లైన్",
    "hub.modePreview": "ప్రివ్యూ",
    "hub.modeConnected": "కనెక్టెడ్",
    "hub.modeStandalone": "స్టాండ్‌అలోన్",
    "hub.toggleOperatingMode": "ఆపరేటింగ్ మోడ్ మార్చండి",
    "hub.petLobo": "పెట్ లోబో",
    "hub.expression": "భావం",
    "hub.showFace": "ముఖం చూపు",
    "hub.sectionScreens": "స్క్రీన్లు",
    "hub.sectionHabits": "అలవాట్లు",
    "hub.sectionNotes": "నోట్స్",
    "hub.sectionSettings": "సెట్టింగ్‌లు",
    "hub.dailyHabits": "రోజువారీ అలవాట్లు",
    "hub.done": "పూర్తి",
    "hub.addHabitPlaceholder": "రోజువారీ పని లేదా అలవాటు జోడించండి...",
    "hub.add": "జోడించు",
    "hub.quickNotes": "త్వరిత నోట్స్",
    "hub.notesPlaceholder": "లోబో కోసం నోట్ లేదా రిమైండర్ రాయండి...",
    "hub.syncToLobo": "లోబోకు సింక్ చేయి",
    "hub.syncing": "సింక్ అవుతోంది...",
    "hub.wifiNetwork": "Wi-Fi నెట్‌వర్క్",
    "hub.wifiDesc": "బ్లూటూత్ ద్వారా కొత్త Wi-Fi వివరాలు లోబోకు పంపండి",
    "hub.setWifi": "Wi-Fi సెట్",
    "hub.firmware": "డివైస్ ఫర్మ్‌వేర్",
    "hub.firmwareDesc": "సైన్ చేసిన ఓవర్-ది-ఎయిర్ అప్‌డేట్‌లు",
    "hub.update": "అప్‌డేట్",
    "hub.moveEarlier": "ముందుకు జరుపు",
    "hub.moveLater": "వెనుకకు జరుపు",
    "hub.showOnLobo": "లోబోపై చూపు",
    "hub.editInStudio": "స్టూడియోలో సవరించు",
    "hub.removeScreen": "స్క్రీన్ తొలగించు",
    "hub.deleteHabit": "అలవాటు తొలగించు",

    "settings.languageTitle": "ఇంటర్‌ఫేస్ భాష",
    "settings.languageDesc": "పేజీ రీలోడ్ లేకుండానే English, తెలుగు, మరియు हिन्दी మధ్య మారండి. వాయిస్ & TTS కూడా ఇదే భాషను ఉపయోగిస్తాయి.",
    "settings.tourTitle": "పరిచయ టూర్",
    "settings.tourDesc": "హోమ్, స్టూడియో, ఫైళ్లు, వాయిస్ మరియు రిమైండర్లపై 4-దశల పరిచయాన్ని మళ్లీ చూడండి.",

    "reminders.title": "రిమైండర్ ప్రాధాన్యతలు",
    "reminders.intervalLabel": "ఫోకస్ / విరామ సమయం (నిమిషాలు)",
    "reminders.breakToggle": "విరామ రిమైండర్‌లను ప్రారంభించండి",
    "reminders.summaryToggle": "నోటిఫికేషన్ సారాంశాలను ప్రారంభించండి",
    "reminders.save": "రిమైండర్లు సేవ్ చేయండి",
    "reminders.saved": "రిమైండర్ ప్రాధాన్యతలు సేవ్ అయ్యాయి",

    "studio.automations": "ఆటోమేషన్లు",
    "studio.screenBuilder": "స్క్రీన్ బిల్డర్",
    "studio.notConnectedPair": "కనెక్ట్ కాలేదు · పెయిర్",
    "studio.preview": "ప్రివ్యూ",
    "studio.undo": "రద్దు చేయి",
    "studio.redo": "మళ్లీ చేయి",
    "studio.saveToLobo": "లోబోలో సేవ్",
    "studio.save": "సేవ్",
    "studio.build": "రూపొందించు",
    "studio.promptPlaceholder": "స్క్రీన్ లేదా మార్పును వివరించండి (ఉదా. బ్యాటరీతో పోమోడోరో)...",
    "studio.templates": "టెంప్లేట్‌లు",
    "studio.tweaks": "త్వరిత మార్పులు",
    "studio.history": "చరిత్ర",
    "studio.slots": "స్లాట్లు",

    "vault.title": "MicroSD ఫైల్ మేనేజర్",
    "vault.mounted": "మౌంట్ అయింది",
    "vault.previewStorage": "ప్రివ్యూ స్టోరేజ్",
    "vault.disconnected": "డిస్‌కనెక్ట్",
    "vault.upload": "అప్‌లోడ్",
    "vault.import": "దిగుమతి",
    "vault.search": "ఫైల్ పేరుతో వెతకండి",
    "vault.refresh": "MicroSD డైరెక్టరీ రిఫ్రెష్",
    "vault.all": "అన్నీ",
    "vault.folders": "ఫోల్డర్లు",
    "vault.on": "ఆన్",
    "vault.flat": "ఫ్లాట్",
    "vault.notConnected": "లోబో కనెక్ట్ కాలేదు",
    "vault.notConnectedDesc": "MicroSD ఫైళ్లను చూడటానికి Wi-Fi లేదా బ్లూటూత్ ద్వారా కనెక్ట్ చేయండి.",
    "vault.connect": "కనెక్ట్",
    "vault.showOnScreen": "లోబో స్క్రీన్‌పై చూపు",
    "vault.saveToPhone": "ఫోన్‌లో సేవ్ చేయి",
    "vault.deleteFile": "ఫైల్ తొలగించు",

    "voice.title": "వాయిస్ & ఆదేశాలు",
    "voice.subtitleDesktop": "లోబో, విడ్జెట్‌లు లేదా డెస్క్‌టాప్ హెర్మెస్ పనుల కోసం మాట్లాడండి లేదా టైప్ చేయండి",
    "voice.subtitleMobile": "లోబో, విడ్జెట్‌లు లేదా ఫోన్ పనుల కోసం మాట్లాడండి లేదా టైప్ చేయండి",
    "voice.stop": "ఆపు",
    "voice.speak": "మాట్లాడు",
    "voice.stopMic": "మైక్ ఆపు",
    "voice.listening": "వింటోంది...",
    "voice.stopped": "ఆగింది.",
    "voice.running": "నడుస్తోంది...",
    "voice.run": "నడుపు",
    "voice.examples": "ఉదాహరణలు:",
    "voice.apiKeys": "API కీలు",
    "voice.micAndWake": "మైక్ & వేక్",
    "voice.activity": "కార్యకలాపాలు",
    "voice.localeLabel": "వాయిస్ లోకేల్",

    "pair.title": "Wi-Fi & కనెక్షన్",
    "pair.close": "మూసివేయి",
    "pair.showPassword": "పాస్‌వర్డ్ చూపు",
    "pair.hidePassword": "పాస్‌వర్డ్ దాచు",

    "tour.badge": "మార్గదర్శిని",
    "tour.stepCounter": "దశ {current} / {total}",
    "tour.back": "వెనుకకు",
    "tour.skip": "టూర్ దాటవేయి",
    "tour.next": "తదుపరి",
    "tour.finish": "పూర్తయింది",
    "tour.close": "టూర్ మూసివేయి",
    "tour.step1.title": "లోబో హోమ్‌కు స్వాగతం",
    "tour.step1.body": "హోమ్ హబ్ నుండి లోబో లైవ్ డిస్‌ప్లే చూడండి, స్క్రీన్లను మార్చండి, భావాలు చూపండి మరియు ఆపరేటింగ్ మోడ్ మార్చండి.",
    "tour.step2.title": "వాయిస్ & బహుభాషా ఆదేశాలు",
    "tour.step2.body": "English, తెలుగు, మరియు हिन्दी మధ్య ఎప్పుడైనా మారండి. వాయిస్ రికగ్నిషన్ మరియు సమాధానాలు ఈ భాషను ఉపయోగిస్తాయి.",
    "tour.step3.title": "స్టూడియో & MicroSD ఫైళ్లు",
    "tour.step3.body": "160×128 స్క్రీన్లను రూపొందించండి, ఆటోమేషన్లు సృష్టించండి మరియు MicroSD కార్డులోని ఫైళ్లను నిర్వహించండి.",
    "tour.step4.title": "పెయిరింగ్, రిమైండర్లు & రీప్లే",
    "tour.step4.body": "లోబోను కనెక్ట్ చేయడానికి Wi-Fi లేదా పెయిర్ నొక్కండి, సెట్టింగ్‌లలో రిమైండర్లు మార్చండి మరియు ఎప్పుడైనా ఈ టూర్ చూడండి.",
  },
  hi: {
    "brand.companion": "कम्पैनियन",
    "brand.desktopCompanion": "डेस्कटॉप और मोबाइल कम्पैनियन",
    "nav.primaryLabel": "मुख्य नेविगेशन",
    "nav.mobileLabel": "मोबाइल नेविगेशन",
    "nav.home": "होम",
    "nav.studio": "स्टूडियो",
    "nav.files": "फ़ाइलें",
    "nav.voice": "वॉइस",

    "header.wifi": "Wi-Fi",
    "header.wifiTitle": "Wi-Fi और कनेक्शन सेटअप",
    "header.pair": "पेयर",
    "header.language": "भाषा",
    "header.replayTour": "टूर फिर देखें",

    "pill.connected": "कनेक्टेड",
    "pill.pairing": "पेयर हो रहा है...",
    "pill.preview": "प्रीव्यू",
    "pill.notConnected": "कनेक्ट नहीं",
    "pill.wake": "जगाएँ",
    "pill.wakeTitle": "लोबो को जगाएँ या पेट करें",
    "pill.exit": "बाहर",
    "pill.retry": "दोबारा कनेक्ट करें",

    "hub.activeDisplay": "सक्रिय डिस्प्ले",
    "hub.modeOffline": "ऑफ़लाइन",
    "hub.modePreview": "प्रीव्यू",
    "hub.modeConnected": "कनेक्टेड",
    "hub.modeStandalone": "स्टैंडअलोन",
    "hub.toggleOperatingMode": "ऑपरेटिंग मोड बदलें",
    "hub.petLobo": "पेट लोबो",
    "hub.expression": "भाव",
    "hub.showFace": "चेहरा दिखाएँ",
    "hub.sectionScreens": "स्क्रीन",
    "hub.sectionHabits": "आदतें",
    "hub.sectionNotes": "नोट्स",
    "hub.sectionSettings": "सेटिंग्स",
    "hub.dailyHabits": "दैनिक आदतें",
    "hub.done": "पूर्ण",
    "hub.addHabitPlaceholder": "दैनिक कार्य या आदत जोड़ें...",
    "hub.add": "जोड़ें",
    "hub.quickNotes": "त्वरित नोट्स",
    "hub.notesPlaceholder": "लोबो के लिए नोट या रिमाइंडर लिखें...",
    "hub.syncToLobo": "लोबो से सिंक करें",
    "hub.syncing": "सिंक हो रहा है...",
    "hub.wifiNetwork": "Wi-Fi नेटवर्क",
    "hub.wifiDesc": "ब्लूटूथ के ज़रिए लोबो को नया Wi-Fi भेजें",
    "hub.setWifi": "Wi-Fi सेट",
    "hub.firmware": "डिवाइस फ़र्मवेयर",
    "hub.firmwareDesc": "साइन किए गए ओवर-द-एयर अपडेट",
    "hub.update": "अपडेट",
    "hub.moveEarlier": "पहले ले जाएँ",
    "hub.moveLater": "बाद में ले जाएँ",
    "hub.showOnLobo": "लोबो पर दिखाएँ",
    "hub.editInStudio": "स्टूडियो में संपादित करें",
    "hub.removeScreen": "स्क्रीन हटाएँ",
    "hub.deleteHabit": "आदत हटाएँ",

    "settings.languageTitle": "इंटरफ़ेस भाषा",
    "settings.languageDesc": "बिना रीलोड के English, తెలుగు और हिन्दी के बीच बदलें। वॉइस और TTS भी यही लोकेल उपयोग करते हैं।",
    "settings.tourTitle": "ऑनबोर्डिंग टूर",
    "settings.tourDesc": "होम, स्टूडियो, फ़ाइलें, वॉइस और रिमाइंडर का 4-चरण परिचय कभी भी दोबारा देखें।",

    "reminders.title": "रिमाइंडर प्राथमिकताएँ",
    "reminders.intervalLabel": "फ़ोकस / ब्रेक अंतराल (मिनट)",
    "reminders.breakToggle": "ब्रेक रिमाइंडर चालू करें",
    "reminders.summaryToggle": "नोटिफ़िकेशन सारांश चालू करें",
    "reminders.save": "रिमाइंडर सेव करें",
    "reminders.saved": "रिमाइंडर प्राथमिकताएँ सेव हो गईं",

    "studio.automations": "ऑटोमेशन",
    "studio.screenBuilder": "स्क्रीन बिल्डर",
    "studio.notConnectedPair": "कनेक्ट नहीं · पेयर",
    "studio.preview": "प्रीव्यू",
    "studio.undo": "पूर्ववत",
    "studio.redo": "पुनः करें",
    "studio.saveToLobo": "लोबो पर सेव करें",
    "studio.save": "सेव",
    "studio.build": "बनाएँ",
    "studio.promptPlaceholder": "स्क्रीन या बदलाव बताएँ (जैसे बैटरी के साथ पोमोडोरो)...",
    "studio.templates": "टेम्प्लेट",
    "studio.tweaks": "त्वरित बदलाव",
    "studio.history": "इतिहास",
    "studio.slots": "स्लॉट",

    "vault.title": "MicroSD फ़ाइल मैनेजर",
    "vault.mounted": "माउंटेड",
    "vault.previewStorage": "प्रीव्यू स्टोरेज",
    "vault.disconnected": "डिस्कनेक्टेड",
    "vault.upload": "अपलोड",
    "vault.import": "इम्पोर्ट",
    "vault.search": "फ़ाइल नाम से खोजें",
    "vault.refresh": "MicroSD डायरेक्टरी रीफ़्रेश करें",
    "vault.all": "सभी",
    "vault.folders": "फ़ोल्डर",
    "vault.on": "चालू",
    "vault.flat": "फ़्लैट",
    "vault.notConnected": "लोबो कनेक्ट नहीं",
    "vault.notConnectedDesc": "MicroSD फ़ाइलें देखने या भेजने के लिए Wi-Fi या ब्लूटूथ से लोबो जोड़ें।",
    "vault.connect": "कनेक्ट",
    "vault.showOnScreen": "लोबो स्क्रीन पर दिखाएँ",
    "vault.saveToPhone": "फ़ोन में सेव करें",
    "vault.deleteFile": "फ़ाइल हटाएँ",

    "voice.title": "वॉइस और कमांड",
    "voice.subtitleDesktop": "लोबो, विजेट्स या डेस्कटॉप हर्मीस कार्यों के लिए बोलें या टाइप करें",
    "voice.subtitleMobile": "लोबो, विजेट्स या फ़ोन कार्यों के लिए बोलें या टाइप करें",
    "voice.stop": "रोकें",
    "voice.speak": "बोलें",
    "voice.stopMic": "माइक बंद",
    "voice.listening": "सुन रहा है...",
    "voice.stopped": "रुक गया।",
    "voice.running": "चल रहा है...",
    "voice.run": "चलाएँ",
    "voice.examples": "उदाहरण:",
    "voice.apiKeys": "API कुंजियाँ",
    "voice.micAndWake": "माइक और वेक",
    "voice.activity": "गतिविधि",
    "voice.localeLabel": "वॉइस लोकेल",

    "pair.title": "Wi-Fi और कनेक्शन",
    "pair.close": "बंद करें",
    "pair.showPassword": "पासवर्ड दिखाएँ",
    "pair.hidePassword": "पासवर्ड छिपाएँ",

    "tour.badge": "गाइडेड टूर",
    "tour.stepCounter": "चरण {current} / {total}",
    "tour.back": "पीछे",
    "tour.skip": "टूर छोड़ें",
    "tour.next": "आगे",
    "tour.finish": "पूर्ण",
    "tour.close": "टूर बंद करें",
    "tour.step1.title": "लोबो होम में स्वागत है",
    "tour.step1.body": "होम हब से लाइव डिस्प्ले देखें, स्क्रीन बदलें, एक्सप्रेशन आज़माएँ और ऑपरेटिंग मोड स्विच करें।",
    "tour.step2.title": "वॉइस और बहुभाषी कमांड",
    "tour.step2.body": "English, తెలుగు और हिन्दी के बीच कभी भी बदलें। वॉइस पहचान और उत्तर इसी लोकेल का उपयोग करेंगे।",
    "tour.step3.title": "स्टूडियो और MicroSD फ़ाइलें",
    "tour.step3.body": "कस्टम 160×128 स्क्रीन डिज़ाइन करें, ऑटोमेशन बनाएँ और MicroSD कार्ड की फ़ाइलें व्यवस्थित करें।",
    "tour.step4.title": "पेयरिंग, रिमाइंडर और रीप्ले",
    "tour.step4.body": "लोबो को जोड़ने के लिए Wi-Fi या पेयर दबाएँ, सेटिंग्स में रिमाइंडर बदलें और यह 4-चरण टूर कभी भी देखें।",
  },
};

export interface OnboardingTourStep {
  id: string;
  titleKey: TranslationKey;
  bodyKey: TranslationKey;
}

export const ONBOARDING_TOUR_STEPS: readonly OnboardingTourStep[] = [
  { id: "home", titleKey: "tour.step1.title", bodyKey: "tour.step1.body" },
  { id: "voice", titleKey: "tour.step2.title", bodyKey: "tour.step2.body" },
  { id: "studio", titleKey: "tour.step3.title", bodyKey: "tour.step3.body" },
  { id: "reminders", titleKey: "tour.step4.title", bodyKey: "tour.step4.body" },
];

export function normalizeLanguage(raw: string | null | undefined): SupportedLanguage {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (clean.startsWith("te")) return "te";
  if (clean.startsWith("hi")) return "hi";
  return "en";
}

export function getLocaleForLanguage(lang: SupportedLanguage): SpeechLocale {
  return LOCALE_BY_LANGUAGE[lang];
}

export function translate(
  lang: SupportedLanguage,
  key: TranslationKey,
  vars?: Record<string, string | number>
): string {
  const table = TRANSLATIONS[lang];
  let out = table[key] ?? EN_MESSAGES[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

export function readStoredLanguage(): SupportedLanguage {
  try {
    if (typeof globalThis.localStorage === "undefined") return "en";
    return normalizeLanguage(globalThis.localStorage.getItem(I18N_STORAGE_KEY));
  } catch {
    return "en";
  }
}

export function writeStoredLanguage(lang: SupportedLanguage): SupportedLanguage {
  const normalized = normalizeLanguage(lang);
  try {
    if (typeof globalThis.localStorage !== "undefined") {
      globalThis.localStorage.setItem(I18N_STORAGE_KEY, normalized);
    }
  } catch {
    // ignore storage failures
  }
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = normalized;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("lobo:language-changed", { detail: normalized }));
  }
  return normalized;
}

export function readOnboardingCompleted(): boolean {
  try {
    if (typeof globalThis.localStorage === "undefined") return false;
    return globalThis.localStorage.getItem(ONBOARDING_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeOnboardingCompleted(completed = true): void {
  try {
    if (typeof globalThis.localStorage === "undefined") return;
    if (completed) {
      globalThis.localStorage.setItem(ONBOARDING_STORAGE_KEY, "1");
    } else {
      globalThis.localStorage.removeItem(ONBOARDING_STORAGE_KEY);
    }
  } catch {
    // ignore storage failures
  }
}

export function clearOnboardingCompleted(): void {
  writeOnboardingCompleted(false);
}

export function readReminderPreferences(): ReminderPreferences {
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return { ...DEFAULT_REMINDER_PREFERENCES };
    }
    const raw = globalThis.localStorage.getItem(REMINDERS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_REMINDER_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<ReminderPreferences>;
    const interval = Number(parsed.intervalMinutes ?? DEFAULT_REMINDER_PREFERENCES.intervalMinutes);
    return {
      intervalMinutes: Number.isFinite(interval)
        ? Math.min(180, Math.max(5, Math.round(interval)))
        : DEFAULT_REMINDER_PREFERENCES.intervalMinutes,
      breakRemindersEnabled: parsed.breakRemindersEnabled !== false,
      notificationSummaryEnabled: parsed.notificationSummaryEnabled !== false,
    };
  } catch {
    return { ...DEFAULT_REMINDER_PREFERENCES };
  }
}

export function writeReminderPreferences(prefs: ReminderPreferences): ReminderPreferences {
  const clean: ReminderPreferences = {
    intervalMinutes: Number.isFinite(prefs.intervalMinutes)
      ? Math.min(180, Math.max(5, Math.round(prefs.intervalMinutes)))
      : DEFAULT_REMINDER_PREFERENCES.intervalMinutes,
    breakRemindersEnabled: Boolean(prefs.breakRemindersEnabled),
    notificationSummaryEnabled: Boolean(prefs.notificationSummaryEnabled),
  };
  try {
    if (typeof globalThis.localStorage !== "undefined") {
      globalThis.localStorage.setItem(REMINDERS_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // ignore storage failures
  }
  return clean;
}

export interface I18nContextValue {
  language: SupportedLanguage;
  locale: SpeechLocale;
  setLanguage: (lang: SupportedLanguage) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

const DEFAULT_CONTEXT_VALUE: I18nContextValue = {
  language: "en",
  locale: "en-US",
  setLanguage: () => {},
  t: (key, vars) => translate("en", key, vars),
};

const I18nContext = createContext<I18nContextValue>(DEFAULT_CONTEXT_VALUE);

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [language, setLanguageState] = useState<SupportedLanguage>(() => readStoredLanguage());

  useEffect(() => {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = language;
    }
  }, [language]);

  const setLanguage = useCallback((next: SupportedLanguage) => {
    const normalized = writeStoredLanguage(next);
    setLanguageState(normalized);
  }, []);

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) => translate(language, key, vars),
    [language]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      locale: getLocaleForLanguage(language),
      setLanguage,
      t,
    }),
    [language, setLanguage, t]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function requestReplayOnboardingTour(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(REPLAY_TOUR_EVENT));
  }
}
