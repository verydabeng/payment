/**
 * A secret that can't leak through string conversion, JSON or logs. Call `reveal()` only at the point
 * of use (e.g. building an Authorization header). See docs/adr/0003.
 */
export class SecretValue {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return '***';
  }

  toJSON(): string {
    return '***';
  }
}
