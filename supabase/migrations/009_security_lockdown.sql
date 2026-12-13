-- 009_security_lockdown.sql
-- Hardens Supabase RLS against anonymous data reads, restricts analytics RPCs from anon/public,
-- and provides an atomic SECURITY DEFINER transaction RPC for x-weavesync-key legacy ingestion.
-- Strictly idempotent and Zero-Mock.

-- ---------------------------------------------------------------------------
-- 1. Lock down permissive SELECT USING (true) policies on operational & employee tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    pair TEXT[];
    tbl TEXT;
    old_pol TEXT;
    new_pol TEXT;
    target_tables TEXT[][] := ARRAY[
        ARRAY['looms', 'Allow public read access on looms', 'Allow authenticated read on looms'],
        ARRAY['loom_live_state', 'Allow public read access on live state', 'Allow authenticated read on loom_live_state'],
        ARRAY['loom_minute_counters', 'Allow public read access on counters', 'Allow authenticated read on loom_minute_counters'],
        ARRAY['loom_events', 'Allow public read access on events', 'Allow authenticated read on loom_events'],
        ARRAY['downtime_logs', 'Allow public read access on downtime', 'Allow authenticated read on downtime_logs'],
        ARRAY['long_stop_declarations', 'Allow public read access on declarations', 'Allow authenticated read on long_stop_declarations'],
        ARRAY['gateway_health', 'Allow public read access on gateway health', 'Allow authenticated read on gateway_health'],
        ARRAY['device_health', 'Allow public read access on device health', 'Allow authenticated read on device_health'],
        ARRAY['weavers', 'Allow public read on weavers', 'Allow authenticated read on weavers'],
        ARRAY['loom_weaver_assignments', 'Allow public read on loom_weaver_assignments', 'Allow authenticated read on loom_weaver_assignments']
    ];
BEGIN
    FOREACH pair SLICE 1 IN ARRAY target_tables LOOP
        tbl := pair[1];
        old_pol := pair[2];
        new_pol := pair[3];

        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = tbl) THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', old_pol, tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', new_pol, tbl);

            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', tbl);
            END IF;

            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated ' ||
                'USING ((SELECT auth.uid()) IS NOT NULL)',
                new_pol, tbl
            );
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Revoke PUBLIC / anon execution on analytics RPC functions
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'calculate_shift_kpis'
    ) THEN
        REVOKE ALL ON FUNCTION public.calculate_shift_kpis(DATE, TEXT) FROM PUBLIC;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION public.calculate_shift_kpis(DATE, TEXT) FROM anon';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.calculate_shift_kpis(DATE, TEXT) TO authenticated';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.calculate_shift_kpis(DATE, TEXT) TO service_role';
        END IF;
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'get_latest_factory_state'
    ) THEN
        REVOKE ALL ON FUNCTION public.get_latest_factory_state() FROM PUBLIC;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION public.get_latest_factory_state() FROM anon';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.get_latest_factory_state() TO authenticated';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE 'GRANT EXECUTE ON FUNCTION public.get_latest_factory_state() TO service_role';
        END IF;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Atomic transactional legacy / WT32-ETH01 ingest RPC (service_role only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ingest_legacy_frame(
    p_msg_id           TEXT,
    p_device_id        TEXT,
    p_machine_id       TEXT,
    p_family           TEXT,
    p_ip_address       TEXT,
    p_firmware_version TEXT,
    p_boot_id          BIGINT,
    p_seq              BIGINT,
    p_state            TEXT,
    p_stop_category    TEXT,
    p_since            TIMESTAMPTZ,
    p_rpm              INTEGER,
    p_total_picks      BIGINT,
    p_meters_woven     NUMERIC,
    p_raw_pins         JSONB,
    p_last_ts          TIMESTAMPTZ,
    p_updated_at       TIMESTAMPTZ
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    INSERT INTO public.ingested_messages (msg_id, device_id, machine_id, boot_id, seq)
    VALUES (p_msg_id, p_device_id, p_machine_id, p_boot_id, p_seq)
    ON CONFLICT (msg_id) DO NOTHING;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
        RETURN 'duplicate';
    END IF;

    INSERT INTO public.looms (
        machine_id,
        device_id,
        family,
        sources,
        ip_address,
        firmware_version,
        status,
        last_heartbeat_at
    )
    VALUES (
        p_machine_id,
        p_device_id,
        COALESCE(NULLIF(p_family, ''), 'Unassigned Model'),
        ARRAY['LDL']::text[],
        p_ip_address,
        p_firmware_version,
        p_state,
        p_updated_at
    )
    ON CONFLICT (machine_id) DO UPDATE SET
        device_id         = EXCLUDED.device_id,
        family            = COALESCE(NULLIF(public.looms.family, 'Unassigned Model'), EXCLUDED.family),
        ip_address        = COALESCE(EXCLUDED.ip_address, public.looms.ip_address),
        firmware_version  = COALESCE(EXCLUDED.firmware_version, public.looms.firmware_version),
        status            = EXCLUDED.status,
        last_heartbeat_at = EXCLUDED.last_heartbeat_at;

    INSERT INTO public.loom_live_state (
        machine_id,
        device_id,
        state,
        stop_category,
        stop_id,
        since,
        rpm,
        total_picks,
        meters_woven,
        raw_pins,
        last_ts,
        updated_at
    )
    VALUES (
        p_machine_id,
        p_device_id,
        p_state,
        p_stop_category,
        NULL,
        p_since,
        GREATEST(0, COALESCE(p_rpm, 0)),
        GREATEST(0, COALESCE(p_total_picks, 0)),
        GREATEST(0, COALESCE(p_meters_woven, 0)),
        COALESCE(p_raw_pins, '{}'::jsonb),
        p_last_ts,
        p_updated_at
    )
    ON CONFLICT (machine_id) DO UPDATE SET
        device_id     = EXCLUDED.device_id,
        state         = EXCLUDED.state,
        stop_category = EXCLUDED.stop_category,
        since         = EXCLUDED.since,
        rpm           = EXCLUDED.rpm,
        total_picks   = EXCLUDED.total_picks,
        meters_woven  = EXCLUDED.meters_woven,
        raw_pins      = EXCLUDED.raw_pins,
        last_ts       = EXCLUDED.last_ts,
        updated_at    = EXCLUDED.updated_at;

    RETURN 'stored';
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_legacy_frame(
    TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BIGINT, BIGINT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, BIGINT, NUMERIC, JSONB, TIMESTAMPTZ, TIMESTAMPTZ
) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.ingest_legacy_frame(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BIGINT, BIGINT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, BIGINT, NUMERIC, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.ingest_legacy_frame(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BIGINT, BIGINT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, BIGINT, NUMERIC, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.ingest_legacy_frame(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BIGINT, BIGINT, TEXT, TEXT, TIMESTAMPTZ, INTEGER, BIGINT, NUMERIC, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';
