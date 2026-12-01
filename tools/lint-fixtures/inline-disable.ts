// expect-lint: inline-config-ignored, no-console
// Inline disables are ignored (linterOptions.noInlineConfig): the rule still fires.
// eslint-disable-next-line no-console
console.log('silenced?');
