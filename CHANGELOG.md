# Changelog

## [2.4.0] - 2026-12-13 (OmniPlus 800 Live-Test Production Release)

### Added
- **Environment & Security Isolation:** Typed Zod env validator (`src/lib/env.ts`), compile-time `import 'server-only'` admin module (`src/lib/supabase-admin.ts`), and clean `.env.example`.
- **v1.4 Hardware Firmware (`firmware/wt32-eth01-pilot/`):** Exact 6-channel pinout (`GPIO 36, 4 [PCNT], 32, 33, 35, 39`), 10s hardware watchdog, 120-frame RAM offline ring buffer, SHA-256 verified pull HTTP OTA, dynamic `ETH.macAddress()` identity (`Loom-Auto-<LAST4MAC>`), and rolling measured RPM.
- **Supabase Migration `008_enterprise_scada_hardening.sql`:** Replay ledger (`ingested_messages`), `weavers` & `loom_weaver_assignments`, immutable `audit_logs`, `CHECK` constraints, FK restoration, `security_invoker` views, and hardened `search_path` / `REVOKE EXECUTE`.
- **Backend Endpoints:** `/api/health`, `/api/operator/weavers`, `/api/reports/shift` (JSON, CSV with formula injection protection, printable HTML), `/api/cron/shift-report` (`CRON_SECRET` gated + overlap lock), live serial renaming (`newMachineId`), and immutable operator audit logs.
- **Edge Gateway Reliability:** Default `GATEWAY_MODE=LIVE`, SQLite WAL `PRAGMA integrity_check` + `outbox_dlq`, exponential backoff circuit breaker, local `/firmware/manifest.json` & `/firmware/latest.bin` OTA server, 08:00/20:00 PKT shift scheduler, and daily `sqlite3 .backup` script (`deploy/backup-sqlite.sh`).
- **UI & Accessibility:** Offline-safe system font stack, `loading.tsx`, `global-error.tsx`, private SCADA `robots.ts`, 6-channel v1.4 Hardware Pin Inspector, OmniPlus 800 model selector + serial editor + weaver assignment inside Configure Loom dialog, and CSV/Print actions on Analytics.
- **Automated Verification:** Expanded Vitest security/metrics suite (`tests/security-and-metrics.test.ts` — 87 total tests) and 10-step pilot suite (`scripts/verify-pilot-ready.mjs`).

### Removed
- Unused `create-next-app` starter SVGs (`public/next.svg`, `vercel.svg`, `file.svg`, `globe.svg`, `window.svg`), external Google Font network dependency, and hardcoded `PIC-427708` / `OmniPlus-i` firmware/store defaults.
