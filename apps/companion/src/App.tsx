import React, { useEffect } from "react";
import { I18nProvider } from "./i18n.js";
import { AppShell } from "./components/layout/AppShell.js";
import { DeviceHubView } from "./components/hub/DeviceHubView.js";
import { MagicStudioView } from "./components/studio/MagicStudioView.js";
import { SdPocketVaultView } from "./components/vault/SdPocketVaultView.js";
import { VoiceAndProView } from "./components/voice/VoiceAndProView.js";
import { startBrainBusRelay } from "./services/brain-bus-relay.js";
import { usePetBotStore } from "./store/usePetBotStore.js";

export const App: React.FC = () => {
  const {
    activeTab,
    connect,
    connectionState,
    desktopHarnessConnected,
    autoDiscoverMesh,
  } = usePetBotStore();

  useEffect(() => {
    // Attempt connection once on mount; auto-discover same-Wi-Fi robot & PC harness
    void connect(false);
    // Bridge PC Voice Brain (:8765) -> Max Lobo over WebBLE when Wi-Fi isn't shared
    return startBrainBusRelay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (connectionState === "OFFLINE_SIMULATOR") return;

    const tryAutoLink = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (connectionState !== "AGENTIC_ONLINE" || !desktopHarnessConnected) {
        void autoDiscoverMesh();
      }
    };

    const handleOnline = () => tryAutoLink();
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        tryAutoLink();
      }
    };

    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibility);
    const timer = window.setInterval(tryAutoLink, 20000);

    return () => {
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.clearInterval(timer);
    };
  }, [connectionState, desktopHarnessConnected, autoDiscoverMesh]);

  const renderActiveView = () => {
    switch (activeTab) {
      case "HUB":
        return <DeviceHubView />;
      case "STUDIO":
        return <MagicStudioView />;
      case "VAULT":
        return <SdPocketVaultView />;
      case "PRO":
        return <VoiceAndProView />;
      default:
        return <DeviceHubView />;
    }
  };

  return (
    <I18nProvider>
      <AppShell>{renderActiveView()}</AppShell>
    </I18nProvider>
  );
};

export default App;
