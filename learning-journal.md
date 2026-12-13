# WeaveSync SCADA — Engineering & Architecture Learning Journal

## 1. Why Wired Ethernet (WT32-ETH01 LAN8720) Instead of Factory Wi-Fi
Weaving sheds containing 39 Picanol Air-Jet looms generate dense 2.4 GHz electromagnetic noise from main SUMO drive inverters, solenoid air valves, and metallic reed beat-up frames. Wired 100 Mbps Ethernet (LAN8720 RMII PHY on WT32-ETH01) paired with a point-to-point / managed switch topology eliminates Wi-Fi channel contention and deauthentication drops while keeping a single 24V-to-5V isolated carrier assembly (`B0524S-2WR3`).

## 2. Why the v1.4 6-Channel Optocoupled Pin Map Avoids Boot Traps
Earlier prototype sketches read `GPIO 14` or risked strapping pins. On `ESP32-ETH01 V1.4`:
- `GPIO 0` is committed to the 50 MHz `EMAC_CLK_EXT_IN` clock from LAN8720.
- `GPIO 2`, `GPIO 12`, `GPIO 15` affect flash voltage and boot strapping.
- Our v1.4 carrier board fits external `22 kΩ` pull-ups across `6x PC817` channels (`1.5 kΩ` series LED current limiting + `33V` Zener clamp) mapped strictly to safe pins:
  - `IN1 PI_STRT -> GPIO 36` (Run/Stop, input-only)
  - `IN2 PI_PP   -> GPIO 4`  (Pick Pulse, ESP32 Hardware `PCNT` Unit 0)
  - `IN3 PI_WD   -> GPIO 32` (Warp Drop Wire)
  - `IN4 PI_FD   -> GPIO 33` (Filling / Weft Optical FD1/FD2)
  - `IN5 PI_LD   -> GPIO 35` (Leno / Selvedge Stop, input-only)
  - `IN6 PI_RES  -> GPIO 39` (Auxiliary / Reset, input-only)

## 3. Why Hardware `PCNT` 1:1 Counting + No-ISR Conflict
Software GPIO interrupts can miss pulses when Wi-Fi/Ethernet stacks or flash operations run, or double-count contact bounce when paired with naive software loops. Routing `PI_PP` strictly into ESP32 Hardware Pulse Counter (`PCNT_UNIT_0` with an `800` APB cycle glitch filter ~10 µs) counts every loom beat-up cycle in silicon, sampled cleanly every `1,000 ms`, starting at `0` on boot with zero fake offsets.

## 4. Why Dual-Mode Local LAN Store + SQLite WAL + Cloud Supabase
During K-Electric utility switchovers or ISP drops in SITE Area Karachi:
1. Each `WT32-ETH01` buffers up to `120` serialized telemetry frames in a zero-allocation static RAM ring buffer (`wt32_eth01_pilot.ino`) when `192.168.10.1` is momentarily unreachable.
2. The on-premise `edge-gateway` writes incoming frames to an integrity-checked **SQLite WAL outbox** (with `outbox_dlq` dead-letter isolation for malformed `400` frames) and forwards asynchronously via an exponential-backoff circuit breaker.
3. The Next.js ingestion bridge updates `localStore` immediately for sub-second LAN viewing (`192.168.10.1:3000`) and wraps all Supabase writes in an `AbortSignal.timeout(4000)` guard (`src/lib/supabase-admin.ts`), preventing cloud outages from stalling the floor UI.

## 5. Why Strict Replay Protection, RLS Hardening, and Model-Agnostic Identity
- **Model-Agnostic Auto-Registration:** Hardcoding `PIC-427708` / `OmniPlus-i` fails when deploying on `OmniPlus 800` (Monday live test) or `OmniPlus Summum` looms. Every board now dynamically reads `ETH.macAddress()`, derives `Loom-Auto-<LAST4MAC>`, and is labeled live via the UI (`OmniPlus 800`, serial, setpoint RPM, weft density, and Shift A/B weaver).
- **Replay & Integrity Defense:** Every packet carries `msgId` (`<mac>-<bootId>-<seq>`) deduplicated both in memory and in Postgres (`ingested_messages`), strict Zod schema `.strict()` guards against mass assignment, `crypto.timingSafeEqual` verifies `x-weavesync-key` and `CRON_SECRET`, and `server-only` isolates `SUPABASE_SERVICE_ROLE_KEY` at Next.js compile time.
- **CSV Formula Neutralization:** Shift exports sanitize cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` (including after leading whitespace) with a leading `'` to eliminate spreadsheet command-injection risk.
