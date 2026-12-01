/** Encode nested params the Stripe way: `metadata[attempt_id]=…`. */
export type FormValue = string | number | boolean | null | undefined | { readonly [key: string]: FormValue };

export function formEncode(params: Readonly<Record<string, FormValue>>): string {
  const out = new URLSearchParams();
  const walk = (prefix: string, value: FormValue): void => {
    if (value === null || value === undefined) return;
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(`${prefix}[${k}]`, v);
      return;
    }
    out.append(prefix, String(value));
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out.toString();
}
