import fs from 'fs';
import path from 'path';

export interface OutboxRow {
  id: number;
  msg_id: string;
  schema: string;
  machine_id: string;
  source: string;
  payload: string;
  status: 'PENDING' | 'IN_FLIGHT' | 'SENT' | 'FAILED';
  retry_count: number;
  created_at: string;
  sent_at: string | null;
  error_message: string | null;
}

export interface OutboxStats {
  pendingCount: number;
  sentCount: number;
  failedCount: number;
  dlqCount: number;
  totalCount: number;
  dbPath: string;
  walEnabled: boolean;
  integrityOk: boolean;
}

export interface OutboxEnvelopeInput {
  schema: string;
  msgId: string;
  machineId?: string | null;
  source?: string;
  gatewayId?: string;
  deviceId?: string | null;
  seq?: number;
  ts?: string;
  tsQuality?: string;
  replayed?: boolean;
  data?: unknown;
}

class SqliteOutbox {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private db: any = null;
  private dbPath = '';
  private initialized = false;
  private integrityOk = true;
  private memoryFallbackQueue: OutboxRow[] = [];
  private memoryDlq: Array<{ msg_id: string; reason: string; created_at: string }> = [];
  private fallbackIdCounter = 1;

  public init(customDbPath?: string): void {
    if (this.initialized) return;

    this.dbPath =
      customDbPath ||
      process.env.SQLITE_DB_PATH ||
      path.join(process.cwd(), 'data', 'sqlite', 'outbox.db');
    const dbDir = path.dirname(this.dbPath);

    try {
      if (!fs.existsSync(dbDir)) {
        fs.mkdirSync(dbDir, { recursive: true });
      }

      // Snapshot existing DB before applying local schema updates
      if (fs.existsSync(this.dbPath)) {
        const snapshotPath = `${this.dbPath}.pre-migration.bak`;
        try {
          fs.copyFileSync(this.dbPath, snapshotPath);
        } catch {
          // Non-fatal if filesystem is temporarily constrained
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { DatabaseSync } = require('node:sqlite');
      this.db = new DatabaseSync(this.dbPath);

      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA temp_store = MEMORY;');
      this.db.exec('PRAGMA busy_timeout = 5000;');

      const integrityRow = this.db.prepare('PRAGMA integrity_check;').get() as
        | { integrity_check?: string }
        | undefined;
      this.integrityOk = integrityRow?.integrity_check === 'ok';
      if (!this.integrityOk) {
        console.error('[OUTBOX] CRITICAL: SQLite PRAGMA integrity_check reported issues:', integrityRow);
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS outbox_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg_id TEXT UNIQUE NOT NULL,
          schema TEXT NOT NULL,
          machine_id TEXT,
          source TEXT,
          payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          retry_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          sent_at TEXT,
          error_message TEXT
        );

        CREATE TABLE IF NOT EXISTS outbox_dlq (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          msg_id TEXT UNIQUE NOT NULL,
          schema TEXT NOT NULL,
          machine_id TEXT,
          source TEXT,
          payload TEXT NOT NULL,
          reason TEXT NOT NULL,
          moved_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON outbox_messages(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_outbox_machine_id ON outbox_messages(machine_id);
        CREATE INDEX IF NOT EXISTS idx_dlq_moved_at ON outbox_dlq(moved_at);
      `);

      this.initialized = true;
      console.info(`[OUTBOX] SQLite WAL ready at ${this.dbPath} (integrityOk=${this.integrityOk})`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[OUTBOX] node:sqlite unavailable (${msg}); using bounded memory queue.`);
      this.initialized = true;
    }
  }

  public enqueue(envelope: OutboxEnvelopeInput): boolean {
    const now = new Date().toISOString();
    const payloadStr = JSON.stringify(envelope);
    const msgId =
      envelope.msgId || `${envelope.machineId || 'NODE'}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const schema = envelope.schema || 'ahi.loom.state/1.0';
    const machineId = envelope.machineId || null;
    const source = envelope.source || 'LDL';

    if (this.db) {
      try {
        const stmt = this.db.prepare(`
          INSERT INTO outbox_messages (msg_id, schema, machine_id, source, payload, status, retry_count, created_at)
          VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?)
          ON CONFLICT(msg_id) DO NOTHING
        `);
        stmt.run(msgId, schema, machineId, source, payloadStr, now);
        return true;
      } catch (err: unknown) {
        console.error('[OUTBOX] Write failed (disk full/busy):', err instanceof Error ? err.message : err);
        return false;
      }
    }

    this.memoryFallbackQueue.push({
      id: this.fallbackIdCounter++,
      msg_id: msgId,
      schema,
      machine_id: machineId || '',
      source,
      payload: payloadStr,
      status: 'PENDING',
      retry_count: 0,
      created_at: now,
      sent_at: null,
      error_message: null,
    });
    if (this.memoryFallbackQueue.length > 10000) {
      this.memoryFallbackQueue.shift();
    }
    return true;
  }

  public getPending(limit = 50): OutboxRow[] {
    if (this.db) {
      try {
        const stmt = this.db.prepare(`
          SELECT id, msg_id, schema, machine_id, source, payload, status, retry_count, created_at, sent_at, error_message
          FROM outbox_messages
          WHERE status = 'PENDING'
          ORDER BY id ASC
          LIMIT ?
        `);
        return stmt.all(limit) as OutboxRow[];
      } catch (err: unknown) {
        console.error('[OUTBOX] Query pending failed:', err instanceof Error ? err.message : err);
        return [];
      }
    }
    return this.memoryFallbackQueue.filter((r) => r.status === 'PENDING').slice(0, limit);
  }

  public markSent(ids: number[]): void {
    if (ids.length === 0) return;
    const now = new Date().toISOString();

    if (this.db) {
      try {
        const placeholders = ids.map(() => '?').join(',');
        const stmt = this.db.prepare(`
          UPDATE outbox_messages
          SET status = 'SENT', sent_at = ?
          WHERE id IN (${placeholders})
        `);
        stmt.run(now, ...ids);

        this.db.exec(`
          DELETE FROM outbox_messages
          WHERE status = 'SENT' AND datetime(sent_at) < datetime('now', '-1 day')
        `);
      } catch (err: unknown) {
        console.error('[OUTBOX] markSent failed:', err instanceof Error ? err.message : err);
      }
      return;
    }

    const idSet = new Set(ids);
    this.memoryFallbackQueue = this.memoryFallbackQueue.filter((r) => !idSet.has(r.id));
  }

  public moveToDlq(row: OutboxRow, reason: string): void {
    const movedAt = new Date().toISOString();
    if (this.db) {
      try {
        this.db
          .prepare(
            `INSERT INTO outbox_dlq (msg_id, schema, machine_id, source, payload, reason, moved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(msg_id) DO NOTHING`,
          )
          .run(row.msg_id, row.schema, row.machine_id, row.source, row.payload, reason.slice(0, 500), movedAt);
        this.db.prepare(`DELETE FROM outbox_messages WHERE id = ?`).run(row.id);
      } catch (err: unknown) {
        console.error('[OUTBOX] moveToDlq failed:', err instanceof Error ? err.message : err);
      }
      return;
    }

    this.memoryDlq.push({ msg_id: row.msg_id, reason, created_at: movedAt });
    this.memoryFallbackQueue = this.memoryFallbackQueue.filter((r) => r.id !== row.id);
  }

  public markFailed(row: OutboxRow, error: string): void {
    const nextRetry = row.retry_count + 1;
    if (nextRetry >= 10) {
      this.moveToDlq(row, `Exhausted retries (${nextRetry}): ${error}`);
      return;
    }

    if (this.db) {
      try {
        const stmt = this.db.prepare(`
          UPDATE outbox_messages
          SET status = 'PENDING',
              retry_count = ?,
              error_message = ?
          WHERE id = ?
        `);
        stmt.run(nextRetry, error.slice(0, 500), row.id);
      } catch (err: unknown) {
        console.error('[OUTBOX] markFailed failed:', err instanceof Error ? err.message : err);
      }
      return;
    }

    const item = this.memoryFallbackQueue.find((r) => r.id === row.id);
    if (item) {
      item.retry_count = nextRetry;
      item.error_message = error;
    }
  }

  public getStats(): OutboxStats {
    if (this.db) {
      try {
        const row = this.db
          .prepare(`
            SELECT
              SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pendingCount,
              SUM(CASE WHEN status = 'SENT' THEN 1 ELSE 0 END) as sentCount,
              SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failedCount,
              COUNT(*) as totalCount
            FROM outbox_messages
          `)
          .get() as Record<string, unknown> | undefined;

        const dlqRow = this.db.prepare(`SELECT COUNT(*) as dlqCount FROM outbox_dlq`).get() as
          | Record<string, unknown>
          | undefined;

        return {
          pendingCount: Number(row?.pendingCount || 0),
          sentCount: Number(row?.sentCount || 0),
          failedCount: Number(row?.failedCount || 0),
          dlqCount: Number(dlqRow?.dlqCount || 0),
          totalCount: Number(row?.totalCount || 0),
          dbPath: this.dbPath,
          walEnabled: true,
          integrityOk: this.integrityOk,
        };
      } catch {
        return {
          pendingCount: 0,
          sentCount: 0,
          failedCount: 0,
          dlqCount: 0,
          totalCount: 0,
          dbPath: this.dbPath,
          walEnabled: true,
          integrityOk: this.integrityOk,
        };
      }
    }

    return {
      pendingCount: this.memoryFallbackQueue.filter((r) => r.status === 'PENDING').length,
      sentCount: 0,
      failedCount: this.memoryFallbackQueue.filter((r) => r.status === 'FAILED').length,
      dlqCount: this.memoryDlq.length,
      totalCount: this.memoryFallbackQueue.length,
      dbPath: 'memory://fallback',
      walEnabled: false,
      integrityOk: true,
    };
  }

  public close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch (err: unknown) {
        console.error('[OUTBOX] Close error:', err instanceof Error ? err.message : err);
      }
    }
  }
}

export const outbox = new SqliteOutbox();
