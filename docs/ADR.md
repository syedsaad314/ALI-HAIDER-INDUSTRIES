# Architecture Decision Records (ADR)

## ADR-001: Strict Zero-Mock Telemetry & Dynamic MAC Auto-Registration
- **Context:** Seeding 36 simulated looms obscured whether physical boards were actually transmitting and failed when deploying on an OmniPlus 800 with an arbitrary MAC address.
- **Decision:** All stores and React contexts initialize strictly empty (`{}`). Hardware auto-registers on first authenticated frame as `Loom-Auto-<LAST4MAC>` (`Unassigned Model`) and is labeled live (`OmniPlus 800` / `OmniPlus-i` / `OmniPlus Summum`, serial, setpoint RPM, density, weaver) via `/api/operator/configure-loom`.

## ADR-002: Exact v1.4 6-Channel Carrier Pinout & Hardware PCNT Counting
- **Context:** Legacy code mapped `GPIO 14` and left `GPIO 35`/`39` unrepresented. Boot-strapping pins (`0, 2, 12, 15`) cause brownout/boot failures if connected to external pull-ups.
- **Decision:** Standardize `wt32_eth01_pilot.ino`, `ldl-wt32`, and `HardwarePinInspector.tsx` on `GPIO 36 (PI_STRT)`, `GPIO 4 (PI_PP via PCNT Unit 0)`, `GPIO 32 (PI_WD)`, `GPIO 33 (PI_FD)`, `GPIO 35 (PI_LD)`, and `GPIO 39 (PI_RES)`.

## ADR-003: Dual-Mode Transport (Immediate Local Store + Timeout-Guarded Supabase)
- **Context:** Factory internet outages cannot halt shed telemetry on `192.168.10.1:3000`.
- **Decision:** `localStore` commits immediately with zero internet dependency; `supabase-admin.ts` wraps all cloud writes in `AbortSignal.timeout(4000)` and `import 'server-only'`; Edge Gateway uses SQLite WAL + `outbox_dlq` + exponential circuit breaker.

## ADR-004: Replay Defense, Strict Input Schemas, and Offline Fonts
- **Context:** Packet retries and corrupted frames risk double-counting picks, while external `next/font/google` fetches break offline production builds on factory laptops.
- **Decision:** Enforce `msgId` + `(deviceId, bootId, seq)` deduplication in `localStore` and Postgres `ingested_messages`, strict Zod schemas (`.strict()`), `timingSafeEqual` key checks, CSV formula neutralization, and an offline system font stack in `src/app/layout.tsx`.
