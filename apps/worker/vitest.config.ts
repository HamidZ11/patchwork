import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { defineConfig } from 'vitest/config';
import { testDatabaseUrl } from '@patchwork/db/testing';

loadDotenv({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env') });

const databaseUrl = process.env.DATABASE_URL;

export default defineConfig({
  test: {
    environment: 'node',
    // Not the shared database: this suite and the other app's run at the same
    // time, and would take each other's jobs. See @patchwork/db/testing.
    env: databaseUrl ? { DATABASE_URL: testDatabaseUrl(databaseUrl, 'worker') } : {},
    globalSetup: './src/__tests__/global-setup.ts',
    testTimeout: 15_000,
  },
});
