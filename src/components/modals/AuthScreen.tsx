import { useMemo, useState } from "react";
import { AlertTriangle, Download, Eye, EyeOff, Lock, RefreshCw } from "lucide-react";
import appIcon from "../../assets/app-icon.png";
import { extractErrorMessage } from "../../lib/client";
import type { UpdateStatusDto } from "../../lib/types";
import {
  assessPasswordStrength,
  getPasswordVisibilityToggleLabel,
  resolvePasswordInputType,
} from "../../lib/ui-polish";

interface AuthScreenProps {
  updateStatus: UpdateStatusDto;
  onCheckUpdate: () => void;
  onInstallUpdate: () => void;
  onLogin: (username: string, password: string) => Promise<void>;
  onRegister: (
    username: string,
    password: string,
    displayName: string
  ) => Promise<void>;
  onRecoverAccount?: (
    username: string,
    recoveryKey: string,
    newPassword: string
  ) => Promise<void>;
}

const USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;

// Score 0 ("Too short") is never rendered by the meter (see password.length
// check at the call site), so these maps only need to cover 1-4.
const PASSWORD_STRENGTH_BAR_COLOR: Record<1 | 2 | 3 | 4, string> = {
  1: "bg-[var(--status-alert)]",
  2: "bg-[var(--status-warning)]",
  3: "bg-[var(--accent-primary)]",
  4: "bg-[var(--status-online)]",
};
const PASSWORD_STRENGTH_TEXT_COLOR: Record<1 | 2 | 3 | 4, string> = {
  1: "text-[var(--status-alert-text)]",
  2: "text-[var(--status-warning-text)]",
  3: "text-[var(--accent-text)]",
  4: "text-[var(--status-online-text)]",
};

export function AuthScreen({
  updateStatus,
  onCheckUpdate,
  onInstallUpdate,
  onLogin,
  onRegister,
  onRecoverAccount,
}: AuthScreenProps) {
  const [mode, setMode] = useState<"login" | "register" | "recover">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const passwordStrength = useMemo(
    () => assessPasswordStrength(password),
    [password]
  );
  const passwordVisibilityLabel = getPasswordVisibilityToggleLabel(showPassword);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!USERNAME_RE.test(username.trim())) {
      setError("Username must be 3–32 ASCII letters, numbers, or underscores.");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters long.");
      return;
    }
    if (mode === "register") {
      const dn = displayName.trim();
      if (dn.length < 1 || dn.length > 64) {
        setError("Display name must be between 1 and 64 characters.");
        return;
      }
    }

    if (mode === "recover" && recoveryKey.trim().length < 32) {
      setError("Enter your 32-character offline recovery key.");
      return;
    }

    setSubmitting(true);
    try {
      if (mode === "login") {
        await onLogin(username.trim(), password);
      } else if (mode === "register") {
        await onRegister(username.trim(), password, displayName.trim());
      } else if (onRecoverAccount) {
        await onRecoverAccount(username.trim(), recoveryKey.trim(), password);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="h-full w-full overflow-y-auto flex items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-primary)] p-4">
      <div className="animate-scale-in w-full max-w-sm rounded-2xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-7 shadow-[var(--shadow-elevated)]">
        <div className="flex items-center gap-3 mb-6">
          <img
            src={appIcon}
            alt="Zahoo"
            className="w-10 h-10 rounded-xl object-cover shadow-sm"
          />
          <div>
            <h1 className="text-[1.375rem] leading-7 font-semibold tracking-tight">Zahoo</h1>
            <p className="text-xs text-[var(--text-muted)]">
              Zero-knowledge Windows encrypted chat
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] mb-5">
          <button
            type="button"
            onClick={() => {
              setMode("login");
              setError(null);
            }}
            className={`py-1.5 min-h-8 text-xs font-medium rounded-lg transition-colors ui-focus-ring ${
              mode === "login"
                ? "bg-[var(--accent-primary)] text-white"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("register");
              setError(null);
            }}
            className={`py-1.5 min-h-8 text-xs font-medium rounded-lg transition-colors ui-focus-ring ${
              mode === "register"
                ? "bg-[var(--accent-primary)] text-white"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            }`}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div>
            <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
              Username
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="alice_vance"
              autoFocus
              className="ui-input w-full px-3 py-2 text-sm"
            />
          </div>

          {mode === "register" && (
            <div>
              <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
                Display Name
              </label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Alice Vance"
                className="ui-input w-full px-3 py-2 text-sm"
              />
            </div>
          )}

          {mode === "recover" && (
            <div>
              <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
                Offline Recovery Key
              </label>
              <input
                type="text"
                value={recoveryKey}
                onChange={(e) => setRecoveryKey(e.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                className="ui-input w-full px-3 py-2 font-mono text-xs"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-[var(--text-muted)] mb-1">
              {mode === "recover" ? "New Password" : "Password"}
            </label>
            <div className="relative">
              <input
                type={resolvePasswordInputType(showPassword)}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="ui-input w-full px-3 py-2 pr-10 text-sm"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="ui-icon-btn-sm absolute right-1.5 top-1/2 -translate-y-1/2"
                title={passwordVisibilityLabel}
                aria-label={passwordVisibilityLabel}
              >
                {showPassword ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
            {(mode === "register" || mode === "recover") && password.length > 0 && (
              <div className="mt-1.5" aria-live="polite">
                <div className="flex gap-1">
                  {[1, 2, 3, 4].map((segment) => (
                    <div
                      key={segment}
                      className={`h-1 flex-1 rounded-full transition-colors ${
                        segment <= passwordStrength.score
                          ? PASSWORD_STRENGTH_BAR_COLOR[passwordStrength.score as 1 | 2 | 3 | 4]
                          : "bg-[var(--border-default)]"
                      }`}
                    />
                  ))}
                </div>
                <p
                  className={`mt-1 text-xs font-medium ${PASSWORD_STRENGTH_TEXT_COLOR[passwordStrength.score as 1 | 2 | 3 | 4]}`}
                >
                  {passwordStrength.label}
                </p>
              </div>
            )}
          </div>

          {error && (
            <div className="p-2.5 rounded-xl bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="ui-btn-primary w-full !py-2.5 text-sm"
          >
            <Lock className="w-4 h-4" />
            {submitting
              ? "Deriving Keys..."
              : mode === "login"
              ? "Unlock & Sign In"
              : mode === "register"
              ? "Generate Keys & Register"
              : "Recover Account"}
          </button>
          {onRecoverAccount && (
            <button
              type="button"
              onClick={() => {
                setMode((m) => (m === "recover" ? "login" : "recover"));
                setError(null);
              }}
              className="w-full min-h-7 py-1 text-center text-xs text-[var(--accent-text)] hover:underline ui-focus-ring rounded-lg"
            >
              {mode === "recover" ? "Back to Sign In" : "Recover with Recovery Key"}
            </button>
          )}
        </form>

        <div className="mt-5 pt-4 border-t border-[var(--border-subtle)] space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs tabular-nums text-[var(--text-muted)]">
            <span>
              v{updateStatus.current_version}
              {updateStatus.phase === "up_to_date" && " • Up to date"}
              {updateStatus.phase === "checking" && " • Checking..."}
              {updateStatus.phase === "available" &&
                updateStatus.latest_version &&
                ` • v${updateStatus.latest_version} ready`}
              {updateStatus.phase === "downloading" &&
                ` • ${updateStatus.progress_percent ?? 0}%`}
              {updateStatus.phase === "installing" && " • Installing..."}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onCheckUpdate}
                disabled={
                  updateStatus.phase === "checking" ||
                  updateStatus.phase === "downloading" ||
                  updateStatus.phase === "installing"
                }
                className="inline-flex items-center gap-1 min-h-7 hover:text-[var(--text-primary)] disabled:opacity-50 ui-focus-ring rounded-md px-1.5 py-0.5"
              >
                <RefreshCw
                  className={`w-3 h-3 ${
                    updateStatus.phase === "checking" ? "animate-spin" : ""
                  }`}
                />
                Check for update
              </button>
              {updateStatus.phase === "available" && (
                <button
                  type="button"
                  onClick={onInstallUpdate}
                  className="ui-btn-primary !min-h-7 !px-2.5 !py-0.5 text-xs"
                >
                  <Download className="w-3 h-3" />
                  Update
                </button>
              )}
            </div>
          </div>

          {updateStatus.phase === "downloading" && (
            <div className="w-full h-1 rounded-full bg-[var(--bg-canvas)] overflow-hidden">
              <div
                className="h-full bg-[var(--accent-primary)] transition-all"
                style={{ width: `${updateStatus.progress_percent ?? 0}%` }}
              />
            </div>
          )}

          {updateStatus.phase === "verification_failed" && (
            <div className="p-2 rounded-xl bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)] flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                Update verification failed; installation blocked.
              </span>
            </div>
          )}

          {updateStatus.phase === "error" && updateStatus.error_message && (
            <div className="p-2 rounded-xl bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)]">
              {updateStatus.error_message}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
