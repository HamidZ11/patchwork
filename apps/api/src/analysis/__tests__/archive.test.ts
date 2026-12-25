import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFixtureArchive, buildMaliciousTarGz } from '../../__tests__/build-fixture-archive.js';
import { withExtractedArchive } from '../archive.js';

async function withArchivePath<T>(
  archive: Buffer,
  run: (archivePath: string) => Promise<T>,
): Promise<T> {
  const archivePath = join(
    tmpdir(),
    `test-archive-${Date.now()}-${Math.random().toString(36).slice(2)}.tar.gz`,
  );
  await writeFile(archivePath, archive);
  try {
    return await run(archivePath);
  } finally {
    await rm(archivePath, { force: true });
  }
}

describe('withExtractedArchive', () => {
  it('extracts only relevant files, stripping the GitHub-style root directory', async () => {
    const archive = await buildFixtureArchive({
      'package.json': '{"name":"demo"}',
      'src/index.ts': 'export const x = 1;',
      'node_modules/some-dep/index.js': 'module.exports = {};',
      'README.md': '# demo',
    });

    const result = await withArchivePath(archive, (archivePath) =>
      withExtractedArchive(archivePath, (r) => r),
    );

    expect(result.files.map((f) => f.path).sort()).toEqual(['package.json', 'src/index.ts']);
    expect(result.truncated).toBe(false);
  });

  describe('temp directory cleanup', () => {
    // Its own TMPDIR, so nothing another test file does at the same time is
    // visible here, and anything left behind can only be this call's.
    let ownTmp: string;
    beforeEach(async () => {
      ownTmp = await mkdtemp(join(tmpdir(), 'test-own-tmp-'));
      vi.stubEnv('TMPDIR', ownTmp);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(ownTmp, { recursive: true, force: true });
    });

    const extractionDirs = async () =>
      (await readdir(ownTmp)).filter((name) => name.startsWith('patchwork-archive-'));

    it.each([
      ['on success', () => {}, undefined],
      [
        'when the handler throws',
        () => {
          throw new Error('handler failed');
        },
        'handler failed',
      ],
    ])('removes it %s', async (_label, finish, expectedError) => {
      const archive = await buildFixtureArchive({ 'package.json': '{}' });
      let during: string[] = [];

      const extraction = withArchivePath(archive, (archivePath) =>
        withExtractedArchive(archivePath, async () => {
          during = await extractionDirs();
          finish();
        }),
      );
      if (expectedError) await expect(extraction).rejects.toThrow(expectedError);
      else await extraction;

      // Seen while in use, so an empty result afterwards means removed, not
      // "looked in the wrong place".
      expect(during).toHaveLength(1);
      expect(await extractionDirs()).toEqual([]);
    });
  });

  it('does not extract a maliciously crafted path-traversal entry outside the temp directory', async () => {
    const escapedPath = '/tmp/patchwork-escaped-file.txt';
    const malicious = buildMaliciousTarGz(
      '../../../../../../tmp/patchwork-escaped-file.txt',
      'pwned',
    );

    try {
      const result = await withArchivePath(malicious, (archivePath) =>
        withExtractedArchive(archivePath, (r) => r),
      );
      // tar.x either rejects/strips the traversal or the filter excludes
      // the resulting basename (not a manifest/source file) -- either way
      // nothing should have been extracted, and critically, the escaped
      // path must not exist anywhere on disk.
      expect(result.files).toHaveLength(0);
      await expect(access(escapedPath)).rejects.toThrow();
    } finally {
      await rm(escapedPath, { force: true });
    }
  });

  it('does not extract a maliciously crafted absolute-path entry', async () => {
    const escapedPath = '/tmp/patchwork-absolute-escape.txt';
    const malicious = buildMaliciousTarGz(escapedPath, 'pwned');

    try {
      const result = await withArchivePath(malicious, (archivePath) =>
        withExtractedArchive(archivePath, (r) => r),
      );
      expect(result.files).toHaveLength(0);
      await expect(access(escapedPath)).rejects.toThrow();
    } finally {
      await rm(escapedPath, { force: true });
    }
  });

  it('skips an oversized entry and reports it', async () => {
    const archive = await buildFixtureArchive({
      'package.json': '{}',
      'src/huge.js': 'x'.repeat(2 * 1024 * 1024), // exceeds the 1 MB source cap
    });

    const result = await withArchivePath(archive, (archivePath) =>
      withExtractedArchive(archivePath, (r) => r),
    );

    expect(result.files.map((f) => f.path)).toEqual(['package.json']);
    expect(result.skippedLarge).toContain('src/huge.js');
  });
});
