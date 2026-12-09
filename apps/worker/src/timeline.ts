import { format, type ProviderId } from '@payment/core';
import {
  parseJson,
  type HttpRequest,
  type HttpTransport,
  type TransportResult,
} from '@payment/connector-kit';
import type { TimelineEntry } from '@payment/gateway';
import type { PaymentRecord } from '@payment/orchestrator';
import { z } from 'zod';
import { parseSimCall } from './sim-routing.ts';

/** Entries kept per payment (the oldest are dropped): enough for any demo story, bounded storage. */
export const TIMELINE_KEPT = 200;

type Detail = TimelineEntry['detail'];
const entry = (kind: TimelineEntry['kind'], text: string, detail: Detail = {}): TimelineEntry => ({
  at: Date.now(),
  kind,
  text,
  detail,
});

const Stored = z.object({
  at: z.number(),
  kind: z.enum(['request', 'provider', 'status', 'refund', 'webhook', 'recovery', 'review']),
  text: z.string(),
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});

/**
 * One payment's story, in its own Durable Object's SQLite: every request, provider call, status change,
 * webhook and recovery step. Observability, not state: a lost entry changes nothing about the payment.
 */
export class Timeline {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(
      'CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT NOT NULL)',
    );
  }

  add(...entries: readonly TimelineEntry[]): void {
    for (const e of entries) this.sql.exec('INSERT INTO timeline (entry) VALUES (?)', JSON.stringify(e));
    if (entries.length > 0)
      this.sql.exec('DELETE FROM timeline WHERE seq <= (SELECT MAX(seq) FROM timeline) - ?', TIMELINE_KEPT);
  }

  list(): readonly TimelineEntry[] {
    return this.sql
      .exec<{ entry: string }>('SELECT entry FROM timeline ORDER BY seq LIMIT ?', TIMELINE_KEPT)
      .toArray()
      .flatMap((row) => {
        const parsed = parseJson(row.entry, Stored);
        return parsed.ok ? [parsed.value] : [];
      });
  }
}

export const requestEntry = (text: string, detail: Detail = {}): TimelineEntry =>
  entry('request', text, detail);

const WEBHOOK_RESULT: Readonly<Record<string, string>> = {
  applied: 'applied',
  ignored: 'nothing new, ignored (state never moves backwards)',
  duplicate: 'duplicate, already processed',
  not_found: 'payment not known yet, provider will retry',
};

export const webhookEntry = (provider: ProviderId, eventId: string, result: string): TimelineEntry =>
  entry('webhook', `webhook ${eventId} from ${provider}: ${WEBHOOK_RESULT[result] ?? result}`, {
    provider,
    event: eventId,
    result,
  });

/** 16s, 25m, 7d: for people reading the timeline. */
export function humanDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${String(s)}s`;
  if (s < 7200) return `${String(Math.round(s / 60))}m`;
  if (s < 172_800) return `${String(Math.round(s / 3600))}h`;
  return `${String(Math.round(s / 86_400))}d`;
}

export const recoveryEntry = (text: string, detail: Detail = {}): TimelineEntry =>
  entry('recovery', text, detail);

/** What changed between two versions of the record, as timeline entries. */
export function changes(prev: PaymentRecord | null, next: PaymentRecord): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  const p = next.payment;
  if (prev?.payment.status !== p.status) {
    out.push(
      entry('status', `${prev?.payment.status ?? 'new'} → ${p.status}`, {
        from: prev?.payment.status ?? null,
        to: p.status,
        provider: p.provider,
        provider_reference: p.providerRef,
        decline: p.declineReason,
      }),
    );
  } else if (prev.payment.captured.minor !== p.captured.minor) {
    out.push(entry('status', `captured ${format(p.captured)}`, { to: p.status }));
  }
  const before = new Map(prev?.payment.refunds.map((r) => [r.id, r.status]));
  for (const r of p.refunds) {
    if (before.get(r.id) !== r.status)
      out.push(
        entry('refund', `refund ${format(r.refundAmount)} ${r.status}`, {
          refund: r.id,
          status: r.status,
          amount: format(r.refundAmount),
        }),
      );
  }
  const f = next.followUp;
  if (f !== null && (prev?.followUp?.at !== f.at || prev.followUp.reason !== f.reason)) {
    const inTime = humanDuration(f.at - Date.now());
    const retry = f.attempts === 0 ? '' : ` (attempt ${String(f.attempts + 1)})`;
    out.push(
      recoveryEntry(
        f.reason === 'uncertain'
          ? `safety alarm set: re-check in ${inTime} unless this settles first${retry}`
          : `authorization hold: alarm set to expire it in ${inTime}`,
        {
          reason: f.reason,
          at: f.at,
          attempts: f.attempts,
        },
      ),
    );
  }
  if (next.review !== null && prev?.review === null)
    out.push(entry('review', `flagged for review: ${next.review.reason}`, { reason: next.review.reason }));
  return out;
}

/** Idempotency key as the provider sees it, when it travels in a header. */
const keyOf = (req: HttpRequest): string | null =>
  req.headers['idempotency-key'] ?? req.headers['cko-idempotency-key'] ?? null;

const outcomeOf = (r: TransportResult): string =>
  r.kind === 'response' ? String(r.response.status) : r.kind === 'no_response' ? 'no response' : 'not sent';

/** Records every provider call this payment makes: method, host, path, outcome, time, idempotency key. */
export class RecordingTransport implements HttpTransport {
  constructor(
    private readonly inner: HttpTransport,
    private readonly record: (e: TimelineEntry) => void,
  ) {}

  async send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    const started = Date.now();
    const result = await this.inner.send(request, timeoutMs);
    const url = new URL(parseSimCall(request)?.request.url ?? request.url);
    const outcome = outcomeOf(result);
    this.record(
      entry('provider', `${request.method} ${url.hostname}${url.pathname} → ${outcome}`, {
        host: url.hostname,
        method: request.method,
        path: url.pathname,
        outcome,
        ms: Date.now() - started,
        idempotency_key: keyOf(request),
      }),
    );
    return result;
  }
}
