import { useId, useRef, useState } from "react";
import { Check, Copy, Smartphone, Unlink, X } from "lucide-react";
import { useDialogFocusAndEscape } from "../../hooks/useDialogFocusAndEscape";
import { extractErrorMessage } from "../../lib/client";
import type { PhoneDropPairCreatedDto, PhoneDropStatusDto } from "../../lib/types";

interface PhoneDropModalProps {
  status: PhoneDropStatusDto;
  initialPairingUrl?: string | null;
  onPairCreate: (dropBaseUrl: string) => Promise<PhoneDropPairCreatedDto>;
  onUnpair: () => Promise<void>;
  onClose: () => void;
}

export function PhoneDropModal({
  status,
  initialPairingUrl = null,
  onPairCreate,
  onUnpair,
  onClose,
}: PhoneDropModalProps) {
  const titleId = useId();
  const urlInputId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [dropBaseUrl, setDropBaseUrl] = useState(status.drop_base_url ?? "");
  const [pairingUrl, setPairingUrl] = useState<string | null>(initialPairingUrl);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useDialogFocusAndEscape(dialogRef, { onEscape: onClose });

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const created = await onPairCreate(dropBaseUrl);
      setPairingUrl(created.pairing_url);
      setCopied(false);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUnpair = async () => {
    setError(null);
    setBusy(true);
    try {
      await onUnpair();
      setPairingUrl(null);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!pairingUrl) return;
    try {
      await navigator.clipboard.writeText(pairingUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("Failed to copy pairing link to clipboard.");
    }
  };

  return (
    <div
      className="fixed top-[var(--titlebar-h,2rem)] inset-x-0 bottom-0 z-[55] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="animate-scale-in w-full max-w-md rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface-elevated)] shadow-[var(--shadow-elevated)] p-5 space-y-4 outline-none"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-[var(--accent-text)]" />
            <h2 id={titleId} className="text-sm font-semibold text-[var(--text-primary)]">
              Phone Drop (E2EE)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Phone Drop"
            className="ui-icon-btn-sm"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-[var(--text-muted)] leading-relaxed">
          Send end-to-end encrypted text or images from your phone browser to this laptop over any network.
        </p>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleCreate} className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor={urlInputId} className="block text-xs font-medium text-[var(--text-secondary)]">
              Drop Page URL (HTTPS)
            </label>
            <input
              id={urlInputId}
              type="url"
              required
              placeholder="https://drop.example.com/"
              value={dropBaseUrl}
              onChange={(e) => setDropBaseUrl(e.target.value)}
              className="ui-input w-full text-xs"
            />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={busy}
              className="ui-btn-primary flex-1 text-xs py-2"
            >
              {status.paired ? "Re-pair & Rotate Key" : "Create Pairing Link"}
            </button>
            {status.paired && (
              <button
                type="button"
                disabled={busy}
                onClick={handleUnpair}
                className="ui-btn-secondary text-xs py-2 px-3 inline-flex items-center gap-1.5 text-red-300 hover:text-red-200"
              >
                <Unlink className="w-3.5 h-3.5" />
                Unpair Phone
              </button>
            )}
          </div>
        </form>

        {pairingUrl && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2">
            <div className="text-xs font-medium text-[var(--text-primary)]">
              One-Time Pairing Link (shown once)
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                value={pairingUrl}
                aria-label="One-time pairing link"
                className="ui-input flex-1 text-xs font-mono"
              />
              <button
                type="button"
                onClick={handleCopy}
                className="ui-btn-secondary text-xs py-1.5 px-2.5 inline-flex items-center gap-1"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? "Copied" : "Copy Link"}
              </button>
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              Open this link once on your phone, then Add to Home Screen. Secrets stay in the URL fragment and never reach the server.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
