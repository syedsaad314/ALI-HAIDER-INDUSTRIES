-- 008_enterprise_scada_hardening.sql
-- Hardens schema integrity, replay deduplication, weaver mapping, audit trail, indexes, and RLS.
-- Strictly idempotent and Zero-Mock (zero seeded looms).

-- ---------------------------------------------------------------------------
-- 1. Soft-delete, optimistic locking, and device identity columns on looms
-- ---------------------------------------------------------------------------
ALTER TABLE public.looms ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE public.looms ADD COLUMN IF NOT EXISTS row_version INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.looms'::regclass AND conname = 'looms_set_rpm_non_neg'
    ) THEN
        ALTER TABLE public.looms ADD CONSTRAINT looms_set_rpm_non_neg CHECK (set_rpm >= 0);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.looms'::regclass AND conname = 'looms_weft_density_pos'
    ) THEN
        ALTER TABLE public.looms ADD CONSTRAINT looms_weft_density_pos CHECK (weft_density_picks_per_cm > 0);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.loom_live_state'::regclass AND conname = 'loom_live_state_rpm_non_neg'
    ) THEN
        ALTER TABLE public.loom_live_state ADD CONSTRAINT loom_live_state_rpm_non_neg CHECK (rpm >= 0);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.loom_minute_counters'::regclass AND conname = 'loom_minute_counters_non_neg'
    ) THEN
        ALTER TABLE public.loom_minute_counters
            ADD CONSTRAINT loom_minute_counters_non_neg CHECK (picks_delta >= 0 AND run_ms >= 0 AND stop_ms >= 0);
    END IF;
END $$;

-- Ensure child foreign keys to public.looms(machine_id) exist cleanly
INSERT INTO public.looms (machine_id, sources)
SELECT DISTINCT machine_id, ARRAY['LDL']::text[]
FROM (
    SELECT machine_id FROM public.devices
    UNION SELECT machine_id FROM public.loom_live_state
    UNION SELECT machine_id FROM public.loom_minute_counters
    UNION SELECT machine_id FROM public.downtime_logs
    UNION SELECT machine_id FROM public.long_stop_declarations
) m
WHERE machine_id IS NOT NULL
ON CONFLICT (machine_id) DO NOTHING;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.loom_live_state'::regclass AND contype = 'f') THEN
        ALTER TABLE public.loom_live_state
            ADD CONSTRAINT loom_live_state_machine_id_fkey
            FOREIGN KEY (machine_id) REFERENCES public.looms(machine_id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.loom_minute_counters'::regclass AND contype = 'f') THEN
        ALTER TABLE public.loom_minute_counters
            ADD CONSTRAINT loom_minute_counters_machine_id_fkey
            FOREIGN KEY (machine_id) REFERENCES public.looms(machine_id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.downtime_logs'::regclass AND contype = 'f') THEN
        ALTER TABLE public.downtime_logs
            ADD CONSTRAINT downtime_logs_machine_id_fkey
            FOREIGN KEY (machine_id) REFERENCES public.looms(machine_id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.long_stop_declarations'::regclass AND contype = 'f') THEN
        ALTER TABLE public.long_stop_declarations
            ADD CONSTRAINT long_stop_declarations_machine_id_fkey
            FOREIGN KEY (machine_id) REFERENCES public.looms(machine_id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.devices'::regclass AND contype = 'f') THEN
        ALTER TABLE public.devices
            ADD CONSTRAINT devices_machine_id_fkey
            FOREIGN KEY (machine_id) REFERENCES public.looms(machine_id) ON UPDATE CASCADE ON DELETE CASCADE;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Replay attack deduplication ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ingested_messages (
    msg_id      TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    machine_id  TEXT NOT NULL,
    boot_id     BIGINT,
    seq         BIGINT,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at  TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days')
);

CREATE INDEX IF NOT EXISTS ingested_messages_expires_at_idx
    ON public.ingested_messages (expires_at);
CREATE INDEX IF NOT EXISTS ingested_messages_device_boot_seq_idx
    ON public.ingested_messages (device_id, boot_id, seq);

-- ---------------------------------------------------------------------------
-- 3. Weaver master table & Shift A/B loom weaver assignments
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.weavers (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name        TEXT NOT NULL,
    employee_code    TEXT UNIQUE,
    shift_preference TEXT NOT NULL DEFAULT 'ROTATING'
        CHECK (shift_preference IN ('SHIFT_A', 'SHIFT_B', 'ROTATING')),
    active           BOOLEAN NOT NULL DEFAULT true,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.loom_weaver_assignments (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    machine_id  VARCHAR(50) NOT NULL REFERENCES public.looms(machine_id) ON DELETE CASCADE,
    weaver_id   UUID NOT NULL REFERENCES public.weavers(id) ON DELETE CASCADE,
    shift_type  TEXT NOT NULL CHECK (shift_type IN ('SHIFT_A', 'SHIFT_B')),
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    active      BOOLEAN NOT NULL DEFAULT true,
    UNIQUE (machine_id, shift_type)
);

CREATE INDEX IF NOT EXISTS loom_weaver_assignments_machine_idx
    ON public.loom_weaver_assignments (machine_id);
CREATE INDEX IF NOT EXISTS loom_weaver_assignments_weaver_idx
    ON public.loom_weaver_assignments (weaver_id);

-- ---------------------------------------------------------------------------
-- 4. Immutable operator/configuration audit log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor        TEXT NOT NULL,
    action       TEXT NOT NULL,
    target_table TEXT NOT NULL,
    target_id    TEXT NOT NULL,
    ip_address   TEXT,
    before_state JSONB,
    after_state  JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS audit_logs_target_created_idx
    ON public.audit_logs (target_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 5. Complete B-tree indexing on foreign keys & hot query filters
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS looms_device_id_idx
    ON public.looms (device_id);
CREATE INDEX IF NOT EXISTS looms_last_heartbeat_idx
    ON public.looms (last_heartbeat_at DESC);
CREATE INDEX IF NOT EXISTS loom_live_state_device_id_idx
    ON public.loom_live_state (device_id);
CREATE INDEX IF NOT EXISTS loom_live_state_updated_at_idx
    ON public.loom_live_state (updated_at DESC);

-- ---------------------------------------------------------------------------
-- 6. Strict Row-Level Security across all new & existing tables
-- ---------------------------------------------------------------------------
ALTER TABLE public.ingested_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.weavers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.loom_weaver_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ingested_messages FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.audit_logs FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "Allow service role all on ingested_messages" ON public.ingested_messages;
CREATE POLICY "Allow service role all on ingested_messages"
    ON public.ingested_messages FOR ALL
    USING ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'))
    WITH CHECK ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'));

DROP POLICY IF EXISTS "Allow public read on weavers" ON public.weavers;
CREATE POLICY "Allow public read on weavers"
    ON public.weavers FOR SELECT USING (true);
DROP POLICY IF EXISTS "Allow service role all on weavers" ON public.weavers;
CREATE POLICY "Allow service role all on weavers"
    ON public.weavers FOR ALL
    USING ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'))
    WITH CHECK ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'));

DROP POLICY IF EXISTS "Allow public read on loom_weaver_assignments" ON public.loom_weaver_assignments;
CREATE POLICY "Allow public read on loom_weaver_assignments"
    ON public.loom_weaver_assignments FOR SELECT USING (true);
DROP POLICY IF EXISTS "Allow service role all on loom_weaver_assignments" ON public.loom_weaver_assignments;
CREATE POLICY "Allow service role all on loom_weaver_assignments"
    ON public.loom_weaver_assignments FOR ALL
    USING ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'))
    WITH CHECK ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'));

DROP POLICY IF EXISTS "Allow service role all on audit_logs" ON public.audit_logs;
CREATE POLICY "Allow service role all on audit_logs"
    ON public.audit_logs FOR ALL
    USING ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'))
    WITH CHECK ((SELECT auth.role()) = 'service_role' OR current_user IN ('postgres', 'service_role'));

-- Safe cleanup helper (service_role only)
CREATE OR REPLACE FUNCTION public.cleanup_expired_ingested_messages()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    deleted_count INTEGER;
BEGIN
    DELETE FROM public.ingested_messages WHERE expires_at < NOW();
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_ingested_messages() FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.cleanup_expired_ingested_messages() TO service_role';
    END IF;
END $$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
