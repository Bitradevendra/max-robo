import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { ONBOARDING_TOUR_STEPS, useI18n } from "../../i18n.js";

export interface OnboardingTourModalProps {
  isOpen: boolean;
  stepIndex: number;
  onStepChange: (nextIndex: number) => void;
  onClose: (markCompleted: boolean) => void;
}

export const OnboardingTourModal: React.FC<OnboardingTourModalProps> = ({
  isOpen,
  stepIndex,
  onStepChange,
  onClose,
}) => {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const total = ONBOARDING_TOUR_STEPS.length;
  const safeIndex = Math.max(0, Math.min(total - 1, stepIndex));
  const step = ONBOARDING_TOUR_STEPS[safeIndex] ?? ONBOARDING_TOUR_STEPS[0]!;
  const isLast = safeIndex >= total - 1;

  useEffect(() => {
    if (!isOpen) return;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nextBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose(true);
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      returnFocusRef.current?.focus();
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-sm"
      role="presentation"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-tour-title"
        aria-describedby="onboarding-tour-body"
        className="w-full max-w-md bg-white border border-zinc-200 rounded-2xl p-5 shadow-xl space-y-4"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-700 text-[11px] font-mono font-semibold">
            {t("tour.badge")}
          </span>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-mono text-zinc-600">
              {t("tour.stepCounter", { current: safeIndex + 1, total })}
            </span>
            <button
              type="button"
              onClick={() => onClose(true)}
              aria-label={t("tour.close")}
              className="p-1.5 rounded-lg text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <h2 id="onboarding-tour-title" className="text-base font-semibold text-zinc-950">
            {t(step.titleKey)}
          </h2>
          <p id="onboarding-tour-body" className="text-xs text-zinc-700 leading-relaxed">
            {t(step.bodyKey)}
          </p>
        </div>

        <div className="flex items-center justify-center gap-1.5" aria-hidden="true">
          {ONBOARDING_TOUR_STEPS.map((s, idx) => (
            <span
              key={s.id}
              className={`h-2 rounded-full transition-all ${
                idx === safeIndex ? "w-5 bg-zinc-950" : "w-2 bg-zinc-300"
              }`}
            />
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button
            type="button"
            onClick={() => onClose(true)}
            className="px-3 py-1.5 rounded-lg border border-zinc-300 bg-white text-zinc-700 hover:text-zinc-950 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
          >
            {t("tour.skip")}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safeIndex === 0}
              onClick={() => onStepChange(Math.max(0, safeIndex - 1))}
              className="px-3 py-1.5 rounded-lg border border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-50 disabled:opacity-40 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-zinc-950"
            >
              {t("tour.back")}
            </button>
            <button
              ref={nextBtnRef}
              type="button"
              onClick={() => {
                if (isLast) {
                  onClose(true);
                } else {
                  onStepChange(safeIndex + 1);
                }
              }}
              className="px-3.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 text-white text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-zinc-950 focus-visible:ring-offset-1"
            >
              {isLast ? t("tour.finish") : t("tour.next")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default OnboardingTourModal;
