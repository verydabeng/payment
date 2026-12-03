import { describe, expect, it } from 'vitest';
import {
  GuardedTransport,
  type CallObservation,
  type HttpRequest,
  type HttpTransport,
  type TransportResult,
} from '../src/index.ts';

const POLICY = { failureThreshold: 3, openMs: 1000, maxInFlight: 2 };
const req = (host = 'api.a.test'): HttpRequest => ({
  method: 'POST',
  url: `https://${host}/v1/x`,
  headers: {},
  body: null,
});
const status = (s: number): TransportResult => ({
  kind: 'response',
  response: { status: s, headers: {}, body: '' },
});

/** Answers from a queue; `hold()` makes the next call wait until released. */
class Fake implements HttpTransport {
  sent = 0;
  readonly answers: TransportResult[] = [];
  readonly #held: (() => void)[] = [];
  #hold = false;
  hold(): void {
    this.#hold = true;
  }
  release(): void {
    this.#hold = false;
    this.#held.splice(0).forEach((f) => {
      f();
    });
  }
  async send(): Promise<TransportResult> {
    this.sent += 1;
    if (this.#hold) await new Promise<void>((r) => this.#held.push(r));
    return this.answers.shift() ?? status(200);
  }
}

function world() {
  const clock = { t: 0 };
  const fake = new Fake();
  const seen: CallObservation[] = [];
  const t = new GuardedTransport(
    fake,
    POLICY,
    () => clock.t,
    (o) => seen.push(o),
  );
  return { clock, fake, seen, t };
}

describe('GuardedTransport', () => {
  it('opens after consecutive failures; refuses without sending, as not_sent', async () => {
    const w = world();
    w.fake.answers.push(status(503), { kind: 'no_response', message: 'x' }, status(429));
    await w.t.send(req(), 100);
    await w.t.send(req(), 100);
    await w.t.send(req(), 100);
    const refused = await w.t.send(req(), 100);
    expect(refused).toEqual({ kind: 'not_sent', message: 'circuit open' });
    expect(w.fake.sent).toBe(3);
    expect(w.seen.map((o) => o.outcome)).toEqual(['503', 'no_response', '429', 'refused']);
  });

  it('is per host: another provider is unaffected', async () => {
    const w = world();
    w.fake.answers.push(status(500), status(500), status(500));
    await Promise.all([w.t.send(req(), 100), w.t.send(req(), 100)]);
    await w.t.send(req(), 100);
    expect((await w.t.send(req('api.b.test'), 100)).kind).toBe('response');
  });

  it('client errors (4xx) are not failures', async () => {
    const w = world();
    w.fake.answers.push(status(402), status(400), status(404), status(409));
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await w.t.send(req(), 100)).kind);
    expect(results).toEqual(['response', 'response', 'response', 'response']);
  });

  it('after openMs lets exactly one probe through; success closes it, failure reopens it', async () => {
    const w = world();
    w.fake.answers.push(status(500), status(500), status(500));
    for (let i = 0; i < 3; i++) await w.t.send(req(), 100);
    w.clock.t = 1000;
    w.fake.hold();
    w.fake.answers.push(status(500));
    const probe = w.t.send(req(), 100);
    expect(await w.t.send(req(), 100)).toEqual({
      kind: 'not_sent',
      message: 'circuit half-open, probe in flight',
    });
    w.fake.release();
    await probe;
    expect((await w.t.send(req(), 100)).kind).toBe('not_sent'); // reopened
    w.clock.t = 2001;
    expect((await w.t.send(req(), 100)).kind).toBe('response'); // probe succeeds
    expect((await w.t.send(req(), 100)).kind).toBe('response'); // closed again
  });

  it('caps calls in flight per host (bulkhead)', async () => {
    const w = world();
    w.fake.hold();
    const a = w.t.send(req(), 100);
    const b = w.t.send(req(), 100);
    expect(await w.t.send(req(), 100)).toEqual({ kind: 'not_sent', message: 'provider concurrency limit' });
    w.fake.release();
    await Promise.all([a, b]);
    expect((await w.t.send(req(), 100)).kind).toBe('response');
    expect(w.fake.sent).toBe(3);
  });
});
