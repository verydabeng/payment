declare const brand: unique symbol;

/** Nominal type: a `T` that has been validated as a `B`. Create only through a parser or type guard. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };
