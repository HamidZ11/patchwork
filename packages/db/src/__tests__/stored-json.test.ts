import { describe, expect, it } from 'vitest';
import {
  postconditionChecksSchema,
  readStoredJson,
  verificationManifestSchema,
} from '../stored-json.js';

/** Written out in full, not built from the current types: these are the shapes
 * saved since the first versions that stored them (bab4d59 and 3f5a225), and
 * rows like them must keep loading. */
const manifest = {
  version: 1,
  workingDirectory: '/home/user/repo',
  runtime: {
    node: { version: '22', source: 'patchwork_default' },
    packageManager: { name: 'npm', version: null },
  },
  patch: { patchAttemptId: 'attempt', diffSha256: 'hash' },
  installCommand: { executable: 'npm', args: ['ci'] },
  commands: [{ kind: 'test', executable: 'npm', args: ['run', 'test'], timeoutMs: 1000 }],
  timeoutPolicy: { perCommandMs: 1000, totalMs: 2000 },
  networkPolicy: {
    install: { mode: 'allowlist', allowedHosts: ['registry.npmjs.org'] },
    verify: { mode: 'deny-all' },
  },
};
const checks = [{ name: 'rewritten source parses', passed: true, detail: 'src/billing.ts' }];

function without(value: object, field: string): object {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));
}

describe('verificationManifestSchema', () => {
  it('loads the first saved format', () => {
    expect(verificationManifestSchema.parse(manifest)).toEqual(manifest);
  });

  it('ignores fields it does not know', () => {
    expect(verificationManifestSchema.parse({ ...manifest, addedLater: true })).toEqual(manifest);
  });

  it.each(Object.keys(manifest))('refuses a manifest without %s', (field) => {
    expect(verificationManifestSchema.safeParse(without(manifest, field)).success).toBe(false);
  });

  it('refuses a newer version', () => {
    expect(verificationManifestSchema.safeParse({ ...manifest, version: 2 }).success).toBe(false);
  });
});

describe('postconditionChecksSchema', () => {
  it('loads the first saved format', () => {
    expect(postconditionChecksSchema.parse(checks)).toEqual(checks);
  });

  it('ignores fields it does not know', () => {
    expect(postconditionChecksSchema.parse([{ ...checks[0], addedLater: true }])).toEqual(checks);
  });

  it.each(['name', 'passed', 'detail'])('refuses a check without %s', (field) => {
    expect(postconditionChecksSchema.safeParse([without(checks[0]!, field)]).success).toBe(false);
  });

  it.each([[null], [[]], ['text'], [[null]], [[{ ...checks[0], passed: 'false' }]]])(
    'refuses %j',
    (stored) => {
      expect(postconditionChecksSchema.safeParse(stored).success).toBe(false);
    },
  );
});

describe('readStoredJson', () => {
  it('returns a value it can read', () => {
    expect(readStoredJson(postconditionChecksSchema, checks)).toEqual({
      readable: true,
      value: checks,
    });
  });

  it('names the wrong fields without quoting what was stored', () => {
    const stored = { ...manifest, runtime: 'customer-secret', version: 'customer-secret' };
    const result = readStoredJson(verificationManifestSchema, stored);
    expect(result).toEqual({
      readable: false,
      unreadableFields: ['version: invalid_literal', 'runtime: invalid_type'],
    });
  });

  it('says so when the whole value is wrong', () => {
    expect(readStoredJson(postconditionChecksSchema, 'customer-secret')).toEqual({
      readable: false,
      unreadableFields: ['(whole value): invalid_type'],
    });
  });
});
