-- Migration 0021: E2EE User-State Sync
-- Stores per-user end-to-end encrypted state blobs (nonce, ciphertext, signature only)
-- with optimistic compare-and-swap (CAS) versioning and Realtime change notifications.

CREATE TABLE IF NOT EXISTS public.user_encrypted_state (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 16 AND 2097152),
    signature bytea NOT NULL CHECK (octet_length(signature) = 64),
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_encrypted_state ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.user_encrypted_state FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_encrypted_state TO authenticated;

DROP POLICY IF EXISTS user_encrypted_state_select_own ON public.user_encrypted_state;
CREATE POLICY user_encrypted_state_select_own
    ON public.user_encrypted_state
    FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS user_encrypted_state_insert_own ON public.user_encrypted_state;
CREATE POLICY user_encrypted_state_insert_own
    ON public.user_encrypted_state
    FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS user_encrypted_state_update_own ON public.user_encrypted_state;
CREATE POLICY user_encrypted_state_update_own
    ON public.user_encrypted_state
    FOR UPDATE
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS user_encrypted_state_delete_own ON public.user_encrypted_state;
CREATE POLICY user_encrypted_state_delete_own
    ON public.user_encrypted_state
    FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'user_encrypted_state'
    ) THEN
        ALTER PUBLICATION supabase_realtime ADD TABLE public.user_encrypted_state;
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.upsert_user_encrypted_state(
    p_expected_version bigint,
    p_nonce bytea,
    p_ciphertext bytea,
    p_signature bytea
)
RETURNS TABLE (
    applied boolean,
    version bigint,
    nonce bytea,
    ciphertext bytea,
    signature bytea,
    updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    caller_id uuid := auth.uid();
    v_row public.user_encrypted_state%ROWTYPE;
BEGIN
    IF caller_id IS NULL THEN
        RAISE EXCEPTION 'NOT_AUTHENTICATED' USING ERRCODE = '28000';
    END IF;

    IF p_expected_version IS NULL OR p_expected_version < 0 THEN
        RAISE EXCEPTION 'INVALID_EXPECTED_VERSION' USING ERRCODE = '22023';
    END IF;

    IF p_nonce IS NULL OR octet_length(p_nonce) <> 12 THEN
        RAISE EXCEPTION 'INVALID_NONCE' USING ERRCODE = '22023';
    END IF;

    IF p_ciphertext IS NULL OR octet_length(p_ciphertext) < 16 OR octet_length(p_ciphertext) > 2097152 THEN
        RAISE EXCEPTION 'INVALID_CIPHERTEXT' USING ERRCODE = '22023';
    END IF;

    IF p_signature IS NULL OR octet_length(p_signature) <> 64 THEN
        RAISE EXCEPTION 'INVALID_SIGNATURE' USING ERRCODE = '22023';
    END IF;

    -- Serialize concurrent first-time inserts as well as updates for the same user.
    PERFORM pg_advisory_xact_lock(hashtextextended('user_encrypted_state:' || caller_id::text, 0));

    SELECT s.*
    INTO v_row
    FROM public.user_encrypted_state AS s
    WHERE s.user_id = caller_id
    FOR UPDATE;

    IF NOT FOUND THEN
        IF p_expected_version = 0 THEN
            INSERT INTO public.user_encrypted_state AS s (
                user_id,
                version,
                nonce,
                ciphertext,
                signature,
                updated_at
            )
            VALUES (
                caller_id,
                1,
                p_nonce,
                p_ciphertext,
                p_signature,
                now()
            )
            ON CONFLICT (user_id) DO NOTHING
            RETURNING s.* INTO v_row;

            IF FOUND THEN
                RETURN QUERY
                SELECT true, v_row.version, v_row.nonce, v_row.ciphertext, v_row.signature, v_row.updated_at;
                RETURN;
            END IF;

            -- A concurrent direct INSERT bypassed the advisory lock; return the winning row for retry.
            SELECT s.*
            INTO v_row
            FROM public.user_encrypted_state AS s
            WHERE s.user_id = caller_id
            FOR UPDATE;

            IF FOUND THEN
                RETURN QUERY
                SELECT false, v_row.version, v_row.nonce, v_row.ciphertext, v_row.signature, v_row.updated_at;
                RETURN;
            END IF;
        END IF;

        RETURN QUERY
        SELECT false, 0::bigint, NULL::bytea, NULL::bytea, NULL::bytea, NULL::timestamptz;
        RETURN;
    END IF;

    IF v_row.version = p_expected_version THEN
        UPDATE public.user_encrypted_state AS s
        SET version = p_expected_version + 1,
            nonce = p_nonce,
            ciphertext = p_ciphertext,
            signature = p_signature,
            updated_at = now()
        WHERE s.user_id = caller_id
          AND s.version = p_expected_version
        RETURNING s.* INTO v_row;

        RETURN QUERY
        SELECT true, v_row.version, v_row.nonce, v_row.ciphertext, v_row.signature, v_row.updated_at;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT false, v_row.version, v_row.nonce, v_row.ciphertext, v_row.signature, v_row.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_user_encrypted_state(bigint, bytea, bytea, bytea) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_user_encrypted_state(bigint, bytea, bytea, bytea) TO authenticated;
