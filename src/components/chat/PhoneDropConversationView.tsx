import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ImagePlus,
  Send,
  Smartphone,
  Timer,
  Trash2,
  X,
} from "lucide-react";
import { preparePhoneDropImageForUpload } from "../../lib/phone-drop";
import { extractErrorMessage } from "../../lib/client";
import type { PhoneDropItemDto, PhoneDropStatusDto } from "../../lib/types";
import { formatSidebarTimestamp } from "../../lib/formatting";

interface PhoneDropConversationViewProps {
  status: PhoneDropStatusDto;
  items: PhoneDropItemDto[];
  use24Hour?: boolean;
  onOpenPairingModal: () => void;
  onSendText: (text: string) => Promise<void>;
  onSendImage: (fileName: string, mimeType: string, bytesBase64: string) => Promise<void>;
  onCopyImage: (itemId: string) => Promise<void>;
  onSaveImage: (itemId: string) => Promise<void>;
  onDeleteItem: (itemId: string) => Promise<void>;
}

export function PhoneDropConversationView({
  status,
  items,
  use24Hour = false,
  onOpenPairingModal,
  onSendText,
  onSendImage,
  onCopyImage,
  onSaveImage,
  onDeleteItem,
}: PhoneDropConversationViewProps) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [lightboxItem, setLightboxItem] = useState<PhoneDropItemDto | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [items.length]);

  useEffect(() => {
    if (!lightboxItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxItem(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxItem]);

  const handleSendText = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSendText(trimmed);
      setDraft("");
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setSending(false);
    }
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0 || sending) return;
    setSending(true);
    setError(null);
    try {
      for (const file of list) {
        const prepared = await preparePhoneDropImageForUpload(file);
        await onSendImage(prepared.fileName, prepared.mimeType, prepared.bytesBase64);
      }
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setSending(false);
    }
  };

  const handleCopyText = async (item: PhoneDropItemDto) => {
    if (!item.text) return;
    try {
      await navigator.clipboard.writeText(item.text);
      setCopiedId(item.id);
      setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1500);
    } catch {
      setError("Failed to copy text to clipboard.");
    }
  };

  const handleCopyImage = async (itemId: string) => {
    try {
      await onCopyImage(itemId);
      setCopiedId(itemId);
      setTimeout(() => setCopiedId((prev) => (prev === itemId ? null : prev)), 1500);
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  const handleSaveImage = async (itemId: string) => {
    try {
      await onSaveImage(itemId);
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  const handleDeleteItem = async (itemId: string) => {
    try {
      await onDeleteItem(itemId);
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  return (
    <div
      className="flex flex-col h-full min-h-0 bg-[var(--bg-canvas)] relative"
      onDragOver={(e) => {
        if (!status.paired) return;
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (!status.paired) return;
        if (e.dataTransfer.files.length > 0) {
          void handleUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Header */}
      <div className="h-14 px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-full bg-[var(--accent-primary)]/20 text-[var(--accent-text)] flex items-center justify-center shrink-0">
            <Smartphone className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h2 className="text-sm font-semibold text-[var(--text-primary)] truncate">
                Phone Drop
              </h2>
              <Timer className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            </div>
            <p className="text-xs text-[var(--text-muted)] truncate">
              {status.paired ? "24h E2EE · Paired" : "Not paired"}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onOpenPairingModal}
          className="ui-focus-ring px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--bg-canvas)] border border-[var(--border-default)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          {status.paired ? "Manage" : "Pair Phone"}
        </button>
      </div>

      {/* Body */}
      {!status.paired ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center max-w-md mx-auto">
          <div className="w-12 h-12 rounded-full bg-[var(--accent-primary)]/15 text-[var(--accent-text)] flex items-center justify-center mb-3">
            <Smartphone className="w-6 h-6" />
          </div>
          <h3 className="text-base font-semibold text-[var(--text-primary)] mb-1">
            Two-Way Phone Drop
          </h3>
          <p className="text-xs text-[var(--text-muted)] mb-4 leading-relaxed">
            Pair your phone browser to send end-to-end encrypted text and images between your
            phone and laptop. Drops expire automatically after 24 hours.
          </p>
          <button
            type="button"
            onClick={onOpenPairingModal}
            className="ui-focus-ring px-4 py-2 rounded-lg text-xs font-medium bg-[var(--accent-primary)] text-white hover:opacity-90"
          >
            Pair Phone
          </button>
        </div>
      ) : (
        <>
          <div className="flex-1 overflow-y-auto px-4 py-3 space-y-2.5">
            {items.length === 0 && (
              <div className="h-full flex items-center justify-center text-xs text-[var(--text-muted)]">
                No drops in the last 24h. Send text or drop an image below.
              </div>
            )}
            {items.map((item) => {
              const isDesktop = item.sender === "desktop";
              return (
                <div
                  key={item.id}
                  className={`flex ${isDesktop ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[78%] rounded-2xl px-3.5 py-2.5 border text-sm space-y-2 ${
                      isDesktop
                        ? "bg-[var(--accent-primary)]/15 border-[var(--accent-primary)]/30 text-[var(--text-primary)]"
                        : "bg-[var(--bg-surface)] border-[var(--border-default)] text-[var(--text-primary)]"
                    }`}
                  >
                    {item.status === "verification_failed" ? (
                      <div className="flex items-center gap-2 text-xs text-amber-400">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        <span>Verification failed — payload rejected</span>
                      </div>
                    ) : item.kind === "text" ? (
                      <p className="whitespace-pre-wrap break-words select-text leading-relaxed">
                        {item.text}
                      </p>
                    ) : item.kind === "image" && item.media_url ? (
                      <div className="space-y-1.5">
                        <button
                          type="button"
                          onClick={() => setLightboxItem(item)}
                          className="block rounded-lg overflow-hidden border border-[var(--border-subtle)] bg-black/20 max-w-xs"
                        >
                          <img
                            src={item.media_url}
                            alt={item.file_name ?? "Phone drop image"}
                            className="max-h-64 w-auto object-contain"
                          />
                        </button>
                        {item.file_name && (
                          <div className="text-[11px] text-[var(--text-muted)] truncate">
                            {item.file_name}
                          </div>
                        )}
                      </div>
                    ) : null}

                    <div className="flex items-center justify-between gap-3 text-[11px] text-[var(--text-muted)]">
                      <span>{formatSidebarTimestamp(item.created_at, new Date(), use24Hour)}</span>
                      <div className="flex items-center gap-1.5">
                        {item.status === "ok" && item.kind === "text" && (
                          <button
                            type="button"
                            onClick={() => void handleCopyText(item)}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                          >
                            {copiedId === item.id ? (
                              <Check className="w-3 h-3" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            Copy
                          </button>
                        )}
                        {item.status === "ok" && item.kind === "image" && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleCopyImage(item.id)}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                            >
                              {copiedId === item.id ? (
                                <Check className="w-3 h-3" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                              Copy
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleSaveImage(item.id)}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
                            >
                              <Download className="w-3 h-3" />
                              Save
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleDeleteItem(item.id)}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)] text-rose-400"
                        >
                          <Trash2 className="w-3 h-3" />
                          Delete
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            <div ref={bottomRef} />
          </div>

          {error && (
            <div className="mx-4 mb-2 px-3 py-1.5 rounded-lg bg-rose-500/15 border border-rose-500/30 text-xs text-rose-300 flex items-center justify-between">
              <span>{error}</span>
              <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Composer */}
          <div className="p-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  void handleUploadFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
            <div className="flex items-end gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={sending}
                title="Attach image"
                className="ui-icon-btn shrink-0 hover:text-[var(--accent-text)]"
              >
                <ImagePlus className="w-4 h-4" />
              </button>
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendText();
                  }
                }}
                onPaste={(e) => {
                  const files: File[] = [];
                  for (const item of Array.from(e.clipboardData?.items ?? [])) {
                    if (item.kind === "file" && item.type.startsWith("image/")) {
                      const f = item.getAsFile();
                      if (f) files.push(f);
                    }
                  }
                  if (files.length === 0) {
                    for (const f of Array.from(e.clipboardData?.files ?? [])) {
                      if (f.type.startsWith("image/")) files.push(f);
                    }
                  }
                  if (files.length > 0) {
                    e.preventDefault();
                    void handleUploadFiles(files);
                  }
                }}
                placeholder="Send text or paste/drop an image to your phone..."
                rows={1}
                className="ui-input flex-1 resize-none py-2 px-3 text-sm max-h-32"
              />
              <button
                type="button"
                onClick={() => void handleSendText()}
                disabled={sending || !draft.trim()}
                title="Send"
                className="ui-focus-ring shrink-0 px-3 py-2 rounded-lg bg-[var(--accent-primary)] text-white text-xs font-medium disabled:opacity-40 inline-flex items-center gap-1"
              >
                <Send className="w-3.5 h-3.5" />
                Send
              </button>
            </div>
          </div>
        </>
      )}

      {isDragging && (
        <div className="absolute inset-0 bg-[var(--accent-primary)]/15 border-2 border-dashed border-[var(--accent-primary)] flex items-center justify-center pointer-events-none z-20">
          <div className="px-4 py-2 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-primary)]">
            Drop image to send to Phone Drop
          </div>
        </div>
      )}

      {lightboxItem && lightboxItem.media_url && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex flex-col items-center justify-center p-6"
          onClick={() => setLightboxItem(null)}
        >
          <div
            className="max-w-4xl max-h-[85vh] flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={lightboxItem.media_url}
              alt={lightboxItem.file_name ?? "Phone drop image"}
              className="max-h-[75vh] max-w-full object-contain rounded-lg"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyImage(lightboxItem.id)}
                className="px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] inline-flex items-center gap-1"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy
              </button>
              <button
                type="button"
                onClick={() => void handleSaveImage(lightboxItem.id)}
                className="px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] inline-flex items-center gap-1"
              >
                <Download className="w-3.5 h-3.5" />
                Save
              </button>
              <button
                type="button"
                onClick={() => setLightboxItem(null)}
                className="px-3 py-1.5 rounded-lg bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] inline-flex items-center gap-1"
              >
                <X className="w-3.5 h-3.5" />
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
