import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { loadEnv } from '@patchwork/config';
import { createDbClient, schema, type DbClient } from '../index.js';
import { createEmptyTestDatabase, testDatabaseUrl } from '../testing.js';

// Requires a reachable PostgreSQL instance (see docs/testing.md).
describe('test databases', () => {
  const { DATABASE_URL } = loadEnv();
  const open: DbClient[] = [];

  function connect(url: string): DbClient {
    const client = createDbClient(url);
    open.push(client);
    return client;
  }

  afterEach(async () => {
    await Promise.all(open.splice(0).map((client) => client.close()));
  });

  it('gives each suite a different database and keeps the rest of the URL', () => {
    const url = 'postgresql://me:secret@db.local:5433/patchwork?sslmode=require';

    expect(testDatabaseUrl(url, 'api')).toBe(
      'postgresql://me:secret@db.local:5433/patchwork_test_api?sslmode=require',
    );
    expect(testDatabaseUrl(url, 'worker')).not.toBe(testDatabaseUrl(url, 'api'));
  });

  it('starts migrated and empty, whatever an earlier run left behind', async () => {
    const url = testDatabaseUrl(DATABASE_URL, 'db');
    await createEmptyTestDatabase(url);
    const earlierRun = createDbClient(url);
    await earlierRun.db.insert(schema.users).values({ githubUserId: 1, githubLogin: 'left-over' });
    await earlierRun.close();

    await createEmptyTestDatabase(url);

    expect(await connect(url).db.select().from(schema.users)).toEqual([]);
  });

  it('refuses to empty a database that is not a test database', async () => {
    const before = await connect(DATABASE_URL).db.execute(
      sql`select oid from pg_database where datname = current_database()`,
    );

    await expect(createEmptyTestDatabase(DATABASE_URL)).rejects.toThrow('not a test database');

    const after = await connect(DATABASE_URL).db.execute(
      sql`select oid from pg_database where datname = current_database()`,
    );
    expect(after.rows).toEqual(before.rows);
  });
});
