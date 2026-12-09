import {
  browserFetch,
  client,
  createSession,
  fetchConfig,
  type Api,
  type Fetcher,
  type PaymentView,
  type TimelineEntry,
} from './api.ts';
import {
  BEHAVIOURS,
  isBehaviour,
  PROVIDER_NAMES,
  PROVIDERS,
  SCENARIOS,
  tokens,
  type Behaviour,
  type ProviderKey,
  type Scenario,
  type Step,
} from './scenarios.ts';

declare global {
  interface Window {
    turnstile?: {
      render(el: HTMLElement, options: { sitekey: string; callback: (token: string) => void }): string;
    };
  }
}

// ---------- DOM helpers ----------

type Child = Node | string | null;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string; attrs?: Readonly<Record<string, string>> } = {},
  ...children: readonly Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props.class !== undefined) el.className = props.class;
  if (props.text !== undefined) el.textContent = props.text;
  for (const [k, v] of Object.entries(props.attrs ?? {})) el.setAttribute(k, v);
  for (const c of children) if (c !== null) el.append(c);
  return el;
}

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const el = document.getElementById(id);
  if (!(el instanceof type)) throw new Error(`#${id} is missing from the page`);
  return el;
}

// ---------- free-plan capacity ----------

/** Set by the Worker when the free plan's daily KV budget is spent (apps/worker/src/capacity.ts). */
const CAPACITY_HEADER = 'x-demo-capacity-resets-at';
let capped = false;

function untilText(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${String(m)} min` : `${String(Math.floor(m / 60))} h ${String(m % 60)} min`;
}

/**
 * Today's demo capacity is gone: say so once, plainly, and stop offering actions that can only fail.
 * `resetsAt` is null when Cloudflare answered for us (over the daily request limit, before the Worker ran).
 */
function showCapacity(resetsAt: string | null): void {
  const box = byId('capacity', HTMLDivElement);
  const at = resetsAt === null ? null : Date.parse(resetsAt);
  const when =
    at === null || Number.isNaN(at)
      ? 'It resets at 00:00 UTC.'
      : `It resets at 00:00 UTC, in about ${untilText(at - Date.now())}.`;
  box.replaceChildren(
    h('strong', {
      text:
        resetsAt === null
          ? 'The demo is unavailable right now, most likely because today’s free capacity is used up.'
          : 'Today’s free demo capacity is used up.',
    }),
    `This demo runs on Cloudflare’s free plan, which caps daily storage writes. ${when} Everything below still explains how it works.`,
  );
  box.hidden = false;
  capped = true;
  setBusy(false);
}

/** Every request goes through here, so any one of them can reveal that capacity ran out. */
const watched: Fetcher = async (path, init) => {
  const res = await browserFetch(path, init);
  const resetsAt = res.headers.get(CAPACITY_HEADER);
  const ours = (res.headers.get('content-type') ?? '').includes('application/json');
  if (resetsAt !== null) showCapacity(resetsAt);
  else if (!ours && (res.status === 429 || res.status >= 500)) showCapacity(null);
  return res;
};

// ---------- sandbox session ----------

/** The sandbox lives in sessionStorage, one key per field (no JSON to parse back). */
const STORED = { key: 'demo.api_key', tenant: 'demo.tenant', expires: 'demo.expires_at' } as const;

/** True while the visitor still has to pass the human check; actions wait for it. */
let checking = false;

async function turnstileToken(siteKey: string): Promise<string> {
  checking = true;
  // Not `#turnstile`: an element id becomes a `window` property and would shadow the real API.
  const box = byId('human-check', HTMLDivElement);
  box.hidden = false;
  if (typeof window.turnstile?.render !== 'function') {
    await new Promise<void>((resolve, reject) => {
      const s = h('script', {
        attrs: { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', async: '' },
      });
      s.onload = () => {
        resolve();
      };
      s.onerror = () => {
        reject(new Error('could not load the human check'));
      };
      document.head.append(s);
    });
  }
  return new Promise((resolve) => {
    window.turnstile?.render(byId('human-check-widget', HTMLDivElement), {
      sitekey: siteKey,
      callback: (t) => {
        checking = false;
        box.hidden = true;
        resolve(t);
      },
    });
  });
}

async function session(): Promise<Api> {
  const key = sessionStorage.getItem(STORED.key);
  const tenant = sessionStorage.getItem(STORED.tenant);
  const expires = sessionStorage.getItem(STORED.expires);
  if (key !== null && tenant !== null && expires !== null && Date.parse(expires) > Date.now() + 60_000) {
    showSandbox(tenant, expires);
    return client(key, watched);
  }
  const config = await fetchConfig(watched);
  if (capped) throw new Error('no sandbox today: the free capacity is used up');
  const siteKey = config.ok ? config.value.turnstile_site_key : null;
  const s = await createSession(siteKey === null ? null : await turnstileToken(siteKey), watched);
  if (!s.ok) throw new Error(s.message);
  sessionStorage.setItem(STORED.key, s.value.api_key);
  sessionStorage.setItem(STORED.tenant, s.value.tenant);
  sessionStorage.setItem(STORED.expires, s.value.expires_at);
  showSandbox(s.value.tenant, s.value.expires_at);
  return client(s.value.api_key, watched);
}

function showSandbox(tenant: string, expiresAt: string): void {
  const hours = Math.max(0, Math.round((Date.parse(expiresAt) - Date.now()) / 3_600_000));
  byId('sandbox', HTMLElement).textContent = `Your sandbox: ${tenant} · expires in ${String(hours)}h`;
}

// ---------- rendering ----------

const STATUS_TONE: Readonly<Record<string, string>> = {
  authorized: 'ok',
  captured: 'ok',
  partially_captured: 'ok',
  declined: 'bad',
  failed: 'bad',
  unknown: 'warn',
  requires_action: 'warn',
  capture_pending: 'warn',
  void_pending: 'warn',
  created: 'warn',
  voided: 'muted',
  expired: 'muted',
};

function providerName(id: string | null): string {
  const known = PROVIDERS.find((x) => x === id);
  return known === undefined ? (id ?? '—') : PROVIDER_NAMES[known];
}

function renderPayment(p: PaymentView | null): void {
  const box = byId('payment', HTMLElement);
  box.hidden = p === null;
  if (p === null) return;
  const refunded = p.refunds.filter((r) => r.status === 'succeeded').map((r) => r.amount.value);
  box.replaceChildren(
    h(
      'div',
      { class: 'payment-head' },
      h('span', { class: `pill ${STATUS_TONE[p.status] ?? 'muted'}`, text: p.status }),
      h('span', { class: 'amount', text: `$${p.amount.value}` }),
    ),
    h(
      'dl',
      {},
      h('dt', { text: 'Provider' }),
      h('dd', { text: providerName(p.provider) }),
      h('dt', { text: 'Provider ref' }),
      h('dd', { class: 'mono', text: p.provider_reference ?? '—' }),
      h('dt', { text: 'Captured' }),
      h('dd', { text: `$${p.captured.value}` }),
      h('dt', { text: 'Refunded' }),
      h('dd', { text: refunded.length === 0 ? '—' : refunded.map((v) => `$${v}`).join(' + ') }),
      p.decline === null ? null : h('dt', { text: 'Decline' }),
      p.decline === null ? null : h('dd', { text: p.decline.reason }),
    ),
    h('p', { class: 'mono subtle', text: p.id }),
  );
}

function renderTimeline(entries: readonly TimelineEntry[]): void {
  byId('timeline-h', HTMLElement).hidden = false;
  const list = byId('timeline', HTMLOListElement);
  const t0 = entries[0]?.at ?? 0;
  list.replaceChildren(
    ...entries.map((e) =>
      h(
        'li',
        { class: `tl tl-${e.kind}` },
        h('span', { class: 'tl-time mono', text: `+${(Math.max(0, e.at - t0) / 1000).toFixed(2)}s` }),
        h('span', { class: 'tl-kind', text: e.kind }),
        h('span', { class: 'tl-text', text: e.text }),
      ),
    ),
  );
  if (entries.length === 0)
    list.replaceChildren(h('li', { class: 'empty', text: 'Waiting for the first event…' }));
}

function logStep(s: Step): void {
  const steps = byId('steps', HTMLOListElement);
  steps.append(h('li', { class: s.ok ? 'step' : 'step step-bad', text: s.text }));
  byId('requests', HTMLDetailsElement).hidden = false;
  byId('steps-count', HTMLElement).textContent = `(${String(steps.children.length)})`;
}

/** A new story in the result panel: title, what should happen, and a clean slate. */
function begin(title: string, expect: string | null): void {
  byId('scenario-title', HTMLElement).textContent = title;
  const ex = byId('expect', HTMLElement);
  ex.textContent = expect ?? '';
  ex.hidden = expect === null;
  byId('steps', HTMLOListElement).replaceChildren();
  byId('steps-count', HTMLElement).textContent = '';
  byId('requests', HTMLDetailsElement).hidden = true;
  setVerdict(checking ? 'Waiting for the human check on the left, then this runs…' : 'Running…', 'muted');
  renderPayment(null);
  renderTimeline([]);
  // One column on small screens: bring the result into view.
  const live = byId('live', HTMLElement);
  if (live.getBoundingClientRect().top > window.innerHeight * 0.6)
    live.scrollIntoView({ behavior: 'smooth' });
}

function setVerdict(text: string, tone: 'ok' | 'bad' | 'muted'): void {
  const v = byId('verdict', HTMLElement);
  v.className = `verdict ${tone}`;
  v.textContent = text;
}

// ---------- following a payment ----------

let following = 0;

/** Poll the payment and its timeline until `ms` have passed (webhooks and alarms land meanwhile). */
function follow(api: Api, id: string, ms: number): Promise<void> {
  following += 1;
  const mine = following;
  const until = Date.now() + ms;
  const watching = byId('watching', HTMLElement);
  const tick = async (): Promise<void> => {
    const [p, tl] = await Promise.all([api.get(id), api.timeline(id)]);
    if (mine !== following) return;
    if (p.ok) renderPayment(p.value);
    if (tl.ok) renderTimeline(tl.value);
    const left = until - Date.now();
    watching.textContent = left > 0 ? `watching for ${String(Math.ceil(left / 1000))}s more…` : '';
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, 700));
    return tick();
  };
  return tick();
}

// ---------- scenarios ----------

let busy = false;
let current: string | null = null;

function setBusy(b: boolean): void {
  busy = b;
  for (const btn of document.querySelectorAll('button[data-action]')) {
    if (btn instanceof HTMLButtonElement) btn.disabled = b || capped;
  }
}

async function run(apiP: Promise<Api>, s: Scenario): Promise<void> {
  if (busy) return;
  setBusy(true);
  begin(s.title, s.expect);
  try {
    const api = await apiP;
    const out = await s.run(api, logStep);
    setVerdict(out.verdict.text, out.verdict.ok ? 'ok' : 'bad');
    current = out.paymentId;
    setBusy(false);
    if (out.paymentId !== null) await follow(api, out.paymentId, s.watchMs);
  } catch (e) {
    setVerdict(e instanceof Error ? e.message : 'something went wrong', 'bad');
  } finally {
    setBusy(false);
  }
}

function renderScenarios(apiP: Promise<Api>): void {
  byId('scenarios', HTMLElement).replaceChildren(
    ...SCENARIOS.map((s, i) => {
      const btn = h(
        'button',
        { class: 'scenario', attrs: { type: 'button', 'data-action': 'scenario' } },
        h('span', { class: 'scenario-n mono', text: String(i + 1).padStart(2, '0') }),
        h('span', { class: 'scenario-title', text: s.title }),
        h('span', { class: 'scenario-setup', text: s.setup }),
      );
      btn.addEventListener('click', () => void run(apiP, s));
      return btn;
    }),
  );
}

// ---------- manual console ----------

function renderConsole(apiP: Promise<Api>): void {
  const cards = byId('cards', HTMLElement);
  cards.replaceChildren(
    ...PROVIDERS.map((p) =>
      h(
        'label',
        { class: 'field' },
        h('span', { text: PROVIDER_NAMES[p] }),
        h(
          'select',
          { attrs: { 'data-provider': p } },
          ...Object.entries(BEHAVIOURS).map(([value, label]) =>
            h('option', { text: label, attrs: { value } }),
          ),
        ),
      ),
    ),
  );
  const chosen = (): Partial<Record<ProviderKey, Behaviour>> => {
    const out: Partial<Record<ProviderKey, Behaviour>> = {};
    for (const sel of cards.querySelectorAll('select')) {
      const p = PROVIDERS.find((x) => x === sel.dataset['provider']);
      if (p !== undefined && isBehaviour(sel.value)) out[p] = sel.value;
    }
    return out;
  };
  const act = async (label: string, work: (api: Api) => Promise<{ id: string | null }>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const api = await apiP;
      const { id } = await work(api);
      setBusy(false);
      if (id !== null) await follow(api, id, 4_000);
    } catch (e) {
      setVerdict(e instanceof Error ? e.message : `${label} failed`, 'bad');
    } finally {
      setBusy(false);
    }
  };
  const amount = (id: string): string | null => {
    const v = byId(id, HTMLInputElement).value.trim();
    return v === '' ? null : v;
  };

  byId('authorize', HTMLButtonElement).addEventListener('click', () => {
    void act('authorize', async (api) => {
      begin('Your payment', null);
      const r = await api.create({
        amount: amount('amount') ?? '10.00',
        capture_method:
          byId('capture-method', HTMLSelectElement).value === 'automatic' ? 'automatic' : 'manual',
        payment_tokens: tokens(chosen()),
      });
      logStep(r.ok ? { ok: true, text: `authorize → ${r.value.status}` } : { ok: false, text: r.message });
      setVerdict(
        r.ok ? `${r.value.status} via ${providerName(r.value.provider)}` : r.message,
        r.ok && r.value.provider !== null ? 'ok' : 'bad',
      );
      current = r.ok ? r.value.id : current;
      return { id: r.ok ? r.value.id : null };
    });
  });
  const onCurrent = (label: string, work: (api: Api, id: string) => ReturnType<Api['get']>) => () => {
    void act(label, async (api) => {
      if (current === null) {
        logStep({ ok: false, text: 'authorize a payment first' });
        return { id: null };
      }
      const r = await work(api, current);
      logStep(
        r.ok
          ? { ok: true, text: `${label} → ${r.value.status}` }
          : { ok: false, text: `${label}: ${r.message}` },
      );
      setVerdict(r.ok ? `${label}: now ${r.value.status}` : `${label}: ${r.message}`, r.ok ? 'ok' : 'bad');
      return { id: current };
    });
  };
  byId('capture', HTMLButtonElement).addEventListener(
    'click',
    onCurrent('capture', (api, id) => api.capture(id, amount('op-amount'))),
  );
  byId('void', HTMLButtonElement).addEventListener(
    'click',
    onCurrent('void', (api, id) => api.void(id)),
  );
  byId('refund', HTMLButtonElement).addEventListener(
    'click',
    onCurrent('refund', (api, id) => api.refund(id, amount('op-amount'))),
  );
}

// ---------- start ----------

function start(): void {
  const apiP = session();
  apiP.catch((e: unknown) => {
    setVerdict(`Could not open a sandbox: ${e instanceof Error ? e.message : 'unknown error'}`, 'bad');
  });
  renderScenarios(apiP);
  renderConsole(apiP);
  const tabs = [
    [byId('tab-scenarios', HTMLButtonElement), byId('pane-scenarios', HTMLDivElement)],
    [byId('tab-console', HTMLButtonElement), byId('pane-console', HTMLDivElement)],
  ] as const;
  for (const [tab] of tabs) {
    tab.addEventListener('click', () => {
      for (const [t, pane] of tabs) {
        t.setAttribute('aria-selected', String(t === tab));
        pane.hidden = t !== tab;
      }
    });
  }
  byId('new-sandbox', HTMLButtonElement).addEventListener('click', () => {
    for (const k of Object.values(STORED)) sessionStorage.removeItem(k);
    location.reload();
  });
}

start();
