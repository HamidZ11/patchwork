import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '@patchwork/db';
import type { GitHubAppAuth, GitHubClient } from '@patchwork/github';
import { createFakeSandboxRunner } from '../verification/__tests__/fake-sandbox-runner.js';
import { createWorker, type WorkerDeps } from '../worker.js';

function fakeDbClient(): DbClient {
  return {
    db: {} as DbClient['db'],
    ping: vi.fn(async () => {}),
    missingMigrations: vi.fn(async () => []),
    close: vi.fn(async () => {}),
  };
}

function baseDeps(overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    db: fakeDbClient(),
    logger: pino({ level: 'silent' }),
    githubClient: {} as GitHubClient,
    githubAppAuth: {} as GitHubAppAuth,
    githubAppSlug: 'test-app',
    sandboxRunner: createFakeSandboxRunner(),
    ...overrides,
  };
}

describe('createWorker', () => {
  it('pings the database on start', async () => {
    const deps = baseDeps();
    const worker = createWorker(deps);

    await worker.start();
    await worker.stop();

    expect(deps.db.ping).toHaveBeenCalledOnce();
  });

  it('closes the database on stop', async () => {
    const deps = baseDeps();
    const worker = createWorker(deps);

    await worker.stop();

    expect(deps.db.close).toHaveBeenCalledOnce();
  });
});

describe('a database that is missing migrations', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A worker whose database records whether any queue was reached. */
  function workerWith(missingMigrations: () => Promise<string[]>) {
    vi.useFakeTimers();
    const queues = vi.fn(() => {
      throw new Error('no real queue in this test');
    });
    const logged: { level: number; msg: string; missing?: string[] }[] = [];
    const db = {
      ...fakeDbClient(),
      db: new Proxy({}, { get: queues }) as DbClient['db'],
      missingMigrations: vi.fn(missingMigrations),
    };
    const logger = pino({ level: 'info' }, { write: (line) => logged.push(JSON.parse(line)) });
    return { worker: createWorker(baseDeps({ db, logger })), db, queues, logged };
  }
  const oneMinute = 60_000;

  it('takes no jobs, and logs what is missing once rather than on every poll', async () => {
    const { worker, db, queues, logged } = workerWith(async () => ['0009_a', '0010_b']);

    await worker.start();
    await vi.advanceTimersByTimeAsync(oneMinute);
    await worker.stop();

    expect(queues).not.toHaveBeenCalled();
    expect(db.missingMigrations.mock.calls.length).toBeGreaterThan(5);
    const errors = logged.filter((line) => line.level >= 50);
    expect(errors).toEqual([expect.objectContaining({ missing: ['0009_a', '0010_b'] })]);
    expect(errors[0]!.msg).toMatch(/waiting.*pnpm db:migrate/);
  });

  it('logs again when what is missing changes', async () => {
    let missing = ['0009_a', '0010_b'];
    const { worker, logged } = workerWith(async () => missing);

    await worker.start();
    await vi.advanceTimersByTimeAsync(oneMinute);
    missing = ['0010_b'];
    await vi.advanceTimersByTimeAsync(oneMinute);
    await worker.stop();

    expect(logged.filter((line) => line.missing).map((line) => line.missing)).toEqual([
      ['0009_a', '0010_b'],
      ['0010_b'],
    ]);
  });

  it('starts taking jobs by itself once they have run, and then stops checking', async () => {
    let missing = ['0010_b'];
    const { worker, db, queues, logged } = workerWith(async () => missing);

    await worker.start();
    await vi.advanceTimersByTimeAsync(oneMinute);
    expect(queues).not.toHaveBeenCalled();
    missing = [];
    await vi.advanceTimersByTimeAsync(oneMinute);
    const checks = db.missingMigrations.mock.calls.length;
    await vi.advanceTimersByTimeAsync(oneMinute);
    await worker.stop();

    expect(queues).toHaveBeenCalled();
    expect(db.missingMigrations).toHaveBeenCalledTimes(checks);
    expect(logged.some((line) => /migrations have run/.test(line.msg))).toBe(true);
  });

  it('takes no jobs while the check itself fails, and tries it again', async () => {
    let fail = true;
    const { worker, queues } = workerWith(async () => {
      if (fail) throw new Error('connection lost');
      return [];
    });

    await worker.start();
    await vi.advanceTimersByTimeAsync(oneMinute);
    expect(queues).not.toHaveBeenCalled();
    fail = false;
    await vi.advanceTimersByTimeAsync(oneMinute);
    await worker.stop();

    expect(queues).toHaveBeenCalled();
  });
});
