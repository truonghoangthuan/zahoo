import { AlertTriangle, Download, FileText } from "lucide-react";
import { extractErrorMessage, zahooClient } from "../../lib/client";
import type { MessageDto } from "../../lib/types";
import { formatAttachmentSize, getAttachmentExtensionBadge } from "../../lib/ui-polish";

interface MessageFileAttachmentProps {
  message: MessageDto;
  isOwn: boolean;
  savingFile: boolean;
  setSavingFile: (v: boolean) => void;
  confirmExecSave: boolean;
  setConfirmExecSave: (v: boolean) => void;
  fileSaveError: string | null;
  setFileSaveError: (v: string | null) => void;
}

export function MessageFileAttachment({ message, isOwn, savingFile, setSavingFile, confirmExecSave, setConfirmExecSave, fileSaveError, setFileSaveError }: MessageFileAttachmentProps) {
  const attachment = message.attachment;
  if (!attachment) return null;
  return (
                  <div
                    className={`mt-1.5 rounded-xl border px-3 py-2.5 max-w-xs ${
                      isOwn
                        ? "border-white/25 bg-black/20 text-white"
                        : "border-[var(--border-default)] bg-[var(--bg-canvas)]/80 text-[var(--text-primary)]"
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <div
                        className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                          isOwn ? "bg-white/15" : "bg-[var(--bg-surface)] border border-[var(--border-default)]"
                        }`}
                      >
                        <FileText className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium truncate" title={attachment.file_name}>
                          {attachment.file_name}
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5 text-xs tabular-nums opacity-85">
                          <span className={`px-1.5 py-0.5 rounded font-mono text-[0.6875rem] uppercase ${isOwn ? "bg-black/20 text-white/90" : "bg-[var(--accent-primary)]/15 text-[var(--accent-text)] font-semibold"}`}>
                            {getAttachmentExtensionBadge(attachment.file_name)}
                          </span>
                          <span>{formatAttachmentSize(attachment.size_bytes)}</span>
                          {attachment.is_executable && (
                            <span
                              className={`inline-flex items-center gap-0.5 font-semibold ${
                                isOwn ? "text-[var(--status-warning-on-bubble)]" : "text-[var(--status-warning-text)]"
                              }`}
                            >
                              <AlertTriangle className="w-3 h-3" />
                              Executable
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={savingFile}
                        onClick={async () => {
                          if (attachment.is_executable && !confirmExecSave) {
                            setConfirmExecSave(true);
                            return;
                          }
                          setConfirmExecSave(false);
                          setFileSaveError(null);
                          setSavingFile(true);
                          try {
                            await zahooClient.messageSaveAttachment(message.conversation_id, message.id);
                          } catch (err) {
                            setFileSaveError(extractErrorMessage(err));
                          } finally {
                            setSavingFile(false);
                          }
                        }}
                        className={`px-2.5 py-1.5 min-h-7 rounded-lg text-xs font-medium inline-flex items-center gap-1 shrink-0 transition-all ui-focus-ring motion-safe:active:scale-[0.97] disabled:opacity-50 ${
                          isOwn
                            ? "bg-white/20 hover:bg-white/30 text-white"
                            : "bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white"
                        }`}
                        title="Save encrypted file to disk"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{savingFile ? "Saving..." : "Save"}</span>
                      </button>
                    </div>
                    {confirmExecSave && (
                      <div className={`mt-2 pt-2 border-t text-xs flex flex-col gap-1.5 ${isOwn ? "border-white/15" : "border-[var(--border-subtle)]"}`}>
                        <span
                          className={`font-medium ${
                            isOwn ? "text-[var(--status-warning-on-bubble)]" : "text-[var(--status-warning-text)]"
                          }`}
                        >
                          Executable file ({attachment.file_name}). Only save files from trusted senders.
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={async () => {
                              setConfirmExecSave(false);
                              setFileSaveError(null);
                              setSavingFile(true);
                              try {
                                await zahooClient.messageSaveAttachment(message.conversation_id, message.id);
                              } catch (err) {
                                setFileSaveError(extractErrorMessage(err));
                              } finally {
                                setSavingFile(false);
                              }
                            }}
                            className="px-2.5 py-1 min-h-7 rounded-lg bg-[var(--status-warning)] text-[#111322] font-semibold hover:opacity-90 ui-focus-ring motion-safe:active:scale-[0.97]"
                          >
                            Confirm Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmExecSave(false)}
                            className={`px-2.5 py-1 min-h-7 rounded-lg ui-focus-ring motion-safe:active:scale-[0.97] transition-colors ${isOwn ? "bg-black/20 hover:bg-black/30 text-white" : "bg-[var(--bg-surface)] border border-[var(--border-control)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"}`}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    {fileSaveError && (
                      <div
                        className={`mt-1.5 text-xs ${
                          isOwn ? "text-[var(--status-alert-on-bubble)]" : "text-[var(--status-alert-text)]"
                        }`}
                      >
                        {fileSaveError}
                      </div>
                    )}
                  </div>
  );
}
