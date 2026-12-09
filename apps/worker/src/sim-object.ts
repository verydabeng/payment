import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { consoleLogger, parseJson, type TransportResult } from '@payment/connector-kit';
import { simulatorFor, type ProviderSimulator } from '@payment/connectors';
import { simWebhookSecret } from './demo-tenants.ts';
import type { Env } from './env.ts';
import { gatewayFor, webhookOrigin } from './gateway.ts';
import { deliveryTimes, IDLE_TTL_MS, MAX_DELIVERY_ATTEMPTS, MAX_LOG, retryDelayMs } from './sim-delivery.ts';
import { simInstance, type SimCall } from './sim-routing.ts';

const DELIVERY_BATCH = 25;

const Logged = z.object({
  method: z.enum(['GET', 'POST']),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.string().nullable(),
});

interface Delivery {
  readonly id: number;
  readonly event_id: string;
  readonly body: string;
  readonly attempts: number;
}

/**
 * One tenant's simulator for one provider. State is the request log: on start the object replays it
 * into a fresh simulator, which is deterministic, so state survives eviction without per-simulator
 * persistence code. Webhooks go through an outbox and the alarm, and are delivered to the real
 * gateway webhook endpoint in-process, signed with the tenant's derived secret: the full verify path runs.
 */
export class SimulatorObject extends DurableObject<Env> {
  #sim: ProviderSimulator | null = null;
  #tenant = '';

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, req TEXT NOT NULL)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, body TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL)',
    );
    const meta = new Map(
      sql
        .exec<{ k: string; v: string }>('SELECT k, v FROM meta LIMIT 8')
        .toArray()
        .map((r) => [r.k, r.v]),
    );
    const host = meta.get('host');
    const tenant = meta.get('tenant');
    if (host !== undefined && tenant !== undefined) this.#rebuild(host, tenant);
  }

  /** Handle one provider API call for this tenant (RPC from the payment objects' transport). */
  async call(call: SimCall): Promise<TransportResult> {
    const sim = this.#open(call.host, call.tenant);
    if (sim === null) return { kind: 'not_sent', message: `no simulator for ${call.host}` };
    if (this.#logSize() >= MAX_LOG) return { kind: 'not_sent', message: 'simulator sandbox is full' };
    const at = Date.now();
    const result = sim.handle(call.request, at);
    if (call.request.method !== 'GET')
      this.ctx.storage.sql.exec('INSERT INTO log (at, req) VALUES (?, ?)', at, JSON.stringify(call.request));
    for (const event of sim.drainEvents()) {
      for (const due of deliveryTimes(event, at))
        this.ctx.storage.sql.exec(
          'INSERT INTO outbox (event_id, body, due, attempts) VALUES (?, ?, ?, 0)',
          event.id,
          event.body,
          due,
        );
    }
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('touched', ?)", String(at));
    await this.#arm();
    return result;
  }

  /** Deliver due webhooks; delete the sandbox once it has been idle long enough. */
  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const due = this.ctx.storage.sql
      .exec<{ id: number; event_id: string; body: string; attempts: number }>(
        'SELECT id, event_id, body, attempts FROM outbox WHERE due <= ? ORDER BY due LIMIT ?',
        nowMs,
        DELIVERY_BATCH,
      )
      .toArray();
    await Promise.all(due.map((d) => this.#deliver(d)));
    if (this.#idleSince(nowMs) >= IDLE_TTL_MS && this.#outboxSize() === 0) {
      await this.ctx.storage.deleteAll();
      this.#sim = null;
      return;
    }
    await this.#arm();
  }

  async #deliver(d: Delivery): Promise<void> {
    const sim = this.#sim;
    const pepper = this.env.API_KEY_PEPPER;
    if (sim === null || pepper === undefined) return;
    const url = `${webhookOrigin(this.env)}/webhooks/${encodeURIComponent(this.#tenant)}/${sim.provider}`;
    const secret = await simWebhookSecret(pepper, this.#tenant, sim.provider);
    const headers = {
      'content-type': 'application/json',
      ...(await sim.signWebhook(secret, url, d.body, Date.now())),
    };
    let status = 0;
    try {
      const res = await gatewayFor(this.env)(new Request(url, { method: 'POST', headers, body: d.body }));
      status = res.status;
    } catch (e) {
      consoleLogger.log('warn', 'sim webhook threw', { error: e instanceof Error ? e.name : 'unknown' });
    }
    if (status >= 200 && status < 300) {
      this.ctx.storage.sql.exec('DELETE FROM outbox WHERE id = ?', d.id);
    } else if (d.attempts + 1 >= MAX_DELIVERY_ATTEMPTS) {
      consoleLogger.log('warn', 'sim webhook dropped', { event: d.event_id, status });
      this.ctx.storage.sql.exec('DELETE FROM outbox WHERE id = ?', d.id);
    } else {
      this.ctx.storage.sql.exec(
        'UPDATE outbox SET attempts = ?, due = ? WHERE id = ?',
        d.attempts + 1,
        Date.now() + retryDelayMs(d.attempts),
        d.id,
      );
    }
  }

  /** The simulator for this object, created on first use and pinned to its host and tenant. */
  #open(host: string, tenant: string): ProviderSimulator | null {
    if (this.#sim !== null) return this.#sim;
    const sim = simulatorFor(host, simInstance(tenant));
    if (sim === null) return null;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('host', ?), ('tenant', ?)",
      host,
      tenant,
    );
    this.#sim = sim;
    this.#tenant = tenant;
    return sim;
  }

  /** Replay the request log into a fresh simulator. Events were already queued when first handled. */
  #rebuild(host: string, tenant: string): void {
    const sim = simulatorFor(host, simInstance(tenant));
    if (sim === null) return;
    const rows = this.ctx.storage.sql
      .exec<{ at: number; req: string }>('SELECT at, req FROM log ORDER BY seq LIMIT ?', MAX_LOG)
      .toArray();
    for (const row of rows) {
      const req = parseJson(row.req, Logged);
      if (req.ok) sim.handle(req.value, row.at);
    }
    sim.drainEvents();
    this.#sim = sim;
    this.#tenant = tenant;
  }

  async #arm(): Promise<void> {
    const next = this.ctx.storage.sql
      .exec<{ due: number | null }>('SELECT MIN(due) AS due FROM outbox')
      .toArray()[0]?.due;
    const touched = this.#touched();
    const expiry = touched === null ? null : touched + IDLE_TTL_MS;
    const at = [next ?? null, expiry].filter((t): t is number => t !== null);
    if (at.length > 0) await this.ctx.storage.setAlarm(Math.min(...at));
  }

  #touched(): number | null {
    const v = this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'touched'")
      .toArray()[0]?.v;
    return v === undefined ? null : Number(v);
  }

  #idleSince(nowMs: number): number {
    return nowMs - (this.#touched() ?? nowMs);
  }

  #logSize(): number {
    return this.ctx.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM log').toArray()[0]?.n ?? 0;
  }

  #outboxSize(): number {
    return this.ctx.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM outbox').toArray()[0]?.n ?? 0;
  }
}
