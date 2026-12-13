import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { outbox } from './outbox';
import { forwarder } from './forwarder';
import { mockLoomDevices, generateMinuteCounter, liveHardwareLooms } from './mock-devices';
import { updateLoomCache } from './index';

export interface CollectorConfig {
  httpPort: number;
  mode: 'SIM' | 'HYBRID' | 'LIVE';
  firmwareDir?: string;
}

const MAX_HTTP_BODY_BYTES = 128 * 1024;

function deriveMachineIdFromMac(deviceId: string): string {
  const clean = deviceId.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const suffix = clean.slice(-4) || '0000';
  return `Loom-Auto-${suffix}`;
}

export class TelemetryCollector {
  private server: http.Server | null = null;
  private config: CollectorConfig;
  private simTimer: NodeJS.Timeout | null = null;
  private tickCount = 0;
  private connectedMacs = new Map<string, number>();

  constructor(config: CollectorConfig) {
    this.config = config;
  }

  public start(): void {
    this.startHttpServer();
    if (this.config.mode !== 'LIVE') {
      this.startSimulationLoop();
    }
    console.info(`[COLLECTOR] Listening on port ${this.config.httpPort} (mode=${this.config.mode})`);
  }

  private getFirmwareDir(): string {
    return this.config.firmwareDir || process.env.FIRMWARE_OTA_DIR || path.join(process.cwd(), 'firmware-ota');
  }

  private serveFirmwareFile(urlPath: string, res: http.ServerResponse): boolean {
    const firmwareDir = this.getFirmwareDir();

    if (urlPath === '/firmware/manifest.json') {
      const manifestPath = path.join(firmwareDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No OTA firmware manifest published' }));
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(manifestPath, 'utf8'));
      return true;
    }

    if (urlPath === '/firmware/latest.bin') {
      const binPath = path.join(firmwareDir, 'latest.bin');
      if (!fs.existsSync(binPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'OTA binary not found' }));
        return true;
      }
      const stat = fs.statSync(binPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(binPath).pipe(res);
      return true;
    }

    return false;
  }

  private verifyIngestKey(req: http.IncomingMessage): boolean {
    const expectedKey = process.env.INGEST_API_KEY || process.env.LEGACY_INGEST_KEY;
    if (!expectedKey) return true;
    const provided = req.headers['x-weavesync-key'];
    const pStr = Array.isArray(provided) ? provided[0] : provided;
    return Boolean(
      pStr &&
        pStr.length === expectedKey.length &&
        crypto.timingSafeEqual(Buffer.from(pStr), Buffer.from(expectedKey)),
    );
  }

  private startHttpServer(): void {
    this.server = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (req.method === 'GET' && reqUrl === '/health') {
        const stats = outbox.getStats();
        const fwd = forwarder.getMetrics();
        const activeThreshold = Date.now() - 60_000;
        let activeMacCount = 0;
        for (const ts of this.connectedMacs.values()) {
          if (ts >= activeThreshold) activeMacCount++;
        }

        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(
          JSON.stringify({
            status: stats.integrityOk ? 'ONLINE' : 'DEGRADED',
            mode: this.config.mode,
            activeConnectedMacCount: activeMacCount,
            liveHardwareNodes: Array.from(liveHardwareLooms),
            cloudCircuitState: fwd.circuitState,
            cloudOnline: fwd.isOnline,
            outbox: stats,
          }),
        );
        return;
      }

      if (req.method === 'GET' && (reqUrl === '/firmware/manifest.json' || reqUrl === '/firmware/latest.bin')) {
        if (!this.verifyIngestKey(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
          return;
        }
        if (this.serveFirmwareFile(reqUrl, res)) {
          return;
        }
      }

      if (req.method === 'POST' && (reqUrl === '/api/ingest/v1/batch' || reqUrl === '/')) {
        if (!this.verifyIngestKey(req)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
          return;
        }

        let body = '';
        let tooLarge = false;
        req.on('data', (chunk: Buffer) => {
          if (body.length + chunk.length > MAX_HTTP_BODY_BYTES) {
            tooLarge = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Payload too large' }));
            req.destroy();
            return;
          }
          body += chunk.toString('utf8');
        });

        req.on('end', () => {
          if (tooLarge) return;
          try {
            const payload = JSON.parse(body || '{}') as Record<string, unknown>;
            const deviceId =
              typeof payload.deviceId === 'string' && payload.deviceId.trim()
                ? payload.deviceId.trim()
                : 'WT32-ETH01-NODE';
            const machineId =
              typeof payload.machineId === 'string' && payload.machineId.trim()
                ? payload.machineId.trim()
                : deriveMachineIdFromMac(deviceId);

            liveHardwareLooms.add(machineId);
            this.connectedMacs.set(deviceId, Date.now());

            const dev = mockLoomDevices.get(machineId);
            const pins = (payload.pins || payload.rawPins) as Record<string, unknown> | undefined;
            if (dev && pins) {
              dev.isLiveHardware = true;
              const isRunning = Boolean(pins.piStrt === 1 || pins.piStrt === true);
              dev.state = isRunning ? 'RUNNING' : 'STOPPED';
              if (!isRunning) {
                if (pins.piFd) dev.stopCategory = 'FILLING';
                else if (pins.piWd) dev.stopCategory = 'WARP';
                else if (pins.piLd) dev.stopCategory = 'SELVEDGE';
                else dev.stopCategory = 'OTHER';
                dev.rpm = 0;
              } else {
                dev.stopCategory = null;
                dev.rpm = typeof payload.rpm === 'number' ? payload.rpm : dev.setRpm;
              }
              updateLoomCache({ ...dev });
            }

            const now = new Date().toISOString();
            if (typeof payload.schema === 'string') {
              outbox.enqueue(payload as { schema: string; msgId: string; [key: string]: unknown });
            } else {
              const isRunning = pins ? Boolean(pins.piStrt === 1 || pins.piStrt === true) : false;
              const stopCat = isRunning
                ? null
                : pins?.piFd
                  ? 'FILLING'
                  : pins?.piWd
                    ? 'WARP'
                    : pins?.piLd
                      ? 'SELVEDGE'
                      : 'OTHER';

              outbox.enqueue({
                schema: 'ahi.loom.state/1.0',
                msgId:
                  typeof payload.msgId === 'string'
                    ? payload.msgId
                    : `${deviceId}-${payload.seq ?? Date.now()}`,
                machineId,
                gatewayId: 'AHI-GW-01',
                source: 'LDL',
                deviceId,
                ts: now,
                tsQuality: 'SYNCED',
                replayed: false,
                data: {
                  state: isRunning ? 'RUNNING' : 'STOPPED',
                  stopCategory: stopCat,
                  stopId: null,
                  since: now,
                  rpm: isRunning ? Number(payload.rpm || 0) : 0,
                  picksTotal: Number(payload.picksTotal || 0),
                  pins: pins
                    ? {
                        piStrt: Number(pins.piStrt || 0),
                        piPp: Number(pins.piPp || 0),
                        piWd: Number(pins.piWd || 0),
                        piFd: Number(pins.piFd || 0),
                        piLd: Number(pins.piLd || 0),
                        piRes: Number(pins.piRes || 0),
                      }
                    : undefined,
                },
              });
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                success: true,
                machineId,
                deviceId,
                mode: this.config.mode,
              }),
            );
          } catch (err: unknown) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                success: false,
                error: err instanceof Error ? err.message : 'Invalid JSON payload',
              }),
            );
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    this.server.listen(this.config.httpPort, '0.0.0.0', () => {
      console.info(`[COLLECTOR] LAN Bridge listening at http://0.0.0.0:${this.config.httpPort}`);
    });
  }

  private startSimulationLoop(): void {
    this.simTimer = setInterval(() => {
      this.tickCount++;
      const now = new Date().toISOString();

      for (const [id, dev] of mockLoomDevices.entries()) {
        if (this.config.mode === 'LIVE') continue;
        if (this.config.mode === 'HYBRID' && liveHardwareLooms.has(id)) continue;

        outbox.enqueue({
          schema: 'ahi.loom.state/1.0',
          msgId: `${id}-state-${Date.now()}`,
          machineId: id,
          gatewayId: 'AHI-GW-01',
          source: dev.sources[0] || 'SIM',
          deviceId: `SIM-${id}`,
          ts: now,
          tsQuality: 'SYNCED',
          replayed: false,
          data: {
            state: dev.state,
            stopCategory: dev.stopCategory,
            stopId: dev.stopId,
            since: dev.since,
            rpm: dev.rpm,
          },
        });

        if (this.tickCount % 60 === 0) {
          outbox.enqueue(generateMinuteCounter(dev));
        }
      }
    }, 1000);
  }

  public stop(): void {
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
    }
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}
