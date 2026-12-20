/**
 * LOBO Desktop Companion UI — Internationalization (en / te / hi)
 * Supports instant live switching without page reload, localStorage persistence,
 * and backend sync via POST /api/settings.
 */

export const SUPPORTED_LANGUAGES = ["en", "te", "hi"];
export const UI_LANG_STORAGE_KEY = "lobo_ui_language";

export const LOCALE_MAP = {
  en: "en-US",
  te: "te-IN",
  hi: "hi-IN",
};

export const LANGUAGE_LABELS = {
  en: "English",
  te: "తెలుగు",
  hi: "हिन्दी",
};

export const TRANSLATIONS = {
  en: {
    "brand.subtitle": "Desktop Companion",
    "nav.agentic": "Agentic Mode",
    "nav.widgets": "Widgets & Automations",
    "nav.island": "Island",
    "nav.sd": "SD Files",
    "nav.settings": "Settings",
    "header.language": "Language",
    "header.replayTour": "Replay Tour",
    "header.petWake": "Pet / Wake",
    "header.esp32Offline": "ESP32: Offline",
    "header.esp32Online": "ESP32: Online",
    "status.connecting": "Connecting...",
    "status.connected": "Connected",
    "status.offline": "Offline",
    "status.ready": "Ready",
    "status.listening": "Listening...",
    "status.phoneDirect": "Phone Direct",
    "status.phoneBrowser": "Phone Mode (Browser)",
    "status.esp32Waiting": "Offline / Waiting",
    "status.esp32Online": "Online (Port 8443 Connected)",
    "status.esp32WaitPort": "Waiting for physical hardware on port 8443...",

    "face.title": "Robot Face Expression",
    "emotion.IDLE": "Idle",
    "emotion.HAPPY": "Happy",
    "emotion.CURIOUS": "Curious",
    "emotion.SLEEPY": "Sleepy",
    "emotion.FOCUSED": "Focused",
    "emotion.SPEAKING": "Speaking",
    "emotion.ALERT": "Alert",

    "ears.title": "Hardware Touch Controls (Ears)",
    "ears.leftTitle": "LEFT EAR (GPIO 1)",
    "ears.leftDesc": "Deny 2FA / Push-to-Talk",
    "ears.rightTitle": "RIGHT EAR (GPIO 2)",
    "ears.rightDesc": "Approve 2FA / Pet Robot",

    "gateway.title": "BrainBus & Hardware Gateway",
    "gateway.wsBus": "WebSocket Bus:",
    "gateway.esp32Port": "ESP32 Hardware Port:",
    "gateway.esp32Status": "ESP32 Device Status:",
    "gateway.security": "Touch 2FA Security:",

    "security.title": "Physical Touch 2FA Required",
    "security.actionTitle": "Approve Action",
    "security.actionDesc": "Hermes Agent requested execution of a Tier-3 action.",
    "security.hint": "Tap Right Ear on physical ESP32 to Approve, or Left Ear to Deny.",
    "security.deny": "Deny Action",
    "security.approve": "Approve Action",

    "voice.taskPlaceholder": "Give Hermes a task (e.g. 'List files in my folder', 'Check system status')...",
    "voice.pttTitle": "Push-to-Talk (Hold or click to speak)",
    "voice.sendTitle": "Send Task",
    "voice.micSource": "Mic Source:",
    "voice.micAuto": "Auto",
    "voice.micPhone": "Phone Mic",
    "voice.micEsp32": "ESP32 Mic",
    "voice.hintAutoPhone": "Auto → Phone Mic",
    "voice.hintAutoEsp32": "Auto → ESP32 Mic",
    "voice.hintPhoneForced": "Phone Mic forced (Android STT)",
    "voice.hintEsp32Online": "ESP32 Mic (INMP441)",
    "voice.hintEsp32Offline": "ESP32 Offline",

    "feed.title": "Live Transcript & Event Stream",
    "feed.clear": "Clear Feed",
    "feed.welcome": "LOBO Agentic Mode ready. Laptop-run Hermes + Kokoro 24 kHz TTS active.",

    "islandBanner.title": "Windows Dynamic Island (Live Preview on Linux)",
    "islandBanner.desc": "Customize Windows notch geometry, mini Robot Face, opacity, and live :8765 sync.",
    "islandBanner.open": "Open Island Customizer →",

    "island.title": "Windows Dynamic Island (Live Preview on Linux)",
    "island.testBtn": "Test Notification / Expand",
    "island.layoutTitle": "Status, Layout & Position",
    "island.styleTitle": "Visual Style & Smart Features",
    "island.enabled": "Enable Windows Dynamic Island (show floating notch overlay)",
    "island.alwaysOnTop": "Always on Top (keep notch above full-screen windows)",
    "island.clickThrough": "Click-through when idle (transparent mouse pass-through around pill)",
    "island.position": "Position",
    "island.sizePreset": "Size Preset",
    "island.accentColor": "Accent Color",
    "island.save": "Save & Broadcast to Windows Island",
    "island.reset": "Reset",

    "widgets.buildTitle": "Build Widget with Hermes",
    "widgets.examples": "Example Prompts:",
    "widgets.promptLabel": "Describe Your Custom Widget",
    "widgets.promptPlaceholder": "e.g. Create a live stock candlestick chart widget for AAPL...",
    "widgets.refreshLabel": "Laptop Refresh Interval",
    "widgets.generate": "Build Widget with Hermes",
    "widgets.showFace": "Show Robot Face",
    "widgets.savedTitle": "Laptop Custom Widgets (data/custom_widgets/)",
    "widgets.previewTitle": "ST7735 160×128 JSON Primitive Stream Preview",
    "widgets.autoTitle": "Laptop Automations & Scheduler",
    "widgets.autoPromptLabel": "Create Custom Automation with Hermes",
    "widgets.autoBuild": "Build Job",

    "sd.title": "MicroSD Card Pocket Vault (All File Types)",
    "sd.syncBtn": "Sync to ESP32 SD",
    "sd.dropTitle": "Drag & Drop any file here, or click to upload",
    "sd.dropSub": "Supports all file types (*/*)",
    "sd.colFilename": "Filename",
    "sd.colSize": "Size",
    "sd.colModified": "Modified",
    "sd.colStatus": "Sync Status",
    "sd.colActions": "Actions",
    "sd.saveFile": "Save File",
    "sd.close": "Close",

    "settings.llmTitle": "Hermes LLM Provider & Model",
    "settings.provider": "Provider",
    "settings.model": "Model",
    "settings.fetchModels": "Fetch Live Models",
    "settings.customModelPlaceholder": "Or type custom model name...",
    "settings.apiKey": "API Key (Isolated per Provider)",
    "settings.apiKeyPlaceholder": "Enter API key for selected provider...",
    "settings.apiKeyNotice": "Keys are never saved in browser localStorage. Laptop mode stores secrets in backend .env; web phone mode keeps keys in session memory only.",
    "settings.keyConfigured": "Configured",
    "settings.keyNotSet": "Not set",
    "settings.show": "Show",
    "settings.hide": "Hide",
    "settings.baseUrl": "Base URL (OpenAI-compatible)",
    "settings.testKey": "Test API Key",
    "settings.saveLlm": "Save to .env & Hot-Reload",

    "settings.connTitle": "Connection Mode & Robot Wi-Fi",
    "settings.modeLabel": "Brain Runtime Mode",
    "settings.micLabel": "Mic Source (Push-to-Talk)",
    "settings.brainHost": "Brain Host IP (Laptop Mode)",
    "settings.apply": "Apply",
    "settings.wifiSetup": "Robot Wi-Fi Setup (LOBO-SETUP)",
    "settings.overlayPerm": "App Overlay Permission",
    "settings.connect": "Connect",

    "settings.voiceTitle": "Kokoro ONNX v1.0 Neural Voice",
    "settings.activeEngine": "Active Voice Engine:",
    "settings.ttsLang": "Supported Language (Kokoro v1.0)",
    "settings.ttsVoice": "Kokoro Speaker Voice",
    "settings.previewText": "Test Phrase",
    "settings.testVoice": "Test Voice",
    "settings.audioOutput": "Live 24 kHz Spoken Audio Output",
    "settings.autoPlay": "Automatically play clean 24 kHz Kokoro audio when Hermes replies",
    "settings.saveVoice": "Save Voice Settings",

    "settings.langTitle": "Interface Language",
    "settings.langLabel": "Display Language",
    "settings.langDesc": "Updates labels live without reload and syncs preference to backend settings.",

    "reminders.title": "Reminder Preferences",
    "reminders.intervalLabel": "Focus / Break Interval (minutes)",
    "reminders.breakToggle": "Enable break reminders",
    "reminders.summaryToggle": "Enable notification summaries",
    "reminders.save": "Save Reminders",
    "reminders.savedLocal": "Saved reminder preferences locally (backend offline).",
    "reminders.savedSynced": "Reminder preferences saved and synced to backend.",

    "tour.badge": "GUIDED TOUR",
    "tour.stepCounter": "Step {current} of {total}",
    "tour.back": "Back",
    "tour.skip": "Skip Tour",
    "tour.next": "Next",
    "tour.finish": "Finish",
    "tour.close": "Close tour",
    "tour.replayLabel": "Need a refresher? Replay the 4-step walkthrough anytime.",
    "tour.step1.title": "Welcome to Lobo Companion",
    "tour.step1.body": "Monitor the live 60 FPS robot face, trigger emotions, and test the left/right hardware ear sensors right from Agentic Mode.",
    "tour.step2.title": "Voice & Push-to-Talk Controls",
    "tour.step2.body": "Type commands or tap the microphone button to trigger LISTENING state immediately. Switch between Auto, Phone Mic, and ESP32 Mic.",
    "tour.step3.title": "Widgets, Island & SD Pocket Vault",
    "tour.step3.body": "Create custom 160×128 widgets and automations with Hermes, preview the Dynamic Island overlay, and manage MicroSD files.",
    "tour.step4.title": "Languages, Reminders & Key Safety",
    "tour.step4.body": "Switch between English, తెలుగు, and हिन्दी live, configure focus/break reminders, and keep API keys safely in backend .env or session memory.",

    "wifi.title": "Robot Wi-Fi Setup (Zero-Reflash NVS)",
    "wifi.ssid": "2.4 GHz Hotspot / Wi-Fi SSID",
    "wifi.password": "Hotspot Password",
    "wifi.save": "Save to Robot (192.168.4.1)",
    "common.close": "Close",
  },
  te: {
    "brand.subtitle": "డెస్క్‌టాప్ కంపానియన్",
    "nav.agentic": "ఏజెంటిక్ మోడ్",
    "nav.widgets": "విడ్జెట్‌లు & ఆటోమేషన్లు",
    "nav.island": "ఐలాండ్",
    "nav.sd": "SD ఫైళ్లు",
    "nav.settings": "సెట్టింగ్‌లు",
    "header.language": "భాష",
    "header.replayTour": "టూర్ మళ్లీ చూడండి",
    "header.petWake": "పెట్ / మేల్కొలపండి",
    "header.esp32Offline": "ESP32: ఆఫ్‌లైన్",
    "header.esp32Online": "ESP32: ఆన్‌లైన్",
    "status.connecting": "కనెక్ట్ అవుతోంది...",
    "status.connected": "కనెక్ట్ అయింది",
    "status.offline": "ఆఫ్‌లైన్",
    "status.ready": "సిద్ధంగా ఉంది",
    "status.listening": "వింటోంది...",
    "status.phoneDirect": "ఫోన్ డైరెక్ట్",
    "status.phoneBrowser": "ఫోన్ మోడ్ (బ్రౌజర్)",
    "status.esp32Waiting": "ఆఫ్‌లైన్ / వేచి ఉంది",
    "status.esp32Online": "ఆన్‌లైన్ (పోర్ట్ 8443 కనెక్ట్)",
    "status.esp32WaitPort": "పోర్ట్ 8443 పై హార్డ్‌వేర్ కోసం వేచి ఉంది...",

    "face.title": "రోబోట్ ముఖ భావాలు",
    "emotion.IDLE": "సాధారణ",
    "emotion.HAPPY": "సంతోషం",
    "emotion.CURIOUS": "ఆసక్తి",
    "emotion.SLEEPY": "నిద్ర",
    "emotion.FOCUSED": "దృష్టి",
    "emotion.SPEAKING": "మాట్లాడుతోంది",
    "emotion.ALERT": "అలర్ట్",

    "ears.title": "హార్డ్‌వేర్ టచ్ కంట్రోల్స్ (చెవులు)",
    "ears.leftTitle": "ఎడమ చెవి (GPIO 1)",
    "ears.leftDesc": "2FA తిరస్కరించు / పుష్-టు-టాక్",
    "ears.rightTitle": "కుడి చెవి (GPIO 2)",
    "ears.rightDesc": "2FA ఆమోదించు / పెట్ రోబోట్",

    "gateway.title": "బ్రెయిన్‌బస్ & హార్డ్‌వేర్ గేట్‌వే",
    "gateway.wsBus": "వెబ్‌సాకెట్ బస్:",
    "gateway.esp32Port": "ESP32 హార్డ్‌వేర్ పోర్ట్:",
    "gateway.esp32Status": "ESP32 పరికర స్థితి:",
    "gateway.security": "టచ్ 2FA భద్రత:",

    "security.title": "భౌతిక టచ్ 2FA అవసరం",
    "security.actionTitle": "చర్యను ఆమోదించండి",
    "security.actionDesc": "హెర్మెస్ ఏజెంట్ Tier-3 చర్య కోసం అనుమతి కోరుతోంది.",
    "security.hint": "ఆమోదించడానికి కుడి చెవిని, తిరస్కరించడానికి ఎడమ చెవిని తాకండి.",
    "security.deny": "తిరస్కరించు",
    "security.approve": "ఆమోదించు",

    "voice.taskPlaceholder": "హెర్మెస్‌కు పని చెప్పండి (ఉదా. 'నా ఫోల్డర్‌లోని ఫైళ్లను చూపు')...",
    "voice.pttTitle": "మాట్లాడటానికి నొక్కండి (పుష్-టు-టాక్)",
    "voice.sendTitle": "పనిని పంపు",
    "voice.micSource": "మైక్ మూలం:",
    "voice.micAuto": "ఆటో",
    "voice.micPhone": "ఫోన్ మైక్",
    "voice.micEsp32": "ESP32 మైక్",
    "voice.hintAutoPhone": "ఆటో → ఫోన్ మైక్",
    "voice.hintAutoEsp32": "ఆటో → ESP32 మైక్",
    "voice.hintPhoneForced": "ఫోన్ మైక్ ఎంపికైంది (Android STT)",
    "voice.hintEsp32Online": "ESP32 మైక్ (INMP441)",
    "voice.hintEsp32Offline": "ESP32 ఆఫ్‌లైన్",

    "feed.title": "లైవ్ ట్రాన్‌స్క్రిప్ట్ & ఈవెంట్ స్ట్రీమ్",
    "feed.clear": "ఫీడ్ క్లియర్ చేయండి",
    "feed.welcome": "LOBO ఏజెంటిక్ మోడ్ సిద్ధంగా ఉంది. హెర్మెస్ + Kokoro 24 kHz TTS యాక్టివ్.",

    "islandBanner.title": "విండోస్ డైనమిక్ ఐలాండ్ (లైవ్ ప్రివ్యూ)",
    "islandBanner.desc": "నాచ్ పరిమాణం, చిన్న రోబోట్ ముఖం, పారదర్శకత మరియు :8765 సింక్ మార్చండి.",
    "islandBanner.open": "ఐలాండ్ కస్టమైజర్ తెరవండి →",

    "island.title": "విండోస్ డైనమిక్ ఐలాండ్ (లైవ్ ప్రివ్యూ)",
    "island.testBtn": "నోటిఫికేషన్ పరీక్షించండి",
    "island.layoutTitle": "స్థితి, లేఅవుట్ & స్థానం",
    "island.styleTitle": "విజువల్ స్టైల్ & స్మార్ట్ ఫీచర్లు",
    "island.enabled": "విండోస్ డైనమిక్ ఐలాండ్ ప్రారంభించండి",
    "island.alwaysOnTop": "ఎల్లప్పుడూ పైన ఉంచండి",
    "island.clickThrough": "ఖాళీగా ఉన్నప్పుడు క్లిక్-త్రూ",
    "island.position": "స్థానం",
    "island.sizePreset": "పరిమాణం",
    "island.accentColor": "అక్సెంట్ రంగు",
    "island.save": "సేవ్ చేసి ఐలాండ్‌కు పంపండి",
    "island.reset": "రీసెట్",

    "widgets.buildTitle": "హెర్మెస్‌తో విడ్జెట్ రూపొందించండి",
    "widgets.examples": "ఉదాహరణ ప్రాంప్ట్‌లు:",
    "widgets.promptLabel": "మీ కస్టమ్ విడ్జెట్‌ను వివరించండి",
    "widgets.promptPlaceholder": "ఉదా. AAPL కోసం లైవ్ స్టాక్ క్యాండిల్‌స్టిక్ చార్ట్ విడ్జెట్...",
    "widgets.refreshLabel": "రిఫ్రెష్ విరామం",
    "widgets.generate": "విడ్జెట్ రూపొందించండి",
    "widgets.showFace": "రోబోట్ ముఖం చూపు",
    "widgets.savedTitle": "సేవ్ చేసిన విడ్జెట్‌లు (data/custom_widgets/)",
    "widgets.previewTitle": "ST7735 160×128 ప్రివ్యూ",
    "widgets.autoTitle": "ల్యాప్‌టాప్ ఆటోమేషన్లు & షెడ్యూలర్",
    "widgets.autoPromptLabel": "హెర్మెస్‌తో కొత్త ఆటోమేషన్ రూపొందించండి",
    "widgets.autoBuild": "జాబ్ రూపొందించు",

    "sd.title": "MicroSD పాకెట్ వాల్ట్ (అన్ని ఫైల్ రకాలు)",
    "sd.syncBtn": "ESP32 SD కు సింక్ చేయండి",
    "sd.dropTitle": "ఫైళ్లను ఇక్కడ డ్రాగ్ & డ్రాప్ చేయండి లేదా అప్‌లోడ్ చేయండి",
    "sd.dropSub": "అన్ని ఫైల్ రకాలకు మద్దతు (*/*)",
    "sd.colFilename": "ఫైల్ పేరు",
    "sd.colSize": "పరిమాణం",
    "sd.colModified": "మార్చిన సమయం",
    "sd.colStatus": "సింక్ స్థితి",
    "sd.colActions": "చర్యలు",
    "sd.saveFile": "ఫైల్ సేవ్ చేయండి",
    "sd.close": "మూసివేయండి",

    "settings.llmTitle": "హెర్మెస్ LLM ప్రొవైడర్ & మోడల్",
    "settings.provider": "ప్రొవైడర్",
    "settings.model": "మోడల్",
    "settings.fetchModels": "లైవ్ మోడళ్లు తీసుకురా",
    "settings.customModelPlaceholder": "లేదా కస్టమ్ మోడల్ పేరు టైప్ చేయండి...",
    "settings.apiKey": "API కీ (ప్రొవైడర్ వారీగా)",
    "settings.apiKeyPlaceholder": "ఎంచుకున్న ప్రొవైడర్ API కీ ఇవ్వండి...",
    "settings.apiKeyNotice": "API కీలు బ్రౌజర్ localStorage లో ఎప్పుడూ సేవ్ కావు. ల్యాప్‌టాప్ మోడ్ .env లో భద్రపరుస్తుంది; వెబ్ ఫోన్ మోడ్ సెషన్ మెమరీలో మాత్రమే ఉంచుతుంది.",
    "settings.keyConfigured": "సెట్ అయింది",
    "settings.keyNotSet": "సెట్ కాలేదు",
    "settings.show": "చూపు",
    "settings.hide": "దాచు",
    "settings.baseUrl": "బేస్ URL (OpenAI-compatible)",
    "settings.testKey": "API కీ పరీక్షించండి",
    "settings.saveLlm": ".env లో సేవ్ చేసి రీలోడ్ చేయండి",

    "settings.connTitle": "కనెక్షన్ మోడ్ & రోబోట్ Wi-Fi",
    "settings.modeLabel": "బ్రెయిన్ రన్‌టైమ్ మోడ్",
    "settings.micLabel": "మైక్ మూలం (పుష్-టు-టాక్)",
    "settings.brainHost": "బ్రెయిన్ హోస్ట్ IP (ల్యాప్‌టాప్ మోడ్)",
    "settings.apply": "వర్తింపజేయి",
    "settings.wifiSetup": "రోబోట్ Wi-Fi సెటప్ (LOBO-SETUP)",
    "settings.overlayPerm": "యాప్ ఓవర్‌లే అనుమతి",
    "settings.connect": "కనెక్ట్",

    "settings.voiceTitle": "Kokoro ONNX v1.0 న్యూరల్ వాయిస్",
    "settings.activeEngine": "యాక్టివ్ వాయిస్ ఇంజిన్:",
    "settings.ttsLang": "మద్దతు గల భాష (Kokoro v1.0)",
    "settings.ttsVoice": "Kokoro స్పీకర్ వాయిస్",
    "settings.previewText": "పరీక్షా వాక్యం",
    "settings.testVoice": "వాయిస్ పరీక్షించండి",
    "settings.audioOutput": "లైవ్ 24 kHz ఆడియో అవుట్‌పుట్",
    "settings.autoPlay": "హెర్మెస్ స్పందించినప్పుడు 24 kHz Kokoro ఆడియోను ఆటోమేటిక్‌గా ప్లే చేయి",
    "settings.saveVoice": "వాయిస్ సెట్టింగ్‌లు సేవ్ చేయండి",

    "settings.langTitle": "ఇంటర్‌ఫేస్ భాష",
    "settings.langLabel": "ప్రదర్శన భాష",
    "settings.langDesc": "పేజీ రీలోడ్ లేకుండానే వెంటనే భాష మారుతుంది మరియు బ్యాకెండ్‌కు సింక్ అవుతుంది.",

    "reminders.title": "రిమైండర్ ప్రాధాన్యతలు",
    "reminders.intervalLabel": "ఫోకస్ / విరామ సమయం (నిమిషాలు)",
    "reminders.breakToggle": "విరామ రిమైండర్‌లను ప్రారంభించండి",
    "reminders.summaryToggle": "నోటిఫికేషన్ సారాంశాలను ప్రారంభించండి",
    "reminders.save": "రిమైండర్లు సేవ్ చేయండి",
    "reminders.savedLocal": "రిమైండర్ సెట్టింగ్‌లు లోకల్‌గా సేవ్ అయ్యాయి (బ్యాకెండ్ ఆఫ్‌లైన్).",
    "reminders.savedSynced": "రిమైండర్ సెట్టింగ్‌లు సేవ్ అయి బ్యాకెండ్‌కు సింక్ అయ్యాయి.",

    "tour.badge": "మార్గదర్శిని",
    "tour.stepCounter": "దశ {current} / {total}",
    "tour.back": "వెనుకకు",
    "tour.skip": "టూర్ దాటవేయి",
    "tour.next": "తదుపరి",
    "tour.finish": "పూర్తయింది",
    "tour.close": "టూర్ మూసివేయి",
    "tour.replayLabel": "మళ్లీ చూడాలా? ఈ 4-దశల టూర్‌ను ఎప్పుడైనా ప్రారంభించవచ్చు.",
    "tour.step1.title": "లోబో కంపానియన్‌కు స్వాగతం",
    "tour.step1.body": "60 FPS రోబోట్ ముఖాన్ని చూడండి, భావాలను మార్చండి మరియు ఎడమ/కుడి చెవి సెన్సార్లను ఏజెంటిక్ మోడ్ నుండి పరీక్షించండి.",
    "tour.step2.title": "వాయిస్ & పుష్-టు-టాక్",
    "tour.step2.body": "ఆదేశాలు టైప్ చేయండి లేదా మైక్ బటన్‌ను నొక్కి వెంటనే LISTENING స్థితిలోకి వెళ్లండి. ఆటో, ఫోన్ మైక్, ESP32 మైక్ మధ్య మారండి.",
    "tour.step3.title": "విడ్జెట్‌లు, ఐలాండ్ & SD వాల్ట్",
    "tour.step3.body": "హెర్మెస్‌తో 160×128 విడ్జెట్‌లు మరియు ఆటోమేషన్లు రూపొందించండి, డైనమిక్ ఐలాండ్ ప్రివ్యూ చూడండి, MicroSD ఫైళ్లను నిర్వహించండి.",
    "tour.step4.title": "భాషలు, రిమైండర్లు & కీ భద్రత",
    "tour.step4.body": "English, తెలుగు, మరియు हिन्दी మధ్య వెంటనే మారండి, విరామ రిమైండర్లు సెట్ చేయండి మరియు API కీలను సురక్షితంగా ఉంచండి.",

    "wifi.title": "రోబోట్ Wi-Fi సెటప్ (NVS)",
    "wifi.ssid": "2.4 GHz హాట్‌స్పాట్ / Wi-Fi పేరు (SSID)",
    "wifi.password": "హాట్‌స్పాట్ పాస్‌వర్డ్",
    "wifi.save": "రోబోట్‌లో సేవ్ చేయండి (192.168.4.1)",
    "common.close": "మూసివేయండి",
  },
  hi: {
    "brand.subtitle": "डेस्कटॉप कम्पैनियन",
    "nav.agentic": "एजेंटिक मोड",
    "nav.widgets": "विजेट्स और ऑटोमेशन",
    "nav.island": "आइलैंड",
    "nav.sd": "SD फ़ाइलें",
    "nav.settings": "सेटिंग्स",
    "header.language": "भाषा",
    "header.replayTour": "टूर फिर देखें",
    "header.petWake": "पेट / जगाएँ",
    "header.esp32Offline": "ESP32: ऑफ़लाइन",
    "header.esp32Online": "ESP32: ऑनलाइन",
    "status.connecting": "कनेक्ट हो रहा है...",
    "status.connected": "कनेक्टेड",
    "status.offline": "ऑफ़लाइन",
    "status.ready": "तैयार",
    "status.listening": "सुन रहा है...",
    "status.phoneDirect": "फ़ोन डायरेक्ट",
    "status.phoneBrowser": "फ़ोन मोड (ब्राउज़र)",
    "status.esp32Waiting": "ऑफ़लाइन / प्रतीक्षारत",
    "status.esp32Online": "ऑनलाइन (पोर्ट 8443 कनेक्टेड)",
    "status.esp32WaitPort": "पोर्ट 8443 पर हार्डवेयर की प्रतीक्षा...",

    "face.title": "रोबोट फ़ेस एक्सप्रेशन",
    "emotion.IDLE": "शांत",
    "emotion.HAPPY": "खुश",
    "emotion.CURIOUS": "जिज्ञासु",
    "emotion.SLEEPY": "नींद",
    "emotion.FOCUSED": "केंद्रित",
    "emotion.SPEAKING": "बोल रहा",
    "emotion.ALERT": "अलर्ट",

    "ears.title": "हार्डवेयर टच कंट्रोल (कान)",
    "ears.leftTitle": "बायाँ कान (GPIO 1)",
    "ears.leftDesc": "2FA अस्वीकार / पुश-टू-टॉक",
    "ears.rightTitle": "दायाँ कान (GPIO 2)",
    "ears.rightDesc": "2FA स्वीकार / पेट रोबोट",

    "gateway.title": "ब्रेनबस और हार्डवेयर गेटवे",
    "gateway.wsBus": "वेबसॉकेट बस:",
    "gateway.esp32Port": "ESP32 हार्डवेयर पोर्ट:",
    "gateway.esp32Status": "ESP32 डिवाइस स्थिति:",
    "gateway.security": "टच 2FA सुरक्षा:",

    "security.title": "भौतिक टच 2FA आवश्यक",
    "security.actionTitle": "कार्रवाई स्वीकार करें",
    "security.actionDesc": "हर्मीस एजेंट ने Tier-3 कार्रवाई के लिए अनुमति माँगी है।",
    "security.hint": "स्वीकार करने के लिए दायाँ कान, अस्वीकार करने के लिए बायाँ कान छुएँ।",
    "security.deny": "अस्वीकार करें",
    "security.approve": "स्वीकार करें",

    "voice.taskPlaceholder": "हर्मीस को कार्य दें (जैसे 'मेरे फ़ोल्डर की फ़ाइलें दिखाएँ')...",
    "voice.pttTitle": "बोलने के लिए दबाएँ (पुश-टू-टॉक)",
    "voice.sendTitle": "कार्य भेजें",
    "voice.micSource": "माइक स्रोत:",
    "voice.micAuto": "ऑटो",
    "voice.micPhone": "फ़ोन माइक",
    "voice.micEsp32": "ESP32 माइक",
    "voice.hintAutoPhone": "ऑटो → फ़ोन माइक",
    "voice.hintAutoEsp32": "ऑटो → ESP32 माइक",
    "voice.hintPhoneForced": "फ़ोन माइक सक्रिय (Android STT)",
    "voice.hintEsp32Online": "ESP32 माइक (INMP441)",
    "voice.hintEsp32Offline": "ESP32 ऑफ़लाइन",

    "feed.title": "लाइव ट्रांसक्रिप्ट और इवेंट स्ट्रीम",
    "feed.clear": "फ़ीड साफ़ करें",
    "feed.welcome": "LOBO एजेंटिक मोड तैयार है। लैपटॉप हर्मीस + Kokoro 24 kHz TTS सक्रिय।",

    "islandBanner.title": "विंडोज़ डायनेमिक आइलैंड (लाइव प्रीव्यू)",
    "islandBanner.desc": "नॉच आकार, मिनी रोबोट फ़ेस, पारदर्शिता और :8765 सिंक बदलें।",
    "islandBanner.open": "आइलैंड कस्टमाइज़र खोलें →",

    "island.title": "विंडोज़ डायनेमिक आइलैंड (लाइव प्रीव्यू)",
    "island.testBtn": "नोटिफ़िकेशन टेस्ट करें",
    "island.layoutTitle": "स्थिति, लेआउट और स्थान",
    "island.styleTitle": "विज़ुअल स्टाइल और स्मार्ट फ़ीचर",
    "island.enabled": "विंडोज़ डायनेमिक आइलैंड चालू करें",
    "island.alwaysOnTop": "हमेशा ऊपर रखें",
    "island.clickThrough": "निष्क्रिय रहने पर क्लिक-थ्रू",
    "island.position": "स्थान",
    "island.sizePreset": "आकार प्रीसेट",
    "island.accentColor": "एक्सेंट रंग",
    "island.save": "सेव करें और आइलैंड पर भेजें",
    "island.reset": "रीसेट",

    "widgets.buildTitle": "हर्मीस से विजेट बनाएँ",
    "widgets.examples": "उदाहरण प्रॉम्प्ट:",
    "widgets.promptLabel": "अपना कस्टम विजेट बताएँ",
    "widgets.promptPlaceholder": "जैसे AAPL का लाइव स्टॉक कैंडलस्टिक चार्ट विजेट बनाएँ...",
    "widgets.refreshLabel": "रिफ़्रेश अंतराल",
    "widgets.generate": "विजेट बनाएँ",
    "widgets.showFace": "रोबोट फ़ेस दिखाएँ",
    "widgets.savedTitle": "सेव विजेट्स (data/custom_widgets/)",
    "widgets.previewTitle": "ST7735 160×128 प्रीव्यू",
    "widgets.autoTitle": "लैपटॉप ऑटोमेशन और शेड्यूलर",
    "widgets.autoPromptLabel": "हर्मीस से नया ऑटोमेशन बनाएँ",
    "widgets.autoBuild": "जॉब बनाएँ",

    "sd.title": "MicroSD पॉकेट वॉल्ट (सभी फ़ाइल प्रकार)",
    "sd.syncBtn": "ESP32 SD से सिंक करें",
    "sd.dropTitle": "कोई भी फ़ाइल यहाँ ड्रैग और ड्रॉप करें या क्लिक करें",
    "sd.dropSub": "सभी फ़ाइल प्रकार समर्थित (*/*)",
    "sd.colFilename": "फ़ाइल नाम",
    "sd.colSize": "आकार",
    "sd.colModified": "संशोधित",
    "sd.colStatus": "सिंक स्थिति",
    "sd.colActions": "क्रियाएँ",
    "sd.saveFile": "फ़ाइल सेव करें",
    "sd.close": "बंद करें",

    "settings.llmTitle": "हर्मीस LLM प्रदाता और मॉडल",
    "settings.provider": "प्रदाता",
    "settings.model": "मॉडल",
    "settings.fetchModels": "लाइव मॉडल लाएँ",
    "settings.customModelPlaceholder": "या कस्टम मॉडल नाम लिखें...",
    "settings.apiKey": "API कुंजी (प्रदाता अनुसार)",
    "settings.apiKeyPlaceholder": "चुने गए प्रदाता की API कुंजी दर्ज करें...",
    "settings.apiKeyNotice": "API कुंजियाँ ब्राउज़र localStorage में कभी सेव नहीं होतीं। लैपटॉप मोड इन्हें बैकएंड .env में रखता है; वेब फ़ोन मोड केवल सेशन मेमोरी में।",
    "settings.keyConfigured": "सेट है",
    "settings.keyNotSet": "सेट नहीं",
    "settings.show": "दिखाएँ",
    "settings.hide": "छिपाएँ",
    "settings.baseUrl": "बेस URL (OpenAI-compatible)",
    "settings.testKey": "API कुंजी जाँचें",
    "settings.saveLlm": ".env में सेव और रीलोड करें",

    "settings.connTitle": "कनेक्शन मोड और रोबोट Wi-Fi",
    "settings.modeLabel": "ब्रेन रनटाइम मोड",
    "settings.micLabel": "माइक स्रोत (पुश-टू-टॉक)",
    "settings.brainHost": "ब्रेन होस्ट IP (लैपटॉप मोड)",
    "settings.apply": "लागू करें",
    "settings.wifiSetup": "रोबोट Wi-Fi सेटअप (LOBO-SETUP)",
    "settings.overlayPerm": "ऐप ओवरले अनुमति",
    "settings.connect": "कनेक्ट",

    "settings.voiceTitle": "Kokoro ONNX v1.0 न्यूरल वॉइस",
    "settings.activeEngine": "सक्रिय वॉइस इंजन:",
    "settings.ttsLang": "समर्थित भाषा (Kokoro v1.0)",
    "settings.ttsVoice": "Kokoro स्पीकर वॉइस",
    "settings.previewText": "परीक्षण वाक्य",
    "settings.testVoice": "वॉइस जाँचें",
    "settings.audioOutput": "लाइव 24 kHz ऑडियो आउटपुट",
    "settings.autoPlay": "हर्मीस उत्तर देते ही 24 kHz Kokoro ऑडियो अपने-आप चलाएँ",
    "settings.saveVoice": "वॉइस सेटिंग्स सेव करें",

    "settings.langTitle": "इंटरफ़ेस भाषा",
    "settings.langLabel": "प्रदर्शन भाषा",
    "settings.langDesc": "बिना रीलोड के तुरंत भाषा बदलती है और बैकएंड सेटिंग्स में सिंक होती है।",

    "reminders.title": "रिमाइंडर प्राथमिकताएँ",
    "reminders.intervalLabel": "फ़ोकस / ब्रेक अंतराल (मिनट)",
    "reminders.breakToggle": "ब्रेक रिमाइंडर चालू करें",
    "reminders.summaryToggle": "नोटिफ़िकेशन सारांश चालू करें",
    "reminders.save": "रिमाइंडर सेव करें",
    "reminders.savedLocal": "रिमाइंडर प्राथमिकताएँ लोकल सेव हो गईं (बैकएंड ऑफ़लाइन)।",
    "reminders.savedSynced": "रिमाइंडर प्राथमिकताएँ सेव और बैकएंड से सिंक हो गईं।",

    "tour.badge": "गाइडेड टूर",
    "tour.stepCounter": "चरण {current} / {total}",
    "tour.back": "पीछे",
    "tour.skip": "टूर छोड़ें",
    "tour.next": "आगे",
    "tour.finish": "पूर्ण",
    "tour.close": "टूर बंद करें",
    "tour.replayLabel": "फिर देखना है? यह 4-चरण टूर कभी भी दोबारा चलाएँ।",
    "tour.step1.title": "लोबो कम्पैनियन में स्वागत है",
    "tour.step1.body": "लाइव 60 FPS रोबोट फ़ेस देखें, भाव बदलें और एजेंटिक मोड से बाएँ/दाएँ कान के टच सेंसर आज़माएँ।",
    "tour.step2.title": "वॉइस और पुश-टू-टॉक",
    "tour.step2.body": "कमांड टाइप करें या माइक दबाएँ ताकि तुरंत LISTENING स्थिति दिखे। ऑटो, फ़ोन माइक और ESP32 माइक बदलें।",
    "tour.step3.title": "विजेट्स, आइलैंड और SD वॉल्ट",
    "tour.step3.body": "हर्मीस से 160×128 विजेट्स और ऑटोमेशन बनाएँ, डायनेमिक आइलैंड देखें और MicroSD फ़ाइलें प्रबंधित करें।",
    "tour.step4.title": "भाषा, रिमाइंडर और कुंजी सुरक्षा",
    "tour.step4.body": "English, తెలుగు और हिन्दी के बीच तुरंत बदलें, फ़ोकस/ब्रेक रिमाइंडर सेट करें और API कुंजियों को सुरक्षित रखें।",

    "wifi.title": "रोबोट Wi-Fi सेटअप (NVS)",
    "wifi.ssid": "2.4 GHz हॉटस्पॉट / Wi-Fi नाम (SSID)",
    "wifi.password": "हॉटस्पॉट पासवर्ड",
    "wifi.save": "रोबोट में सेव करें (192.168.4.1)",
    "common.close": "बंद करें",
  },
};

export function normalizeLang(code) {
  const raw = String(code || "").trim().toLowerCase();
  if (raw.startsWith("te")) return "te";
  if (raw.startsWith("hi")) return "hi";
  return "en";
}

export function getSavedLanguage() {
  try {
    return normalizeLang(localStorage.getItem(UI_LANG_STORAGE_KEY));
  } catch (_) {
    return "en";
  }
}

export function saveLanguage(lang) {
  const normalized = normalizeLang(lang);
  try {
    localStorage.setItem(UI_LANG_STORAGE_KEY, normalized);
  } catch (_) {}
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = normalized;
  }
  return normalized;
}

export function t(key, lang, vars) {
  const normalized = normalizeLang(lang || getSavedLanguage());
  const table = TRANSLATIONS[normalized] || TRANSLATIONS.en;
  let text = table[key] ?? TRANSLATIONS.en[key] ?? key;
  if (vars && typeof vars === "object") {
    Object.entries(vars).forEach(([k, v]) => {
      text = text.replaceAll(`{${k}}`, String(v));
    });
  }
  return text;
}

export function applyTranslations(root, lang) {
  const scope = root || (typeof document !== "undefined" ? document : null);
  if (!scope) return;
  const normalized = normalizeLang(lang || getSavedLanguage());
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = normalized;
  }

  scope.querySelectorAll("[data-i18n]").forEach((node) => {
    const key = node.getAttribute("data-i18n");
    if (key) node.textContent = t(key, normalized);
  });

  scope.querySelectorAll("[data-i18n-placeholder]").forEach((node) => {
    const key = node.getAttribute("data-i18n-placeholder");
    if (key) node.setAttribute("placeholder", t(key, normalized));
  });

  scope.querySelectorAll("[data-i18n-title]").forEach((node) => {
    const key = node.getAttribute("data-i18n-title");
    if (key) node.setAttribute("title", t(key, normalized));
  });

  scope.querySelectorAll("[data-i18n-aria-label]").forEach((node) => {
    const key = node.getAttribute("data-i18n-aria-label");
    if (key) node.setAttribute("aria-label", t(key, normalized));
  });
}
