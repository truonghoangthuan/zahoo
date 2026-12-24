import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronLeft, ChevronRight, Copy, Download, Eye, EyeOff, Loader2, Minus, Plus, X } from "lucide-react";
import { zahooClient, extractErrorMessage } from "../../lib/client";
import { useResolvedMediaUrl } from "../../lib/media-url";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";
import { formatSpoilerMediaLabel } from "../../lib/formatting";
import {
  clampLightboxPan,
  type ConversationMediaGalleryItem,
  type LightboxPanOffset,
  MAX_LIGHTBOX_ZOOM,
  MIN_LIGHTBOX_ZOOM,
  resolveLightboxStepIndex,
  stepLightboxZoom,
  toggleDoubleClickZoom,
  zoomFromWheelDelta,
} from "../../lib/ui-polish";
import { computePinchZoom, shouldDismissLightboxSwipe } from "../mobile/gestures";

const ZERO_PAN: LightboxPanOffset = { x: 0, y: 0 };
const DRAG_PAN_THRESHOLD_PX = 3;

export function createBackdropClickGuard() {
  let suppressed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    suppressed = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    arm() {
      clear();
      suppressed = true;
      timer = setTimeout(clear, 0);
    },
    consume() {
      if (!suppressed) return false;
      clear();
      return true;
    },
    clear,
  };
}

export interface MediaLightboxProps {
  items: ConversationMediaGalleryItem[];
  activeMessageId: string | null;
  spoilerResetVersion?: number;
  onSelectMessageId: (messageId: string | null) => void;
}

export function MediaLightbox({
  items,
  activeMessageId,
  spoilerResetVersion = 0,
  onSelectMessageId,
}: MediaLightboxProps) {
  const activeIndex = activeMessageId
    ? items.findIndex((item) => item.messageId === activeMessageId)
    : -1;
  const activeItem = activeIndex >= 0 ? items[activeIndex] : null;

  const [zoom, setZoom] = useState(MIN_LIGHTBOX_ZOOM);
  const [pan, setPan] = useState<LightboxPanOffset>(ZERO_PAN);
  const [isDragging, setIsDragging] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [copyingImage, setCopyingImage] = useState(false);
  const [imageCopied, setImageCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [spoilerRevealed, setSpoilerRevealed] = useState(false);
  const [prevResetVersion, setPrevResetVersion] = useState(spoilerResetVersion);
  const [prevActiveMessageId, setPrevActiveMessageId] = useState<string | null>(
    activeItem?.messageId ?? null
  );
  const resolvedActiveMedia = useResolvedMediaUrl(activeItem?.mediaUrl ?? null, {
    kind: activeItem?.kind === "video" ? "video" : "image",
  });
  const activeMediaSrc = resolvedActiveMedia.src ?? undefined;
  const lightboxVideoRef = useRef<HTMLVideoElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originPan: LightboxPanOffset;
    moved: boolean;
  } | null>(null);
  const touchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ initialDist: number; initialZoom: number } | null>(null);
  const swipeDismissRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const backdropGuardRef = useRef(createBackdropClickGuard());

  const curItemMsgId = activeItem?.messageId ?? null;
  if (prevResetVersion !== spoilerResetVersion || prevActiveMessageId !== curItemMsgId) {
    setPrevResetVersion(spoilerResetVersion);
    setPrevActiveMessageId(curItemMsgId);
    if (spoilerRevealed) {
      setSpoilerRevealed(false);
    }
  }

  const isActiveSpoiler = Boolean(activeItem?.isSpoiler);
  const isLightboxBlurred = isActiveSpoiler && !spoilerRevealed;

  const getClampedPan = useCallback(
    (nextPan: LightboxPanOffset, targetZoom: number): LightboxPanOffset => {
      if (targetZoom <= MIN_LIGHTBOX_ZOOM) return ZERO_PAN;
      const img = imgRef.current;
      const vp = viewportRef.current;
      const vpW = vp?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0);
      const vpH = vp?.clientHeight || (typeof window !== "undefined" ? window.innerHeight : 0);
      const imgW = img?.clientWidth || img?.naturalWidth || vpW;
      const imgH = img?.clientHeight || img?.naturalHeight || vpH;
      return clampLightboxPan(nextPan, targetZoom, imgW, imgH, vpW, vpH);
    },
    []
  );

  useEffect(() => {
    if (isLightboxBlurred) {
      lightboxVideoRef.current?.pause();
      setZoom(MIN_LIGHTBOX_ZOOM);
      setPan(ZERO_PAN);
      setIsDragging(false);
      dragRef.current = null;
      touchPointersRef.current.clear();
      pinchRef.current = null;
      swipeDismissRef.current = null;
    }
  }, [isLightboxBlurred]);

  useEffect(() => {
    setZoom(MIN_LIGHTBOX_ZOOM);
    setPan(ZERO_PAN);
    setIsDragging(false);
    dragRef.current = null;
    touchPointersRef.current.clear();
    pinchRef.current = null;
    swipeDismissRef.current = null;
    lastTapRef.current = null;
    backdropGuardRef.current.clear();
    setActionError(null);
    setImageCopied(false);
    return () => backdropGuardRef.current.clear();
  }, [activeItem?.messageId]);

  useEffect(() => {
    if (zoom <= MIN_LIGHTBOX_ZOOM) {
      setPan((cur) => (cur.x === 0 && cur.y === 0 ? cur : ZERO_PAN));
      setIsDragging(false);
      dragRef.current = null;
    } else {
      setPan((cur) => getClampedPan(cur, zoom));
    }
  }, [zoom, getClampedPan]);

  useEffect(() => {
    if (!activeItem || zoom <= MIN_LIGHTBOX_ZOOM || isLightboxBlurred) return;
    const handleResize = () => {
      setPan((cur) => getClampedPan(cur, zoom));
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [activeItem, zoom, isLightboxBlurred, getClampedPan]);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(null), 4000);
    return () => clearTimeout(timer);
  }, [actionError]);

  useEscapeLayer({
    active: Boolean(activeItem),
    onEscape: () => onSelectMessageId(null),
  });

  useEffect(() => {
    if (!activeItem) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft") {
        const nextIdx = resolveLightboxStepIndex(activeIndex, items.length, -1);
        if (nextIdx >= 0 && nextIdx !== activeIndex) {
          onSelectMessageId(items[nextIdx].messageId);
        }
      } else if (e.key === "ArrowRight") {
        const nextIdx = resolveLightboxStepIndex(activeIndex, items.length, 1);
        if (nextIdx >= 0 && nextIdx !== activeIndex) {
          onSelectMessageId(items[nextIdx].messageId);
        }
      } else if (activeItem.kind === "image" && !isLightboxBlurred) {
        if (e.key === "+" || e.key === "=") setZoom((z) => stepLightboxZoom(z, 1));
        else if (e.key === "-" || e.key === "_") setZoom((z) => stepLightboxZoom(z, -1));
        else if (e.key === "0") {
          setZoom(MIN_LIGHTBOX_ZOOM);
          setPan(ZERO_PAN);
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeItem, activeIndex, items, isLightboxBlurred, onSelectMessageId]);

  if (!activeItem) return null;

  const isVideo = activeItem.kind === "video";
  const hasPrev = activeIndex > 0;
  const hasNext = activeIndex < items.length - 1;

  const stepTo = (direction: 1 | -1, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const nextIdx = resolveLightboxStepIndex(activeIndex, items.length, direction);
    if (nextIdx >= 0 && nextIdx !== activeIndex) {
      onSelectMessageId(items[nextIdx].messageId);
    }
  };

  const handleDownload = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (downloading) return;
    setActionError(null);
    setDownloading(true);
    try {
      await zahooClient.messageSaveAttachment(activeItem.conversationId, activeItem.messageId);
    } catch (err) {
      setActionError(`Save failed: ${extractErrorMessage(err)}`);
    } finally {
      setDownloading(false);
    }
  };

  const handleCopyImage = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (copyingImage || isVideo) return;
    setActionError(null);
    setCopyingImage(true);
    try {
      await zahooClient.messageCopyImage(activeItem.conversationId, activeItem.messageId);
      setImageCopied(true);
      setTimeout(() => setImageCopied(false), 1500);
    } catch (err) {
      setActionError(`Copy failed: ${extractErrorMessage(err)}`);
    } finally {
      setCopyingImage(false);
    }
  };

  const handleTouchDoubleTap = (clientX: number, clientY: number) => {
    const now = Date.now();
    const last = lastTapRef.current;
    if (last && now - last.time <= 300 && Math.hypot(clientX - last.x, clientY - last.y) < 32) {
      lastTapRef.current = null;
      setZoom((z) => {
        const next = toggleDoubleClickZoom(z);
        if (next <= MIN_LIGHTBOX_ZOOM) setPan(ZERO_PAN);
        return next;
      });
    } else {
      lastTapRef.current = { time: now, x: clientX, y: clientY };
    }
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLImageElement>, cancelled = false) => {
    if (e.pointerType === "touch") {
      touchPointersRef.current.delete(e.pointerId);
      if (touchPointersRef.current.size < 2) {
        pinchRef.current = null;
      }
      const swipe = swipeDismissRef.current;
      if (swipe && swipe.pointerId === e.pointerId) {
        const dx = e.clientX - swipe.startX;
        const dy = e.clientY - swipe.startY;
        swipeDismissRef.current = null;
        if (!cancelled) {
          if (shouldDismissLightboxSwipe(dx, dy, zoom)) {
            onSelectMessageId(null);
            return;
          }
          if (Math.hypot(dx, dy) < 12 && !isLightboxBlurred) {
            handleTouchDoubleTap(e.clientX, e.clientY);
          }
        }
      }
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      return;
    }
    if (e.pointerType === "touch" && !cancelled && !drag.moved && !isLightboxBlurred) {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (Math.hypot(dx, dy) < 12) {
        handleTouchDoubleTap(e.clientX, e.clientY);
      }
    }
    if (drag.moved) {
      backdropGuardRef.current.arm();
    }
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setIsDragging(false);
  };

  const content = (
    <div
      ref={viewportRef}
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40 bg-black/85 backdrop-blur-xs flex items-center justify-center p-6 overflow-hidden"
      onClick={() => {
        if (backdropGuardRef.current.consume()) {
          return;
        }
        onSelectMessageId(null);
      }}
      onWheel={(e) => {
        if (isVideo || isLightboxBlurred) return;
        e.preventDefault();
        setZoom((z) => zoomFromWheelDelta(z, e.deltaY));
      }}
    >
      <div
        className="z-10 absolute top-4 left-4 flex items-center gap-2 rounded-lg bg-black/50 px-3 py-1.5 text-xs text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="tabular-nums font-semibold">
          {activeIndex + 1} / {items.length}
        </span>
        <span className="truncate max-w-[220px] text-white/80">
          {isLightboxBlurred ? formatSpoilerMediaLabel(activeItem.mimeType) : activeItem.fileName}
        </span>
      </div>

      {!isVideo && (
        <button
          type="button"
          onClick={(e) => void handleCopyImage(e)}
          disabled={copyingImage}
          className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-8 min-h-8 z-10 absolute top-4 right-28 p-2 rounded-lg bg-black/40 text-white hover:bg-black/60 disabled:opacity-60 transition-all"
          title={imageCopied ? "Copied!" : "Copy image"}
          aria-label="Copy image"
        >
          {copyingImage ? (
            <Loader2 className="w-5 h-5 animate-spin" />
          ) : imageCopied ? (
            <Check className="w-5 h-5 text-[var(--status-online)]" />
          ) : (
            <Copy className="w-5 h-5" />
          )}
        </button>
      )}
      <button
        type="button"
        onClick={(e) => void handleDownload(e)}
        disabled={downloading}
        className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-8 min-h-8 z-10 absolute top-4 right-16 p-2 rounded-lg bg-black/40 text-white hover:bg-black/60 disabled:opacity-60 transition-all"
        title="Download attachment"
        aria-label="Download attachment"
      >
        {downloading ? (
          <Loader2 className="w-5 h-5 animate-spin" />
        ) : (
          <Download className="w-5 h-5" />
        )}
      </button>
      <button
        type="button"
        onClick={() => onSelectMessageId(null)}
        className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-8 min-h-8 z-10 absolute top-4 right-4 p-2 rounded-lg bg-black/40 text-white hover:bg-black/60 transition-all"
        title="Close (Esc)"
        aria-label="Close image viewer"
      >
        <X className="w-5 h-5" />
      </button>

      <button
        type="button"
        onClick={(e) => stepTo(-1, e)}
        disabled={!hasPrev}
        className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-9 min-h-9 z-10 absolute left-4 top-1/2 -translate-y-1/2 p-2.5 rounded-full bg-black/50 text-white hover:bg-black/75 disabled:opacity-30 disabled:hover:bg-black/50 transition-all"
        title="Previous media (Left arrow)"
        aria-label="Previous media"
      >
        <ChevronLeft className="w-6 h-6" />
      </button>

      {isVideo ? (
        <div
          className="relative flex items-center justify-center max-w-full max-h-[82vh] overflow-hidden rounded-lg"
          onClick={(e) => e.stopPropagation()}
        >
          {resolvedActiveMedia.loading ? (
            <div
              role="status"
              aria-label="Loading media"
              className="w-[min(80vw,36rem)] h-[min(60vh,24rem)] rounded-lg bg-white/10 motion-safe:animate-pulse"
            />
          ) : (
            <video
              ref={lightboxVideoRef}
              key={activeItem.messageId}
              src={activeMediaSrc}
              controls={!isLightboxBlurred}
              preload="metadata"
              className={`max-w-full max-h-[82vh] rounded-lg bg-black shadow-2xl ${
                isLightboxBlurred ? "blur-2xl scale-110 brightness-50 pointer-events-none select-none" : ""
              }`}
            />
          )}
          {isLightboxBlurred ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSpoilerRevealed(true);
              }}
              aria-label="Spoiler · Click to view"
              className="ui-focus-ring-inset absolute inset-0 flex items-center justify-center bg-black/35 text-white text-sm font-semibold cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-black/80 border border-white/25 shadow-lg">
                <EyeOff className="w-4 h-4" />
                Spoiler · Click to view
              </span>
            </button>
          ) : (
            isActiveSpoiler && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  lightboxVideoRef.current?.pause();
                  setSpoilerRevealed(false);
                }}
                aria-label="Hide spoiler attachment"
                className="ui-focus-ring motion-safe:active:scale-[0.97] absolute top-3 left-3 min-h-7 px-2.5 py-1 rounded-lg bg-black/65 text-white text-xs font-medium hover:bg-black/85 inline-flex items-center gap-1"
              >
                <Eye className="w-3.5 h-3.5" />
                Hide
              </button>
            )
          )}
        </div>
      ) : (
        <div
          className={`relative touch-none flex items-center justify-center max-w-full max-h-full rounded-lg ${isLightboxBlurred ? "overflow-hidden" : ""}`}
          onClick={(e) => e.stopPropagation()}
        >
          {resolvedActiveMedia.loading ? (
            <div
              role="status"
              aria-label="Loading media"
              className="w-[min(80vw,36rem)] h-[min(60vh,24rem)] rounded-lg bg-white/10 motion-safe:animate-pulse"
            />
          ) : (
            <img
              ref={imgRef}
              key={activeItem.messageId}
              src={activeMediaSrc}
              alt={isLightboxBlurred ? formatSpoilerMediaLabel(activeItem.mimeType) : activeItem.fileName}
              decoding="async"
              draggable={false}
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => {
                if (isLightboxBlurred) return;
                if (e.pointerType === "touch") {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                  touchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
                  if (touchPointersRef.current.size === 2) {
                    const pts = Array.from(touchPointersRef.current.values());
                    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                    pinchRef.current = { initialDist: dist, initialZoom: zoom };
                    swipeDismissRef.current = null;
                    dragRef.current = null;
                    setIsDragging(false);
                    return;
                  }
                  if (zoom <= MIN_LIGHTBOX_ZOOM) {
                    swipeDismissRef.current = {
                      pointerId: e.pointerId,
                      startX: e.clientX,
                      startY: e.clientY,
                    };
                    return;
                  }
                }
                if (zoom <= MIN_LIGHTBOX_ZOOM || e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                backdropGuardRef.current.clear();
                e.currentTarget.setPointerCapture?.(e.pointerId);
                dragRef.current = {
                  pointerId: e.pointerId,
                  startX: e.clientX,
                  startY: e.clientY,
                  originPan: pan,
                  moved: false,
                };
                setIsDragging(true);
              }}
              onPointerMove={(e) => {
                if (e.pointerType === "touch" && touchPointersRef.current.has(e.pointerId)) {
                  touchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
                  if (touchPointersRef.current.size === 2 && pinchRef.current) {
                    const pts = Array.from(touchPointersRef.current.values());
                    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                    setZoom(
                      computePinchZoom(
                        pinchRef.current.initialDist,
                        dist,
                        pinchRef.current.initialZoom
                      )
                    );
                    return;
                  }
                }
                const drag = dragRef.current;
                if (!drag || drag.pointerId !== e.pointerId) return;
                const dx = e.clientX - drag.startX;
                const dy = e.clientY - drag.startY;
                if (Math.hypot(dx, dy) > DRAG_PAN_THRESHOLD_PX) {
                  drag.moved = true;
                }
                setPan(
                  getClampedPan(
                    { x: drag.originPan.x + dx, y: drag.originPan.y + dy },
                    zoom
                  )
                );
              }}
              onPointerUp={(e) => finishPointerDrag(e, false)}
              onPointerCancel={(e) => finishPointerDrag(e, true)}
              onDoubleClick={(e) => {
                if (isLightboxBlurred) return;
                e.stopPropagation();
                setZoom((z) => {
                  const next = toggleDoubleClickZoom(z);
                  if (next <= MIN_LIGHTBOX_ZOOM) setPan(ZERO_PAN);
                  return next;
                });
              }}
              style={
                isLightboxBlurred
                  ? undefined
                  : { transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }
              }
              title={
                isLightboxBlurred
                  ? undefined
                  : zoom > MIN_LIGHTBOX_ZOOM
                  ? "Drag to pan · Double-click to reset"
                  : "Double-click to zoom"
              }
              className={`animate-scale-in max-w-[calc(100vw-3rem)] max-h-[calc(100vh-5rem)] object-contain rounded-lg select-none ${
                isDragging ? "" : "transition-transform duration-150"
              } ${
                isLightboxBlurred
                  ? "blur-2xl scale-110 brightness-50 pointer-events-none"
                  : isDragging
                  ? "cursor-grabbing"
                  : zoom > MIN_LIGHTBOX_ZOOM
                  ? "cursor-grab"
                  : "cursor-zoom-in"
              }`}
            />
          )}
          {isLightboxBlurred ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSpoilerRevealed(true);
              }}
              aria-label="Spoiler · Click to view"
              className="ui-focus-ring-inset absolute inset-0 flex items-center justify-center bg-black/35 text-white text-sm font-semibold cursor-pointer"
            >
              <span className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-black/80 border border-white/25 shadow-lg">
                <EyeOff className="w-4 h-4" />
                Spoiler · Click to view
              </span>
            </button>
          ) : (
            isActiveSpoiler && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setSpoilerRevealed(false);
                }}
                aria-label="Hide spoiler attachment"
                className="ui-focus-ring motion-safe:active:scale-[0.97] absolute top-3 left-3 min-h-7 px-2.5 py-1 rounded-lg bg-black/65 text-white text-xs font-medium hover:bg-black/85 inline-flex items-center gap-1"
              >
                <Eye className="w-3.5 h-3.5" />
                Hide
              </button>
            )
          )}
        </div>
      )}

      <button
        type="button"
        onClick={(e) => stepTo(1, e)}
        disabled={!hasNext}
        className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-9 min-h-9 z-10 absolute right-4 top-1/2 -translate-y-1/2 p-2.5 rounded-full bg-black/50 text-white hover:bg-black/75 disabled:opacity-30 disabled:hover:bg-black/50 transition-all"
        title="Next media (Right arrow)"
        aria-label="Next media"
      >
        <ChevronRight className="w-6 h-6" />
      </button>

      {actionError && (
        <div
          role="alert"
          onClick={(e) => e.stopPropagation()}
          className="z-10 absolute top-16 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-lg text-xs text-white bg-[var(--status-alert)] shadow-[var(--shadow-elevated)]"
        >
          {actionError}
        </div>
      )}

      {!isVideo && !isLightboxBlurred && (
        <div
          className="z-10 absolute bottom-4 left-1/2 -translate-x-1/2 flex items-center gap-1 rounded-lg bg-black/40 p-1 text-white"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => setZoom((z) => stepLightboxZoom(z, -1))}
            disabled={zoom <= MIN_LIGHTBOX_ZOOM}
            className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-7 min-h-7 p-1.5 rounded-md hover:bg-white/15 disabled:opacity-40 disabled:hover:bg-transparent transition-all"
            title="Zoom out (-)"
            aria-label="Zoom out"
          >
            <Minus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(MIN_LIGHTBOX_ZOOM);
              setPan(ZERO_PAN);
            }}
            className="ui-focus-ring motion-safe:active:scale-[0.97] min-h-7 px-2 py-1 text-xs font-medium rounded-md hover:bg-white/15 transition-all tabular-nums"
            title="Reset zoom (0)"
            aria-label={`Reset zoom (${Math.round(zoom * 100)}%)`}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => stepLightboxZoom(z, 1))}
            disabled={zoom >= MAX_LIGHTBOX_ZOOM}
            className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-7 min-h-7 p-1.5 rounded-md hover:bg-white/15 disabled:opacity-40 disabled:hover:bg-transparent transition-all"
            title="Zoom in (+)"
            aria-label="Zoom in"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}

export default MediaLightbox;
