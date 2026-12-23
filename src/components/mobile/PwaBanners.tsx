import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Share, X } from "lucide-react";

export const IOS_INSTALL_TIP_DISMISSED_KEY = "zahoo:ios_install_tip_dismissed";

export function detectIosSafariNotStandalone(
  userAgent: string,
  isStandalone: boolean
): boolean {
  if (isStandalone) return false;
  const isIos = /iPad|iPhone|iPod/i.test(userAgent);
  const isSafari = /Safari/i.test(userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(userAgent);
  return isIos && isSafari;
}

interface PwaBannersViewProps {
  swUpdateAvailable: boolean;
  showIosInstallTip: boolean;
  onReload: () => void;
  onDismissIosTip: () => void;
}

export function PwaBannersView({
  swUpdateAvailable,
  showIosInstallTip,
  onReload,
  onDismissIosTip,
}: PwaBannersViewProps) {
  if (!swUpdateAvailable && !showIosInstallTip) return null;

  return (
    <div className="shrink-0 flex flex-col">
      {swUpdateAvailable ? (
        <button
          type="button"
          onClick={onReload}
          className="w-full min-h-11 px-4 py-2 bg-[var(--accent-primary)] text-white text-xs font-medium flex items-center justify-center gap-2 hover:bg-[var(--accent-primary-hover)] transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Update available — Tap to reload</span>
        </button>
      ) : null}
      {showIosInstallTip ? (
        <div className="px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-elevated)] text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 text-[var(--text-secondary)]">
            <Share className="w-4 h-4 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
            <span className="truncate">
              Install Zahoo: tap <strong>Share</strong> &rarr;{" "}
              <strong>Add to Home Screen</strong>
            </span>
          </div>
          <button
            type="button"
            aria-label="Dismiss install tip"
            onClick={onDismissIosTip}
            className="ui-icon-btn min-h-11 min-w-11 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PwaBanners() {
  const [swUpdateAvailable, setSwUpdateAvailable] = useState(false);
  const applyUpdateRef = useRef<(() => void) | null>(null);
  const [showIosInstallTip, setShowIosInstallTip] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof navigator === "undefined") return false;
    try {
      if (window.localStorage.getItem(IOS_INSTALL_TIP_DISMISSED_KEY) === "1") {
        return false;
      }
    } catch {
      // ignore storage access errors
    }
    const isStandalone =
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(display-mode: standalone)").matches) ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    return detectIosSafariNotStandalone(navigator.userAgent, isStandalone);
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSwUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ applyUpdate?: () => void }>).detail;
      applyUpdateRef.current = detail?.applyUpdate ?? null;
      setSwUpdateAvailable(true);
    };
    window.addEventListener("zahoo:sw-update-available", onSwUpdate);
    return () => {
      window.removeEventListener("zahoo:sw-update-available", onSwUpdate);
    };
  }, []);

  const handleReload = useCallback(() => {
    if (applyUpdateRef.current) {
      applyUpdateRef.current();
      return;
    }
    window.location.reload();
  }, []);

  const handleDismissIosTip = useCallback(() => {
    setShowIosInstallTip(false);
    try {
      window.localStorage.setItem(IOS_INSTALL_TIP_DISMISSED_KEY, "1");
    } catch {
      // ignore storage access errors
    }
  }, []);

  return (
    <PwaBannersView
      swUpdateAvailable={swUpdateAvailable}
      showIosInstallTip={showIosInstallTip}
      onReload={handleReload}
      onDismissIosTip={handleDismissIosTip}
    />
  );
}
