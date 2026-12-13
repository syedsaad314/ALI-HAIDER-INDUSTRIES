import * as dotenv from 'dotenv';
import { OFFICIAL_FLEET_36, generateUuidV7 } from './mock-devices';

dotenv.config();

const APP_URL = (process.env.APP_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const rawKey = process.env.INGEST_API_KEY || process.env.LEGACY_INGEST_KEY || '';

if (!rawKey) {
  console.error('Set INGEST_API_KEY in environment before running CLI bench simulator.');
  process.exit(1);
}
const INGEST_KEY: string = rawKey;

async function runCliBenchSimulator(): Promise<void> {
  const sample = OFFICIAL_FLEET_36[0];
  console.info(`[SIM-CLI] Posting single bench test batch to ${APP_URL}/api/ingest/v1/batch`);
  const res = await fetch(`${APP_URL}/api/ingest/v1/batch`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-weavesync-key': INGEST_KEY,
    },
    body: JSON.stringify({
      deviceId: 'BENCH-SIM-0001',
      machineId: sample.machineId,
      family: 'OmniPlus 800',
      msgId: generateUuidV7(),
      seq: 1,
      rpm: 680,
      picksDelta: 12,
      pins: { piStrt: 1, piPp: 1, piWd: 0, piFd: 0, piLd: 0, piRes: 0 },
    }),
    signal: AbortSignal.timeout(5000),
  });
  console.info(`[SIM-CLI] Response HTTP ${res.status}: ${await res.text()}`);
}

void runCliBenchSimulator();
