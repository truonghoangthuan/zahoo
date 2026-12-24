import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Check,
  Paperclip,
  Plus,
  Send,
  Smile,
  X,
} from "lucide-react";
import { extractErrorMessage, isPwaClient, zahooClient } from "../../lib/client";
import { useEscapeLayer } from "../../hooks/useDialogFocusAndEscape";
import type { EmojiCatalogEntry } from "../../lib/emoji-catalog";

const EmojiPickerPopover = lazy(() =>
  import("../common/EmojiPickerPopover").then((m) => ({ default: m.EmojiPickerPopover }))
);
import type {
  ConversationMemberDto,
  LinkPreviewDto,
  MessageDto,
  PastedAttachmentInput,
} from "../../lib/types";
import {
  applyComposerFormatting,
  applyEmojiShortcodeSelection,
  applyMentionSelection,
  type ComposerFormatStyle,
  type ComposerSendShortcut,
  computeComposerCharacterState,
  copyTextWithFeedback,
  detectEmojiShortcodeQuery,
  detectMentionQuery,
  disambiguateAttachmentFileName,
  type EmojiShortcodeTriggerState,
  extractFirstHttpUrl,
  extractPastedImageFiles,
  type FailedSendRecoveryState,
  filterMentionCandidates,
  INLINE_FORMAT_MARKERS,
  insertTextAtCursor,
  loadComposerFormattingOpen,
  loadComposerSendShortcutPreference,
  loadRecentEmojis,
  MAX_STAGED_ATTACHMENTS,
  probeVideoDimensionsFromUrl,
  recordRecentEmoji,
  resolveComposerEscapeAction,
  resolveComposerFormatShortcut,
  resolveFailedSendRecovery,
  saveComposerFormattingOpen,
  saveRecentEmojis,
  scheduleTextareaResize,
  shouldAutoFocusComposer,
  shouldSubmitComposerOnEnterKeyPress,
  shouldTriggerEditLastMessage,
  stageAttachmentBatch,
  type StagedAttachmentItem,
  toggleInlineFormatMarker,
  validateAttachmentPath,
} from "../../lib/ui-polish";

import { ComposerEmojiShortcodeList } from "./ComposerEmojiShortcodeList";
import { ComposerFormattingToolbar } from "./ComposerFormattingToolbar";
import { ComposerMentionList } from "./ComposerMentionList";
import { ComposerReplyPreview } from "./ComposerReplyPreview";
import { ComposerStagedAttachments } from "./ComposerStagedAttachments";

interface MessageComposerProps {
  replyingTo: MessageDto | null;
  replyQuoteText?: string | null;
  onCancelReply: () => void;
  onSend: (
    text?: string,
    attachmentPath?: string,
    pastedAttachment?: PastedAttachmentInput,
    attachments?: StagedAttachmentItem[],
    linkPreview?: LinkPreviewDto | null
  ) => Promise<void>;
  onTypingChange: (isTyping: boolean) => void;
  /** Called when ArrowUp is pressed in an empty composer (issue #98), to jump into editing the sender's own last message. */
  onEditLastMessage?: () => void;
  /** Unsent draft text to restore when the composer mounts for a conversation. */
  initialText?: string;
  /** Called on every text change (and on clear after sending) so the caller can persist a per-conversation draft. */
  onDraftChange?: (text: string) => void;
  /** Current conversation's roster, used to resolve "@mention" autocomplete candidates. */
  members?: ConversationMemberDto[];
  /** Only group conversations show the "@mention" autocomplete (mentioning the only other party in a DM adds no value). */
  isGroup?: boolean;
  generateLinkPreviews?: boolean;
  onOpenPollCreator?: () => void;
  contactNicknames?: Record<string, string>;
  quickSendEmoji?: string;
  onChangeQuickSendEmoji?: (emoji: string | null) => Promise<void>;
  conversationId?: string | null;
  unlocked?: boolean;
  hasOpenModal?: boolean;
  searchOpen?: boolean;
  sendShortcut?: ComposerSendShortcut;
}

export async function stagePastedImageViaIpc(
  file: File,
  fileName: string,
  mimeType: string
) {
  const buffer = await file.arrayBuffer();
  const staged = await zahooClient.attachmentStagePastedBytes(buffer, fileName, mimeType);
  return {
    pastedBlobId: staged.paste_id,
    fileName: staged.file_name,
    mimeType: staged.mime_type,
    sizeBytes: staged.size_bytes,
    kind: staged.kind,
    isExecutable: staged.is_executable,
    width: staged.width ?? null,
    height: staged.height ?? null,
  };
}

export { scheduleTextareaResize };

export const MessageComposer = memo(function MessageComposer({
  replyingTo,
  replyQuoteText = null,
  onCancelReply,
  onSend,
  onTypingChange,
  onEditLastMessage,
  initialText = "",
  onDraftChange,
  members = [],
  isGroup = false,
  generateLinkPreviews = true,
  onOpenPollCreator,
  contactNicknames,
  quickSendEmoji = "👍",
  onChangeQuickSendEmoji,
  conversationId,
  unlocked = true,
  hasOpenModal = false,
  searchOpen = false,
  sendShortcut: sendShortcutProp,
}: MessageComposerProps) {
  const [text, setText] = useState(initialText);
  const [stagedAttachments, setStagedAttachments] = useState<StagedAttachmentItem[]>([]);
  const hasAttachment = stagedAttachments.length > 0;
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [failedSendRecovery, setFailedSendRecovery] = useState<FailedSendRecoveryState | null>(null);
  const [showFormattingToolbar, setShowFormattingToolbar] = useState(() =>
    loadComposerFormattingOpen()
  );
  const [linkPreview, setLinkPreview] = useState<LinkPreviewDto | null>(null);
  const [dismissedPreviewUrl, setDismissedPreviewUrl] = useState<string | null>(null);
  const previewSeqRef = useRef(0);
  const sendShortcut = sendShortcutProp ?? loadComposerSendShortcutPreference();
  const [showMoreActions, setShowMoreActions] = useState(false);
  const moreActionsRef = useRef<HTMLDivElement>(null);
  const moreActionsButtonRef = useRef<HTMLButtonElement | null>(null);
  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const [mentionState, setMentionState] = useState<{ query: string; start: number } | null>(
    null
  );
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0);
  const [emojiShortcodeState, setEmojiShortcodeState] =
    useState<EmojiShortcodeTriggerState | null>(null);
  const [emojiShortcodeActiveIndex, setEmojiShortcodeActiveIndex] = useState(0);
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => loadRecentEmojis());
  const [showQuickSendCustomizer, setShowQuickSendCustomizer] = useState(false);
  const lastTypingPingRef = useRef<number>(0);
  const isTypingSentRef = useRef<boolean>(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastTextareaHeightRef = useRef<number>(0);
  const resizeCancelRef = useRef<(() => void) | null>(null);
  const emojiPickerRef = useRef<HTMLDivElement | null>(null);
  const emojiButtonRef = useRef<HTMLButtonElement | null>(null);
  const quickSendContainerRef = useRef<HTMLDivElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const emojiShortcodeListRef = useRef<HTMLDivElement | null>(null);
  const draftTimerRef = useRef<number | null>(null);
  const latestTextRef = useRef(initialText);
  const lastFlushedTextRef = useRef(initialText);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const onTypingChangeRef = useRef(onTypingChange);
  onTypingChangeRef.current = onTypingChange;
  const mountedRef = useRef(true);

  const flushDraftNow = useCallback((val: string) => {
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (lastFlushedTextRef.current === val) return;
    lastFlushedTextRef.current = val;
    onDraftChangeRef.current?.(val);
  }, []);
  const flushDraftNowRef = useRef(flushDraftNow);
  flushDraftNowRef.current = flushDraftNow;

  const scheduleDraftSync = useCallback(
    (val: string) => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
      }
      draftTimerRef.current = window.setTimeout(() => {
        draftTimerRef.current = null;
        flushDraftNow(val);
      }, 250);
    },
    [flushDraftNow]
  );

  const stagedAttachmentsRef = useRef<StagedAttachmentItem[]>([]);
  stagedAttachmentsRef.current = stagedAttachments;

  useEscapeLayer({
    active: showMoreActions,
    onEscape: () => {
      setShowMoreActions(false);
      moreActionsButtonRef.current?.focus();
    },
  });

  useEffect(() => {
    if (!showMoreActions) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (moreActionsRef.current && !moreActionsRef.current.contains(e.target as Node)) {
        setShowMoreActions(false);
      }
    };
    const handleWindowBlur = () => {
      setShowMoreActions(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("blur", handleWindowBlur);
    const rootEl = composerRootRef.current;
    const ro =
      typeof ResizeObserver !== "undefined" && rootEl
        ? new ResizeObserver(() => {
            if (rootEl.clientWidth >= 448) {
              setShowMoreActions(false);
            }
          })
        : null;
    ro?.observe(rootEl!);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("blur", handleWindowBlur);
      ro?.disconnect();
    };
  }, [showMoreActions]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resizeCancelRef.current?.();
      resizeCancelRef.current = null;
      if (isTypingSentRef.current) {
        isTypingSentRef.current = false;
        onTypingChangeRef.current(false);
      }
      flushDraftNowRef.current(latestTextRef.current);
      for (const item of stagedAttachmentsRef.current) {
        if (item.previewUrl?.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(item.previewUrl);
        }
        if (item.pastedBlobId) {
          void zahooClient.attachmentDiscardStagedPaste(item.pastedBlobId).catch(() => {});
        }
      }
    };
  }, []);

  useEffect(() => {
    if (!replyingTo?.id) return;
    textareaRef.current?.focus();
  }, [replyingTo?.id, replyQuoteText]);

  useEffect(() => {
    setFailedSendRecovery(null);
    if (!conversationId) return;
    if (
      shouldAutoFocusComposer({
        selectedConversationId: conversationId,
        unlocked,
        hasOpenModal,
        searchOpen,
      })
    ) {
      const raf = requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [conversationId]);

  useEffect(() => {
    const firstUrl = generateLinkPreviews ? extractFirstHttpUrl(text) : null;
    if (!firstUrl || firstUrl === dismissedPreviewUrl) {
      previewSeqRef.current += 1;
      setLinkPreview(null);
      return;
    }
    if (linkPreview?.url === firstUrl) {
      return;
    }
    const seq = ++previewSeqRef.current;
    const timer = window.setTimeout(() => {
      void zahooClient
        .linkPreviewFetch(firstUrl)
        .then((res) => {
          if (!mountedRef.current || previewSeqRef.current !== seq) return;
          setLinkPreview(res ?? null);
        })
        .catch(() => {
          if (!mountedRef.current || previewSeqRef.current !== seq) return;
          setLinkPreview(null);
        });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [text, generateLinkPreviews, dismissedPreviewUrl, linkPreview?.url]);

  // Close the emoji picker on an outside click, matching other popovers in
  // the app (e.g. the attachment/reply affordances dismiss without needing
  // Escape too).
  useEffect(() => {
    if (!showEmojiPicker) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (emojiPickerRef.current?.contains(target)) return;
      if (emojiButtonRef.current?.contains(target)) return;
      setShowEmojiPicker(false);
    };
    const onBlur = () => setShowEmojiPicker(false);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [showEmojiPicker]);

  useEscapeLayer({
    active: showEmojiPicker,
    onEscape: () => setShowEmojiPicker(false),
  });

  useEscapeLayer({
    active: showQuickSendCustomizer,
    onEscape: () => setShowQuickSendCustomizer(false),
  });

  useEffect(() => {
    if (!showQuickSendCustomizer) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        quickSendContainerRef.current &&
        !quickSendContainerRef.current.contains(e.target as Node)
      ) {
        setShowQuickSendCustomizer(false);
      }
    };
    const onBlur = () => setShowQuickSendCustomizer(false);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [showQuickSendCustomizer]);

  // Close the "@mention" dropdown on an outside click, same convention as
  // the emoji picker above (selection itself happens via onMouseDown so it
  // fires before this would dismiss it).
  useEffect(() => {
    if (!mentionState) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (mentionListRef.current?.contains(target)) return;
      if (textareaRef.current?.contains(target)) return;
      setMentionState(null);
    };
    const onBlur = () => setMentionState(null);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [mentionState]);

  const mentionCandidates = useMemo(
    () =>
      isGroup && mentionState
        ? filterMentionCandidates(members, mentionState.query, true, contactNicknames)
        : [],
    [isGroup, mentionState, members, contactNicknames]
  );

  useEffect(() => {
    if (!emojiShortcodeState) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (emojiShortcodeListRef.current?.contains(target)) return;
      if (textareaRef.current?.contains(target)) return;
      setEmojiShortcodeState(null);
    };
    const onBlur = () => setEmojiShortcodeState(null);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [emojiShortcodeState]);

  const [emojiShortcodeSearchFn, setEmojiShortcodeSearchFn] = useState<
    ((query: string, recents: string[], limit: number) => EmojiCatalogEntry[]) | null
  >(null);
  const [copiedFailedSend, setCopiedFailedSend] = useState(false);
  const [showPwaAttachMenu, setShowPwaAttachMenu] = useState(false);
  const pwaMediaInputRef = useRef<HTMLInputElement | null>(null);
  const pwaFileInputRef = useRef<HTMLInputElement | null>(null);
  const pwaAttachMenuRef = useRef<HTMLDivElement | null>(null);
  const failedCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (failedCopyTimerRef.current !== null) {
        window.clearTimeout(failedCopyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!emojiShortcodeState || emojiShortcodeSearchFn) return;
    let cancelled = false;
    void import("../../lib/emoji-catalog").then((mod) => {
      if (!cancelled) {
        setEmojiShortcodeSearchFn(() => mod.searchEmojiShortcodes);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [emojiShortcodeState, emojiShortcodeSearchFn]);

  const emojiShortcodeCandidates = useMemo(
    () =>
      emojiShortcodeState &&
      emojiShortcodeSearchFn &&
      !(isGroup && mentionState && mentionCandidates.length > 0)
        ? emojiShortcodeSearchFn(emojiShortcodeState.query, recentEmojis, 8)
        : [],
    [emojiShortcodeState, emojiShortcodeSearchFn, isGroup, mentionState, mentionCandidates.length, recentEmojis]
  );

  const revokePreviewUrl = (url: string | null) => {
    if (url?.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  };

  const clearAttachment = (discardRemoteBlobs = true) => {
    for (const item of stagedAttachmentsRef.current) {
      revokePreviewUrl(item.previewUrl);
      if (discardRemoteBlobs && item.pastedBlobId) {
        void zahooClient.attachmentDiscardStagedPaste(item.pastedBlobId).catch(() => {});
      }
    }
    setStagedAttachments([]);
  };

  const removeStagedAttachment = (id: string) => {
    setStagedAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) {
        revokePreviewUrl(target.previewUrl);
        if (target.pastedBlobId) {
          void zahooClient.attachmentDiscardStagedPaste(target.pastedBlobId).catch(() => {});
        }
      }
      return prev.filter((item) => item.id !== id);
    });
  };

  const toggleStagedAttachmentSpoiler = (id: string) => {
    setStagedAttachments((prev) =>
      prev.map((item) =>
        item.id === id && (item.kind === "image" || item.kind === "video")
          ? { ...item, isSpoiler: !item.isSpoiler }
          : item
      )
    );
  };

  const stageFilePaths = useCallback(async (nativePaths: string[]) => {
    if (nativePaths.length === 0) return;
    setError(null);

    const remainingSlots = Math.max(0, MAX_STAGED_ATTACHMENTS - stagedAttachmentsRef.current.length);
    const toPreview = nativePaths.slice(0, remainingSlots);
    const overflowCount = nativePaths.length - toPreview.length;

    const incoming: Array<{ item?: StagedAttachmentItem; error?: string }> = [];
    if (toPreview.length > 0) {
      try {
        const previews = await zahooClient.attachmentStagePreview(toPreview);
        for (const p of previews) {
          if (p.error) {
            incoming.push({ error: `${p.file_name}: ${p.error}` });
          } else {
            let width = p.width ?? null;
            let height = p.height ?? null;
            if (p.kind === "video" && (width == null || height == null) && p.preview_data_url) {
              const probed = await probeVideoDimensionsFromUrl(p.preview_data_url);
              if (probed) {
                width = probed.width;
                height = probed.height;
              }
            }
            incoming.push({
              item: {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                source: "path",
                filePath: p.file_path,
                fileName: p.file_name,
                mimeType: p.mime_type,
                sizeBytes: p.size_bytes,
                kind: p.kind,
                previewUrl: p.preview_data_url,
                isExecutable: p.is_executable,
                width,
                height,
              },
            });
          }
        }
      } catch {
        for (const path of toPreview) {
          const validation = validateAttachmentPath(path);
          if (!validation.ok) {
            incoming.push({ error: validation.error });
          } else {
            incoming.push({
              item: {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                source: "path",
                filePath: path,
                fileName: validation.fileName,
                mimeType: "application/octet-stream",
                sizeBytes: 0,
                kind: validation.previewKind,
                previewUrl: null,
                isExecutable: false,
              },
            });
          }
        }
      }
    }

    if (overflowCount > 0) {
      incoming.push({
        error: `You can attach up to ${MAX_STAGED_ATTACHMENTS} files per message.`,
      });
    }

    if (!mountedRef.current) return;
    const { items, errors } = stageAttachmentBatch(stagedAttachmentsRef.current, incoming);
    setStagedAttachments(items);
    if (errors.length > 0) {
      setError(errors.join(" "));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unlistenPromise = zahooClient.onFileDragDrop((event) => {
      if (cancelled) return;
      if (event.type === "enter" || event.type === "over") {
        setIsDragOver(true);
      } else if (event.type === "leave") {
        setIsDragOver(false);
      } else if (event.type === "drop") {
        setIsDragOver(false);
        if (event.paths.length > 0) {
          void stageFilePaths(event.paths);
        }
      }
    });
    return () => {
      cancelled = true;
      unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [stageFilePaths]);

  const resizeTextarea = useCallback((shouldShrinkCheck = false) => {
    const el = textareaRef.current;
    if (!el) return;
    resizeCancelRef.current?.();
    resizeCancelRef.current = scheduleTextareaResize(
      el,
      lastTextareaHeightRef,
      window.requestAnimationFrame.bind(window),
      window.cancelAnimationFrame.bind(window),
      120,
      shouldShrinkCheck
    );
  }, []);

  useEffect(() => {
    resizeTextarea(true);
  }, [resizeTextarea]);

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const results = extractPastedImageFiles(e.clipboardData);
    if (results.length === 0) return;
    e.preventDefault();
    setError(null);

    const takenNames = new Set(stagedAttachmentsRef.current.map((a) => a.fileName));
    const incoming: Array<{ item?: StagedAttachmentItem; error?: string }> = [];

    for (const result of results) {
      if (!result.ok) {
        incoming.push({ error: result.error });
        continue;
      }
      try {
        const uniqueName = disambiguateAttachmentFileName(result.fileName, takenNames);
        takenNames.add(uniqueName);
        const staged = await stagePastedImageViaIpc(result.file, uniqueName, result.mimeType);
        if (!mountedRef.current) {
          void zahooClient.attachmentDiscardStagedPaste(staged.pastedBlobId).catch(() => {});
          return;
        }
        const previewUrl =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(result.file)
            : null;
        incoming.push({
          item: {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            source: "pasted",
            pastedBlobId: staged.pastedBlobId,
            fileName: staged.fileName,
            mimeType: staged.mimeType,
            sizeBytes: staged.sizeBytes,
            kind: staged.kind,
            previewUrl,
            isExecutable: staged.isExecutable,
            width: staged.width,
            height: staged.height,
          },
        });
      } catch (err) {
        incoming.push({ error: extractErrorMessage(err) || "Unable to read pasted image." });
      }
    }

    if (!mountedRef.current) {
      for (const entry of incoming) {
        if (entry.item?.pastedBlobId) {
          void zahooClient.attachmentDiscardStagedPaste(entry.item.pastedBlobId).catch(() => {});
        }
        revokePreviewUrl(entry.item?.previewUrl ?? null);
      }
      return;
    }
    const { items, errors } = stageAttachmentBatch(stagedAttachmentsRef.current, incoming);
    setStagedAttachments(items);
    if (errors.length > 0) {
      setError(errors.join(" "));
    }
  };

  const handleTextChange = (val: string, cursor: number = val.length) => {
    const shrank = val.length < latestTextRef.current.length;
    latestTextRef.current = val;
    setText(val);
    scheduleDraftSync(val);
    resizeTextarea(shrank);
    const now = Date.now();
    if (val.trim().length > 0) {
      if (!isTypingSentRef.current || now - lastTypingPingRef.current > 2000) {
        lastTypingPingRef.current = now;
        isTypingSentRef.current = true;
        onTypingChange(true);
      }
    } else if (isTypingSentRef.current) {
      isTypingSentRef.current = false;
      onTypingChange(false);
    }
    const nextMention = detectMentionQuery(val, cursor);
    setMentionState(nextMention);
    setMentionActiveIndex(0);
    if (isGroup && nextMention) {
      setEmojiShortcodeState(null);
    } else {
      setEmojiShortcodeState(detectEmojiShortcodeQuery(val, cursor));
      setEmojiShortcodeActiveIndex(0);
    }
  };

  const handlePickAttachment = async () => {
    setError(null);
    try {
      const selectedPaths = await zahooClient.pickAttachmentFiles();
      if (selectedPaths.length > 0) {
        await stageFilePaths(selectedPaths);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const selectMention = (member: ConversationMemberDto) => {
    if (!mentionState) return;
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? text.length;
    const result = applyMentionSelection(text, mentionState.start, cursor, member.username);
    handleTextChange(result.text, result.cursor);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(result.cursor, result.cursor);
    });
  };

  const selectEmojiShortcode = (entry: EmojiCatalogEntry) => {
    if (!emojiShortcodeState) return;
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? text.length;
    const result = applyEmojiShortcodeSelection(
      text,
      emojiShortcodeState.start,
      cursor,
      entry.emoji
    );
    const nextRecent = recordRecentEmoji(recentEmojis, entry.emoji);
    setRecentEmojis(nextRecent);
    saveRecentEmojis(nextRecent);
    setEmojiShortcodeState(null);
    handleTextChange(result.text, result.cursor);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(result.cursor, result.cursor);
    });
  };

  const submitMessage = async () => {
    setError(null);
    setFailedSendRecovery(null);
    const trimmed = text.trim();
    if (!trimmed && !hasAttachment) return;

    const attachmentsSnapshot = stagedAttachmentsRef.current;
    const first = attachmentsSnapshot[0];
    const activePreview =
      generateLinkPreviews &&
      linkPreview &&
      trimmed &&
      trimmed.includes(linkPreview.url)
        ? linkPreview
        : null;

    // Clear composer synchronously (< 30 ms) before awaiting network/outbox IPC.
    latestTextRef.current = "";
    setText("");
    setLinkPreview(null);
    setDismissedPreviewUrl(null);
    previewSeqRef.current += 1;
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.overflowY = "hidden";
      lastTextareaHeightRef.current = 0;
    }
    if (attachmentsSnapshot.length > 0) {
      clearAttachment(false);
    }
    if (isTypingSentRef.current) {
      isTypingSentRef.current = false;
      onTypingChange(false);
    }
    flushDraftNow("");
    setMentionState(null);
    setEmojiShortcodeState(null);

    try {
      if (attachmentsSnapshot.length > 0) {
        await onSend(
          trimmed || undefined,
          first?.source === "path" ? first.filePath : undefined,
          first?.source === "pasted" ? first.pasted : undefined,
          attachmentsSnapshot,
          activePreview
        );
      } else {
        await onSend(trimmed, undefined, undefined, undefined, activePreview);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const errMsg = extractErrorMessage(err);
      if (trimmed) {
        const recovery = resolveFailedSendRecovery(trimmed, latestTextRef.current, errMsg);
        if (recovery.restoreDirect) {
          latestTextRef.current = recovery.text;
          setText(recovery.text);
          flushDraftNow(recovery.text);
          setFailedSendRecovery(null);
          setError(recovery.errorMessage);
        } else {
          setFailedSendRecovery(recovery.recovery);
        }
      } else {
        setError(errMsg);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitMessage();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Ctrl/Cmd+B / I / Shift+X toggle the inline **bold**/*italic*/
    // ~~strikethrough~~ markers message bubbles already render (issue
    // #113), matching the Word/Docs/Slack text-editor convention instead
    // of requiring the literal markers to be typed blind by hand.
    const formatShortcut = resolveComposerFormatShortcut(e.key, e.ctrlKey || e.metaKey, e.shiftKey);
    if (formatShortcut) {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? text.length;
      const result = toggleInlineFormatMarker(text, start, end, INLINE_FORMAT_MARKERS[formatShortcut]);
      handleTextChange(result.text, result.selectionEnd);
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(result.selectionStart, result.selectionEnd);
      });
      return;
    }
    if (mentionState && mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionActiveIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionActiveIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        selectMention(mentionCandidates[mentionActiveIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMentionState(null);
        return;
      }
    }
    if (emojiShortcodeState && emojiShortcodeCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setEmojiShortcodeActiveIndex((i) => (i + 1) % emojiShortcodeCandidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setEmojiShortcodeActiveIndex(
          (i) => (i - 1 + emojiShortcodeCandidates.length) % emojiShortcodeCandidates.length
        );
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        selectEmojiShortcode(emojiShortcodeCandidates[emojiShortcodeActiveIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setEmojiShortcodeState(null);
        return;
      }
    }
    if (e.key === "Enter") {
      const shouldSubmit = shouldSubmitComposerOnEnterKeyPress(
        sendShortcut,
        e.shiftKey,
        e.ctrlKey,
        e.metaKey
      );
      if (shouldSubmit) {
        e.preventDefault();
        if (text.trim().length > 0 || hasAttachment) {
          void submitMessage();
        }
        return;
      }
      // Not the configured send combo: let Enter fall through to the
      // textarea's native newline-insertion behavior.
    }
    if (
      e.key === "ArrowUp" &&
      onEditLastMessage &&
      shouldTriggerEditLastMessage(
        text,
        Boolean(
          (mentionState && mentionCandidates.length > 0) ||
            (emojiShortcodeState && emojiShortcodeCandidates.length > 0)
        )
      )
    ) {
      e.preventDefault();
      onEditLastMessage();
      return;
    }
    if (e.key === "Escape") {
      const action = resolveComposerEscapeAction(
        Boolean(replyingTo),
        hasAttachment,
        showEmojiPicker
      );
      if (action === "close_emoji_picker") {
        e.preventDefault();
        e.stopPropagation();
        setShowEmojiPicker(false);
      } else if (action === "cancel_reply") {
        e.preventDefault();
        e.stopPropagation();
        onCancelReply();
      } else if (action === "clear_attachment") {
        e.preventDefault();
        e.stopPropagation();
        clearAttachment();
      }
      // action === "none": let Escape propagate (e.g. to close an unrelated modal).
    }
  };

  const handleEmojiPick = (emoji: string) => {
    const el = textareaRef.current;
    const selectionStart = el?.selectionStart ?? text.length;
    const selectionEnd = el?.selectionEnd ?? text.length;
    const result = insertTextAtCursor(text, selectionStart, selectionEnd, emoji);
    handleTextChange(result.text, result.cursor);
    setShowEmojiPicker(false);
    // Restore focus and caret position so picking an emoji feels like typing
    // it rather than knocking focus out of the composer.
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(result.cursor, result.cursor);
    });
  };

  const charState = computeComposerCharacterState(text.length);

  const handleApplyFormat = (style: ComposerFormatStyle) => {
    const el = textareaRef.current;
    const selectionStart = el?.selectionStart ?? text.length;
    const selectionEnd = el?.selectionEnd ?? text.length;
    const result = applyComposerFormatting(text, selectionStart, selectionEnd, style);
    handleTextChange(result.text, result.selectionEnd);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(result.selectionStart, result.selectionEnd);
    });
  };

  return (
    <div
      ref={composerRootRef}
      onDragOver={(e) => {
        e.preventDefault();
        if (isPwaClient && !isDragOver) {
          setIsDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (isPwaClient && e.currentTarget === e.target) {
          setIsDragOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (!isPwaClient) return;
        setIsDragOver(false);
        const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
        if (files.length === 0 || !zahooClient.stageBrowserFiles) return;
        void zahooClient
          .stageBrowserFiles(files)
          .then((handles) => stageFilePaths(handles))
          .catch((err) => setError(`Failed to attach file: ${extractErrorMessage(err)}`));
      }}
      className="relative px-3 sm:px-5 py-3 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]/50"
    >
      <div className="w-full max-w-4xl mx-auto">
      {isDragOver && (
        <div className="animate-fade-in absolute inset-1 z-10 flex items-center justify-center gap-2 rounded-xl border-2 border-dashed border-[var(--accent-primary)] bg-[var(--bg-surface)]/95 text-xs font-medium text-[var(--accent-text)] pointer-events-none">
          <Paperclip className="w-3.5 h-3.5" />
          Drop to attach a file (up to 50 MB)
        </div>
      )}
      {linkPreview && (
        <div
          className="animate-slide-up-fade mb-2 flex items-start justify-between gap-2 px-3 py-2 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-default)] text-xs"
          aria-label="Link preview"
        >
          <div className="min-w-0">
            {linkPreview.site_name && (
              <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] truncate">
                {linkPreview.site_name}
              </div>
            )}
            <div className="font-semibold text-[var(--text-primary)] truncate">
              {linkPreview.title}
            </div>
            {linkPreview.description && (
              <div className="text-xs text-[var(--text-muted)] line-clamp-1">
                {linkPreview.description}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setDismissedPreviewUrl(linkPreview.url);
              setLinkPreview(null);
            }}
            className="ui-icon-btn-sm shrink-0"
            aria-label="Dismiss link preview"
            title="Dismiss link preview"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {replyingTo && (
        <ComposerReplyPreview replyingTo={replyingTo} replyQuoteText={replyQuoteText} contactNicknames={contactNicknames} onCancelReply={onCancelReply} />
      )}

      {error && (
        <div className="animate-slide-up-fade mb-2 px-3 py-1.5 rounded-lg bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)]">
          {error}
        </div>
      )}

      {failedSendRecovery && (
        <div
          role="alert"
          className="animate-slide-up-fade mb-2 flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[var(--status-alert)]/10 border border-[var(--status-alert)]/30 text-xs text-[var(--status-alert-text)]"
        >
          <span className="min-w-0 truncate font-medium">
            Send failed ({failedSendRecovery.errorMessage}): &ldquo;{failedSendRecovery.rejectedText}&rdquo;
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                const combined = latestTextRef.current
                  ? `${latestTextRef.current}\n${failedSendRecovery.rejectedText}`
                  : failedSendRecovery.rejectedText;
                handleTextChange(combined, combined.length);
                if (failedCopyTimerRef.current !== null) {
                  window.clearTimeout(failedCopyTimerRef.current);
                  failedCopyTimerRef.current = null;
                }
                setCopiedFailedSend(false);
                setFailedSendRecovery(null);
                requestAnimationFrame(() => textareaRef.current?.focus());
              }}
              className="ui-btn-secondary !min-h-7 !px-2.5 !py-0.5 text-xs"
            >
              Restore
            </button>
            <button
              type="button"
              onClick={() => {
                void copyTextWithFeedback(failedSendRecovery.rejectedText, () => {
                  setCopiedFailedSend(true);
                  if (failedCopyTimerRef.current !== null) {
                    window.clearTimeout(failedCopyTimerRef.current);
                  }
                  failedCopyTimerRef.current = window.setTimeout(() => {
                    setCopiedFailedSend(false);
                    failedCopyTimerRef.current = null;
                  }, 1500);
                });
              }}
              className="ui-btn-secondary !min-h-7 !px-2.5 !py-0.5 text-xs"
            >
              {copiedFailedSend ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[var(--status-online-text)]" />
                  Copied
                </>
              ) : (
                "Copy"
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                if (failedCopyTimerRef.current !== null) {
                  window.clearTimeout(failedCopyTimerRef.current);
                  failedCopyTimerRef.current = null;
                }
                setCopiedFailedSend(false);
                setFailedSendRecovery(null);
              }}
              className="ui-icon-btn-sm"
              aria-label="Dismiss failed message notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {stagedAttachments.length > 0 && (
        <ComposerStagedAttachments items={stagedAttachments} onClearAll={() => clearAttachment(true)} onToggleSpoiler={toggleStagedAttachmentSpoiler} onRemove={removeStagedAttachment} />
      )}

      {showFormattingToolbar && <ComposerFormattingToolbar onApplyFormat={handleApplyFormat} />}

      <form
        onSubmit={handleSubmit}
        className="flex items-end gap-1 sm:gap-2 relative rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface-elevated)] px-2 py-1.5 transition-[border-color,box-shadow] focus-within:border-[var(--focus-ring)] focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--focus-ring)_22%,transparent)]"
      >
        <div ref={moreActionsRef} className="relative shrink-0 @md:hidden">
          <button
            ref={moreActionsButtonRef}
            type="button"
            onClick={() => setShowMoreActions((v) => !v)}
            className={`ui-icon-btn min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 @md:hidden ${
              showMoreActions
                ? "!text-[var(--accent-text)] bg-[var(--accent-primary)]/10"
                : "hover:text-[var(--accent-text)]"
            }`}
            aria-label="More composer actions"
            aria-expanded={showMoreActions}
            title="More actions"
          >
            <Plus className="w-4 h-4" />
          </button>
          {showMoreActions && (
            <div className="absolute bottom-full left-0 mb-2 z-20 min-w-44 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-elevated)]">
              <button
                type="button"
                aria-pressed={showFormattingToolbar}
                onClick={() => {
                  setShowFormattingToolbar((v) => {
                    const next = !v;
                    saveComposerFormattingOpen(next);
                    return next;
                  });
                  setShowMoreActions(false);
                  textareaRef.current?.focus();
                }}
                className="ui-focus-ring-inset w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <span>Formatting</span>
                <span className="text-xs text-[var(--text-muted)]">Aa</span>
              </button>
              {isGroup && onOpenPollCreator && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMoreActions(false);
                    onOpenPollCreator();
                  }}
                  className="ui-focus-ring-inset w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <BarChart3 className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                  <span>Create Poll</span>
                </button>
              )}
            </div>
          )}
        </div>
        <div className="relative shrink-0">
          <button
            ref={emojiButtonRef}
            type="button"
            onClick={() => setShowEmojiPicker((v) => !v)}
            className={`ui-icon-btn min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 ${
              showEmojiPicker
                ? "!text-[var(--accent-text)] bg-[var(--accent-primary)]/10"
                : "hover:text-[var(--accent-text)]"
            }`}
            aria-label="Insert emoji"
            aria-expanded={showEmojiPicker}
            title="Insert emoji"
          >
            <Smile className="w-4 h-4" />
          </button>
          {showEmojiPicker && (
            <div ref={emojiPickerRef} className="absolute bottom-full left-0 mb-2 z-20">
              <Suspense fallback={null}>
                <EmojiPickerPopover
                  onSelect={handleEmojiPick}
                  onClose={() => setShowEmojiPicker(false)}
                  align="left"
                />
              </Suspense>
            </div>
          )}
        </div>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() =>
            setShowFormattingToolbar((v) => {
              const next = !v;
              saveComposerFormattingOpen(next);
              return next;
            })
          }
          className={`ui-icon-btn shrink-0 hidden @md:inline-flex !w-auto min-h-9 px-2 sm:px-2.5 text-xs font-semibold ${
            showFormattingToolbar
              ? "!text-[var(--accent-text)] bg-[var(--accent-primary)]/10"
              : "hover:text-[var(--accent-text)]"
          }`}
          aria-label="Toggle formatting toolbar"
          aria-expanded={showFormattingToolbar}
          title="Toggle formatting toolbar"
        >
          Aa
        </button>

        {isPwaClient ? (
          <div ref={pwaAttachMenuRef} className="relative shrink-0">
            <input
              ref={pwaMediaInputRef}
              type="file"
              accept="image/*,video/*"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                if (files.length === 0 || !zahooClient.stageBrowserFiles) return;
                void zahooClient
                  .stageBrowserFiles(files)
                  .then((handles) => stageFilePaths(handles))
                  .catch((err) => setError(`Failed to attach media: ${extractErrorMessage(err)}`));
              }}
            />
            <input
              ref={pwaFileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                if (files.length === 0 || !zahooClient.stageBrowserFiles) return;
                void zahooClient
                  .stageBrowserFiles(files)
                  .then((handles) => stageFilePaths(handles))
                  .catch((err) => setError(`Failed to attach file: ${extractErrorMessage(err)}`));
              }}
            />
            <button
              type="button"
              onClick={() => setShowPwaAttachMenu((v) => !v)}
              className="ui-icon-btn shrink-0 min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 hover:text-[var(--accent-text)]"
              aria-label="Attach file (up to 50 MB)"
              aria-expanded={showPwaAttachMenu}
              title="Attach file (up to 50 MB)"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            {showPwaAttachMenu && (
              <div className="absolute bottom-full left-0 mb-2 z-20 min-w-44 rounded-xl border border-[var(--border-elevated)] bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-elevated)]">
                <button
                  type="button"
                  onClick={() => {
                    setShowPwaAttachMenu(false);
                    pwaMediaInputRef.current?.click();
                  }}
                  className="ui-focus-ring-inset w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] text-left"
                >
                  Photos &amp; Videos
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowPwaAttachMenu(false);
                    pwaFileInputRef.current?.click();
                  }}
                  className="ui-focus-ring-inset w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] text-left"
                >
                  Files
                </button>
              </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void handlePickAttachment()}
            className="ui-icon-btn shrink-0 min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 hover:text-[var(--accent-text)]"
            aria-label="Attach file (up to 50 MB)"
            title="Attach file (up to 50 MB)"
          >
            <Paperclip className="w-4 h-4" />
          </button>
        )}

        {isGroup && onOpenPollCreator && (
          <button
            type="button"
            onClick={onOpenPollCreator}
            className="ui-icon-btn shrink-0 hidden @md:inline-flex min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 hover:text-[var(--accent-text)]"
            aria-label="Create poll"
            title="Create group poll"
          >
            <BarChart3 className="w-4 h-4" />
          </button>
        )}

        <div className="relative flex-1 min-w-0 flex">
          {mentionState && mentionCandidates.length > 0 && (
            <ComposerMentionList candidates={mentionCandidates} listRef={mentionListRef} activeIndex={mentionActiveIndex} contactNicknames={contactNicknames} onSelect={selectMention} onHover={setMentionActiveIndex} />
          )}
          {emojiShortcodeState && emojiShortcodeCandidates.length > 0 && (
            <ComposerEmojiShortcodeList candidates={emojiShortcodeCandidates} listRef={emojiShortcodeListRef} activeIndex={emojiShortcodeActiveIndex} onSelect={selectEmojiShortcode} onHover={setEmojiShortcodeActiveIndex} />
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            onChange={(e) =>
              handleTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
            }
            onPaste={(e) => void handlePaste(e)}
            onBlur={() => flushDraftNow(latestTextRef.current)}
            onKeyDown={handleKeyDown}
            aria-label="Write an encrypted message"
            placeholder="Write an encrypted message..."
            className="flex-1 min-w-0 min-h-9 px-2 py-1.5 text-base sm:text-sm leading-[1.5] max-h-[120px] resize-none overflow-y-hidden bg-transparent border-0 text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
        </div>

        {!text.trim() && !hasAttachment ? (
          <div ref={quickSendContainerRef} className="relative">
            {showQuickSendCustomizer && onChangeQuickSendEmoji && (
              <div className="absolute bottom-full right-0 mb-2 z-30 flex flex-col items-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setShowQuickSendCustomizer(false);
                    void onChangeQuickSendEmoji(null);
                  }}
                  className="ui-btn-secondary !min-h-7 !px-2.5 !py-1 text-xs border-[var(--border-elevated)] shadow-[var(--shadow-elevated)]"
                >
                  Reset to 👍
                </button>
                <Suspense fallback={null}>
                  <EmojiPickerPopover
                    onSelect={(emoji) => {
                      setShowQuickSendCustomizer(false);
                      void onChangeQuickSendEmoji(emoji);
                    }}
                    onClose={() => setShowQuickSendCustomizer(false)}
                    align="right"
                  />
                </Suspense>
              </div>
            )}
            <button
              type="button"
              disabled={sending}
              onClick={() => {
                if (sending) return;
                setSending(true);
                void onSend(quickSendEmoji, undefined).finally(() => {
                  if (mountedRef.current) setSending(false);
                });
              }}
              onContextMenu={(e) => {
                if (!onChangeQuickSendEmoji) return;
                e.preventDefault();
                setShowQuickSendCustomizer((v) => !v);
              }}
              className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 p-1.5 sm:p-2 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-control)] text-base leading-none hover:bg-[var(--bg-hover)] ui-focus-ring motion-safe:active:scale-[0.97] disabled:opacity-40 transition-all duration-150"
              aria-label={`Send quick ${quickSendEmoji} reaction`}
              title={
                onChangeQuickSendEmoji
                  ? `Send ${quickSendEmoji} (right-click to customize)`
                  : `Send ${quickSendEmoji}`
              }
            >
              {quickSendEmoji}
            </button>
          </div>
        ) : (
          <button
            type="submit"
            className="ui-btn-primary shrink-0 min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 !p-2 sm:!p-2.5"
            aria-label="Send encrypted message"
            title="Send encrypted message"
          >
            <Send className="w-4 h-4" />
          </button>
        )}
      </form>

      {charState.show && (
        <p
          className={`mt-1 text-right text-xs tabular-nums font-medium ${
            charState.isOverLimit
              ? "text-[var(--status-alert-text)]"
              : "text-[var(--status-warning-text)]"
          }`}
          role="status"
        >
          {charState.isOverLimit
            ? `${Math.abs(charState.remaining)} characters over the suggested length`
            : `${charState.remaining} characters remaining`}
        </p>
      )}
      </div>
    </div>
  );
});
