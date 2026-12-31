import { readFile } from 'node:fs/promises';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DbClient {
  db: Database;
  ping: () => Promise<void>;
  /** Migrations this code ships with that the database has not run, by name. */
  missingMigrations: () => Promise<string[]>;
  close: () => Promise<void>;
}

// The same place from src/ and from dist/.
const migrationJournal = new URL('../migrations/meta/_journal.json', import.meta.url);

/**
 * Compares the journal with the table `migrate` records its work in. Only
 * reads, so a database that has never been migrated is left as it is. A
 * database that is ahead of this code is not missing anything.
 */
async function findMissingMigrations(db: Database): Promise<string[]> {
  const { entries } = JSON.parse(await readFile(migrationJournal, 'utf-8')) as {
    entries: { tag: string; when: number }[];
  };
  const { rows: history } = await db.execute<{ exists: boolean }>(
    sql`select to_regclass('drizzle.__drizzle_migrations') is not null as "exists"`,
  );
  if (!history[0]?.exists) return entries.map((entry) => entry.tag);

  const { rows } = await db.execute<{ created_at: string }>(
    sql`select created_at from drizzle.__drizzle_migrations`,
  );
  const run = new Set(rows.map((row) => Number(row.created_at)));
  return entries.filter((entry) => !run.has(entry.when)).map((entry) => entry.tag);
}

export function createDbClient(connectionString: string): DbClient {
  const pool = new Pool({ connectionString });
  const db = drizzle(pool, { schema });

  return {
    db,
    ping: async () => {
      await db.execute(sql`select 1`);
    },
    missingMigrations: () => findMissingMigrations(db),
    close: async () => {
      await pool.end();
    },
  };
}
