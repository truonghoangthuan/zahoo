import type {
  BlockedUserDto,
  ContactDto,
  ContactRequestResultDto,
  ContactRequestsOverviewDto,
} from "../../../src/lib/types";
import type { WorkerState } from "../state";
import type { ProfileRow } from "../supabase/types";

function mapProfileToContact(state: WorkerState, p: ProfileRow): ContactDto {
  const presence = state.realtime.getUserPresence(p.id);
  return {
    id: p.id,
    username: p.username,
    display_name: p.display_name,
    avatar_url: p.avatar_path ? `zahoo-media://avatar/${p.avatar_path}` : null,
    is_online: presence.availability !== "offline",
    availability: presence.availability,
    status_note: presence.status_note,
    last_active_at: p.share_last_active ? p.last_active_at : null,
  };
}

export async function handleContactAddByUsername(
  state: WorkerState,
  params: { username: string }
): Promise<ContactRequestResultDto> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const res = await state.postgrest.rpcSendContactRequest(token, params.username.trim());
  state.profileCache.set(res.profile.id, res.profile);
  const contact = mapProfileToContact(state, res.profile);
  if (res.accepted) {
    state.emit("realtime:contact_added", contact);
  }
  return {
    status: res.accepted ? "accepted" : "pending",
    contact,
  };
}

export async function handleContactList(state: WorkerState): Promise<ContactDto[]> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const profiles = await state.postgrest.listContacts(token, session.user_id);
  for (const p of profiles) {
    state.profileCache.set(p.id, p);
  }
  return profiles.map((p) => mapProfileToContact(state, p));
}

export async function handleContactListRequests(
  state: WorkerState
): Promise<ContactRequestsOverviewDto> {
  const { session } = state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  const [reqs, blockedRows] = await Promise.all([
    state.postgrest.listContactRequests(token, session.user_id),
    state.postgrest.listBlockedUsers(token, session.user_id),
  ]);

  const ids = new Set<string>();
  for (const r of reqs) {
    ids.add(r.requester_id);
    ids.add(r.recipient_id);
  }
  for (const b of blockedRows) {
    ids.add(b.blocked_id);
  }
  ids.delete(session.user_id);

  const profiles = await state.postgrest.getProfilesByIds(token, Array.from(ids));
  const byId = new Map<string, ProfileRow>();
  for (const p of profiles) {
    byId.set(p.id, p);
    state.profileCache.set(p.id, p);
  }

  const incoming: ContactRequestsOverviewDto["incoming"] = [];
  const outgoing: ContactRequestsOverviewDto["outgoing"] = [];
  for (const r of reqs) {
    if (r.recipient_id === session.user_id) {
      const p = byId.get(r.requester_id);
      if (!p) continue;
      incoming.push({
        user_id: p.id,
        username: p.username,
        display_name: p.display_name,
        avatar_url: p.avatar_path ? `zahoo-media://avatar/${p.avatar_path}` : null,
        direction: "incoming",
        created_at: r.created_at,
      });
    } else {
      const p = byId.get(r.recipient_id);
      if (!p) continue;
      outgoing.push({
        user_id: p.id,
        username: p.username,
        display_name: p.display_name,
        avatar_url: p.avatar_path ? `zahoo-media://avatar/${p.avatar_path}` : null,
        direction: "outgoing",
        created_at: r.created_at,
      });
    }
  }

  const blocked: BlockedUserDto[] = [];
  for (const b of blockedRows) {
    const p = byId.get(b.blocked_id);
    if (!p) continue;
    blocked.push({
      user_id: p.id,
      username: p.username,
      display_name: p.display_name,
      avatar_url: p.avatar_path ? `zahoo-media://avatar/${p.avatar_path}` : null,
      blocked_at: b.created_at,
    });
  }

  return { incoming, outgoing, blocked };
}

export async function handleContactRespondRequest(
  state: WorkerState,
  params: { requesterId: string; accept: boolean }
): Promise<void> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.rpcRespondContactRequest(token, params.requesterId, params.accept);
}

export async function handleContactCancelRequest(
  state: WorkerState,
  params: { recipientId: string }
): Promise<void> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.rpcCancelContactRequest(token, params.recipientId);
}

export async function handleContactRemove(
  state: WorkerState,
  params: { contactUserId: string }
): Promise<void> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.rpcRemoveContact(token, params.contactUserId);
}

export async function handleContactBlock(
  state: WorkerState,
  params: { targetUserId: string }
): Promise<void> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.rpcBlockUser(token, params.targetUserId);
}

export async function handleContactUnblock(
  state: WorkerState,
  params: { targetUserId: string }
): Promise<void> {
  state.requireUnlockedSession();
  const token = await state.ensureFreshAccessToken();
  await state.postgrest.rpcUnblockUser(token, params.targetUserId);
}

export async function handleContactNicknameSet(
  state: WorkerState,
  params: { targetUserId: string; nickname: string | null }
): Promise<Record<string, string>> {
  const { session } = state.requireUnlockedSession();
  const trimmed = params.nickname?.trim() || null;
  const next = { ...session.contact_nicknames };
  if (trimmed) next[params.targetUserId] = trimmed;
  else delete next[params.targetUserId];
  session.contact_nicknames = next;
  await state.vault.saveSession(session);
  await state.sync.recordNicknameChange(params.targetUserId, trimmed);
  await state.reloadSyncFields();
  state.emit("preferences:contact_nicknames_updated", { contact_nicknames: next });
  return next;
}
