import { useEffect, useState } from "react";
import { ResolvedImage } from "../common/ResolvedImage";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  FileText,
  Film,
  Image as ImageIcon,
  Link2,
} from "lucide-react";
import { extractErrorMessage, handleExternalLinkClick, zahooClient } from "../../lib/client";
import { resolveUserDisplayName } from "../../lib/conversations";
import { formatFileSize, formatPinnedTimestamp, formatSpoilerMediaLabel } from "../../lib/formatting";
import type {
  SharedFileItemDto,
  SharedLinkItemDto,
  SharedMediaItemDto,
} from "../../lib/types";

type SharedItemsTab = "media" | "files" | "links";

interface VaultSharedItemsSectionProps {
  conversationId: string;
  mergedMediaItems: SharedMediaItemDto[];
  mergedFileItems: SharedFileItemDto[];
  mergedLinkItems: SharedLinkItemDto[];
  use24Hour: boolean;
  contactNicknames?: Record<string, string>;
  onJumpToMessage: (messageId: string) => void;
  onOpenLightbox?: (messageId: string) => void;
}

export function VaultSharedItemsSection({
  conversationId,
  mergedMediaItems,
  mergedFileItems,
  mergedLinkItems,
  use24Hour,
  contactNicknames,
  onJumpToMessage,
  onOpenLightbox,
}: VaultSharedItemsSectionProps) {
  const [sharedTab, setSharedTab] = useState<SharedItemsTab>("media");
  const [confirmExecFileId, setConfirmExecFileId] = useState<string | null>(null);
  const [savingFileId, setSavingFileId] = useState<string | null>(null);
  const [sharedActionError, setSharedActionError] = useState<string | null>(null);
  const [showAllMedia, setShowAllMedia] = useState(false);

  useEffect(() => {
    setSharedTab("media");
    setConfirmExecFileId(null);
    setSharedActionError(null);
    setShowAllMedia(false);
  }, [conversationId]);

  const handleSaveSharedFile = async (item: SharedFileItemDto) => {
    setSharedActionError(null);
    setSavingFileId(item.message_id);
    try {
      await zahooClient.messageSaveAttachment(conversationId, item.message_id);
      setConfirmExecFileId(null);
    } catch (err) {
      setSharedActionError(extractErrorMessage(err));
    } finally {
      setSavingFileId(null);
    }
  };

  const displayedMedia = showAllMedia ? mergedMediaItems : mergedMediaItems.slice(0, 12);

  return (
    <section className="p-4 space-y-2.5">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center gap-1.5 tabular-nums">
          {sharedTab === "media" ? (
            <>
              <ImageIcon className="w-3.5 h-3.5" />
              Shared Media ({mergedMediaItems.length})
            </>
          ) : sharedTab === "files" ? (
            <>
              <FileText className="w-3.5 h-3.5" />
              Shared Files ({mergedFileItems.length})
            </>
          ) : (
            <>
              <Link2 className="w-3.5 h-3.5" />
              Shared Links ({mergedLinkItems.length})
            </>
          )}
        </h4>
        {sharedTab === "media" && mergedMediaItems.length > 12 && (
          <button
            type="button"
            onClick={() => setShowAllMedia((v) => !v)}
            className="ui-focus-ring inline-flex items-center min-h-7 px-1.5 rounded text-xs font-medium text-[var(--accent-text)] hover:underline tabular-nums"
          >
            {showAllMedia ? "Show less" : `Show all (${mergedMediaItems.length})`}
          </button>
        )}
      </div>

      <div
        role="tablist"
        aria-label="Shared items"
        className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--bg-canvas)] p-1 border border-[var(--border-default)]"
      >
        {(
          [
            { id: "media", label: `Media (${mergedMediaItems.length})` },
            { id: "files", label: `Files (${mergedFileItems.length})` },
            { id: "links", label: `Links (${mergedLinkItems.length})` },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={sharedTab === tab.id}
            onClick={() => {
              setSharedTab(tab.id);
              setSharedActionError(null);
            }}
            className={`ui-focus-ring min-h-7 px-2 py-1 rounded-md text-xs font-medium tabular-nums transition-colors ${
              sharedTab === tab.id
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {sharedActionError && (
        <p className="text-xs text-[var(--status-alert-text)]" role="alert">
          {sharedActionError}
        </p>
      )}

      {sharedTab === "media" &&
        (mergedMediaItems.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            No verified media attachments yet.
          </p>
        ) : (
          <div className="grid grid-cols-3 gap-1.5">
            {displayedMedia.map((item) => {
              const isVideo = item.kind === "video";
              const isSpoiler = Boolean(item.is_spoiler);
              return (
                <button
                  key={item.message_id}
                  type="button"
                  onClick={() => {
                    if (onOpenLightbox) {
                      onOpenLightbox(item.message_id);
                    } else {
                      onJumpToMessage(item.message_id);
                    }
                  }}
                  title={isSpoiler ? formatSpoilerMediaLabel(item.kind) : item.file_name}
                  className="ui-focus-ring relative aspect-square rounded-lg overflow-hidden border border-[var(--border-default)] bg-[var(--bg-surface-elevated)] hover:border-[var(--accent-primary)] transition-colors group"
                >
                  {isVideo ? (
                    <div
                      className={`w-full h-full flex flex-col items-center justify-center gap-1 text-[var(--text-muted)] ${
                        isSpoiler ? "blur-md brightness-50" : ""
                      }`}
                    >
                      <Film className="w-5 h-5 text-[var(--accent-text)]" />
                      <span className="text-xs px-1 truncate max-w-full">
                        {isSpoiler ? formatSpoilerMediaLabel(item.kind) : item.file_name}
                      </span>
                    </div>
                  ) : (
                    <ResolvedImage
                      src={item.media_url}
                      alt={isSpoiler ? formatSpoilerMediaLabel(item.kind) : item.file_name}
                      decoding="async"
                      loading="lazy"
                      className={`w-full h-full object-cover transition-transform ${
                        isSpoiler
                          ? "blur-2xl scale-110 brightness-50 pointer-events-none select-none"
                          : "group-hover:scale-105"
                      }`}
                    />
                  )}
                  {isSpoiler && (
                    <span className="absolute inset-0 flex items-center justify-center text-xs font-semibold text-white bg-black/30">
                      Spoiler
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}

      {sharedTab === "files" &&
        (mergedFileItems.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            No verified files shared yet.
          </p>
        ) : (
          <ul className="space-y-2 max-h-64 overflow-y-auto">
            {mergedFileItems.map((item) => {
              const ext = item.file_name.includes(".")
                ? item.file_name.split(".").pop()?.toUpperCase() ?? "FILE"
                : "FILE";
              const confirmingExec = confirmExecFileId === item.message_id;
              return (
                <li
                  key={item.message_id}
                  className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)]/70 p-2 text-xs space-y-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="px-1.5 py-0.5 rounded bg-[var(--accent-primary)]/15 text-[0.6875rem] font-bold text-[var(--accent-text)] shrink-0">
                        {ext.slice(0, 4)}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate font-medium text-[var(--text-primary)]">
                          {item.file_name}
                        </p>
                        <p className="text-xs text-[var(--text-muted)] tabular-nums">
                          {formatFileSize(item.size_bytes)} ·{" "}
                          {resolveUserDisplayName(
                            item.sender_id,
                            item.sender_display_name,
                            contactNicknames
                          )}{" "}
                          · {formatPinnedTimestamp(item.created_at, use24Hour)}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={savingFileId === item.message_id}
                      onClick={() => {
                        if (item.is_executable && !confirmingExec) {
                          setConfirmExecFileId(item.message_id);
                        } else {
                          void handleSaveSharedFile(item);
                        }
                      }}
                      aria-label={`Save ${item.file_name}`}
                      className="ui-btn-secondary !min-h-7 shrink-0 gap-1 px-2 py-1 text-xs hover:border-[var(--accent-primary)]/50"
                    >
                      <Download className="w-3 h-3" />
                      Save
                    </button>
                  </div>
                  {confirmingExec && (
                    <div className="flex items-center justify-between gap-2 rounded-md bg-[var(--status-warning)]/10 border border-[var(--status-warning)]/30 px-2 py-1 text-xs text-[var(--status-warning-text)]">
                      <span className="flex items-center gap-1">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        Executable file. Save anyway?
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleSaveSharedFile(item)}
                          className="ui-focus-ring min-h-7 px-2 py-0.5 rounded bg-[var(--status-warning)] text-[#111322] font-semibold"
                        >
                          Confirm Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmExecFileId(null)}
                          className="ui-btn-ghost !min-h-7 px-1.5 py-0.5 text-xs"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ))}

      {sharedTab === "links" &&
        (mergedLinkItems.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            No verified links shared yet.
          </p>
        ) : (
          <ul className="space-y-2 max-h-64 overflow-y-auto">
            {mergedLinkItems.map((item) => (
              <li
                key={`${item.message_id}:${item.url}`}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)]/70 p-2 text-xs space-y-1"
              >
                <a
                  href={item.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => handleExternalLinkClick(e, item.url)}
                  className="ui-focus-ring flex items-center gap-1.5 font-medium text-[var(--accent-text)] hover:underline break-all rounded"
                >
                  <ExternalLink className="w-3 h-3 shrink-0" />
                  <span className="truncate">{item.url}</span>
                </a>
                <div className="flex items-center justify-between text-xs text-[var(--text-muted)] tabular-nums">
                  <span>
                    {resolveUserDisplayName(
                      item.sender_id,
                      item.sender_display_name,
                      contactNicknames
                    )}{" "}
                    · {formatPinnedTimestamp(item.created_at, use24Hour)}
                  </span>
                  <button
                    type="button"
                    onClick={() => onJumpToMessage(item.message_id)}
                    className="ui-focus-ring inline-flex items-center min-h-7 px-1.5 rounded font-medium text-[var(--accent-text)] hover:underline"
                  >
                    Jump to message
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ))}
    </section>
  );
}
