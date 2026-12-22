-- Migration 0020: Audit Remediation Hardening v3
-- 1. Remove direct authenticated INSERT on public.phone_drop_items (RPC-only writes)
-- 2. Enforce immutable identity columns and avatar_path format on public.profiles
-- 3. Harden remove_sent_message(uuid) with NOT is_removed + membership check & revoke from PUBLIC, anon
-- 4. Add avatars_delete_own DELETE policy on storage.objects
-- 5. Add pinned_messages_update_member and direct-chat block checks on pinned_messages writes
-- 6. Replace lower(username::text) lookups with direct citext equality (= btrim(...)::citext)
-- 7. Add count_unread_after_watermarks(jsonb) batched unread counter RPC

-- 1. Phone Drop direct INSERT lockdown
DROP POLICY IF EXISTS phone_drop_items_insert_own ON public.phone_drop_items;
REVOKE INSERT ON TABLE public.phone_drop_items FROM PUBLIC, anon, authenticated;

-- 2. Profile identity immutability & avatar_path validation trigger
CREATE OR REPLACE FUNCTION public.enforce_profile_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, auth
AS $$
DECLARE
    caller_id uuid := auth.uid();
BEGIN
    -- Allow service/migration roles where no JWT subject is present.
    IF caller_id IS NULL THEN
        RETURN NEW;
    END IF;

    IF OLD.public_enc_key IS DISTINCT FROM NEW.public_enc_key
       OR OLD.public_sign_key IS DISTINCT FROM NEW.public_sign_key
       OR OLD.username::text IS DISTINCT FROM NEW.username::text THEN
        RAISE EXCEPTION 'PROFILE_IDENTITY_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    IF NEW.avatar_path IS NOT NULL AND (
        position('..' IN NEW.avatar_path) > 0
        OR NEW.avatar_path !~ ('^' || caller_id::text || '/[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$')
    ) THEN
        RAISE EXCEPTION 'INVALID_AVATAR_PATH' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_immutable_identity ON public.profiles;
CREATE TRIGGER trg_profiles_immutable_identity
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW
    EXECUTE FUNCTION public.enforce_profile_immutability();

-- 3. Harden remove_sent_message(uuid)
CREATE OR REPLACE FUNCTION public.remove_sent_message(msg_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    caller_id uuid := auth.uid();
    old_media_path text;
BEGIN
    IF caller_id IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = '28000';
    END IF;

    SELECT media_object_path
    INTO old_media_path
    FROM public.messages
    WHERE id = msg_id
      AND sender_id = caller_id
      AND NOT is_removed
      AND public.is_conversation_member(conversation_id, caller_id)
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'FORBIDDEN_OR_NOT_FOUND' USING ERRCODE = '42501';
    END IF;

    DELETE FROM public.pinned_messages
    WHERE message_id = msg_id;

    DELETE FROM public.message_reactions
    WHERE message_id = msg_id;

    DELETE FROM public.poll_votes
    WHERE message_id = msg_id;

    DELETE FROM public.poll_closures
    WHERE message_id = msg_id;

    PERFORM set_config('privatetalk.allow_message_removal', '1', true);
    UPDATE public.messages
    SET ciphertext = NULL,
        nonce = NULL,
        signature = NULL,
        media_object_path = NULL,
        is_removed = true,
        removed_at = now()
    WHERE id = msg_id
      AND sender_id = caller_id
      AND NOT is_removed;
    PERFORM set_config('privatetalk.allow_message_removal', '0', true);

    RETURN old_media_path;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_sent_message(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_sent_message(uuid) TO authenticated;

-- 4. Allow users to delete their own avatars under <auth.uid()>/*
DROP POLICY IF EXISTS avatars_delete_own ON storage.objects;
CREATE POLICY avatars_delete_own ON storage.objects
    FOR DELETE
    TO authenticated
    USING (
        bucket_id = 'avatars'
        AND auth.uid()::text = (storage.foldername(name))[1]
    );

-- 5. pinned_messages UPDATE policy & direct-chat block enforcement
DROP POLICY IF EXISTS pinned_messages_insert_member ON public.pinned_messages;
CREATE POLICY pinned_messages_insert_member ON public.pinned_messages
    FOR INSERT
    TO authenticated
    WITH CHECK (
        pinned_by = auth.uid()
        AND public.is_conversation_member(conversation_id, auth.uid())
        AND NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())
        AND EXISTS (
            SELECT 1
            FROM public.messages m
            WHERE m.id = pinned_messages.message_id
              AND m.conversation_id = pinned_messages.conversation_id
              AND NOT m.is_removed
        )
    );

DROP POLICY IF EXISTS pinned_messages_update_member ON public.pinned_messages;
CREATE POLICY pinned_messages_update_member ON public.pinned_messages
    FOR UPDATE
    TO authenticated
    USING (
        public.is_conversation_member(conversation_id, auth.uid())
        AND NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())
    )
    WITH CHECK (
        pinned_by = auth.uid()
        AND public.is_conversation_member(conversation_id, auth.uid())
        AND NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())
        AND EXISTS (
            SELECT 1
            FROM public.messages m
            WHERE m.id = pinned_messages.message_id
              AND m.conversation_id = pinned_messages.conversation_id
              AND NOT m.is_removed
        )
    );

DROP POLICY IF EXISTS pinned_messages_delete_member ON public.pinned_messages;
CREATE POLICY pinned_messages_delete_member ON public.pinned_messages
    FOR DELETE
    TO authenticated
    USING (
        public.is_conversation_member(conversation_id, auth.uid())
        AND NOT public.is_direct_conversation_blocked(conversation_id, auth.uid())
    );

-- 6. Direct citext equality comparisons (uses profiles_username_key index; ::citext avoids implicit citext->text cast)
CREATE OR REPLACE FUNCTION public.send_contact_request(target_username text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    caller_id uuid := auth.uid();
    target_profile public.profiles%ROWTYPE;
BEGIN
    IF caller_id IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = '28000';
    END IF;

    SELECT *
    INTO target_profile
    FROM public.profiles p
    WHERE p.username = btrim(COALESCE(target_username, ''))::citext
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'USER_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    IF target_profile.id = caller_id THEN
        RAISE EXCEPTION 'CANNOT_ADD_SELF' USING ERRCODE = 'P0001';
    END IF;

    IF public.is_blocked_between(caller_id, target_profile.id) THEN
        RAISE EXCEPTION 'CONTACT_BLOCKED' USING ERRCODE = '42501';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.contacts c
        WHERE c.user_id = caller_id
          AND c.contact_id = target_profile.id
    ) THEN
        RETURN jsonb_build_object(
            'status', 'accepted',
            'profile', to_jsonb(target_profile)
        );
    END IF;

    -- Simultaneous mutual request reconciliation
    IF EXISTS (
        SELECT 1
        FROM public.contact_requests cr
        WHERE cr.requester_id = target_profile.id
          AND cr.recipient_id = caller_id
    ) THEN
        DELETE FROM public.contact_requests
        WHERE (requester_id = target_profile.id AND recipient_id = caller_id)
           OR (requester_id = caller_id AND recipient_id = target_profile.id);

        INSERT INTO public.contacts (user_id, contact_id)
        VALUES
            (caller_id, target_profile.id),
            (target_profile.id, caller_id)
        ON CONFLICT (user_id, contact_id) DO NOTHING;

        RETURN jsonb_build_object(
            'status', 'accepted',
            'profile', to_jsonb(target_profile)
        );
    END IF;

    INSERT INTO public.contact_requests (requester_id, recipient_id)
    VALUES (caller_id, target_profile.id)
    ON CONFLICT (requester_id, recipient_id) DO NOTHING;

    RETURN jsonb_build_object(
        'status', 'pending',
        'profile', to_jsonb(target_profile)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.send_contact_request(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_contact_request(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.fetch_recovery_backup(
    p_username text,
    p_recovery_auth_token text
)
RETURNS TABLE (
    status text,
    user_id uuid,
    recovery_wrapped_priv_keys bytea,
    recovery_kdf_salt bytea
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    target_id uuid;
    backup_row public.profile_key_backups%ROWTYPE;
    next_attempts integer;
BEGIN
    IF p_recovery_auth_token IS NULL OR char_length(p_recovery_auth_token) <> 64 THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid, NULL::bytea, NULL::bytea;
        RETURN;
    END IF;

    SELECT p.id
    INTO target_id
    FROM public.profiles p
    WHERE p.username = btrim(COALESCE(p_username, ''))::citext
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid, NULL::bytea, NULL::bytea;
        RETURN;
    END IF;

    SELECT *
    INTO backup_row
    FROM public.profile_key_backups pkb
    WHERE pkb.id = target_id
    FOR UPDATE;

    IF NOT FOUND OR backup_row.recovery_auth_hash IS NULL OR backup_row.recovery_wrapped_priv_keys IS NULL THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid, NULL::bytea, NULL::bytea;
        RETURN;
    END IF;

    IF backup_row.recovery_locked_until IS NOT NULL AND backup_row.recovery_locked_until > now() THEN
        RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid, NULL::bytea, NULL::bytea;
        RETURN;
    END IF;

    IF backup_row.recovery_locked_until IS NOT NULL AND backup_row.recovery_locked_until <= now() THEN
        UPDATE public.profile_key_backups
        SET recovery_failed_attempts = 0,
            recovery_locked_until = NULL
        WHERE id = target_id;
        backup_row.recovery_failed_attempts := 0;
        backup_row.recovery_locked_until := NULL;
    END IF;

    IF backup_row.recovery_auth_hash <> extensions.crypt(p_recovery_auth_token, backup_row.recovery_auth_hash) THEN
        next_attempts := backup_row.recovery_failed_attempts + 1;
        IF next_attempts >= 5 THEN
            UPDATE public.profile_key_backups
            SET recovery_failed_attempts = next_attempts,
                recovery_locked_until = now() + interval '15 minutes'
            WHERE id = target_id;
        ELSE
            UPDATE public.profile_key_backups
            SET recovery_failed_attempts = next_attempts
            WHERE id = target_id;
        END IF;
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid, NULL::bytea, NULL::bytea;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT 'ok'::text, target_id, backup_row.recovery_wrapped_priv_keys, backup_row.recovery_kdf_salt;
END;
$$;

REVOKE ALL ON FUNCTION public.fetch_recovery_backup(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fetch_recovery_backup(text, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.complete_account_recovery(
    p_username text,
    p_recovery_auth_token text,
    p_new_auth_password text,
    p_new_wrapped_priv_keys bytea,
    p_new_kdf_salt bytea
)
RETURNS TABLE (
    status text,
    user_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, auth
AS $$
DECLARE
    target_id uuid;
    backup_row public.profile_key_backups%ROWTYPE;
    next_attempts integer;
BEGIN
    IF p_new_auth_password IS NULL OR char_length(p_new_auth_password) <> 64 THEN
        RAISE EXCEPTION 'INVALID_PASSWORD' USING ERRCODE = 'P0001';
    END IF;

    IF p_new_wrapped_priv_keys IS NULL OR octet_length(p_new_wrapped_priv_keys) <> 92 THEN
        RAISE EXCEPTION 'INVALID_KEY_BACKUP' USING ERRCODE = 'P0001';
    END IF;

    IF p_new_kdf_salt IS NULL OR octet_length(p_new_kdf_salt) <> 16 THEN
        RAISE EXCEPTION 'INVALID_KDF_SALT' USING ERRCODE = 'P0001';
    END IF;

    IF p_recovery_auth_token IS NULL OR char_length(p_recovery_auth_token) <> 64 THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid;
        RETURN;
    END IF;

    SELECT p.id
    INTO target_id
    FROM public.profiles p
    WHERE p.username = btrim(COALESCE(p_username, ''))::citext
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid;
        RETURN;
    END IF;

    SELECT *
    INTO backup_row
    FROM public.profile_key_backups pkb
    WHERE pkb.id = target_id
    FOR UPDATE;

    IF NOT FOUND OR backup_row.recovery_auth_hash IS NULL OR backup_row.recovery_wrapped_priv_keys IS NULL THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid;
        RETURN;
    END IF;

    IF backup_row.recovery_locked_until IS NOT NULL AND backup_row.recovery_locked_until > now() THEN
        RETURN QUERY SELECT 'rate_limited'::text, NULL::uuid;
        RETURN;
    END IF;

    IF backup_row.recovery_locked_until IS NOT NULL AND backup_row.recovery_locked_until <= now() THEN
        UPDATE public.profile_key_backups
        SET recovery_failed_attempts = 0,
            recovery_locked_until = NULL
        WHERE id = target_id;
        backup_row.recovery_failed_attempts := 0;
        backup_row.recovery_locked_until := NULL;
    END IF;

    IF backup_row.recovery_auth_hash <> extensions.crypt(p_recovery_auth_token, backup_row.recovery_auth_hash) THEN
        next_attempts := backup_row.recovery_failed_attempts + 1;
        IF next_attempts >= 5 THEN
            UPDATE public.profile_key_backups
            SET recovery_failed_attempts = next_attempts,
                recovery_locked_until = now() + interval '15 minutes'
            WHERE id = target_id;
        ELSE
            UPDATE public.profile_key_backups
            SET recovery_failed_attempts = next_attempts
            WHERE id = target_id;
        END IF;
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid;
        RETURN;
    END IF;

    UPDATE auth.users
    SET encrypted_password = extensions.crypt(p_new_auth_password, extensions.gen_salt('bf', 10)),
        updated_at = now()
    WHERE id = target_id;

    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid_key'::text, NULL::uuid;
        RETURN;
    END IF;

    UPDATE public.profile_key_backups
    SET wrapped_priv_keys = p_new_wrapped_priv_keys,
        kdf_salt = p_new_kdf_salt,
        recovery_failed_attempts = 0,
        recovery_locked_until = NULL,
        updated_at = now()
    WHERE id = target_id;

    RETURN QUERY SELECT 'ok'::text, target_id;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_account_recovery(text, text, text, bytea, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.complete_account_recovery(text, text, text, bytea, bytea) TO anon, authenticated;

-- 7. Batched unread counts strictly after per-conversation watermarks
CREATE OR REPLACE FUNCTION public.count_unread_after_watermarks(
    p_watermarks jsonb
)
RETURNS TABLE (
    conversation_id uuid,
    unread_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    caller_id uuid := auth.uid();
    wm_key text;
    wm_val jsonb;
    wm_count integer := 0;
BEGIN
    IF caller_id IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = '28000';
    END IF;

    IF p_watermarks IS NULL OR jsonb_typeof(p_watermarks) <> 'object' THEN
        RAISE EXCEPTION 'INVALID_WATERMARKS' USING ERRCODE = '22023';
    END IF;

    FOR wm_key, wm_val IN SELECT e.key, e.value FROM jsonb_each(p_watermarks) AS e
    LOOP
        wm_count := wm_count + 1;
        IF wm_count > 500 THEN
            RAISE EXCEPTION 'INVALID_WATERMARKS' USING ERRCODE = '22023';
        END IF;
        IF wm_key !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR jsonb_typeof(wm_val) IS DISTINCT FROM 'object'
           OR jsonb_typeof(wm_val->'created_at') IS DISTINCT FROM 'string'
           OR jsonb_typeof(wm_val->'message_id') IS DISTINCT FROM 'string'
           OR (wm_val->>'message_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION 'INVALID_WATERMARKS' USING ERRCODE = '22023';
        END IF;
    END LOOP;

    RETURN QUERY
    WITH parsed AS (
        SELECT
            e.key::uuid AS conv_id,
            (e.value->>'created_at')::timestamptz AS wm_created_at,
            (e.value->>'message_id')::uuid AS wm_message_id
        FROM jsonb_each(p_watermarks) AS e
    )
    SELECT
        cm.conversation_id,
        count(m.id)::integer AS unread_count
    FROM parsed p
    INNER JOIN public.conversation_members cm
        ON cm.conversation_id = p.conv_id
       AND cm.user_id = caller_id
    LEFT JOIN public.messages m
        ON m.conversation_id = cm.conversation_id
       AND m.sender_id <> caller_id
       AND NOT m.is_removed
       AND (m.expires_at IS NULL OR m.expires_at > now())
       AND (m.created_at, m.id) > (p.wm_created_at, p.wm_message_id)
    GROUP BY cm.conversation_id;
END;
$$;

REVOKE ALL ON FUNCTION public.count_unread_after_watermarks(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.count_unread_after_watermarks(jsonb) TO authenticated;
