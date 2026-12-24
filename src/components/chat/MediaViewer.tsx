import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Download, Eye, EyeOff, Loader2, Maximize2, Minus, Plus, X } from "lucide-react";
import { zahooClient, extractErrorMessage } from "../../lib/client";
import { useResolvedMediaUrl } from "../../lib/media-url";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";
import { formatSpoilerMediaLabel } from "../../lib/formatting";
import type { MediaAttachmentDto } from "../../lib/types";
import {
  MAX_LIGHTBOX_ZOOM,
  MIN_LIGHTBOX_ZOOM,
  shouldOpenMediaLightbox,
  stepLightboxZoom,
  toggleDoubleClickZoom,
  zoomFromWheelDelta,
} from "../../lib/ui-polish";
export { MediaLightbox, type MediaLightboxProps } from "./MediaLightbox";

interface MediaViewerProps {
  conversationId: string;
  messageId: string;
  attachment: MediaAttachmentDto;
  isOwn?: boolean;
  spoilerResetVersion?: number;
  onOpenLightbox?: (messageId: string) => void;
}

export function MediaViewer({
  conversationId,
  messageId,
  attachment,
  isOwn = false,
  spoilerResetVersion = 0,
  onOpenLightbox,
}: MediaViewerProps) {
  const isVideo = attachment.mime_type.startsWith("video/");
  const isExpandable = shouldOpenMediaLightbox(attachment.mime_type);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [zoom, setZoom] = useState(MIN_LIGHTBOX_ZOOM);
  const [downloading, setDownloading] = useState(false);
  const [copyingImage, setCopyingImage] = useState(false);
  const [imageCopied, setImageCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [spoilerRevealed, setSpoilerRevealed] = useState(false);
  const [prevSpoilerResetVersion, setPrevSpoilerResetVersion] = useState(spoilerResetVersion);
  const [videoError, setVideoError] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const resolvedMedia = useResolvedMediaUrl(attachment.media_url, {
    kind: isVideo ? "video" : "image",
    sizeBytes: attachment.size_bytes,
  });
  const mediaSrc = resolvedMedia.src ?? undefined;

  useEffect(() => {
    setVideoError(false);
  }, [attachment.media_url]);

  if (prevSpoilerResetVersion !== spoilerResetVersion) {
    setPrevSpoilerResetVersion(spoilerResetVersion);
    if (spoilerRevealed) {
      setSpoilerRevealed(false);
    }
  }

  const isSpoiler = Boolean(attachment.is_spoiler);
  const isSpoilerBlurred = isSpoiler && !spoilerRevealed;

  useEffect(() => {
    if (isSpoilerBlurred) {
      videoRef.current?.pause();
    }
  }, [isSpoilerBlurred]);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(null), 4000);
    return () => clearTimeout(timer);
  }, [actionError]);

  const handleDownload = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (downloading) return;
    setActionError(null);
    setDownloading(true);
    try {
      await zahooClient.messageSaveAttachment(conversationId, messageId);
    } catch (err) {
      setActionError(`Save failed: ${extractErrorMessage(err)}`);
    } finally {
      setDownloading(false);
    }
  };

  const handleCopyImage = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (copyingImage) return;
    setActionError(null);
    setCopyingImage(true);
    try {
      await zahooClient.messageCopyImage(conversationId, messageId);
      setImageCopied(true);
      setTimeout(() => setImageCopied(false), 1500);
    } catch (err) {
      setActionError(`Copy failed: ${extractErrorMessage(err)}`);
    } finally {
      setCopyingImage(false);
    }
  };

  // Always reopen the lightbox at the normal fit size (issue #117) rather
  // than remembering the zoom level from a previous viewing.
  useEffect(() => {
    if (!lightboxOpen) {
      setZoom(MIN_LIGHTBOX_ZOOM);
      setSpoilerRevealed(false);
    }
  }, [lightboxOpen]);

  useEscapeLayer({
    active: lightboxOpen,
    onEscape: () => setLightboxOpen(false),
  });

  useEffect(() => {
    if (!lightboxOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore the +/-/0 keys while Ctrl/Cmd is held — that combo is
      // claimed app-wide for the text-size shortcut (`Ctrl`/`Cmd` +
      // `=`/`-`/`0`, see `resolveAppZoomShortcutAction`), so a bare
      // image-zoom bump should never also fire alongside it.
      if (e.ctrlKey || e.metaKey) return;
      if (e.key === "+" || e.key === "=") setZoom((z) => stepLightboxZoom(z, 1));
      else if (e.key === "-" || e.key === "_") setZoom((z) => stepLightboxZoom(z, -1));
      else if (e.key === "0") setZoom(MIN_LIGHTBOX_ZOOM);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [lightboxOpen]);

  const lightbox = lightboxOpen ? (
    <div
      className="animate-fade-in fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-40 bg-black/85 backdrop-blur-xs flex items-center justify-center p-6 overflow-hidden"
      onClick={() => setLightboxOpen(false)}
      onWheel={(e) => {
        e.preventDefault();
        setZoom((z) => zoomFromWheelDelta(z, e.deltaY));
      }}
    >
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
        onClick={() => setLightboxOpen(false)}
        className="ui-focus-ring motion-safe:active:scale-[0.97] min-w-8 min-h-8 z-10 absolute top-4 right-4 p-2 rounded-lg bg-black/40 text-white hover:bg-black/60 transition-all"
        title="Close (Esc)"
        aria-label="Close image viewer"
      >
        <X className="w-5 h-5" />
      </button>
      <div
        className={`relative flex items-center justify-center max-w-full max-h-full rounded-lg ${isSpoilerBlurred ? "overflow-hidden" : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        {resolvedMedia.loading ? (
          <div
            role="status"
            aria-label="Loading media"
            className="w-[min(80vw,28rem)] h-[min(60vh,20rem)] rounded-lg bg-white/10 motion-safe:animate-pulse"
          />
        ) : (
          <img
            src={mediaSrc}
            alt={isSpoilerBlurred ? formatSpoilerMediaLabel(attachment.mime_type) : attachment.file_name}
            decoding="async"
            onDoubleClick={(e) => {
              if (isSpoilerBlurred) return;
              e.stopPropagation();
              setZoom((z) => toggleDoubleClickZoom(z));
            }}
            style={isSpoilerBlurred ? undefined : { transform: `scale(${zoom})` }}
            title={isSpoilerBlurred ? undefined : "Double-click to zoom"}
            className={`animate-scale-in max-w-[calc(100vw-3rem)] max-h-[calc(100vh-5rem)] object-contain rounded-lg transition-transform duration-150 ${
              isSpoilerBlurred
                ? "blur-2xl scale-110 brightness-50 pointer-events-none select-none"
                : zoom > MIN_LIGHTBOX_ZOOM
                ? "cursor-zoom-out"
                : "cursor-zoom-in"
            }`}
          />
        )}
        {isSpoilerBlurred ? (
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
          isSpoiler && (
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
          onClick={() => setZoom(MIN_LIGHTBOX_ZOOM)}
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
    </div>
  ) : null;

  const hasDimensions =
    typeof attachment.width === "number" &&
    typeof attachment.height === "number" &&
    attachment.width > 0 &&
    attachment.height > 0;
  const mediaBoxStyle = hasDimensions
    ? { aspectRatio: `${attachment.width} / ${attachment.height}` }
    : undefined;
  const mediaBoxClass = hasDimensions ? "w-full max-h-72" : "w-full max-h-72 aspect-[4/3]";

  return (
    <div
      className={`mt-1.5 overflow-hidden rounded-xl border border-[var(--border-default)] max-w-sm ${
        isOwn ? "bg-black/20" : "bg-[var(--bg-surface)]/80"
      }`}
    >
      {isVideo ? (
        <div
          className={`relative group overflow-hidden ${mediaBoxClass}`}
          style={mediaBoxStyle}
        >
          {resolvedMedia.loading ? (
            <div
              role="status"
              aria-label="Loading media"
              className="w-full h-full bg-[var(--bg-hover)] motion-safe:animate-pulse"
            />
          ) : videoError && !isSpoilerBlurred ? (
            <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-black/80 px-4 py-6 text-center text-white">
              <button
                type="button"
                onClick={(e) => void handleDownload(e)}
                disabled={downloading}
                className="ui-focus-ring motion-safe:active:scale-[0.97] inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-white/15 hover:bg-white/25 disabled:opacity-60 text-xs font-medium transition-all"
              >
                {downloading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <Download className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>Video codec unavailable on this device — Download to play</span>
              </button>
            </div>
          ) : (
            <video
              ref={videoRef}
              src={mediaSrc}
              controls={!isSpoilerBlurred}
              preload="metadata"
              onError={() => setVideoError(true)}
              className={`w-full h-full object-contain bg-black transition-[filter,transform] duration-150 ${
                isSpoilerBlurred ? "blur-2xl scale-110 brightness-50 pointer-events-none select-none" : ""
              }`}
            />
          )}
          {resolvedMedia.loading ? null : isSpoilerBlurred ? (
            <button
              type="button"
              data-no-dblclick-reply="true"
              onClick={(e) => {
                e.stopPropagation();
                setSpoilerRevealed(true);
              }}
              aria-label="Spoiler · Click to view"
              className="ui-focus-ring-inset absolute inset-0 flex items-center justify-center bg-black/35 text-white text-xs font-semibold cursor-pointer hover:bg-black/45 transition-colors"
            >
              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/75 border border-white/20 shadow-md">
                <EyeOff className="w-3.5 h-3.5" />
                Spoiler · Click to view
              </span>
            </button>
          ) : (
            <>
              {isSpoiler && (
                <button
                  type="button"
                  data-no-dblclick-reply="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    videoRef.current?.pause();
                    setSpoilerRevealed(false);
                  }}
                  aria-label="Hide spoiler attachment"
                  className="ui-focus-ring motion-safe:active:scale-[0.97] absolute top-2 left-2 min-h-7 px-2 py-1 rounded-lg bg-black/60 text-white text-xs font-medium hover:bg-black/80 inline-flex items-center gap-1"
                >
                  <Eye className="w-3 h-3" />
                  Hide
                </button>
              )}
              {onOpenLightbox && (
                <button
                  type="button"
                  onClick={() => onOpenLightbox(messageId)}
                  className="ui-focus-ring motion-safe:active:scale-[0.97] absolute top-2 right-2 min-w-7 min-h-7 p-1.5 rounded-lg bg-black/55 text-white opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-black/75 transition-all"
                  title="Open in gallery"
                  aria-label={`View full-size video: ${attachment.file_name}`}
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <div
          className={`relative overflow-hidden ${mediaBoxClass}`}
          style={mediaBoxStyle}
        >
          {resolvedMedia.loading ? (
            <div
              role="status"
              aria-label="Loading media"
              className="w-full h-full bg-[var(--bg-hover)] motion-safe:animate-pulse"
            />
          ) : isSpoilerBlurred ? (
            <>
              <img
                src={mediaSrc}
                alt={formatSpoilerMediaLabel(attachment.mime_type)}
                decoding="async"
                className="w-full h-full object-cover blur-2xl scale-110 brightness-50 pointer-events-none select-none"
                loading="lazy"
              />
              <button
                type="button"
                data-no-dblclick-reply="true"
                onClick={(e) => {
                  e.stopPropagation();
                  setSpoilerRevealed(true);
                }}
                aria-label="Spoiler · Click to view"
                className="ui-focus-ring-inset absolute inset-0 flex items-center justify-center bg-black/35 text-white text-xs font-semibold cursor-pointer hover:bg-black/45 transition-colors"
              >
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/75 border border-white/20 shadow-md">
                  <EyeOff className="w-3.5 h-3.5" />
                  Spoiler · Click to view
                </span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  if (!isExpandable) return;
                  if (onOpenLightbox) {
                    onOpenLightbox(messageId);
                  } else {
                    setLightboxOpen(true);
                  }
                }}
                className={`ui-focus-ring-inset block w-full h-full ${isExpandable ? "cursor-zoom-in" : ""}`}
                title={isExpandable ? "Click to view full size" : undefined}
                aria-label={isExpandable ? `View full-size image: ${attachment.file_name}` : undefined}
              >
                <img
                  src={mediaSrc}
                  alt={attachment.file_name}
                  decoding="async"
                  className="w-full h-full object-cover"
                  loading="lazy"
                />
              </button>
              {isSpoiler && (
                <button
                  type="button"
                  data-no-dblclick-reply="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSpoilerRevealed(false);
                  }}
                  aria-label="Hide spoiler attachment"
                  className="ui-focus-ring motion-safe:active:scale-[0.97] absolute top-2 left-2 min-h-7 px-2 py-1 rounded-lg bg-black/60 text-white text-xs font-medium hover:bg-black/80 inline-flex items-center gap-1"
                >
                  <Eye className="w-3 h-3" />
                  Hide
                </button>
              )}
            </>
          )}
        </div>
      )}
      <div
        className={`px-2.5 py-1 text-xs flex items-center justify-between gap-2 ${
          isOwn ? "text-white/90" : "text-[var(--text-muted)]"
        }`}
      >
        <span className="truncate">
          {isSpoilerBlurred ? formatSpoilerMediaLabel(attachment.mime_type) : attachment.file_name}
        </span>
        <span className="flex items-center gap-1.5 shrink-0 tabular-nums">
          <span>{(attachment.size_bytes / 1024).toFixed(0)} KB</span>
          {!isVideo && (
            <button
              type="button"
              onClick={(e) => void handleCopyImage(e)}
              disabled={copyingImage}
              className={`ui-focus-ring motion-safe:active:scale-[0.97] min-w-7 min-h-7 inline-flex items-center justify-center rounded ${isOwn ? "hover:bg-white/15" : "hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"} disabled:opacity-60 transition-all`}
              title={imageCopied ? "Copied!" : "Copy image"}
              aria-label="Copy image"
            >
              {copyingImage ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : imageCopied ? (
                <Check className="w-3.5 h-3.5 text-[var(--status-online)]" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={(e) => void handleDownload(e)}
            disabled={downloading}
            className={`ui-focus-ring motion-safe:active:scale-[0.97] min-w-7 min-h-7 inline-flex items-center justify-center rounded ${isOwn ? "hover:bg-white/15" : "hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"} disabled:opacity-60 transition-all`}
            title="Download attachment"
            aria-label="Download attachment"
          >
            {downloading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
          </button>
        </span>
      </div>

      {actionError && (
        <div
          role="alert"
          className="px-2.5 py-1.5 text-xs text-[var(--status-alert-text)] bg-[var(--status-alert)]/10 border-t border-[var(--status-alert)]/25"
        >
          {actionError}
        </div>
      )}

      {!onOpenLightbox &&
        lightbox &&
        (typeof document !== "undefined" ? createPortal(lightbox, document.body) : lightbox)}
    </div>
  );
}
