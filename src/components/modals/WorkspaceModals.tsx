import { lazy, Suspense, type ComponentProps, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ActiveModal, NicknameTarget } from "../../hooks/useSessionLifecycle";
import { mergeConversationUpdate } from "../../lib/conversations";
import { tauriClient } from "../../lib/tauri-client";
import { upsertMessageWithReplySync } from "../../lib/timeline";
import type {
  ContactDto,
  ContactRequestsOverviewDto,
  ConversationDto,
  DesktopPreferencesDto,
  MessageDto,
  PhoneDropStatusDto,
  UpdateStatusDto,
  UserProfileDto,
} from "../../lib/types";
import { type ComposerSendShortcut, DEFAULT_APP_ZOOM, stepAppZoomLevel, type buildConversationMediaGallery } from "../../lib/ui-polish";
import type { ReleaseNotes } from "../../lib/changelog";

const MediaLightbox = lazy(() =>
  import("../chat/MediaLightbox").then((m) => ({ default: m.MediaLightbox }))
);
const ProfileModal = lazy(() =>
  import("./ProfileModal").then((m) => ({ default: m.ProfileModal }))
);
const GroupManageDrawer = lazy(() =>
  import("./GroupManageDrawer").then((m) => ({ default: m.GroupManageDrawer }))
);
const KeyboardShortcutsModal = lazy(() =>
  import("./KeyboardShortcutsModal").then((m) => ({
    default: m.KeyboardShortcutsModal,
  }))
);
const ForwardMessageModal = lazy(() =>
  import("./ForwardMessageModal").then((m) => ({
    default: m.ForwardMessageModal,
  }))
);
const PollCreatorModal = lazy(() =>
  import("./PollCreatorModal").then((m) => ({ default: m.PollCreatorModal }))
);
const QuickSwitcherModal = lazy(() =>
  import("./QuickSwitcherModal").then((m) => ({
    default: m.QuickSwitcherModal,
  }))
);
const ContactNicknameModal = lazy(() =>
  import("./ContactNicknameModal").then((m) => ({
    default: m.ContactNicknameModal,
  }))
);
const PhoneDropModal = lazy(() =>
  import("./PhoneDropModal").then((m) => ({
    default: m.PhoneDropModal,
  }))
);
const WhatsNewModal = lazy(() =>
  import("./WhatsNewModal").then((m) => ({
    default: m.WhatsNewModal,
  }))
);
const BugReportModal = lazy(() =>
  import("./BugReportModal").then((m) => ({
    default: m.BugReportModal,
  }))
);

type Setter<T> = Dispatch<SetStateAction<T>>;
type ProfileProps = ComponentProps<typeof ProfileModal>;
type GroupProps = ComponentProps<typeof GroupManageDrawer>;
type QuickSwitcherProps = ComponentProps<typeof QuickSwitcherModal>;

export interface WorkspaceModalsProps {
  user: UserProfileDto;
  activeModal: ActiveModal;
  setActiveModal: Setter<ActiveModal>;
  setUser: Setter<UserProfileDto | null>;
  updateStatus: UpdateStatusDto;
  contactNicknames: Record<string, string>;
  setContactNicknames: Setter<Record<string, string>>;
  use24Hour: boolean;
  setUse24Hour: Setter<boolean>;
  sendShortcut: ComposerSendShortcut;
  setSendShortcut: Setter<ComposerSendShortcut>;
  appZoom: number;
  setAppZoom: Setter<number>;
  desktopPreferences: DesktopPreferencesDto;
  handleUpdateDesktopPreferences: ProfileProps["onUpdateDesktopPreferences"];
  contactRequests: ContactRequestsOverviewDto;
  handleUnblockUser: ProfileProps["onUnblockUser"];
  handleCheckUpdate: ProfileProps["onCheckUpdate"];
  handleInstallUpdate: ProfileProps["onInstallUpdate"];
  handleSignOut: ProfileProps["onLogout"];
  quickReactionEmojis: string[];
  setQuickSendEmojis: Setter<Record<string, string>>;
  setQuickReactionEmojis: Setter<string[]>;
  contacts: ContactDto[];
  activeConversation: ConversationDto | null;
  conversations: ConversationDto[];
  setConversations: Setter<ConversationDto[]>;
  selectedConversationIdRef: MutableRefObject<string | null>;
  handleLeaveGroup: GroupProps["onLeaveGroup"];
  nicknameTarget: NicknameTarget | null;
  setNicknameTarget: Setter<NicknameTarget | null>;
  forwardingMessageIds: string[] | null;
  setForwardingMessageIds: Setter<string[] | null>;
  refreshContactsAndConversations: () => Promise<unknown>;
  pinnedConversationIds: string[];
  handleSelectConversation: QuickSwitcherProps["onSelectConversation"];
  handleOpenNoteToSelf: QuickSwitcherProps["onOpenNoteToSelf"];
  scrollToMessage: (messageId: string) => unknown;
  scheduleJumpToMessage: (conversationId: string, messageId: string) => void;
  setMessages: Setter<MessageDto[]>;
  handleMessageCommitted: (msg: MessageDto) => void;
  lightboxMessageId: string | null;
  setLightboxMessageId: Setter<string | null>;
  galleryItems: ReturnType<typeof buildConversationMediaGallery>;
  spoilerResetVersion: number;
  phoneDropStatus?: PhoneDropStatusDto;
  setPhoneDropStatus?: Setter<PhoneDropStatusDto>;
  onPhoneDropPairCreated?: () => void;
  onPhoneDropUnpaired?: () => void;
  whatsNewNotes?: ReleaseNotes | null;
  onOpenWhatsNew?: () => void;
  onCloseWhatsNew?: () => void;
  onOpenBugReport?: () => void;
}

export function WorkspaceModals({
  user, activeModal, setActiveModal, setUser, updateStatus, contactNicknames, setContactNicknames,
  use24Hour, setUse24Hour, sendShortcut, setSendShortcut, appZoom, setAppZoom, desktopPreferences, handleUpdateDesktopPreferences,
  contactRequests, handleUnblockUser, handleCheckUpdate, handleInstallUpdate, handleSignOut,
  quickReactionEmojis, setQuickSendEmojis, setQuickReactionEmojis, contacts, activeConversation,
  conversations, setConversations, selectedConversationIdRef,
  handleLeaveGroup, nicknameTarget, setNicknameTarget, forwardingMessageIds, setForwardingMessageIds,
  refreshContactsAndConversations, pinnedConversationIds, handleSelectConversation,
  handleOpenNoteToSelf, scrollToMessage, scheduleJumpToMessage, setMessages, handleMessageCommitted,
  lightboxMessageId, setLightboxMessageId, galleryItems, spoilerResetVersion,
  phoneDropStatus, setPhoneDropStatus, onPhoneDropPairCreated, onPhoneDropUnpaired,
  whatsNewNotes, onOpenWhatsNew, onCloseWhatsNew, onOpenBugReport,
}: WorkspaceModalsProps) {
  return (
      <Suspense fallback={null}>
        {activeModal === "profile" && (
          <ProfileModal
          user={user}
          updateStatus={updateStatus}
          contactNicknames={contactNicknames}
          use24Hour={use24Hour}
          onToggleClockFormat={() => setUse24Hour((v) => !v)}
          sendShortcut={sendShortcut}
          onChangeSendShortcut={setSendShortcut}
          appZoom={appZoom}
          onZoomIn={() => setAppZoom((z) => stepAppZoomLevel(z, 1))}
          onZoomOut={() => setAppZoom((z) => stepAppZoomLevel(z, -1))}
          onResetZoom={() => setAppZoom(DEFAULT_APP_ZOOM)}
          desktopPreferences={desktopPreferences}
          onUpdateDesktopPreferences={handleUpdateDesktopPreferences}
          blockedUsers={contactRequests.blocked}
          onUnblockUser={handleUnblockUser}
          onCheckUpdate={handleCheckUpdate}
          onInstallUpdate={handleInstallUpdate}
          onOpenWhatsNew={onOpenWhatsNew}
          onOpenBugReport={onOpenBugReport}
          onLogout={handleSignOut}
          quickReactionEmojis={quickReactionEmojis}
          onSetQuickReactions={async (emojis) => {
            const prefs = await tauriClient.quickReactionsSet(emojis);
            setQuickSendEmojis(prefs.quick_send_emojis);
            setQuickReactionEmojis(prefs.quick_reaction_emojis);
          }}
          onClose={() => setActiveModal(null)}
          onSave={async (dn, avatarPath) => {
            const updated = await tauriClient.profileUpdate(dn, avatarPath);
            setUser(updated);
          }}
        />
      )}

      {(activeModal === "group_create" || activeModal === "group_manage") && (
        <GroupManageDrawer
          mode={activeModal === "group_create" ? "create" : "manage"}
          currentUserId={user.id}
          contacts={contacts}
          conversation={activeConversation}
          onClose={() => setActiveModal(null)}
          onCreateGroup={async (name, memberIds, avatarFilePath, topic) => {
            const created = await tauriClient.conversationCreateGroup(
              name,
              memberIds,
              avatarFilePath,
              topic
            );
            setConversations((prev) => mergeConversationUpdate(prev, created));
            handleSelectConversation(created.id);
          }}
          onRenameGroup={async (cid, name) => {
            const updated = await tauriClient.conversationRenameGroup(cid, name);
            setConversations((prev) => mergeConversationUpdate(prev, updated));
          }}
          onUpdateGroupAvatar={async (cid, avatarFilePath) => {
            const updated = await tauriClient.conversationUpdateGroupAvatar(cid, avatarFilePath);
            setConversations((prev) => mergeConversationUpdate(prev, updated));
          }}
          onUpdateGroupTopic={async (cid, topic) => {
            const updated = await tauriClient.conversationUpdateGroupTopic(cid, topic);
            setConversations((prev) => mergeConversationUpdate(prev, updated));
          }}
          onAddMember={async (cid, uid) => {
            const updated = await tauriClient.conversationAddGroupMember(cid, uid);
            setConversations((prev) => mergeConversationUpdate(prev, updated));
          }}
          onRemoveMember={async (cid, uid) => {
            const updated = await tauriClient.conversationRemoveGroupMember(cid, uid);
            setConversations((prev) => mergeConversationUpdate(prev, updated));
          }}
          onLeaveGroup={handleLeaveGroup}
          contactNicknames={contactNicknames}
          onEditNickname={setNicknameTarget}
        />
      )}

      {activeModal === "shortcuts" && (
        <KeyboardShortcutsModal onClose={() => setActiveModal(null)} />
      )}

      {activeModal === "whats_new" && whatsNewNotes && (
        <WhatsNewModal
          notes={whatsNewNotes}
          onClose={() => {
            if (onCloseWhatsNew) onCloseWhatsNew();
            else setActiveModal(null);
          }}
        />
      )}

      {activeModal === "bug_report" && (
        <BugReportModal
          onSubmit={async (title, description) => {
            await tauriClient.bugReportSubmit(title, description);
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {forwardingMessageIds && activeConversation && (
        <ForwardMessageModal
          conversations={conversations}
          currentUserId={user.id}
          sourceConversationId={activeConversation.id}
          messageCount={forwardingMessageIds.length}
          contactNicknames={contactNicknames}
          onForward={async (targetConversationId) => {
            await tauriClient.messageForward(
              activeConversation.id,
              forwardingMessageIds,
              targetConversationId
            );
            await refreshContactsAndConversations();
          }}
          onClose={() => setForwardingMessageIds(null)}
        />
      )}

      {activeModal === "quick_switcher" && (
        <QuickSwitcherModal
          conversations={conversations}
          currentUserId={user.id}
          pinnedConversationIds={pinnedConversationIds}
          contactNicknames={contactNicknames}
          onSelectConversation={handleSelectConversation}
          onOpenNoteToSelf={handleOpenNoteToSelf}
          onJumpToGlobalSearchHit={(cid, mid) => {
            if (cid === selectedConversationIdRef.current) {
              void scrollToMessage(mid);
            } else {
              scheduleJumpToMessage(cid, mid);
              handleSelectConversation(cid);
            }
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {nicknameTarget && (
        <ContactNicknameModal
          targetUserId={nicknameTarget.userId}
          originalDisplayName={nicknameTarget.originalDisplayName}
          username={nicknameTarget.username}
          currentNickname={contactNicknames[nicknameTarget.userId] ?? ""}
          onSave={async (targetUserId, nickname) => {
            const updated = await tauriClient.contactNicknameSet(targetUserId, nickname);
            setContactNicknames(updated);
          }}
          onClose={() => setNicknameTarget(null)}
        />
      )}

      {activeModal === "poll_create" && activeConversation?.is_group && (
        <PollCreatorModal
          onCreate={async (question, options, allowMultiple) => {
            const created = await tauriClient.pollCreate(
              activeConversation.id,
              question,
              options,
              allowMultiple
            );
            if (selectedConversationIdRef.current === created.conversation_id) {
              setMessages((prev) => upsertMessageWithReplySync(prev, created));
            }
            handleMessageCommitted(created);
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeModal === "phone_drop" && (
        <PhoneDropModal
          status={
            phoneDropStatus ?? {
              paired: false,
              channel_id: null,
              drop_base_url: null,
              created_at: null,
            }
          }
          onPairCreate={async (dropBaseUrl) => {
            const created = await tauriClient.phoneDropPairCreate(dropBaseUrl);
            setPhoneDropStatus?.({
              paired: true,
              channel_id: created.channel_id,
              drop_base_url: dropBaseUrl.trim(),
              created_at: created.created_at,
            });
            onPhoneDropPairCreated?.();
            return created;
          }}
          onUnpair={async () => {
            await tauriClient.phoneDropUnpair();
            setPhoneDropStatus?.({
              paired: false,
              channel_id: null,
              drop_base_url: null,
              created_at: null,
            });
            onPhoneDropUnpaired?.();
          }}
          onClose={() => setActiveModal(null)}
        />
      )}

      {activeConversation && lightboxMessageId !== null && (
        <MediaLightbox
          items={galleryItems}
          activeMessageId={lightboxMessageId}
          spoilerResetVersion={spoilerResetVersion}
          onSelectMessageId={setLightboxMessageId}
        />
      )}
      </Suspense>
  );
}
