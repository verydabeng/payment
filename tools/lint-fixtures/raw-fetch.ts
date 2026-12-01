// expect-lint: no-restricted-globals
export const pending: Promise<Response> = fetch('https://api.stripe.com/v1/payment_intents');
