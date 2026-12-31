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

  it('refuses to empty the database it was given, and leaves it alone', async () => {
    const before = await connect(DATABASE_URL).db.execute(
      sql`select oid from pg_database where datname = current_database()`,
    );

    await expect(createEmptyTestDatabase(DATABASE_URL)).rejects.toThrow('refusing to empty');

    const after = await connect(DATABASE_URL).db.execute(
      sql`select oid from pg_database where datname = current_database()`,
    );
    expect(after.rows).toEqual(before.rows);
  });

  it.each([
    ['a remote host with "test" in its name', 'db.test.example', 'patchwork_test_api'],
    ['a host that only starts with localhost', 'localhost.test.example', 'patchwork_test_api'],
    ['a remote host given as a parameter', 'localhost', 'patchwork_test_api?host=db.test.example'],
    ['a name that only looks like one of ours', 'localhost', 'customers_test_api'],
    ['a longer version of one of our names', 'localhost', 'patchwork_test_api_old'],
  ])('refuses %s', async (_label, host, database) => {
    const refusal = createEmptyTestDatabase(`postgresql://me:secret@${host}:1/${database}`);

    await expect(refusal).rejects.toThrow('refusing to empty');
    await expect(refusal).rejects.not.toThrow('secret');
  });
});
