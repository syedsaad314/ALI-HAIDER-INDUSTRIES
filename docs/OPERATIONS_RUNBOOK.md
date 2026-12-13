# WeaveSync SCADA — Factory Floor Operations Runbook

**Client:** Ali Haider Industries (SITE Area, Karachi)  
**Targets:** Picanol OmniPlus 800, OmniPlus-i, OmniPlus Summum (39 Looms)  
**Timezone / Shifts:** `Asia/Karachi` (Shift A: `08:00–20:00 PKT`, Shift B: `20:00–08:00 PKT`)

---

## 1. Starting the Windows Pilot Laptop (`START_PILOT.bat`)
1. Right-click [START_PILOT.bat](file:///C:/Users/ESHOP/.gemini/antigravity/scratch/ALI-HAIDER-INDUSTRIES/START_PILOT.bat) -> **Run as administrator**.
2. Verify Node `>= v22.5` passes automatically.
3. The script sets the Ethernet adapter to `192.168.10.1 / 255.255.255.0` with **no default gateway (`none`)** so laptop Wi-Fi internet stays online, switches the Ethernet profile to `Private`, opens TCP `3000`, `4841`, `1883`, launches the Edge Gateway in `GATEWAY_MODE=LIVE`, and binds Next.js to `0.0.0.0:3000`.
4. Local URLs:
   - Dashboard: `http://localhost:3000` (LAN: `http://192.168.10.1:3000`)
   - Gateway Health: `http://192.168.10.1:4841/health`
   - Shift CSV Report: `http://192.168.10.1:3000/api/reports/shift?format=csv`

## 2. Flashing & OTA-Updating `WT32-ETH01` (v1.4 Carrier Board)
### Initial Serial Flash (PlatformIO)
```bash
cd firmware/wt32-eth01-pilot
set INGEST_API_KEY=<your-production-ingest-key>
pio run -t upload --upload-port COM5
```
*Tie `IO0 -> GND` at power-on to enter ROM download mode; remove jumper and reset after upload.*

### Zero-Ladder Local HTTP OTA Update
1. Compile `firmware.bin` via `pio run` and compute SHA-256 (`certutil -hashfile .pio/build/wt32-eth01/firmware.bin SHA256` on Windows or `sha256sum` on Ubuntu).
2. Place binary at `deploy/firmware-ota/latest.bin` (or `edge-gateway/firmware-ota/latest.bin`) and create `manifest.json`:
   ```json
   {
     "version": "v2.4.1-v1.4board",
     "url": "http://192.168.10.1:4841/firmware/latest.bin",
     "sha256": "<64-char-lowercase-sha256>"
   }
   ```
3. All connected `WT32-ETH01` units poll `manifest.json` on boot and every 6 hours, verify SHA-256 before committing flash, and reboot automatically.

## 3. Diagnosing `STALE` / `OFFLINE` Looms
1. Check physical LEDs on `WT32-ETH01` & switch link LED (`192.168.10.x`).
2. Check 115200-baud serial log (`[NODE Loom-Auto-XXXX] ETH:UP IP:... | PINS(...) | HTTP:200`):
   - `HTTP:401` -> Mismatched `INGEST_API_KEY` vs compiled `INGEST_KEY`.
   - `ETH:DOWN` -> Inspect RJ45 Cat6 patch cable and LAN8720 power enable (`GPIO 16`).
   - `PINS(STRT=1 PP=...)` all inverted -> Check 24V common reference on Picanol P9 connector and `OPTO_ACTIVE_LOW = true`.
3. Dashboard automatically flags `>15s` without server heartbeat as `STALE` and `>60s` as `OFFLINE` (forcing RPM to `0`).

## 4. SQLite WAL Backup & Restore Drill (`deploy/backup-sqlite.sh`)
- Ubuntu provisioning (`deploy/setup-ubuntu.sh`) installs a daily cron at `02:15 PKT` running [backup-sqlite.sh](file:///C:/Users/ESHOP/.gemini/antigravity/scratch/ALI-HAIDER-INDUSTRIES/deploy/backup-sqlite.sh) (`sqlite3 .backup` + `PRAGMA integrity_check;`, 14-day retention).
- **Restore Procedure:**
  1. Stop gateway: `docker compose -f deploy/docker-compose.yml stop edge-node`
  2. Verify backup: `sqlite3 deploy/data/backups/outbox-YYYYMMDD-HHMMSS.db "PRAGMA integrity_check;"`
  3. Replace live DB: `cp deploy/data/backups/outbox-YYYYMMDD-HHMMSS.db deploy/data/sqlite/outbox.db`
  4. Start gateway: `docker compose -f deploy/docker-compose.yml up -d edge-node`

## 5. Rollback Procedure
- **Web / API (Vercel):** Promote previous clean deployment in Vercel Dashboard (`Deployments -> Instant Rollback`) or `git revert <commit> && git push origin main`.
- **Database:** All migrations (`001`–`008`) are non-destructive additive updates; disable new features by omitting optional env flags without dropping data.
- **Firmware:** Publish previous `latest.bin` + older/bumped `version` tag to `firmware-ota/manifest.json`, or flash via USB-UART.

## 6. Secret Rotation Checklist (Client Handoff)
Before final plant handover, rotate EVERY credential from pilot defaults:
1. **`SUPABASE_SERVICE_ROLE_KEY`** (if rotated in Supabase Settings -> API) -> update Vercel + Edge Gateway `.env`.
2. **`INGEST_API_KEY` / `LEGACY_INGEST_KEY`** -> generate `openssl rand -hex 32`, update Vercel + Edge Gateway `.env`, recompile/OTA `WT32-ETH01` nodes with new `-DINGEST_KEY`.
3. **Per-device Contract v1 Tokens** (`devices` table) -> re-run `node scripts/provision-device.mjs --device <mac> --machine <serial>` to rotate token hash cleanly.
4. **`ADMIN_API_KEY`**, **`OPERATOR_API_KEY`**, **`CRON_SECRET`** -> generate distinct 256-bit random values and store exclusively in `.env.local` (never Git) and Vercel Environment Variables.
