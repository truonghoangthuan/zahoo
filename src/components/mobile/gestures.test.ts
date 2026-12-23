import { describe, expect, it } from "vitest";
import { MAX_LIGHTBOX_ZOOM, MIN_LIGHTBOX_ZOOM } from "../../lib/ui-polish";
import {
  computePinchZoom,
  computeSwipeReplyOffset,
  GESTURE_MOVE_CANCEL_PX,
  LIGHTBOX_SWIPE_DISMISS_PX,
  LONG_PRESS_DELAY_MS,
  shouldCancelLongPress,
  shouldDismissLightboxSwipe,
  SWIPE_REPLY_THRESHOLD_PX,
} from "./gestures";

describe("mobile gesture helpers", () => {
  it("exports the expected gesture threshold constants", () => {
    expect(LONG_PRESS_DELAY_MS).toBe(400);
    expect(GESTURE_MOVE_CANCEL_PX).toBe(10);
    expect(SWIPE_REPLY_THRESHOLD_PX).toBe(56);
    expect(LIGHTBOX_SWIPE_DISMISS_PX).toBe(90);
  });

  describe("shouldCancelLongPress", () => {
    it("cancels when vertical scroll exceeds threshold", () => {
      expect(shouldCancelLongPress(0, 12)).toBe(true);
    });

    it("cancels when horizontal or diagonal movement exceeds threshold", () => {
      expect(shouldCancelLongPress(11, 0)).toBe(true);
      expect(shouldCancelLongPress(8, 8)).toBe(true);
    });

    it("does not cancel for small jitter within threshold", () => {
      expect(shouldCancelLongPress(4, 5)).toBe(false);
      expect(shouldCancelLongPress(0, 10)).toBe(false);
    });
  });

  describe("computeSwipeReplyOffset", () => {
    it("triggers reply on horizontal swipe right past threshold and clamps offset", () => {
      const result = computeSwipeReplyOffset(60, 8);
      expect(result.triggered).toBe(true);
      expect(result.abortedByVerticalScroll).toBe(false);
      expect(result.offsetPx).toBeGreaterThan(0);
      expect(result.offsetPx).toBeLessThanOrEqual(64);

      const farRight = computeSwipeReplyOffset(200, 4);
      expect(farRight.triggered).toBe(true);
      expect(farRight.offsetPx).toBe(64);
    });

    it("aborts and resets offset when vertical scroll dominates", () => {
      const result = computeSwipeReplyOffset(60, 50);
      expect(result).toEqual({
        offsetPx: 0,
        triggered: false,
        abortedByVerticalScroll: true,
      });
    });

    it("ignores left swipes (dx < 0)", () => {
      const result = computeSwipeReplyOffset(-40, 2);
      expect(result.offsetPx).toBe(0);
      expect(result.triggered).toBe(false);
      expect(result.abortedByVerticalScroll).toBe(false);
    });

    it("does not trigger when below threshold", () => {
      const result = computeSwipeReplyOffset(30, 2);
      expect(result.offsetPx).toBe(30);
      expect(result.triggered).toBe(false);
      expect(result.abortedByVerticalScroll).toBe(false);
    });
  });

  describe("computePinchZoom", () => {
    it("scales initial zoom proportionally to pinch distance ratio", () => {
      expect(computePinchZoom(100, 200, 1)).toBe(2);
    });

    it("clamps zoom to [MIN_LIGHTBOX_ZOOM, MAX_LIGHTBOX_ZOOM]", () => {
      expect(computePinchZoom(100, 10, 1)).toBe(MIN_LIGHTBOX_ZOOM);
      expect(computePinchZoom(100, 1000, 1)).toBe(MAX_LIGHTBOX_ZOOM);
    });

    it("handles invalid initial distance gracefully", () => {
      expect(computePinchZoom(0, 100, 1.5)).toBe(1.5);
    });
  });

  describe("shouldDismissLightboxSwipe", () => {
    it("dismisses when swiped down past threshold at default zoom", () => {
      expect(shouldDismissLightboxSwipe(10, 95, 1)).toBe(true);
    });

    it("does not dismiss when zoomed in", () => {
      expect(shouldDismissLightboxSwipe(10, 95, 1.5)).toBe(false);
    });

    it("does not dismiss when horizontal movement dominates", () => {
      expect(shouldDismissLightboxSwipe(80, 95, 1)).toBe(false);
    });

    it("does not dismiss when downward distance is below threshold", () => {
      expect(shouldDismissLightboxSwipe(0, 50, 1)).toBe(false);
    });
  });
});
