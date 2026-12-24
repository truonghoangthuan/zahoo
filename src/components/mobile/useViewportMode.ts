import { useEffect, useState } from "react";
import { NARROW_LAYOUT_BREAKPOINT_PX } from "../layout/AppShell";
import { isPwaClient } from "../../lib/client";

export interface ViewportMode {
  viewportWidth: number;
  isMobilePwa: boolean;
  visualViewportHeight: number | null;
}

export function useViewportMode(): ViewportMode {
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : NARROW_LAYOUT_BREAKPOINT_PX
  );
  const [visualViewportHeight, setVisualViewportHeight] = useState<number | null>(() => {
    if (typeof window === "undefined" || !isPwaClient) return null;
    return window.visualViewport ? Math.round(window.visualViewport.height) : null;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;

    const updateWidth = () => {
      setViewportWidth(window.innerWidth);
    };

    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${NARROW_LAYOUT_BREAKPOINT_PX - 1}px)`)
        : null;

    window.addEventListener("resize", updateWidth);
    mql?.addEventListener("change", updateWidth);

    const vv = isPwaClient ? window.visualViewport : null;
    const updateVisualViewport = () => {
      if (!vv) return;
      setVisualViewportHeight(Math.round(vv.height));
    };

    if (vv) {
      updateVisualViewport();
      vv.addEventListener("resize", updateVisualViewport);
      vv.addEventListener("scroll", updateVisualViewport);
    }

    return () => {
      window.removeEventListener("resize", updateWidth);
      mql?.removeEventListener("change", updateWidth);
      if (vv) {
        vv.removeEventListener("resize", updateVisualViewport);
        vv.removeEventListener("scroll", updateVisualViewport);
      }
    };
  }, []);

  const isMobilePwa = isPwaClient && viewportWidth < NARROW_LAYOUT_BREAKPOINT_PX;

  return {
    viewportWidth,
    isMobilePwa,
    visualViewportHeight: isMobilePwa ? visualViewportHeight : null,
  };
}
