import React, { useCallback, useEffect, useState } from "react";
import { usePetBotStore, type NavTab } from "../../store/usePetBotStore.js";
import { mobilePartnerBridge } from "../../mobile-harness/mobile-partner-bridge.js";
import { LiveRobotPill } from "./LiveRobotPill.js";
import { PermissionReadinessBanner } from "./PermissionReadinessBanner.js";
import { Touch2FaModal } from "../modals/Touch2FaModal.js";
import { RobotProvisionModal } from "../modals/RobotProvisionModal.js";
import { OnboardingTourModal } from "../modals/OnboardingTourModal.js";
import {
  LANGUAGE_OPTIONS,
  REPLAY_TOUR_EVENT,
  readOnboardingCompleted,
  useI18n,
  writeOnboardingCompleted,
  type SupportedLanguage,
} from "../../i18n.js";
import {
  Home,
  Layers,
  Folder,
  Mic,
  Bluetooth,
  Wifi,
  HelpCircle,
} from "lucide-react";

interface AppShellProps {
  children: React.ReactNode;
}

export const AppShell: React.FC<AppShellProps> = ({ children }) => {
  const {
    activeTab,
    setActiveTab,
    connectionState,
    connect,
    isProvisionModalOpen,
    setProvisionModalOpen,
    active2FaChallenge,
    respondTo2Fa,
  } = usePetBotStore();

  const { language, setLanguage, t } = useI18n();
  const [isTourOpen, setIsTourOpen] = useState<boolean>(() => !readOnboardingCompleted());
  const [tourStep, setTourStep] = useState<number>(0);

  const openTour = useCallback(() => {
    setTourStep(0);
    setIsTourOpen(true);
  }, []);

  const closeTour = useCallback((markCompleted: boolean) => {
    setIsTourOpen(false);
    if (markCompleted) {
      writeOnboardingCompleted(true);
    }
  }, []);

  useEffect(() => {
    const onReplay = () => openTour();
    window.addEventListener(REPLAY_TOUR_EVENT, onReplay);
    return () => window.removeEventListener(REPLAY_TOUR_EVENT, onReplay);
  }, [openTour]);

  useEffect(() => {
    const onBack = (ev: Event) => {
      if (isTourOpen) {
        ev.preventDefault();
        closeTour(true);
        return;
      }
      if (active2FaChallenge) {
        ev.preventDefault();
        void respondTo2Fa(false);
        return;
      }
      if (isProvisionModalOpen) {
        ev.preventDefault();
        setProvisionModalOpen(false);
        return;
      }
      if (activeTab !== "HUB") {
        ev.preventDefault();
        setActiveTab("HUB");
      }
    };
    window.addEventListener("petbotBackPressed", onBack);
    return () => window.removeEventListener("petbotBackPressed", onBack);
  }, [activeTab, setActiveTab, isProvisionModalOpen, setProvisionModalOpen, active2FaChallenge, respondTo2Fa, isTourOpen, closeTour]);

  const isDesktopMode = !mobilePartnerBridge.isNative();

  const navItems: { id: NavTab; label: string; icon: React.FC<{ className?: string; strokeWidth?: number }> }[] = [
    { id: "HUB", label: t("nav.home"), icon: Home },
    { id: "STUDIO", label: t("nav.studio"), icon: Layers },
    { id: "VAULT", label: t("nav.files"), icon: Folder },
    { id: "PRO", label: t("nav.voice"), icon: Mic },
  ];

  return (
    <div className="flex flex-col h-full w-full overflow-hidden bg-petbot-surface text-petbot-textPrimary">
      {/* Classic White Top Bar */}
      <header className="shrink-0 z-40 w-full bg-white border-b border-zinc-200 pt-[env(safe-area-inset-top)]">
        <div className="max-w-5xl mx-auto px-3 sm:px-6 h-14 flex items-center justify-between gap-2 min-w-0">
          {/* Brand */}
          <button
            type="button"
            onClick={() => setActiveTab("HUB")}
            className="flex items-center space-x-2 text-left select-none rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-zinc-950 shrink-0 min-w-0"
          >
            <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-zinc-950 text-white font-semibold text-sm tracking-tight shrink-0">
              L
            </div>
            <div className="leading-tight min-w-0">
              <div className="text-sm font-semibold text-zinc-950 tracking-tight">Lobo</div>
              <div className="hidden sm:block text-[11px] text-zinc-600 truncate">
                {isDesktopMode ? t("brand.desktopCompanion") : t("brand.companion")}
              </div>
            </div>
          </button>

          {/* Desktop Navigation */}
          <nav
            aria-label={t("nav.primaryLabel")}
            className="hidden md:flex items-center space-x-1 p-1 bg-zinc-100 rounded-lg border border-zinc-200"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? "page" : undefined}
                  onClick={() => setActiveTab(item.id)}
                  className={`flex items-center space-x-2 px-3.5 py-1.5 rounded-md text-xs transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-zinc-950 focus-visible:ring-offset-1 ${
                    isActive
                      ? "bg-zinc-950 text-white font-semibold shadow-sm border border-zinc-950"
                      : "bg-transparent text-zinc-700 font-medium border border-transparent hover:text-zinc-950 hover:bg-zinc-200/60"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Actions */}
          <div className="flex items-center space-x-1.5 shrink-0">
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value as SupportedLanguage)}
              aria-label={t("header.language")}
              className="h-8 px-1.5 rounded-lg bg-white border border-zinc-300 text-[11px] font-semibold text-zinc-900 outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.code} value={opt.code}>
                  {opt.shortLabel}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={openTour}
              aria-label={t("header.replayTour")}
              title={t("header.replayTour")}
              className="p-2 rounded-lg bg-white hover:bg-zinc-50 border border-zinc-300 text-zinc-800 transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
            >
              <HelpCircle className="w-3.5 h-3.5" strokeWidth={1.75} />
            </button>

            <button
              type="button"
              onClick={() => setProvisionModalOpen(true)}
              aria-label={t("header.wifi")}
              className="flex items-center space-x-1 px-2.5 sm:px-3 py-2 rounded-lg bg-white hover:bg-zinc-50 border border-zinc-300 text-xs font-medium text-zinc-900 transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
              title={t("header.wifiTitle")}
            >
              <Wifi className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span className="hidden sm:inline">{t("header.wifi")}</span>
            </button>

            {connectionState === "SEARCHING" && (
              <button
                type="button"
                onClick={() => void connect(false)}
                aria-label={t("header.pair")}
                title={t("header.pair")}
                className="flex items-center space-x-1.5 px-2.5 sm:px-3 py-2 rounded-lg bg-zinc-950 hover:bg-zinc-800 text-xs font-medium text-white transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-zinc-950 focus-visible:ring-offset-1"
              >
                <Bluetooth className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span className="hidden sm:inline">{t("header.pair")}</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Scrollable Viewport Pane */}
      <div className="flex-1 min-h-0 w-full touch-scroll-pane">
        <div className="w-full px-3 sm:px-6 pt-3">
          <div className="max-w-5xl mx-auto">
            <LiveRobotPill />
            <PermissionReadinessBanner />
          </div>
        </div>

        <main className="w-full px-3 sm:px-6 py-4 pb-8 max-w-5xl mx-auto min-w-0">
          {children}
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label={t("nav.mobileLabel")}
        className="md:hidden shrink-0 z-40 bg-white border-t border-zinc-200 px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] flex items-center justify-around"
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={isActive ? "page" : undefined}
              onClick={() => setActiveTab(item.id)}
              className={`flex flex-col items-center justify-center min-w-[64px] py-1.5 px-3 rounded-lg transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-zinc-950 ${
                isActive ? "text-zinc-950 bg-zinc-100 font-semibold" : "text-zinc-600 hover:text-zinc-900"
              }`}
            >
              <Icon className="w-5 h-5 mb-0.5" strokeWidth={isActive ? 2 : 1.65} />
              <span className="text-[11px]">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Modals */}
      <Touch2FaModal />
      <RobotProvisionModal />
      <OnboardingTourModal
        isOpen={isTourOpen}
        stepIndex={tourStep}
        onStepChange={setTourStep}
        onClose={closeTour}
      />
    </div>
  );
};
