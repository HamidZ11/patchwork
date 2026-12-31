import { describe, expect, it } from 'vitest';
import { stripeEvidenceSchema } from '../types.js';

/** Written out in full, not built from the current types: this is the shape
 * saved since the first version that stored evidence (7cc6138), and rows like
 * it must keep loading. */
const firstSavedFormat = {
  schemaVersion: 1,
  installedSdks: [
    {
      packageName: 'stripe',
      workspacePath: '.',
      manifestPath: 'package.json',
      dependencyField: 'dependencies',
      declaredRange: '^18.0.0',
      resolvedVersion: null,
      resolutionStatus: 'DECLARED_ONLY',
      evidenceSources: ['package.json'],
    },
  ],
  clientVersions: [
    {
      workspacePath: '.',
      sourceFile: 'src/billing.ts',
      line: 2,
      apiVersion: null,
      valueKind: 'DYNAMIC_UNKNOWN',
    },
  ],
  accountVersion: { status: 'UNKNOWN', reason: 'not visible in source' },
  webhookVersion: { status: 'OUT_OF_SCOPE', reason: 'not analysed' },
  coverage: {
    archiveAcquired: true,
    manifestsDiscovered: 1,
    workspaceConfigDiscovered: 'none',
    lockfilesDiscovered: [],
    lockfilesParsed: [],
    lockfilesUnsupported: [],
    sourceFilesScanned: 1,
    sourceFilesTruncated: false,
    parseFailures: [],
  },
};

describe('stripeEvidenceSchema', () => {
  it('loads the first saved format', () => {
    expect(stripeEvidenceSchema.parse(firstSavedFormat)).toEqual(firstSavedFormat);
  });

  it('ignores fields it does not know', () => {
    const { data } = stripeEvidenceSchema.safeParse({ ...firstSavedFormat, addedLater: true });
    expect(data).toEqual(firstSavedFormat);
  });

  it.each(Object.keys(firstSavedFormat))('refuses evidence without %s', (field) => {
    const evidence: Record<string, unknown> = { ...firstSavedFormat };
    delete evidence[field];
    expect(stripeEvidenceSchema.safeParse(evidence).success).toBe(false);
  });
});
