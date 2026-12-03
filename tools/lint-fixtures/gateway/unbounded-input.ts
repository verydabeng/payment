// expect-lint: payment/bounded-input
// A stand-in for zod's `z`: the rule reads the call chain, not zod's types.
interface Schema {
  min(n: number): Schema;
  max(n: number): Schema;
  refine(check: (v: object) => boolean): Schema;
}
const z = {
  string: (): Schema => schema,
  record: (...parts: readonly Schema[]): Schema => parts[0] ?? schema,
};
const schema: Schema = { min: () => schema, max: () => schema, refine: () => schema };
const maxEntries = (n: number) => (r: object) => Object.keys(r).length <= n;

export const name = z.string().min(1); // no upper bound: megabytes accepted
export const tokens = z.record(z.string().max(32), z.string().max(255)); // any number of entries
// Allowed:
export const reference = z.string().min(1).max(128);
export const bounded = z.record(z.string().max(32), z.string().max(255)).refine(maxEntries(8));
