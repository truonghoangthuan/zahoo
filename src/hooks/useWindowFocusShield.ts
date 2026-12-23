import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { zahooClient } from "../lib/client";
import type { UserProfileDto } from "../lib/types";
import { nextFocusTransition } from "../lib/window-focus";

interface UseWindowFocusShieldOptions {
  setUser: Dispatch<SetStateAction<UserProfileDto | null>>;
  setProfilePreview: (value: null) => void;
}

export function useWindowFocusShield({ setUser, setProfilePreview }: UseWindowFocusShieldOptions) {
  const [isWindowFocused, setIsWindowFocused] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.hasFocus() : true
  );
  const [spoilerResetVersion, setSpoilerResetVersion] = useState(0);
  const isWindowFocusedRef = useRef<boolean>(isWindowFocused);
  const wasFocusedRef = useRef<boolean>(isWindowFocused);
  isWindowFocusedRef.current = isWindowFocused;

  useEffect(() => {
    const applyFocus = (nextFocused: boolean) => {
      const { shouldResetSpoilers } = nextFocusTransition(wasFocusedRef.current, nextFocused);
      wasFocusedRef.current = nextFocused;
      setIsWindowFocused(nextFocused);
      if (!nextFocused) {
        setProfilePreview(null);
      }
      if (shouldResetSpoilers) {
        setSpoilerResetVersion((v) => v + 1);
      }
    };

    const onFocus = () => applyFocus(!document.hidden);
    const onBlur = () => applyFocus(false);
    const onPageHide = () => applyFocus(false);
    const onVisibilityChange = () => applyFocus(!document.hidden && document.hasFocus());

    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);

    let active = true;
    const unlistenPromise = zahooClient
      .onWindowFocusChanged(({ focused }) => {
        if (active) {
          applyFocus(focused && !document.hidden);
        }
      })
      .catch(() => null);
    const unlistenProfilePromise = zahooClient
      .onSessionProfileUpdated((profile) => {
        if (active) {
          setUser((prev) => (prev && prev.id === profile.id ? profile : prev));
        }
      })
      .catch(() => null);

    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unlistenPromise.then((fn) => fn?.());
      unlistenProfilePromise.then((fn) => fn?.());
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-window-blurred", String(!isWindowFocused));
  }, [isWindowFocused]);

  return { isWindowFocused, isWindowFocusedRef, spoilerResetVersion, setSpoilerResetVersion };
}
