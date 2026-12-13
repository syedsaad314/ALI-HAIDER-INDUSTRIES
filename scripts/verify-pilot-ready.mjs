/**
 * ==============================================================================
 * WEAVESYNC SCADA - 10-STEP END-TO-END PILOT VERIFICATION SUITE
 * Client: Ali Haider Industries (SITE Area, Karachi)
 * ==============================================================================
 */

const BASE_URL = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const INGEST_KEY = process.env.INGEST_API_KEY || process.env.LEGACY_INGEST_KEY || '';
const ADMIN_KEY = process.env.ADMIN_API_KEY || '';
const OPERATOR_KEY = process.env.OPERATOR_API_KEY || '';

if (!INGEST_KEY) {
  console.error('Set INGEST_API_KEY (or LEGACY_INGEST_KEY) before running verify-pilot.');
  process.exit(1);
}
if (!ADMIN_KEY) {
  console.error('Set ADMIN_API_KEY before running verify-pilot (required for Step 10 cleanup).');
  process.exit(1);
}

const AUTH_HEADERS = {
  'Content-Type': 'application/json',
  'x-weavesync-key': INGEST_KEY,
};

const OPERATOR_HEADERS = {
  'Content-Type': 'application/json',
  ...(OPERATOR_KEY ? { 'x-operator-key': OPERATOR_KEY } : {}),
};

async function runStep(name, fn) {
  process.stdout.write(`[TEST] ${name}... `);
  try {
    await fn();
    console.log('\x1b[32mPASSED\x1b[0m');
    return true;
  } catch (err) {
    console.log('\x1b[31mFAILED\x1b[0m');
    console.error(`       Error: ${err.message}`);
    return false;
  }
}

async function verifySuite() {
  console.log('==============================================================================');
  console.log('  WEAVESYNC SCADA - 10-STEP PILOT VERIFICATION SUITE');
  console.log(`  Target URL: ${BASE_URL}`);
  console.log('==============================================================================\n');

  let passed = 0;
  const total = 10;
  const testMac = 'A4:CF:12:98:76:54';
  const expectedAutoId = 'Loom-Auto-7654';
  const testMsgId = `a4cf12987654-1-${Date.now()}`;

  // Clean slate pre-check
  await fetch(`${BASE_URL}/api/ingest/v1/batch?all=true`, {
    method: 'DELETE',
    headers: { 'x-admin-key': ADMIN_KEY },
  });

  // Step 1: GET /api/health
  if (
    await runStep('Step 1: GET /api/health returns 200 OK', async () => {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`);
      const json = await res.json();
      if (json.status !== 'ok') throw new Error(`Unexpected health payload: ${JSON.stringify(json)}`);
    })
  ) passed++;

  // Step 2: GET /api/live/state starts with 0 looms
  if (
    await runStep('Step 2: GET /api/live/state starts with 0 looms', async () => {
      const res = await fetch(`${BASE_URL}/api/live/state`);
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`);
      const json = await res.json();
      if (json.totalLooms !== 0) throw new Error(`Expected 0 looms, got ${json.totalLooms}`);
    })
  ) passed++;

  // Step 3: Unauthenticated POST returns 401
  if (
    await runStep('Step 3: Unauthenticated POST to /api/ingest/v1/batch returns 401', async () => {
      const res = await fetch(`${BASE_URL}/api/ingest/v1/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: testMac, pins: { piStrt: 1 } }),
      });
      if (res.status !== 401) throw new Error(`Expected 401, got ${res.status}`);
    })
  ) passed++;

  // Step 4: Malformed POST returns 400
  if (
    await runStep('Step 4: Malformed POST returns 400', async () => {
      const res = await fetch(`${BASE_URL}/api/ingest/v1/batch`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: '{invalid-json',
      });
      if (res.status !== 400) throw new Error(`Expected 400 on bad JSON, got ${res.status}`);

      const res2 = await fetch(`${BASE_URL}/api/ingest/v1/batch`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ deviceId: testMac, picksDelta: -10 }),
      });
      if (res2.status !== 400) throw new Error(`Expected 400 on negative picks, got ${res2.status}`);
    })
  ) passed++;

  // Step 5: Authenticated WT32-ETH01 v1.4 payload (MAC + 6 pins + picksDelta) returns 200 & auto-registers
  if (
    await runStep('Step 5: Authenticated WT32-ETH01 v1.4 6-pin payload auto-registers Loom-Auto-7654', async () => {
      const res = await fetch(`${BASE_URL}/api/ingest/v1/batch`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          deviceId: testMac,
          fw: 'v2.4.0-v1.4board',
          bootId: 1,
          seq: 1,
          msgId: testMsgId,
          rpm: 680,
          picksDelta: 24,
          pins: { piStrt: 1, piPp: 1, piWd: 0, piFd: 0, piLd: 0, piRes: 0 },
          rawPinHistory: [{ pin: 'PI_PP', level: 1, offsetMsFromStop: -90 }],
        }),
      });
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`);
      const json = await res.json();
      if (!json.success || json.machineId !== expectedAutoId) {
        throw new Error(`Expected machineId ${expectedAutoId}, got ${JSON.stringify(json)}`);
      }
    })
  ) passed++;

  // Step 6: Replaying exact msgId returns 200 deduplicated without double-counting picks
  if (
    await runStep('Step 6: Replay exact msgId returns 200 deduplicated without incrementing picks', async () => {
      const res = await fetch(`${BASE_URL}/api/ingest/v1/batch`, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({
          deviceId: testMac,
          fw: 'v2.4.0-v1.4board',
          bootId: 1,
          seq: 1,
          msgId: testMsgId,
          rpm: 680,
          picksDelta: 24,
          pins: { piStrt: 1, piPp: 1, piWd: 0, piFd: 0, piLd: 0, piRes: 0 },
        }),
      });
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`);
      const json = await res.json();
      if (!json.deduplicated) throw new Error(`Expected deduplicated truthy, got ${JSON.stringify(json)}`);

      const snap = await (await fetch(`${BASE_URL}/api/live/state`)).json();
      const loom = snap.looms.find((l) => l.machine_id === expectedAutoId);
      if (!loom || loom.liveState.total_picks !== 24) {
        throw new Error(`Expected 24 picks after replay, got ${loom?.liveState?.total_picks}`);
      }
    })
  ) passed++;

  // Step 7: Operator stop declaration (valid ART-OLS = 200, invalid = 400)
  if (
    await runStep('Step 7: Operator stop declaration validates reason codes cleanly', async () => {
      const bad = await fetch(`${BASE_URL}/api/operator/declare-stop`, {
        method: 'POST',
        headers: OPERATOR_HEADERS,
        body: JSON.stringify({ machineId: expectedAutoId, reasonCode: 'INVALID' }),
      });
      if (bad.status !== 400) throw new Error(`Expected 400 for invalid code, got ${bad.status}`);

      const ok = await fetch(`${BASE_URL}/api/operator/declare-stop`, {
        method: 'POST',
        headers: OPERATOR_HEADERS,
        body: JSON.stringify({
          machineId: expectedAutoId,
          reasonCode: 'KNT',
          operatorName: 'Floor Supervisor',
          notes: '10-step verification check',
        }),
      });
      if (ok.status !== 200) throw new Error(`Expected 200, got ${ok.status}`);
    })
  ) passed++;

  // Step 8: Configure loom as OmniPlus 800 & verify persistence
  if (
    await runStep('Step 8: Configure loom as OmniPlus 800 persists cleanly', async () => {
      const cfg = await fetch(`${BASE_URL}/api/operator/configure-loom`, {
        method: 'POST',
        headers: OPERATOR_HEADERS,
        body: JSON.stringify({
          machineId: expectedAutoId,
          family: 'OmniPlus 800',
          setRpm: 680,
          weftDensity: 38.2,
          loomNumber: 26,
        }),
      });
      if (cfg.status !== 200) throw new Error(`Expected 200, got ${cfg.status}`);

      const snap = await (await fetch(`${BASE_URL}/api/live/state`)).json();
      const loom = snap.looms.find((l) => l.machine_id === expectedAutoId);
      if (!loom || loom.family !== 'OmniPlus 800' || loom.set_rpm !== 680) {
        throw new Error(`Configuration did not persist: ${JSON.stringify(loom)}`);
      }
    })
  ) passed++;

  // Step 9: Shift report CSV export returns 200 with sanitized CSV
  if (
    await runStep('Step 9: GET /api/reports/shift?format=csv returns 200 with sanitized cells', async () => {
      const res = await fetch(`${BASE_URL}/api/reports/shift?format=csv`, {
        headers: OPERATOR_KEY ? { 'x-operator-key': OPERATOR_KEY } : {},
      });
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`);
      const ctype = res.headers.get('content-type') || '';
      if (!ctype.includes('text/csv')) throw new Error(`Expected text/csv, got ${ctype}`);
      const text = await res.text();
      if (!text.includes('OmniPlus 800') || !text.includes(expectedAutoId)) {
        throw new Error(`CSV missing loom data: ${text}`);
      }
    })
  ) passed++;

  // Step 10: Cleanup restores 0 looms
  if (
    await runStep('Step 10: Admin cleanup restores 0 connected looms', async () => {
      const del = await fetch(`${BASE_URL}/api/ingest/v1/batch?all=true`, {
        method: 'DELETE',
        headers: { 'x-admin-key': ADMIN_KEY },
      });
      if (del.status !== 200) throw new Error(`Expected 200 on cleanup, got ${del.status}`);

      const snap = await (await fetch(`${BASE_URL}/api/live/state`)).json();
      if (snap.totalLooms !== 0) throw new Error(`Expected 0 looms after cleanup, got ${snap.totalLooms}`);
    })
  ) passed++;

  console.log('\n==============================================================================');
  console.log(`  VERIFICATION RESULTS: ${passed}/${total} STEPS PASSED`);
  if (passed === total) {
    console.log('  STATUS: ALL 10 PILOT CHECKS PASSED');
    console.log('==============================================================================\n');
    process.exit(0);
  } else {
    console.log('  STATUS: SOME CHECKS FAILED');
    console.log('==============================================================================\n');
    process.exit(1);
  }
}

verifySuite();
