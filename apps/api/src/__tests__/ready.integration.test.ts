import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { loadEnv } from '@patchwork/config';
import { createDbClient, type DbClient } from '@patchwork/db';
import { buildApp } from '../app.js';
import { captureErrorLogs, testAppDeps } from './fixtures.js';

// Verifies /ready against a real PostgreSQL instance (see docs/testing.md).
describe('GET /ready (real database)', () => {
  const env = loadEnv();
  const db: DbClient = createDbClient(env.DATABASE_URL);

  afterAll(async () => {
    await db.close();
  });

  it('returns 200 when PostgreSQL is actually reachable', async () => {
    const app = buildApp(testAppDeps({ db }));

    const response = await app.inject({ method: 'GET', url: '/ready' });

    expect(response.statusCode).toBe(200);
  });

  // This suite has the database to itself and it is recreated on every run,
  // so its migration history can be shortened for the length of one request.
  it('returns 503 while the newest migration has not been run', async () => {
    const { rows } = await db.db.execute<{ hash: string; created_at: string }>(
      sql`delete from drizzle.__drizzle_migrations
          where created_at = (select max(created_at) from drizzle.__drizzle_migrations)
          returning hash, created_at`,
    );
    const app = buildApp(testAppDeps({ db }));
    const logged = captureErrorLogs(app);
    try {
      const response = await app.inject({ method: 'GET', url: '/ready' });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        status: 'unavailable',
        reason: 'database migrations missing',
      });
      expect(logged).toEqual([expect.stringMatching(/"missing":\["\d{4}_\w+"\]/)]);
    } finally {
      for (const { hash, created_at } of rows) {
        await db.db.execute(
          sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${hash}, ${created_at})`,
        );
      }
    }
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
  });

  it('returns 503 when no migration has ever been run', async () => {
    // Every PostgreSQL server has this database. It is only read here.
    const url = new URL(env.DATABASE_URL);
    url.pathname = '/postgres';
    const unmigrated = createDbClient(url.toString());
    try {
      const app = buildApp(testAppDeps({ db: unmigrated }));

      const response = await app.inject({ method: 'GET', url: '/ready' });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ reason: 'database migrations missing' });
    } finally {
      await unmigrated.close();
    }
  });

  it('stays ready when the database is ahead, as it is just before a deploy', async () => {
    const newer = 9_999_999_999_999;
    await db.db.execute(
      sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('newer', ${newer})`,
    );
    try {
      const app = buildApp(testAppDeps({ db }));

      const response = await app.inject({ method: 'GET', url: '/ready' });

      expect(response.statusCode).toBe(200);
    } finally {
      await db.db.execute(sql`delete from drizzle.__drizzle_migrations where hash = 'newer'`);
    }
  });
});
