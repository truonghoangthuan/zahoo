-- Migration 0022: Web Push Subscriptions & Zero-Plaintext Push Metadata
-- Stores Web Push endpoints plus opaque UUID/timestamp mute and DND metadata only.
-- Zero message plaintext, display names, or conversation titles are stored here.

CREATE TABLE IF NOT EXISTS public.push_subscriptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    endpoint text NOT NULL CHECK (endpoint ~ '^https://'),
    p256dh text NOT NULL,
    auth_secret text NOT NULL,
    user_agent_label text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, endpoint)
);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.push_subscriptions FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.push_subscriptions TO authenticated;

DROP POLICY IF EXISTS push_subscriptions_select_own ON public.push_subscriptions;
CREATE POLICY push_subscriptions_select_own
    ON public.push_subscriptions
    FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS push_subscriptions_insert_own ON public.push_subscriptions;
CREATE POLICY push_subscriptions_insert_own
    ON public.push_subscriptions
    FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_subscriptions_update_own ON public.push_subscriptions;
CREATE POLICY push_subscriptions_update_own
    ON public.push_subscriptions
    FOR UPDATE
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_subscriptions_delete_own ON public.push_subscriptions;
CREATE POLICY push_subscriptions_delete_own
    ON public.push_subscriptions
    FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.push_muted_conversations (
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
    muted_until timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, conversation_id)
);

ALTER TABLE public.push_muted_conversations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.push_muted_conversations FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.push_muted_conversations TO authenticated;

DROP POLICY IF EXISTS push_muted_conversations_select_own ON public.push_muted_conversations;
CREATE POLICY push_muted_conversations_select_own
    ON public.push_muted_conversations
    FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS push_muted_conversations_insert_own ON public.push_muted_conversations;
CREATE POLICY push_muted_conversations_insert_own
    ON public.push_muted_conversations
    FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_muted_conversations_update_own ON public.push_muted_conversations;
CREATE POLICY push_muted_conversations_update_own
    ON public.push_muted_conversations
    FOR UPDATE
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_muted_conversations_delete_own ON public.push_muted_conversations;
CREATE POLICY push_muted_conversations_delete_own
    ON public.push_muted_conversations
    FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.push_user_settings (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    dnd_until timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.push_user_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.push_user_settings FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.push_user_settings TO authenticated;

DROP POLICY IF EXISTS push_user_settings_select_own ON public.push_user_settings;
CREATE POLICY push_user_settings_select_own
    ON public.push_user_settings
    FOR SELECT
    TO authenticated
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS push_user_settings_insert_own ON public.push_user_settings;
CREATE POLICY push_user_settings_insert_own
    ON public.push_user_settings
    FOR INSERT
    TO authenticated
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_user_settings_update_own ON public.push_user_settings;
CREATE POLICY push_user_settings_update_own
    ON public.push_user_settings
    FOR UPDATE
    TO authenticated
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_user_settings_delete_own ON public.push_user_settings;
CREATE POLICY push_user_settings_delete_own
    ON public.push_user_settings
    FOR DELETE
    TO authenticated
    USING (auth.uid() = user_id);
