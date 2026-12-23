-- Adversarial Live PostgreSQL RLS & RPC Security Test Suite (FR-001, FR-002, FR-003, FR-005, FR-006, FR-014)
-- Executed inside a rolled-back transaction via scripts/test-rls.ps1

BEGIN;

DO $$
DECLARE
    alice_id uuid := '11111111-1111-4111-8111-111111111111';
    bob_id   uuid := '22222222-2222-4222-8222-222222222222';
    eve_id   uuid := '33333333-3333-4333-8333-333333333333';
    group_id uuid := '44444444-4444-4444-8444-444444444444';
    dm_id    uuid := '55555555-5555-4555-8555-555555555555';
    eve_dm   uuid := '66666666-6666-4666-8666-666666666666';
    cnt integer;
    updated_conv public.conversations%ROWTYPE;
    unread_val integer;
    dummy_key bytea := decode(repeat('11', 32), 'hex');
    dummy_salt bytea := decode(repeat('22', 16), 'hex');
    dummy_wrapped bytea := decode(repeat('33', 92), 'hex');
BEGIN
    -- Seed auth.users + profiles + profile_key_backups
    INSERT INTO auth.users (id, email)
    VALUES
        (alice_id, 'alice_rls@example.test'),
        (bob_id,   'bob_rls@example.test'),
        (eve_id,   'eve_rls@example.test')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.profiles (id, username, display_name, public_enc_key, public_sign_key)
    VALUES
        (alice_id, 'alice_rls', 'Alice', dummy_key, dummy_key),
        (bob_id,   'bob_rls',   'Bob',   dummy_key, dummy_key),
        (eve_id,   'eve_rls',   'Eve',   dummy_key, dummy_key);

    INSERT INTO public.profile_key_backups (id, wrapped_priv_keys, kdf_salt)
    VALUES
        (alice_id, dummy_wrapped, dummy_salt),
        (bob_id,   dummy_wrapped, dummy_salt),
        (eve_id,   dummy_wrapped, dummy_salt);

    -- FR-001: Bob cannot read Alice's profile_key_backups, but reads his own
    PERFORM set_config('role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);

    SELECT count(*) INTO cnt FROM public.profile_key_backups WHERE id = alice_id;
    IF cnt <> 0 THEN
        RAISE EXCEPTION 'FR-001 FAILED: Bob read Alice profile_key_backups row';
    END IF;
    SELECT count(*) INTO cnt FROM public.profile_key_backups WHERE id = bob_id;
    IF cnt <> 1 THEN
        RAISE EXCEPTION 'FR-001 FAILED: Bob could not read own profile_key_backups row';
    END IF;

    -- Mutual contacts via consent flow: Alice <-> Bob, Alice <-> Eve
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    PERFORM public.send_contact_request('bob_rls');
    PERFORM public.send_contact_request('eve_rls');
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    PERFORM public.respond_contact_request(alice_id, 'accept');
    PERFORM set_config('request.jwt.claims', json_build_object('sub', eve_id::text, 'role', 'authenticated')::text, true);
    PERFORM public.respond_contact_request(alice_id, 'accept');
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);

    -- Create Group (Alice host, Bob member)
    PERFORM public.create_conversation_with_keys(
        group_id,
        true,
        'RLS Group',
        NULL,
        ARRAY[alice_id, bob_id],
        jsonb_build_array(
            jsonb_build_object('recipient_id', alice_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64')),
            jsonb_build_object('recipient_id', bob_id,   'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
        )
    );

    -- FR-002: Outsider Eve cannot leave Group
    PERFORM set_config('request.jwt.claims', json_build_object('sub', eve_id::text, 'role', 'authenticated')::text, true);
    BEGIN
        PERFORM public.remove_or_leave_group_member(group_id, eve_id, NULL, '[]'::jsonb);
        RAISE EXCEPTION 'FR-002 FAILED: Outsider leave should raise NOT_A_MEMBER';
    EXCEPTION WHEN SQLSTATE '42501' THEN
        -- Expected
    END;

    -- FR-003: Non-host Bob cannot directly UPDATE conversations, but CAN rename via RPC
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    BEGIN
        UPDATE public.conversations SET host_id = bob_id, current_epoch = 1 WHERE id = group_id;
        IF FOUND THEN
            RAISE EXCEPTION 'FR-003 FAILED: Bob updated conversations directly';
        END IF;
    EXCEPTION WHEN insufficient_privilege THEN
        -- Expected
    END;

    updated_conv := public.rename_group_conversation(group_id, 'Renamed Group');
    IF updated_conv.name <> 'Renamed Group' OR updated_conv.host_id <> alice_id THEN
        RAISE EXCEPTION 'FR-003 FAILED: rename_group_conversation mutated unexpected fields';
    END IF;

    -- FR-005: Bob self-leaves -> needs_rekey = true, messages blocked until Alice rotates epoch
    PERFORM public.remove_or_leave_group_member(group_id, bob_id, NULL, '[]'::jsonb);

    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    BEGIN
        INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
        VALUES (gen_random_uuid(), group_id, alice_id, 1, decode(repeat('44', 12), 'hex'), '\x01'::bytea, decode(repeat('66', 64), 'hex'));
        RAISE EXCEPTION 'FR-005 FAILED: Send succeeded while needs_rekey = true';
    EXCEPTION WHEN SQLSTATE '42501' THEN
        -- Expected RLS violation
    END;

    -- Reject non-member Bob inside rotate_group_epoch_key
    BEGIN
        PERFORM public.rotate_group_epoch_key(
            group_id,
            1,
            jsonb_build_array(
                jsonb_build_object('recipient_id', bob_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
            )
        );
        RAISE EXCEPTION 'FR-002/005 FAILED: rotate_group_epoch_key accepted non-member recipient';
    EXCEPTION WHEN SQLSTATE '42501' THEN
        -- Expected
    END;

    -- Valid rotation by Alice for remaining member Alice
    updated_conv := public.rotate_group_epoch_key(
        group_id,
        1,
        jsonb_build_array(
            jsonb_build_object('recipient_id', alice_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
        )
    );
    IF updated_conv.current_epoch <> 2 OR updated_conv.needs_rekey THEN
        RAISE EXCEPTION 'FR-005 FAILED: rotate_group_epoch_key did not advance epoch and clear needs_rekey';
    END IF;

    -- FR-006: Eve passes Bob:Alice forged direct_pair_key; server ignores it and computes canonical Eve:Alice
    PERFORM set_config('request.jwt.claims', json_build_object('sub', eve_id::text, 'role', 'authenticated')::text, true);
    updated_conv := public.create_conversation_with_keys(
        eve_dm,
        false,
        NULL,
        LEAST(alice_id::text, bob_id::text) || ':' || GREATEST(alice_id::text, bob_id::text),
        ARRAY[eve_id, alice_id],
        jsonb_build_array(
            jsonb_build_object('recipient_id', eve_id,   'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64')),
            jsonb_build_object('recipient_id', alice_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
        )
    );
    IF updated_conv.direct_pair_key <> (LEAST(alice_id::text, eve_id::text) || ':' || GREATEST(alice_id::text, eve_id::text)) THEN
        RAISE EXCEPTION 'FR-006 FAILED: forged direct_pair_key was not overridden';
    END IF;

    -- FR-014: >1,500 message_reads in a DM still yields exact get_unread_counts()
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    PERFORM public.create_conversation_with_keys(
        dm_id,
        false,
        NULL,
        NULL,
        ARRAY[alice_id, bob_id],
        jsonb_build_array(
            jsonb_build_object('recipient_id', alice_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64')),
            jsonb_build_object('recipient_id', bob_id,   'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
        )
    );

    RESET ROLE;
    WITH inserted AS (
        INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
        SELECT gen_random_uuid(), dm_id, alice_id, 1, decode(repeat('44', 12), 'hex'), '\x01'::bytea, decode(repeat('66', 64), 'hex')
        FROM generate_series(1, 1505)
        RETURNING id
    )
    INSERT INTO public.message_reads (conversation_id, message_id, user_id)
    SELECT dm_id, id, bob_id FROM inserted;
    SET LOCAL ROLE authenticated;

    -- Add 1 unread message from Alice to Bob
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
    VALUES (gen_random_uuid(), dm_id, alice_id, 1, decode(repeat('44', 12), 'hex'), '\x01'::bytea, decode(repeat('66', 64), 'hex'));

    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SELECT u.unread_count INTO unread_val FROM public.get_unread_counts() u WHERE u.conversation_id = dm_id;
    IF unread_val <> 1 THEN
        RAISE EXCEPTION 'FR-014 FAILED: expected unread_count = 1 after 1505 reads, got %', unread_val;
    END IF;

    -- 012 FR-003: Direct-chat block enforcement on messages, chat-media, and message_reactions
    DECLARE
        dm_msg_id uuid := gen_random_uuid();
        rec_status text;
        rec_uid uuid;
        failed_cnt integer;
        locked_ts timestamptz;
        valid_tok text := repeat('a', 64);
        wrong_tok text := repeat('b', 64);
        old_pw text := repeat('c', 64);
        new_pw text := repeat('d', 64);
    BEGIN
        PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
        INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
        VALUES (dm_msg_id, dm_id, alice_id, 1, decode(repeat('44', 12), 'hex'), '\x01'::bytea, decode(repeat('66', 64), 'hex'));

        PERFORM public.block_user(bob_id);

        -- Bob blocked by Alice: DM message insert, chat-media upload, and reaction insert must fail
        PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
        BEGIN
            INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
            VALUES (gen_random_uuid(), dm_id, bob_id, 1, decode(repeat('44', 12), 'hex'), '\x01'::bytea, decode(repeat('66', 64), 'hex'));
            RAISE EXCEPTION 'FR-003 FAILED: blocked DM message insert succeeded';
        EXCEPTION WHEN SQLSTATE '42501' THEN
        END;

        BEGIN
            INSERT INTO storage.objects (bucket_id, name, owner)
            VALUES ('chat-media', dm_id::text || '/' || gen_random_uuid()::text || '.enc', bob_id);
            RAISE EXCEPTION 'FR-003 FAILED: blocked DM chat-media upload succeeded';
        EXCEPTION WHEN SQLSTATE '42501' THEN
        END;

        BEGIN
            INSERT INTO public.message_reactions (conversation_id, message_id, user_id, epoch, nonce, ciphertext, signature)
            VALUES (dm_id, dm_msg_id, bob_id, 1, decode(repeat('44', 12), 'hex'), decode(repeat('55', 20), 'hex'), decode(repeat('66', 64), 'hex'));
            RAISE EXCEPTION 'FR-003 FAILED: blocked DM reaction succeeded';
        EXCEPTION WHEN SQLSTATE '42501' THEN
        END;

        -- Group chat remains unaffected by DM block
        PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
        INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
        VALUES (gen_random_uuid(), group_id, alice_id, 2, decode(repeat('44', 12), 'hex'), '\x01'::bytea, decode(repeat('66', 64), 'hex'));
        PERFORM public.unblock_user(bob_id);

        -- 012 FR-001: 5-attempt persistent recovery lockout
        PERFORM public.set_recovery_key_backup(dummy_wrapped, dummy_salt, valid_tok);
        FOR i IN 1..5 LOOP
            SELECT f.status INTO rec_status FROM public.fetch_recovery_backup('alice_rls', wrong_tok) f;
            IF rec_status <> 'invalid_key' THEN
                RAISE EXCEPTION 'FR-001 FAILED: expected invalid_key on attempt %, got %', i, rec_status;
            END IF;
        END LOOP;

        SELECT pkb.recovery_failed_attempts, pkb.recovery_locked_until
        INTO failed_cnt, locked_ts
        FROM public.profile_key_backups pkb WHERE pkb.id = alice_id;
        IF failed_cnt <> 5 OR locked_ts IS NULL OR locked_ts <= now() THEN
            RAISE EXCEPTION 'FR-001 FAILED: lockout state not persisted';
        END IF;

        SELECT f.status INTO rec_status FROM public.fetch_recovery_backup('alice_rls', valid_tok) f;
        IF rec_status <> 'rate_limited' THEN
            RAISE EXCEPTION 'FR-001 FAILED: valid key during lockout must return rate_limited, got %', rec_status;
        END IF;

        -- 012 FR-002: Atomic change_account_password
        RESET ROLE;
        UPDATE auth.users SET encrypted_password = extensions.crypt(old_pw, extensions.gen_salt('bf', 10)) WHERE id = alice_id;
        SET LOCAL ROLE authenticated;
        BEGIN
            PERFORM public.change_account_password(wrong_tok, new_pw, dummy_wrapped, dummy_salt);
            RAISE EXCEPTION 'FR-002 FAILED: wrong current password accepted';
        EXCEPTION WHEN SQLSTATE '42501' THEN
        END;
        PERFORM public.change_account_password(old_pw, new_pw, dummy_wrapped, dummy_salt);

        -- 012 FR-005: Atomic add_group_member_with_keys (partial epoch rollback + full epoch success)
        BEGIN
            PERFORM public.add_group_member_with_keys(
                group_id,
                eve_id,
                jsonb_build_array(
                    jsonb_build_object('epoch', 1, 'recipient_id', eve_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
                )
            );
            RAISE EXCEPTION 'FR-005 FAILED: partial epoch coverage accepted';
        EXCEPTION WHEN SQLSTATE 'P0001' THEN
        END;

        SELECT count(*) INTO cnt FROM public.conversation_members WHERE conversation_id = group_id AND user_id = eve_id;
        IF cnt <> 0 THEN
            RAISE EXCEPTION 'FR-005 FAILED: keyless member left in conversation_members';
        END IF;

        PERFORM public.add_group_member_with_keys(
            group_id,
            eve_id,
            jsonb_build_array(
                jsonb_build_object('epoch', 1, 'recipient_id', eve_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64')),
                jsonb_build_object('epoch', 2, 'recipient_id', eve_id, 'ephemeral_pub_key_b64', encode(dummy_key, 'base64'), 'nonce_b64', encode(decode(repeat('44', 12), 'hex'), 'base64'), 'wrapped_key_b64', encode(decode(repeat('55', 48), 'hex'), 'base64'), 'signature_b64', encode(decode(repeat('66', 64), 'hex'), 'base64'))
            )
        );
    END;
END;
$$;

-- 021 US1: Adversarial RLS, Constraint, Trigger & Helper Lockdown Tests
DO $$
DECLARE
    alice_id uuid := '11111111-1111-4111-8111-111111111111';
    bob_id   uuid := '22222222-2222-4222-8222-222222222222';
    eve_id   uuid := '33333333-3333-4333-8333-333333333333';
    group_id uuid := '44444444-4444-4444-8444-444444444444';
    dm_id    uuid := '55555555-5555-4555-8555-555555555555';
    msg_id      uuid := gen_random_uuid();
    dm_edit_id  uuid := gen_random_uuid();
    exp_upd_id  uuid := gen_random_uuid();
    bg_obj_id   uuid := gen_random_uuid();
    cur_epoch   integer;
    row_cnt     integer;
    dummy_key     bytea := decode(repeat('11', 32), 'hex');
    dummy_nonce   bytea := decode(repeat('22', 12), 'hex');
    dummy_ct      bytea := decode(repeat('33', 32), 'hex');
    dummy_sig     bytea := decode(repeat('44', 64), 'hex');
    dummy_wrapped bytea := decode(repeat('55', 48), 'hex');
    alice_key_item jsonb := jsonb_build_object(
        'recipient_id', alice_id,
        'ephemeral_pub_key_b64', encode(dummy_key, 'base64'),
        'nonce_b64', encode(dummy_nonce, 'base64'),
        'wrapped_key_b64', encode(dummy_wrapped, 'base64'),
        'signature_b64', encode(dummy_sig, 'base64')
    );
BEGIN
    -- 1. Anon role denial on helper functions
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '{}', true);
    SET LOCAL ROLE anon;

    BEGIN
        PERFORM public.is_blocked_between(alice_id, bob_id);
        RAISE EXCEPTION '021 FAILED: anon must not call is_blocked_between';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        PERFORM public.is_conversation_member(group_id, alice_id);
        RAISE EXCEPTION '021 FAILED: anon must not call is_conversation_member';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        PERFORM public.is_direct_conversation_blocked(dm_id, alice_id);
        RAISE EXCEPTION '021 FAILED: anon must not call is_direct_conversation_blocked';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- 2. Authenticated helper lockdown: is_blocked_between & third-party probes denied
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    BEGIN
        PERFORM public.is_blocked_between(alice_id, bob_id);
        RAISE EXCEPTION '021 FAILED: authenticated must not call is_blocked_between';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        PERFORM public.is_conversation_member(group_id, bob_id);
        RAISE EXCEPTION '021 FAILED: third-party is_conversation_member probe accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        PERFORM public.is_direct_conversation_blocked(dm_id, bob_id);
        RAISE EXCEPTION '021 FAILED: third-party is_direct_conversation_blocked probe accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    IF NOT public.is_conversation_member(group_id, alice_id) THEN
        RAISE EXCEPTION '021 FAILED: own is_conversation_member check returned false';
    END IF;

    -- Outsider Eve calling is_direct_conversation_blocked with own uid gets false (no block-status leak)
    PERFORM public.block_user(bob_id);
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', eve_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    IF public.is_direct_conversation_blocked(dm_id, eve_id) THEN
        RAISE EXCEPTION '021 FAILED: outsider is_direct_conversation_blocked returned true';
    END IF;
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.unblock_user(bob_id);

    -- 3. Direct INSERT into conversation_members & conversation_member_keys blocked
    BEGIN
        INSERT INTO public.conversation_members (conversation_id, user_id, added_by)
        VALUES (group_id, bob_id, alice_id);
        RAISE EXCEPTION '021 FAILED: direct conversation_members INSERT accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        INSERT INTO public.conversation_member_keys (
            conversation_id, epoch, recipient_id, distributor_id,
            ephemeral_pub_key, nonce, wrapped_key, signature
        )
        VALUES (group_id, 99, eve_id, alice_id, dummy_key, dummy_nonce, dummy_wrapped, dummy_sig);
        RAISE EXCEPTION '021 FAILED: direct conversation_member_keys INSERT accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- 4. Canonical messages.media_object_path check constraint & storage.objects chat-media regex
    SELECT c.current_epoch INTO cur_epoch FROM public.conversations c WHERE c.id = group_id;

    BEGIN
        INSERT INTO public.messages (
            id, conversation_id, sender_id, epoch, nonce, ciphertext, signature, media_object_path
        )
        VALUES (
            msg_id, group_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig,
            dm_id::text || '/' || msg_id::text || '.enc'
        );
        RAISE EXCEPTION '021 FAILED: non-canonical media_object_path accepted';
    EXCEPTION WHEN SQLSTATE '23514' THEN
    END;

    BEGIN
        INSERT INTO storage.objects (bucket_id, name, owner)
        VALUES ('chat-media', group_id::text || '/../../evil.enc', alice_id);
        RAISE EXCEPTION '021 FAILED: traversal chat-media object accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        INSERT INTO storage.objects (bucket_id, name, owner)
        VALUES ('chat-media', group_id::text || '/' || msg_id::text || '.enc?tamper=1', alice_id);
        RAISE EXCEPTION '021 FAILED: query-string chat-media object accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES
        ('chat-media', group_id::text || '/' || msg_id::text || '.enc', alice_id),
        ('chat-media', group_id::text || '/bg_' || bg_obj_id::text || '.enc', alice_id);

    DELETE FROM storage.objects
    WHERE bucket_id = 'chat-media'
      AND name IN (
          group_id::text || '/' || msg_id::text || '.enc',
          group_id::text || '/bg_' || bg_obj_id::text || '.enc'
      );

    -- 5. Immutable columns trigger & messages_update_sender hardening
    INSERT INTO public.messages (
        id, conversation_id, sender_id, epoch, nonce, ciphertext, signature, media_object_path
    )
    VALUES (
        msg_id, group_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig,
        group_id::text || '/' || msg_id::text || '.enc'
    );

    BEGIN
        UPDATE public.messages SET is_removed = true WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct is_removed update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.messages SET media_object_path = NULL WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct media_object_path update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.messages SET expires_at = now() + interval '1 hour' WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct expires_at update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.messages SET id = gen_random_uuid() WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct id update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        UPDATE public.messages SET conversation_id = dm_id WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct conversation_id update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        UPDATE public.messages SET sender_id = bob_id WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct sender_id update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        UPDATE public.messages SET epoch = cur_epoch + 1 WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct epoch update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        UPDATE public.messages SET created_at = now() - interval '1 day' WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct created_at update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        UPDATE public.messages SET removed_at = now() WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: direct removed_at update accepted';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        PERFORM set_config('privatetalk.allow_message_removal', '1', true);
        UPDATE public.messages SET is_removed = true WHERE id = msg_id;
        RAISE EXCEPTION '021 FAILED: authenticated GUC spoof bypassed removal trigger';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    PERFORM set_config('privatetalk.allow_message_removal', '0', true);

    -- Legitimate sender edit succeeds
    UPDATE public.messages
    SET ciphertext = decode(repeat('77', 32), 'hex'), is_edited = true, edited_at = now()
    WHERE id = msg_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 1 THEN
        RAISE EXCEPTION '021 FAILED: valid message edit did not update row';
    END IF;

    -- Blocked DM update rejected
    INSERT INTO public.messages (
        id, conversation_id, sender_id, epoch, nonce, ciphertext, signature
    )
    VALUES (dm_edit_id, dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig);

    PERFORM public.block_user(bob_id);
    BEGIN
        UPDATE public.messages SET ciphertext = decode(repeat('88', 32), 'hex') WHERE id = dm_edit_id;
        GET DIAGNOSTICS row_cnt = ROW_COUNT;
        IF row_cnt <> 0 THEN
            RAISE EXCEPTION '021 FAILED: blocked DM message update succeeded';
        END IF;
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    PERFORM public.unblock_user(bob_id);

    -- Expired message update rejected
    INSERT INTO public.messages (
        id, conversation_id, sender_id, epoch, nonce, ciphertext, signature, expires_at
    )
    VALUES (
        exp_upd_id, group_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig,
        now() - interval '10 seconds'
    );
    BEGIN
        UPDATE public.messages SET ciphertext = decode(repeat('88', 32), 'hex') WHERE id = exp_upd_id;
        GET DIAGNOSTICS row_cnt = ROW_COUNT;
        IF row_cnt <> 0 THEN
            RAISE EXCEPTION '021 FAILED: expired message update succeeded';
        END IF;
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- needs_rekey = true update rejected (Eve self-leaves -> needs_rekey = true)
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', eve_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.remove_or_leave_group_member(group_id, eve_id, NULL, '[]'::jsonb);

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    BEGIN
        UPDATE public.messages SET ciphertext = decode(repeat('88', 32), 'hex') WHERE id = msg_id;
        GET DIAGNOSTICS row_cnt = ROW_COUNT;
        IF row_cnt <> 0 THEN
            RAISE EXCEPTION '021 FAILED: message update succeeded while needs_rekey = true';
        END IF;
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- Rotate epoch to clear needs_rekey
    PERFORM public.rotate_group_epoch_key(
        group_id,
        cur_epoch,
        jsonb_build_array(alice_key_item)
    );
    cur_epoch := cur_epoch + 1;

    -- Removed message update rejected
    PERFORM public.remove_sent_message(msg_id);
    BEGIN
        UPDATE public.messages SET ciphertext = decode(repeat('88', 32), 'hex') WHERE id = msg_id;
        GET DIAGNOSTICS row_cnt = ROW_COUNT;
        IF row_cnt <> 0 THEN
            RAISE EXCEPTION '021 FAILED: removed message update succeeded';
        END IF;
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- 6. Former member re-add succeeds cleanly without 23505 (epochs 1..=cur_epoch), then 4-arg host removal
    PERFORM public.add_group_member_with_keys(
        group_id,
        eve_id,
        jsonb_build_array(
            alice_key_item || jsonb_build_object('epoch', 1, 'recipient_id', eve_id),
            alice_key_item || jsonb_build_object('epoch', 2, 'recipient_id', eve_id),
            alice_key_item || jsonb_build_object('epoch', 3, 'recipient_id', eve_id)
        )
    );

    PERFORM public.remove_or_leave_group_member(
        group_id,
        eve_id,
        cur_epoch + 1,
        jsonb_build_array(alice_key_item)
    );

    RESET ROLE;
END;
$$;

-- 021 US5: Coverage for migrations 0002, 0008, 0010, 0011, 0012, 0013, 0014, 0015
DO $$
DECLARE
    alice_id uuid := '11111111-1111-4111-8111-111111111111';
    bob_id   uuid := '22222222-2222-4222-8222-222222222222';
    eve_id   uuid := '33333333-3333-4333-8333-333333333333';
    group_id uuid := '44444444-4444-4444-8444-444444444444';
    msg_id      uuid := gen_random_uuid();
    poll_msg_id uuid := gen_random_uuid();
    exp_msg_id  uuid := gen_random_uuid();
    note_id     uuid := gen_random_uuid();
    bg_id       uuid := gen_random_uuid();
    cur_epoch   integer;
    cnt         integer;
    rec_has_key boolean;
    rec_status  text;
    rec_uid     uuid;
    note_conv   public.conversations%ROWTYPE;
    dummy_key     bytea := decode(repeat('11', 32), 'hex');
    dummy_salt    bytea := decode(repeat('22', 16), 'hex');
    dummy_wrapped bytea := decode(repeat('33', 92), 'hex');
    dummy_key_wrap bytea := decode(repeat('55', 48), 'hex');
    dummy_nonce   bytea := decode(repeat('22', 12), 'hex');
    dummy_ct      bytea := decode(repeat('33', 32), 'hex');
    dummy_sig     bytea := decode(repeat('44', 64), 'hex');
BEGIN
    -- Reset Alice's block-1 lockout so complete_account_recovery can be exercised end-to-end
    UPDATE public.profile_key_backups
    SET recovery_failed_attempts = 0,
        recovery_locked_until = NULL
    WHERE id = alice_id;

    -- 0008: complete_account_recovery as anon (invalid token + valid token)
    PERFORM set_config('request.jwt.claims', '{}', true);
    SET LOCAL ROLE anon;
    SELECT c.status, c.user_id INTO rec_status, rec_uid
    FROM public.complete_account_recovery('alice_rls', repeat('b', 64), repeat('e', 64), dummy_wrapped, dummy_salt) c;
    IF rec_status <> 'invalid_key' OR rec_uid IS NOT NULL THEN
        RAISE EXCEPTION '021 FAILED: complete_account_recovery accepted wrong token';
    END IF;

    SELECT c.status, c.user_id INTO rec_status, rec_uid
    FROM public.complete_account_recovery('alice_rls', repeat('a', 64), repeat('e', 64), dummy_wrapped, dummy_salt) c;
    IF rec_status <> 'ok' OR rec_uid <> alice_id THEN
        RAISE EXCEPTION '021 FAILED: complete_account_recovery valid token failed (got %, %)', rec_status, rec_uid;
    END IF;

    -- 0008: cancel_contact_request (Bob sends to Eve then cancels)
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.send_contact_request('eve_rls');
    PERFORM public.cancel_contact_request(eve_id);

    -- Alice in group_id
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    SELECT c.current_epoch INTO cur_epoch FROM public.conversations c WHERE c.id = group_id;

    -- 0008: get_recovery_key_status
    SELECT s.has_recovery_key INTO rec_has_key FROM public.get_recovery_key_status() s;
    IF NOT COALESCE(rec_has_key, false) THEN
        RAISE EXCEPTION '021 FAILED: expected has_recovery_key = true';
    END IF;

    -- 0002: pinned_messages RLS (member can pin)
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
    VALUES (msg_id, group_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig);
    INSERT INTO public.pinned_messages (conversation_id, message_id, pinned_by)
    VALUES (group_id, msg_id, alice_id)
    ON CONFLICT (conversation_id, message_id) DO NOTHING;

    -- 0010: poll_votes, poll_closures & remove_sent_message
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
    VALUES (poll_msg_id, group_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig);
    INSERT INTO public.poll_votes (conversation_id, message_id, user_id, epoch, nonce, ciphertext, signature)
    VALUES (group_id, poll_msg_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig);

    -- Non-member Bob denied on pinned_messages & poll_votes (SELECT + INSERT) while poll_msg_id is active
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    SELECT count(*) INTO cnt FROM public.poll_votes WHERE message_id = poll_msg_id;
    IF cnt <> 0 THEN
        RAISE EXCEPTION '021 FAILED: outsider read poll_votes';
    END IF;
    BEGIN
        INSERT INTO public.poll_votes (conversation_id, message_id, user_id, epoch, nonce, ciphertext, signature)
        VALUES (group_id, poll_msg_id, bob_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig);
        RAISE EXCEPTION '021 FAILED: outsider inserted poll_vote';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    BEGIN
        INSERT INTO public.pinned_messages (conversation_id, message_id, pinned_by)
        VALUES (group_id, msg_id, bob_id);
        RAISE EXCEPTION '021 FAILED: outsider pinned message';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- Back to Alice: close poll and remove poll message
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    INSERT INTO public.poll_closures (conversation_id, message_id, closed_by, epoch, signature)
    VALUES (group_id, poll_msg_id, alice_id, cur_epoch, dummy_sig);
    PERFORM public.remove_sent_message(poll_msg_id);

    -- 0011: group avatar, topic & last_active controls
    PERFORM public.update_group_avatar(group_id, 'groups/' || group_id::text || '/avatar.png');
    PERFORM public.update_group_topic(group_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig);
    PERFORM public.set_last_active_sharing(true);
    PERFORM public.touch_last_active();

    -- 0012: Note to Self via 1-member create_conversation_with_keys
    note_conv := public.create_conversation_with_keys(
        note_id,
        false,
        NULL,
        NULL,
        ARRAY[alice_id],
        jsonb_build_array(
            jsonb_build_object(
                'recipient_id', alice_id,
                'ephemeral_pub_key_b64', encode(dummy_key, 'base64'),
                'nonce_b64', encode(dummy_nonce, 'base64'),
                'wrapped_key_b64', encode(dummy_key_wrap, 'base64'),
                'signature_b64', encode(dummy_sig, 'base64')
            )
        )
    );
    IF note_conv.direct_pair_key <> (alice_id::text || ':' || alice_id::text) THEN
        RAISE EXCEPTION '021 FAILED: Note to Self canonical direct_pair_key mismatch';
    END IF;

    -- 0013: Disappearing timer + purge_expired_messages
    PERFORM public.set_conversation_disappearing_timer(
        group_id, 3600, gen_random_uuid(), cur_epoch, dummy_nonce, dummy_ct, dummy_sig
    );
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature, expires_at)
    VALUES (exp_msg_id, group_id, alice_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig, now() - interval '10 seconds');
    SELECT count(*) INTO cnt FROM public.purge_expired_messages(group_id);
    IF cnt < 1 THEN
        RAISE EXCEPTION '021 FAILED: purge_expired_messages did not purge expired message';
    END IF;

    -- 0014: list_conversations_for_user, mark_conversation_read_up_to, mark_all_conversations_read, remove_sent_messages_batch
    SELECT count(*) INTO cnt FROM public.list_conversations_for_user();
    IF cnt < 1 THEN
        RAISE EXCEPTION '021 FAILED: list_conversations_for_user returned empty';
    END IF;
    PERFORM public.mark_conversation_read_up_to(group_id, msg_id);
    PERFORM public.mark_all_conversations_read();
    SELECT count(*) INTO cnt FROM public.remove_sent_messages_batch(group_id, ARRAY[msg_id]);
    IF cnt <> 1 THEN
        RAISE EXCEPTION '021 FAILED: remove_sent_messages_batch expected 1 row, got %', cnt;
    END IF;

    -- 0015: set_conversation_background (set + reset)
    PERFORM public.set_conversation_background(
        group_id, bg_id, cur_epoch, group_id::text || '/bg_' || bg_id::text || '.enc',
        dummy_nonce, dummy_ct, dummy_sig,
        gen_random_uuid(), cur_epoch, dummy_nonce, dummy_ct, dummy_sig
    );
    IF NOT EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = group_id AND c.bg_id = bg_id) THEN
        RAISE EXCEPTION '021 FAILED: set_conversation_background did not set bg_id';
    END IF;
    PERFORM public.set_conversation_background(
        group_id, NULL, NULL, NULL, NULL, NULL, NULL,
        gen_random_uuid(), cur_epoch, dummy_nonce, dummy_ct, dummy_sig
    );
    IF EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = group_id AND c.bg_id IS NOT NULL) THEN
        RAISE EXCEPTION '021 FAILED: set_conversation_background reset did not clear bg_id';
    END IF;

    RESET ROLE;
END;
$$;

-- 020: Audit Remediation Hardening v3 (phone_drop_items, profiles trigger, remove_sent_message,
--      avatars_delete_own, pinned_messages UPDATE + block checks, citext lookups, count_unread_after_watermarks)
DO $$
DECLARE
    alice_id uuid := '11111111-1111-4111-8111-111111111111';
    bob_id   uuid := '22222222-2222-4222-8222-222222222222';
    eve_id   uuid := '33333333-3333-4333-8333-333333333333';
    group_id uuid := '44444444-4444-4444-8444-444444444444';
    dm_id    uuid := '55555555-5555-4555-8555-555555555555';
    eve_dm   uuid := '66666666-6666-4666-8666-666666666666';
    pd_channel_id   uuid := gen_random_uuid();
    eve_msg_id      uuid := gen_random_uuid();
    alice_dm_msg_id uuid := gen_random_uuid();
    pin_dm_msg_id   uuid := gen_random_uuid();
    pin_dm_msg2_id  uuid := gen_random_uuid();
    wm_t0           timestamptz := date_trunc('milliseconds', now()) + interval '1 minute';
    wm_ts_text      text;
    wm_id           uuid := '00000000-0000-4000-8000-000000000001';
    tie_low_id      uuid := '00000000-0000-4000-8000-000000000000';
    tie_hi_id       uuid := '00000000-0000-4000-8000-000000000002';
    cur_epoch       integer;
    eve_keys        jsonb;
    row_cnt         integer;
    unread_val      integer;
    pin_owner       uuid;
    rec_status      text;
    rec_uid         uuid;
    dummy_key       bytea := decode(repeat('11', 32), 'hex');
    dummy_key_wrap  bytea := decode(repeat('55', 48), 'hex');
    dummy_nonce     bytea := decode(repeat('22', 12), 'hex');
    dummy_ct        bytea := decode(repeat('33', 32), 'hex');
    dummy_sig       bytea := decode(repeat('44', 64), 'hex');
BEGIN
    -- Anon denials on hardened/new RPCs
    PERFORM set_config('request.jwt.claims', '{}', true);
    SET LOCAL ROLE anon;

    BEGIN
        PERFORM public.remove_sent_message(gen_random_uuid());
        RAISE EXCEPTION '020 FAILED: anon executed remove_sent_message';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    BEGIN
        PERFORM * FROM public.count_unread_after_watermarks('{}'::jsonb);
        RAISE EXCEPTION '020 FAILED: anon executed count_unread_after_watermarks';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    -- Case-insensitive + btrim citext lookup in fetch_recovery_backup
    SELECT f.status, f.user_id INTO rec_status, rec_uid
    FROM public.fetch_recovery_backup('  ALICE_RLS  ', repeat('a', 64)) f;
    IF rec_status <> 'ok' OR rec_uid <> alice_id THEN
        RAISE EXCEPTION '020 FAILED: citext fetch_recovery_backup failed (got %, %)', rec_status, rec_uid;
    END IF;

    -- 1. Direct INSERT INTO public.phone_drop_items as authenticated fails (insufficient_privilege)
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    INSERT INTO public.phone_drop_channels (id, user_id, write_token_hash)
    VALUES (pd_channel_id, alice_id, decode(repeat('99', 32), 'hex'));

    BEGIN
        INSERT INTO public.phone_drop_items (id, channel_id, user_id, sender, nonce, ciphertext)
        VALUES (gen_random_uuid(), pd_channel_id, alice_id, 'desktop', dummy_nonce, dummy_ct);
        RAISE EXCEPTION '020 FAILED: direct phone_drop_items INSERT succeeded as authenticated';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    PERFORM public.send_phone_drop_from_desktop(
        pd_channel_id,
        gen_random_uuid(),
        encode(dummy_nonce, 'base64'),
        encode(dummy_ct, 'base64')
    );

    -- 2. profiles immutability trigger blocks identity/key/username/bad avatar_path mutations
    BEGIN
        UPDATE public.profiles SET public_enc_key = decode(repeat('99', 32), 'hex') WHERE id = alice_id;
        RAISE EXCEPTION '020 FAILED: authenticated modified public_enc_key';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.profiles SET public_sign_key = decode(repeat('99', 32), 'hex') WHERE id = alice_id;
        RAISE EXCEPTION '020 FAILED: authenticated modified public_sign_key';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.profiles SET username = 'alice_changed' WHERE id = alice_id;
        RAISE EXCEPTION '020 FAILED: authenticated modified username';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.profiles SET username = 'ALICE_RLS' WHERE id = alice_id;
        RAISE EXCEPTION '020 FAILED: authenticated changed username casing';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.profiles SET avatar_path = bob_id::text || '/avatar.png' WHERE id = alice_id;
        RAISE EXCEPTION '020 FAILED: authenticated set foreign avatar_path';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        UPDATE public.profiles SET avatar_path = alice_id::text || '/avatar.svg' WHERE id = alice_id;
        RAISE EXCEPTION '020 FAILED: authenticated set disallowed avatar_path extension';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    UPDATE public.profiles
    SET display_name = 'Alice Updated',
        avatar_path = alice_id::text || '/avatar-1.png'
    WHERE id = alice_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 1 THEN
        RAISE EXCEPTION '020 FAILED: valid profiles display_name/avatar_path update failed';
    END IF;

    -- 2b. avatars_delete_own allows deleting only caller's own avatar object
    RESET ROLE;
    INSERT INTO storage.objects (bucket_id, name, owner)
    VALUES
        ('avatars', alice_id::text || '/del-test.png', alice_id),
        ('avatars', bob_id::text || '/del-test.png', bob_id);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    DELETE FROM storage.objects
    WHERE bucket_id = 'avatars'
      AND name = bob_id::text || '/del-test.png';
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '020 FAILED: Alice deleted Bob avatar object';
    END IF;

    DELETE FROM storage.objects
    WHERE bucket_id = 'avatars'
      AND name = alice_id::text || '/del-test.png';
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 1 THEN
        RAISE EXCEPTION '020 FAILED: Alice could not delete own avatar object';
    END IF;

    -- 3. Removed group member calling remove_sent_message fails (42501)
    SELECT c.current_epoch INTO cur_epoch FROM public.conversations c WHERE c.id = group_id;
    SELECT jsonb_agg(
        jsonb_build_object(
            'epoch', e,
            'recipient_id', eve_id,
            'ephemeral_pub_key_b64', encode(dummy_key, 'base64'),
            'nonce_b64', encode(dummy_nonce, 'base64'),
            'wrapped_key_b64', encode(dummy_key_wrap, 'base64'),
            'signature_b64', encode(dummy_sig, 'base64')
        )
    )
    INTO eve_keys
    FROM generate_series(1, cur_epoch) AS e;

    PERFORM public.add_group_member_with_keys(group_id, eve_id, eve_keys);

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', eve_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    -- group_id has disappearing_ttl_seconds = 3600 from block 021 US5; pass matching expires_at
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature, expires_at)
    VALUES (eve_msg_id, group_id, eve_id, cur_epoch, dummy_nonce, dummy_ct, dummy_sig, now() + interval '1 hour');

    PERFORM public.remove_or_leave_group_member(group_id, eve_id, NULL, '[]'::jsonb);

    BEGIN
        PERFORM public.remove_sent_message(eve_msg_id);
        RAISE EXCEPTION '020 FAILED: removed group member executed remove_sent_message';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- Already-removed message cannot be removed again
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
    VALUES (alice_dm_msg_id, dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig);
    PERFORM public.remove_sent_message(alice_dm_msg_id);
    BEGIN
        PERFORM public.remove_sent_message(alice_dm_msg_id);
        RAISE EXCEPTION '020 FAILED: remove_sent_message accepted already-removed message';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    -- 4. pinned_messages re-pin via ON CONFLICT DO UPDATE succeeds when unblocked, fails when blocked
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature)
    VALUES
        (pin_dm_msg_id, dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig),
        (pin_dm_msg2_id, dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig);

    INSERT INTO public.pinned_messages (conversation_id, message_id, pinned_by)
    VALUES (dm_id, pin_dm_msg_id, alice_id);

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    INSERT INTO public.pinned_messages (conversation_id, message_id, pinned_by)
    VALUES (dm_id, pin_dm_msg_id, bob_id)
    ON CONFLICT (conversation_id, message_id)
    DO UPDATE SET pinned_by = EXCLUDED.pinned_by, pinned_at = now();

    SELECT pm.pinned_by INTO pin_owner
    FROM public.pinned_messages pm
    WHERE pm.conversation_id = dm_id
      AND pm.message_id = pin_dm_msg_id;
    IF pin_owner <> bob_id THEN
        RAISE EXCEPTION '020 FAILED: expected re-pinned row owner to be Bob';
    END IF;

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.block_user(bob_id);

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    BEGIN
        INSERT INTO public.pinned_messages (conversation_id, message_id, pinned_by)
        VALUES (dm_id, pin_dm_msg_id, bob_id)
        ON CONFLICT (conversation_id, message_id)
        DO UPDATE SET pinned_by = EXCLUDED.pinned_by, pinned_at = now();
        RAISE EXCEPTION '020 FAILED: blocked direct peer re-pinned message';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    BEGIN
        INSERT INTO public.pinned_messages (conversation_id, message_id, pinned_by)
        VALUES (dm_id, pin_dm_msg2_id, bob_id);
        RAISE EXCEPTION '020 FAILED: blocked direct peer pinned new message';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;

    DELETE FROM public.pinned_messages
    WHERE conversation_id = dm_id
      AND message_id = pin_dm_msg_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '020 FAILED: blocked direct peer unpinned message';
    END IF;

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    PERFORM public.unblock_user(bob_id);

    -- 5. count_unread_after_watermarks exact count strictly after (created_at, id), member-only,
    --    excluding expired, removed, and self-sent messages
    RESET ROLE;
    INSERT INTO public.messages (id, conversation_id, sender_id, epoch, nonce, ciphertext, signature, is_removed, expires_at, created_at)
    VALUES
        (tie_low_id,        dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig, false, NULL, wm_t0),
        (wm_id,             dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig, false, NULL, wm_t0),
        (tie_hi_id,         dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig, false, NULL, wm_t0),
        (gen_random_uuid(), dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig, false, NULL, wm_t0 + interval '1 second'),
        (gen_random_uuid(), dm_id, bob_id,   1, dummy_nonce, dummy_ct, dummy_sig, false, NULL, wm_t0 + interval '2 seconds'),
        (gen_random_uuid(), dm_id, alice_id, 1, NULL,        NULL,     NULL,      true,  NULL, wm_t0 + interval '3 seconds'),
        (gen_random_uuid(), dm_id, alice_id, 1, dummy_nonce, dummy_ct, dummy_sig, false, now() - interval '1 second', wm_t0 + interval '4 seconds');

    wm_ts_text := to_char(wm_t0 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    SELECT count(*)::integer INTO row_cnt
    FROM public.count_unread_after_watermarks(
        jsonb_build_object(
            dm_id::text,  jsonb_build_object('created_at', wm_ts_text, 'message_id', wm_id::text),
            eve_dm::text, jsonb_build_object('created_at', wm_ts_text, 'message_id', wm_id::text)
        )
    );
    IF row_cnt <> 1 THEN
        RAISE EXCEPTION '020 FAILED: expected 1 member conversation row, got %', row_cnt;
    END IF;

    SELECT w.unread_count INTO unread_val
    FROM public.count_unread_after_watermarks(
        jsonb_build_object(
            dm_id::text, jsonb_build_object('created_at', wm_ts_text, 'message_id', wm_id::text)
        )
    ) w
    WHERE w.conversation_id = dm_id;
    IF unread_val <> 2 THEN
        RAISE EXCEPTION '020 FAILED: expected unread_count = 2 strictly after watermark, got %', unread_val;
    END IF;

    BEGIN
        PERFORM * FROM public.count_unread_after_watermarks(
            (
                SELECT jsonb_object_agg(
                    gen_random_uuid()::text,
                    jsonb_build_object('created_at', wm_ts_text, 'message_id', wm_id::text)
                )
                FROM generate_series(1, 501)
            )
        );
        RAISE EXCEPTION '020 FAILED: count_unread_after_watermarks accepted 501 entries';
    EXCEPTION WHEN SQLSTATE '22023' THEN
    END;

    RESET ROLE;
END;
$$;

-- 021 & 022: E2EE User-State Sync (CAS + constraints + RLS) and Web Push metadata (HTTPS + RLS)
DO $$
DECLARE
    alice_id        uuid := '11111111-1111-4111-8111-111111111111';
    bob_id          uuid := '22222222-2222-4222-8222-222222222222';
    dm_id           uuid := '55555555-5555-4555-8555-555555555555';
    alice_sub_id    uuid := gen_random_uuid();
    valid_nonce     bytea := decode(repeat('22', 12), 'hex');
    short_nonce     bytea := decode(repeat('22', 11), 'hex');
    valid_ct_v1     bytea := decode(repeat('33', 32), 'hex');
    valid_ct_v2     bytea := decode(repeat('77', 32), 'hex');
    valid_sig       bytea := decode(repeat('44', 64), 'hex');
    short_sig       bytea := decode(repeat('44', 63), 'hex');
    cas_applied     boolean;
    cas_version     bigint;
    cas_ct          bytea;
    stored_ct       bytea;
    row_cnt         integer;
BEGIN
    -- Anon cannot execute upsert_user_encrypted_state or access new tables directly
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '{}', true);
    SET LOCAL ROLE anon;

    BEGIN
        PERFORM * FROM public.upsert_user_encrypted_state(0, valid_nonce, valid_ct_v1, valid_sig);
        RAISE EXCEPTION '021 FAILED: anon executed upsert_user_encrypted_state';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    BEGIN
        PERFORM 1 FROM public.user_encrypted_state LIMIT 1;
        RAISE EXCEPTION '021 FAILED: anon selected from user_encrypted_state';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    BEGIN
        PERFORM 1 FROM public.push_subscriptions LIMIT 1;
        RAISE EXCEPTION '022 FAILED: anon selected from push_subscriptions';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    BEGIN
        PERFORM 1 FROM public.push_muted_conversations LIMIT 1;
        RAISE EXCEPTION '022 FAILED: anon selected from push_muted_conversations';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    BEGIN
        PERFORM 1 FROM public.push_user_settings LIMIT 1;
        RAISE EXCEPTION '022 FAILED: anon selected from push_user_settings';
    EXCEPTION WHEN insufficient_privilege THEN
    END;

    -- 1. user_encrypted_state CHECK constraints (nonce != 12, signature != 64)
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', alice_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    BEGIN
        INSERT INTO public.user_encrypted_state (user_id, version, nonce, ciphertext, signature)
        VALUES (alice_id, 1, short_nonce, valid_ct_v1, valid_sig);
        RAISE EXCEPTION '021 FAILED: user_encrypted_state accepted invalid nonce length';
    EXCEPTION WHEN SQLSTATE '23514' THEN
    END;

    BEGIN
        INSERT INTO public.user_encrypted_state (user_id, version, nonce, ciphertext, signature)
        VALUES (alice_id, 1, valid_nonce, valid_ct_v1, short_sig);
        RAISE EXCEPTION '021 FAILED: user_encrypted_state accepted invalid signature length';
    EXCEPTION WHEN SQLSTATE '23514' THEN
    END;

    -- 2. upsert_user_encrypted_state input validation & CAS semantics
    BEGIN
        PERFORM * FROM public.upsert_user_encrypted_state(0, short_nonce, valid_ct_v1, valid_sig);
        RAISE EXCEPTION '021 FAILED: upsert_user_encrypted_state accepted invalid nonce length';
    EXCEPTION WHEN SQLSTATE '22023' THEN
    END;

    BEGIN
        PERFORM * FROM public.upsert_user_encrypted_state(0, valid_nonce, valid_ct_v1, short_sig);
        RAISE EXCEPTION '021 FAILED: upsert_user_encrypted_state accepted invalid signature length';
    EXCEPTION WHEN SQLSTATE '22023' THEN
    END;

    -- Non-zero expected_version on absent row returns applied = false, version = 0
    SELECT r.applied, r.version, r.ciphertext
    INTO cas_applied, cas_version, cas_ct
    FROM public.upsert_user_encrypted_state(5, valid_nonce, valid_ct_v1, valid_sig) AS r;
    IF cas_applied OR cas_version <> 0 OR cas_ct IS NOT NULL THEN
        RAISE EXCEPTION '021 FAILED: absent row with expected_version=5 returned (%, %)', cas_applied, cas_version;
    END IF;

    -- First insert: expected_version = 0 -> applied = true, version = 1
    SELECT r.applied, r.version, r.ciphertext
    INTO cas_applied, cas_version, cas_ct
    FROM public.upsert_user_encrypted_state(0, valid_nonce, valid_ct_v1, valid_sig) AS r;
    IF NOT cas_applied OR cas_version <> 1 OR cas_ct <> valid_ct_v1 THEN
        RAISE EXCEPTION '021 FAILED: expected CAS insert (true, 1), got (%, %)', cas_applied, cas_version;
    END IF;

    -- Stale expected_version = 0 -> applied = false, returns current version = 1 without overwriting
    SELECT r.applied, r.version, r.ciphertext
    INTO cas_applied, cas_version, cas_ct
    FROM public.upsert_user_encrypted_state(0, valid_nonce, valid_ct_v2, valid_sig) AS r;
    IF cas_applied OR cas_version <> 1 OR cas_ct <> valid_ct_v1 THEN
        RAISE EXCEPTION '021 FAILED: stale CAS expected (false, 1, v1), got (%, %)', cas_applied, cas_version;
    END IF;

    SELECT s.ciphertext INTO stored_ct
    FROM public.user_encrypted_state AS s
    WHERE s.user_id = alice_id;
    IF stored_ct <> valid_ct_v1 THEN
        RAISE EXCEPTION '021 FAILED: stale CAS overwrote stored ciphertext';
    END IF;

    -- Valid update: expected_version = 1 -> applied = true, version = 2
    SELECT r.applied, r.version, r.ciphertext
    INTO cas_applied, cas_version, cas_ct
    FROM public.upsert_user_encrypted_state(1, valid_nonce, valid_ct_v2, valid_sig) AS r;
    IF NOT cas_applied OR cas_version <> 2 OR cas_ct <> valid_ct_v2 THEN
        RAISE EXCEPTION '021 FAILED: expected CAS update (true, 2), got (%, %)', cas_applied, cas_version;
    END IF;

    -- 3. push_subscriptions HTTPS constraint & Alice seed rows across push tables
    BEGIN
        INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth_secret)
        VALUES (alice_id, 'http://push.example.test/insecure', 'p256dh_key', 'auth_sec');
        RAISE EXCEPTION '022 FAILED: push_subscriptions accepted non-HTTPS endpoint';
    EXCEPTION WHEN SQLSTATE '23514' THEN
    END;

    INSERT INTO public.push_subscriptions (id, user_id, endpoint, p256dh, auth_secret, user_agent_label)
    VALUES (alice_sub_id, alice_id, 'https://push.example.test/alice-sub', 'p256dh_key', 'auth_sec', 'Alice Phone');

    INSERT INTO public.push_muted_conversations (user_id, conversation_id, muted_until)
    VALUES (alice_id, dm_id, now() + interval '1 day');

    INSERT INTO public.push_user_settings (user_id, dnd_until)
    VALUES (alice_id, now() + interval '2 hours');

    -- 4. User B (Bob) cannot SELECT, INSERT, UPDATE, or DELETE User A's (Alice's) rows on any of the 4 tables
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', bob_id::text, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    -- user_encrypted_state
    SELECT count(*) INTO row_cnt FROM public.user_encrypted_state WHERE user_id = alice_id;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '021 FAILED: Bob read Alice user_encrypted_state row';
    END IF;
    BEGIN
        INSERT INTO public.user_encrypted_state (user_id, version, nonce, ciphertext, signature)
        VALUES (alice_id, 1, valid_nonce, valid_ct_v1, valid_sig);
        RAISE EXCEPTION '021 FAILED: Bob inserted Alice user_encrypted_state row';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    UPDATE public.user_encrypted_state SET version = 99 WHERE user_id = alice_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '021 FAILED: Bob updated Alice user_encrypted_state row';
    END IF;
    DELETE FROM public.user_encrypted_state WHERE user_id = alice_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '021 FAILED: Bob deleted Alice user_encrypted_state row';
    END IF;

    -- push_subscriptions
    SELECT count(*) INTO row_cnt FROM public.push_subscriptions WHERE user_id = alice_id;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob read Alice push_subscriptions row';
    END IF;
    BEGIN
        INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth_secret)
        VALUES (alice_id, 'https://push.example.test/forged', 'p256dh_key', 'auth_sec');
        RAISE EXCEPTION '022 FAILED: Bob inserted Alice push_subscriptions row';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    UPDATE public.push_subscriptions SET endpoint = 'https://push.example.test/tampered' WHERE id = alice_sub_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob updated Alice push_subscriptions row';
    END IF;
    DELETE FROM public.push_subscriptions WHERE id = alice_sub_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob deleted Alice push_subscriptions row';
    END IF;

    -- push_muted_conversations
    SELECT count(*) INTO row_cnt FROM public.push_muted_conversations WHERE user_id = alice_id;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob read Alice push_muted_conversations row';
    END IF;
    BEGIN
        INSERT INTO public.push_muted_conversations (user_id, conversation_id, muted_until)
        VALUES (alice_id, dm_id, now() + interval '1 hour');
        RAISE EXCEPTION '022 FAILED: Bob inserted Alice push_muted_conversations row';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    UPDATE public.push_muted_conversations SET muted_until = NULL WHERE user_id = alice_id AND conversation_id = dm_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob updated Alice push_muted_conversations row';
    END IF;
    DELETE FROM public.push_muted_conversations WHERE user_id = alice_id AND conversation_id = dm_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob deleted Alice push_muted_conversations row';
    END IF;

    -- push_user_settings
    SELECT count(*) INTO row_cnt FROM public.push_user_settings WHERE user_id = alice_id;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob read Alice push_user_settings row';
    END IF;
    BEGIN
        INSERT INTO public.push_user_settings (user_id, dnd_until)
        VALUES (alice_id, now() + interval '1 hour');
        RAISE EXCEPTION '022 FAILED: Bob inserted Alice push_user_settings row';
    EXCEPTION WHEN SQLSTATE '42501' THEN
    END;
    UPDATE public.push_user_settings SET dnd_until = NULL WHERE user_id = alice_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob updated Alice push_user_settings row';
    END IF;
    DELETE FROM public.push_user_settings WHERE user_id = alice_id;
    GET DIAGNOSTICS row_cnt = ROW_COUNT;
    IF row_cnt <> 0 THEN
        RAISE EXCEPTION '022 FAILED: Bob deleted Alice push_user_settings row';
    END IF;

    RESET ROLE;
END;
$$;

ROLLBACK;
