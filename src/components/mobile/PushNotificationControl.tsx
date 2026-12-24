import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, Share } from "lucide-react";
import {
  extractErrorMessage,
  zahooClient,
  type PushPermissionState,
} from "../../lib/client";

export interface PushNotificationControlViewProps {
  permission: PushPermissionState;
  subscribed: boolean;
  busy: boolean;
  error: string | null;
  onToggle: () => void;
}

export async function togglePushSubscription(
  currentlySubscribed: boolean,
  client: {
    pushSubscribe?: () => Promise<boolean>;
    pushUnsubscribe?: () => Promise<void>;
  } = zahooClient
): Promise<boolean> {
  if (currentlySubscribed) {
    await client.pushUnsubscribe?.();
    return false;
  }
  const ok = await client.pushSubscribe?.();
  return Boolean(ok);
}

export function PushNotificationControlView({
  permission,
  subscribed,
  busy,
  error,
  onToggle,
}: PushNotificationControlViewProps) {
  const canToggle = permission === "default" || permission === "granted";

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-start gap-2 min-w-0">
          {subscribed ? (
            <Bell className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--accent-text)]" />
          ) : (
            <BellOff className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <div className="min-w-0">
            <h3 className="text-xs font-semibold">Push Notifications</h3>
            <p className="text-xs text-[var(--text-muted)]">
              Encrypted wake-up pings when Zahoo is closed (no message plaintext sent)
            </p>
          </div>
        </div>
        {canToggle && (
          <button
            type="button"
            role="switch"
            aria-label="Push Notifications"
            aria-checked={subscribed}
            disabled={busy}
            onClick={onToggle}
            className="ui-switch ui-focus-ring shrink-0"
          >
            <span className="ui-switch-thumb" />
          </button>
        )}
      </div>

      {permission === "ios_install_required" && (
        <p className="text-xs text-[var(--text-muted)] bg-[var(--bg-canvas)] border border-[var(--border-default)] rounded-xl p-2.5 flex items-start gap-2">
          <Share className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--accent-text)]" />
          <span>
            To enable push notifications on iOS, tap <strong>Share</strong> then{" "}
            <strong>Add to Home Screen</strong>, and open Zahoo from your home screen.
          </span>
        </p>
      )}

      {permission === "denied" && (
        <p className="text-xs text-[var(--status-warning-text)] bg-[var(--status-warning)]/10 border border-[var(--status-warning)]/25 rounded-xl p-2.5">
          Notifications are blocked in your browser settings. Re-enable them for this site to receive push alerts.
        </p>
      )}

      {permission === "unsupported" && (
        <p className="text-xs text-[var(--text-muted)]">
          Push notifications are not supported in this browser.
        </p>
      )}

      {error && (
        <p className="text-xs text-[var(--status-alert-text)]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function PushNotificationControl() {
  const [permission, setPermission] = useState<PushPermissionState>("default");
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (typeof zahooClient.pushGetState !== "function") {
      setPermission("unsupported");
      return;
    }
    void zahooClient
      .pushGetState()
      .then((state) => {
        if (!active) return;
        setPermission(state.permission);
        setSubscribed(state.subscribed);
      })
      .catch(() => {
        if (!active) return;
        setPermission("unsupported");
      });
    return () => {
      active = false;
    };
  }, []);

  const handleToggle = useCallback(() => {
    if (busy) return;
    setError(null);
    setBusy(true);
    void togglePushSubscription(subscribed)
      .then(async (nextSub) => {
        setSubscribed(nextSub);
        if (typeof zahooClient.pushGetState === "function") {
          const updated = await zahooClient.pushGetState();
          setPermission(updated.permission);
          setSubscribed(updated.subscribed);
        }
      })
      .catch((err) => {
        setError(extractErrorMessage(err));
      })
      .finally(() => {
        setBusy(false);
      });
  }, [busy, subscribed]);

  return (
    <PushNotificationControlView
      permission={permission}
      subscribed={subscribed}
      busy={busy}
      error={error}
      onToggle={handleToggle}
    />
  );
}
