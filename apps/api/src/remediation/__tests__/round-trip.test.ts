import { applyPatch, parsePatch } from 'diff';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { fakeGitHubAppAuth, fakeGitHubClientWithArchive } from '../../__tests__/fixtures.js';
import { buildStripeEvidenceFromFiles } from '../../analysis/evidence.js';
import { assessAllRulesImpact } from '../../analysis/impact.js';
import {
  STRIPE_IMPORT,
  packageJsonWithStripe,
  packageLockWithStripe,
} from '../../benchmark/cases/fixture-helpers.js';
import { generatePatchAttempt } from '../generate.js';

const REPOSITORY = {
  owner: 'octocat',
  name: 'hello-world',
  commitSha: 'a'.repeat(40),
  githubInstallationId: 1,
};
const PREDICATE_KIND = 'stripe_invoice_subscription_property';

type Files = Record<string, string>;

/** The real analysis, archive download and extraction included. */
async function analyse(files: Files) {
  const evidence = buildStripeEvidenceFromFiles(
    Object.entries(files).map(([path, content]) => ({ path, content })),
    false,
  );
  const assessments = await assessAllRulesImpact(REPOSITORY, evidence, {
    client: fakeGitHubClientWithArchive(files),
    appAuth: fakeGitHubAppAuth(),
  });
  return assessments.find(({ rule }) => rule.providerChange.predicateKind === PREDICATE_KIND)!
    .result;
}

function applyDiff(files: Files, diff: string): Files {
  const patched = { ...files };
  for (const filePatch of parsePatch(diff)) {
    const path = filePatch.newFileName!;
    const content = applyPatch(files[path]!, filePatch);
    if (content === false) throw new Error(`the patch does not apply to ${path}`);
    patched[path] = content;
  }
  return patched;
}

function syntaxErrors(fileName: string, content: string): string[] {
  const { diagnostics } = ts.transpileModule(content, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { jsx: ts.JsxEmit.Preserve },
  });
  return (diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
}

function repositoryWith(source: Files): Files {
  return {
    'package.json': packageJsonWithStripe('^18.0.0'),
    'package-lock.json': packageLockWithStripe('18.2.0'),
    ...source,
  };
}

function billing(...body: string[]): string {
  return [
    STRIPE_IMPORT,
    "const stripe = new Stripe('sk_test');",
    'export async function run(id: string) {',
    '  const invoice = await stripe.invoices.retrieve(id);',
    ...body.map((line) => `  ${line}`),
    '}',
    '',
  ].join('\n');
}

describe('analyse, patch, apply, analyse again', () => {
  it.each<[string, Files]>([
    ['one plain read', { 'src/billing.ts': billing('return invoice.subscription;') }],
    [
      'a line that already falls back from the new field to the old one',
      {
        'src/billing.ts': billing(
          'const sub = invoice.parent?.subscription_details?.subscription ?? invoice.subscription;',
          'return sub;',
        ),
      },
    ],
    [
      'several files, one of them a React component',
      {
        'src/billing.ts': billing(
          'const first = invoice.subscription;',
          'return first === null ? null : { subscription: invoice.subscription };',
        ),
        'src/Invoice.tsx': billing(
          'const sub = invoice.subscription;',
          'return <p className="sub">{sub}</p>;',
        ),
      },
    ],
  ])('leaves nothing affected and nothing broken: %s', async (_label, source) => {
    const files = repositoryWith(source);
    const before = await analyse(files);
    expect(before.status).toBe('AFFECTED');

    const patch = await generatePatchAttempt(
      {
        status: before.status,
        predicateKind: PREDICATE_KIND,
        repositoryOwner: REPOSITORY.owner,
        repositoryName: REPOSITORY.name,
        githubInstallationId: REPOSITORY.githubInstallationId,
        commitSha: REPOSITORY.commitSha,
        findings: before.findings,
      },
      { client: fakeGitHubClientWithArchive(files), appAuth: fakeGitHubAppAuth() },
    );
    expect(patch).toMatchObject({ status: 'GENERATED' });
    expect([...patch.changedFiles].sort()).toEqual(Object.keys(source).sort());

    const patched = applyDiff(files, patch.diff!);
    for (const path of patch.changedFiles) {
      expect(patched[path]).not.toBe(files[path]);
      expect(syntaxErrors(path, patched[path]!)).toEqual([]);
    }

    const after = await analyse(patched);
    expect(after.findings).toEqual([]);
    expect(after.status).toBe('NOT_AFFECTED');
  });
});
