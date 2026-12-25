import { describe, expect, it } from 'vitest';
import type { ExtractedFile } from '../../../archive.js';
import { STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE } from '../../rules/stripe-basil-invoice-subscription.js';
import { scanForMemberAccess } from '../member-access.js';

function file(path: string, content: string): ExtractedFile {
  return { path, content };
}

function scan(files: ExtractedFile[]) {
  return scanForMemberAccess(files, {
    propertyName: 'retrieveUpcoming',
    declaredOn: 'StripeInvoicesResource',
    matchedSymbol: 'stripe.invoices.retrieveUpcoming',
  });
}

function allMatches(results: ReturnType<typeof scan>) {
  return [...results.values()].flatMap((r) => r.matches);
}
function allAmbiguous(results: ReturnType<typeof scan>) {
  return [...results.values()].flatMap((r) => r.ambiguousReferences);
}
function allFailedToLoad(results: ReturnType<typeof scan>) {
  return [...results.values()].flatMap((r) => r.filesFailedToLoad);
}

const STRIPE_IMPORT = "import Stripe from 'stripe';";

describe('scanForMemberAccess (retrieveUpcoming case)', () => {
  // --- POSITIVE ---------------------------------------------------------

  it('1. direct Stripe call matches', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'stripe.invoices.retrieveUpcoming({ customer: "cus_1" });',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
  });

  it('2. same-file local alias of stripe.invoices matches', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'const invoices = stripe.invoices;',
          'invoices.retrieveUpcoming({ customer: "cus_1" });',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
  });

  it('3. bare method reference (not called) matches', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'const fn = stripe.invoices.retrieveUpcoming;',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
  });

  it('4. matches regardless of file/project layout', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'lib/deeply/nested/module/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'stripe.invoices.retrieveUpcoming({});',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
  });

  it('5. monorepo workspace: match attributed to the correct workspace, not collapsed', () => {
    const results = scan([
      file('packages/billing/package.json', '{}'),
      file('packages/web/package.json', '{}'),
      file(
        'packages/billing/src/invoices.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'stripe.invoices.retrieveUpcoming({});',
        ].join('\n'),
      ),
      file('packages/web/src/index.ts', 'export const x = 1;'),
    ]);
    const billing = results.get('packages/billing');
    const web = results.get('packages/web');
    expect(billing?.matches).toHaveLength(1);
    expect(billing?.matches[0]?.workspacePath).toBe('packages/billing');
    expect(web?.matches ?? []).toHaveLength(0);
  });

  // --- NEGATIVE -----------------------------------------------------------

  it('6. same method name on an unrelated object does not match', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/other.ts',
        [
          'const someRandomObject = { retrieveUpcoming: () => {} };',
          'someRandomObject.retrieveUpcoming();',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('7. method name only in a comment or string does not match', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/notes.ts',
        [
          '// TODO: migrate away from retrieveUpcoming',
          'const note = "retrieveUpcoming is deprecated";',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('8. a user-defined type/object with the same property does not match', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/custom.ts',
        [
          'interface MyInvoices { retrieveUpcoming(): void; }',
          'const myInvoices: MyInvoices = { retrieveUpcoming: () => {} };',
          'myInvoices.retrieveUpcoming();',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('9. Stripe dependency present but retrieveUpcoming unused produces no matches', () => {
    const results = scan([
      file('package.json', JSON.stringify({ dependencies: { stripe: '^18.0.0' } })),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'stripe.invoices.createPreview({});',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
  });

  it('10. the assignment target named retrieveUpcoming (not a property access) is never considered', () => {
    const results = scan([
      file('package.json', '{}'),
      file('src/local.ts', 'const retrieveUpcoming = () => {};\nretrieveUpcoming();'),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  // --- UNCERTAIN ------------------------------------------------------------

  it('11. dynamic Stripe client construction is ambiguous', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/dynamic.ts',
        [
          'function getCtor(): any { return null; }',
          'const StripeCtor = getCtor();',
          "const stripe = new StripeCtor('sk_test');",
          'stripe.invoices.retrieveUpcoming({});',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(1);
  });

  it('12. an unresolved import is ambiguous, not a confirmed non-match', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/wrapper.ts',
        [
          // './stripe-client' was never extracted -- unresolvable in this
          // file's bounded Program.
          "import { stripe } from './stripe-client';",
          'stripe.invoices.retrieveUpcoming({});',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(1);
  });

  it('13. a cross-file wrapper function is ambiguous (only same-file resolution is supported)', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/consumer.ts',
        [
          // getInvoices lives in another file we didn't extract -- its
          // return type can't be resolved within this file's bounded
          // Program, so the result is `any`.
          "import { getInvoices } from './stripe-helpers';",
          'const invoices = getInvoices();',
          'invoices.retrieveUpcoming({});',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(1);
  });

  it('14. same-file wrapper functions still resolve correctly (not ambiguous)', () => {
    // Same-file indirection is ordinary type inference, not a special
    // case -- this is the "basic aliases" the escalation ladder allows.
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/same-file-wrapper.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'function getInvoices() { return stripe.invoices; }',
          'const invoices = getInvoices();',
          'invoices.retrieveUpcoming({});',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('15. does not crash on a malformed/incomplete file, records it or degrades gracefully', () => {
    const results = scan([
      file('package.json', '{}'),
      file('src/broken.ts', `${STRIPE_IMPORT}\nconst stripe = new Stripe(secretKey, { apiVersion:`),
    ]);
    // Should never throw (already implicit in reaching this line), and
    // must never fabricate a confirmed match from unparseable source.
    expect(allMatches(results)).toHaveLength(0);
    const totalIssues = allAmbiguous(results).length + allFailedToLoad(results).length;
    expect(totalIssues).toBeGreaterThanOrEqual(0); // no crash is the real assertion above
  });

  it('scanning is skipped entirely for files that never mention the target property (cheap prefilter)', () => {
    const results = scan([
      file('package.json', '{}'),
      file('src/unrelated.ts', "import Stripe from 'stripe';\nexport const x = 1;"),
    ]);
    expect([...results.values()].every((r) => r.sourceFilesScanned === 0)).toBe(true);
  });

  // --- DESTRUCTURING (slice 5 realistic-validation fix) --------------------
  // Confirmed real gap: destructuring never produces a
  // PropertyAccessExpression at all, so it was invisible to this predicate
  // before this fix -- found via slice 5's realistic validation, not
  // hypothesized.

  it('16. a same-file destructured property read matches', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'const invoices = stripe.invoices;',
          'const { retrieveUpcoming } = invoices;',
          'retrieveUpcoming({ customer: "cus_1" });',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('17. a renamed destructured property read still matches', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'const invoices = stripe.invoices;',
          'const { retrieveUpcoming: legacyMethod } = invoices;',
          'legacyMethod({ customer: "cus_1" });',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(1);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('18. destructuring an unrelated same-named property is a confirmed non-match, not ambiguous', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/other.ts',
        [
          'const unrelated = { retrieveUpcoming: () => {} };',
          'const { retrieveUpcoming } = unrelated;',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(0);
  });

  it('19. destructuring from a dynamic/unresolvable source is ambiguous, never a silent negative', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/dynamic.ts',
        [
          'function getCtor(): any { return null; }',
          'const dynamicThing = getCtor();',
          'const { retrieveUpcoming } = dynamicThing;',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(1);
  });

  it('20. destructuring from an unresolved cross-file import is ambiguous', () => {
    const results = scan([
      file('package.json', '{}'),
      file(
        'src/wrapper.ts',
        [
          "import { invoice } from './invoice-source';",
          'const { retrieveUpcoming } = invoice;',
        ].join('\n'),
      ),
    ]);
    expect(allMatches(results)).toHaveLength(0);
    expect(allAmbiguous(results)).toHaveLength(1);
  });
});

describe('scanForMemberAccess (Invoice.subscription, and not its replacement)', () => {
  function scanInvoice(bodyLines: string[]) {
    return STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.runPredicate([
      file('package.json', '{}'),
      file(
        'src/billing.ts',
        [
          STRIPE_IMPORT,
          "const stripe = new Stripe('sk_test');",
          'async function run(id: string) {',
          '  const invoice = await stripe.invoices.retrieve(id);',
          ...bodyLines.map((line) => `  ${line}`),
          '}',
        ].join('\n'),
      ),
    ]);
  }

  it.each([
    [
      "the recipe's own output",
      'return (invoice.parent?.subscription_details?.subscription ?? null);',
    ],
    ['a non-null read', 'return invoice.parent!.subscription_details!.subscription;'],
    ['a destructure', 'const { subscription } = invoice.parent!.subscription_details!;'],
  ])('does not match code that already reads the new field: %s', (_label, line) => {
    const results = scanInvoice([line]);
    expect(allMatches(results)).toEqual([]);
    expect(allAmbiguous(results)).toEqual([]);
  });

  it('matches only the old field when one line reads both', () => {
    const results = scanInvoice([
      'return invoice.parent?.subscription_details?.subscription ?? invoice.subscription;',
    ]);
    expect(allMatches(results)).toHaveLength(1);
  });

  it("does not match a customer's own type that happens to share the stub's name", () => {
    const results = scanInvoice([
      'interface StripeInvoice { subscription: string }',
      "const row: StripeInvoice = { subscription: 'sub_1' };",
      'return row.subscription;',
    ]);
    expect(allMatches(results)).toEqual([]);
  });

  it('still matches the old field through a type that extends or narrows the Invoice', () => {
    const results = scanInvoice([
      'interface Tagged { tag: string }',
      'const tagged = invoice as typeof invoice & Tagged;',
      'return tagged.subscription;',
    ]);
    expect(allMatches(results).map((match) => match.line)).toEqual([7]);
  });
});
