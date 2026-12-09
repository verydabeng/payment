import { client, createSession, fetchConfig, type Api, type PaymentView, type TimelineEntry } from './api.ts';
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

// ---------- sandbox session ----------

/** The sandbox lives in sessionStorage, one key per field (no JSON to parse back). */
const STORED = { key: 'demo.api_key', tenant: 'demo.tenant', expires: 'demo.expires_at' } as const;

async function turnstileToken(siteKey: string): Promise<string> {
  const box = byId('turnstile', HTMLDivElement);
  box.hidden = false;
  if (window.turnstile === undefined) {
    await new Promise<void>((resolve, reject) => {
      const s = h('script', {
        attrs: { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js', async: '' },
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
    window.turnstile?.render(box, {
      sitekey: siteKey,
      callback: (t) => {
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
    return client(key);
  }
  const config = await fetchConfig();
  const siteKey = config.ok ? config.value.turnstile_site_key : null;
  const s = await createSession(siteKey === null ? null : await turnstileToken(siteKey));
  if (!s.ok) throw new Error(s.message);
  sessionStorage.setItem(STORED.key, s.value.api_key);
  sessionStorage.setItem(STORED.tenant, s.value.tenant);
  sessionStorage.setItem(STORED.expires, s.value.expires_at);
  showSandbox(s.value.tenant, s.value.expires_at);
  return client(s.value.api_key);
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
  if (p === null) {
    box.replaceChildren(h('p', { class: 'empty', text: 'Run a scenario to see a payment here.' }));
    return;
  }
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
  if (entries.length === 0) list.replaceChildren(h('li', { class: 'empty', text: 'Nothing yet.' }));
}

function logStep(s: Step): void {
  byId('steps', HTMLOListElement).append(h('li', { class: s.ok ? 'step' : 'step step-bad', text: s.text }));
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
    if (btn instanceof HTMLButtonElement) btn.disabled = b;
  }
}

async function run(apiP: Promise<Api>, s: Scenario): Promise<void> {
  if (busy) return;
  setBusy(true);
  byId('steps', HTMLOListElement).replaceChildren();
  byId('scenario-title', HTMLElement).textContent = s.title;
  setVerdict('Running…', 'muted');
  renderPayment(null);
  renderTimeline([]);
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
        h('span', { class: 'scenario-expect', text: s.expect }),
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
    byId('scenario-title', HTMLElement).textContent = 'Your payment';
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
      byId('steps', HTMLOListElement).replaceChildren();
      setVerdict('', 'muted');
      const r = await api.create({
        amount: amount('amount') ?? '10.00',
        capture_method:
          byId('capture-method', HTMLSelectElement).value === 'automatic' ? 'automatic' : 'manual',
        payment_tokens: tokens(chosen()),
      });
      logStep(r.ok ? { ok: true, text: `authorize → ${r.value.status}` } : { ok: false, text: r.message });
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
  renderPayment(null);
  renderTimeline([]);
  byId('new-sandbox', HTMLButtonElement).addEventListener('click', () => {
    for (const k of Object.values(STORED)) sessionStorage.removeItem(k);
    location.reload();
  });
}

start();
