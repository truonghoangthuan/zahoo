import { MAX_LIGHTBOX_ZOOM, MIN_LIGHTBOX_ZOOM } from "../../lib/ui-polish";

export const LONG_PRESS_DELAY_MS = 400;
export const GESTURE_MOVE_CANCEL_PX = 10;
export const SWIPE_REPLY_THRESHOLD_PX = 56;
export const SWIPE_REPLY_MAX_OFFSET_PX = 64;
export const LIGHTBOX_SWIPE_DISMISS_PX = 90;

export interface SwipeReplyOffsetResult {
  offsetPx: number;
  triggered: boolean;
  abortedByVerticalScroll: boolean;
}

export function shouldCancelLongPress(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) > GESTURE_MOVE_CANCEL_PX;
}

export function computeSwipeReplyOffset(dx: number, dy: number): SwipeReplyOffsetResult {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (absY > GESTURE_MOVE_CANCEL_PX && absY > absX * 0.75) {
    return { offsetPx: 0, triggered: false, abortedByVerticalScroll: true };
  }

  if (dx <= 0) {
    return { offsetPx: 0, triggered: false, abortedByVerticalScroll: false };
  }

  const offsetPx = Math.min(dx, SWIPE_REPLY_MAX_OFFSET_PX);
  return {
    offsetPx,
    triggered: dx >= SWIPE_REPLY_THRESHOLD_PX,
    abortedByVerticalScroll: false,
  };
}

export function computePinchZoom(
  initialDist: number,
  currentDist: number,
  initialZoom: number,
  minZoom: number = MIN_LIGHTBOX_ZOOM,
  maxZoom: number = MAX_LIGHTBOX_ZOOM
): number {
  if (!Number.isFinite(initialDist) || initialDist <= 0 || !Number.isFinite(currentDist)) {
    return Math.max(minZoom, Math.min(maxZoom, initialZoom));
  }
  const scaled = initialZoom * (currentDist / initialDist);
  return Math.max(minZoom, Math.min(maxZoom, scaled));
}

export function shouldDismissLightboxSwipe(dx: number, dy: number, zoom: number): boolean {
  if (zoom > MIN_LIGHTBOX_ZOOM) return false;
  if (dy < LIGHTBOX_SWIPE_DISMISS_PX) return false;
  return dy > Math.abs(dx) * 1.5;
}
