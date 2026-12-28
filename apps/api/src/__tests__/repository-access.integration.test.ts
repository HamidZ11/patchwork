import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '@patchwork/config';
import { createDbClient, schema, type DbClient } from '@patchwork/db';
import {
  GitHubApiError,
  type GitHubClient,
  type GitHubRepository,
  type GitHubUserProfile,
  type UserAccessToken,
} from '@patchwork/github';
import { buildApp } from '../app.js';
import { ACCESS_CACHE_MS, checkRepositoryAccess } from '../github/repository-access.js';
import { fakeGitHubAppAuth, fakeGitHubClient, testAppDeps, uniqueGithubId } from './fixtures.js';

type Permission = 'admin' | 'write' | 'read';

/**
 * One organization, as GitHub sees it: an installation covering two
 * repositories, and who can access which. Tests change `access` the way an
 * organization admin would, and the fake client answers from it for both a
 * user's own token and the App's installation token.
 */
function createOrganization() {
  const installationId = uniqueGithubId();
  const repository = (name: string): GitHubRepository => ({
    id: uniqueGithubId(),
    owner: 'acme',
    name,
    fullName: `acme/${name}`,
    isPrivate: true,
    defaultBranch: 'main',
    userCanWrite: false,
  });
  const repositories = { widgets: repository('widgets'), payments: repository('payments') };
  const person = (login: string): GitHubUserProfile => ({
    id: uniqueGithubId(),
    login: `${login}-${uniqueGithubId()}`,
    avatarUrl: null,
  });
  const member = person('member');
  const admin = person('admin');
  const people = [member, admin];

  const access = new Map<string, Record<string, Permission>>([
    [member.login, { widgets: 'read' }],
    [admin.login, { widgets: 'admin', payments: 'admin' }],
  ]);
  const outage: { error: Error | null } = { error: null };
  let permissionChecks = 0;

  // The OAuth code and the user token are both just the person's login.
  const listedFor = (login: string) =>
    Object.values(repositories)
      .filter((repo) => access.get(login)?.[repo.name])
      .map((repo) => ({ ...repo, userCanWrite: access.get(login)?.[repo.name] !== 'read' }));
  const client: GitHubClient = fakeGitHubClient({
    exchangeOAuthCode: async ({ code }) => code as UserAccessToken,
    getAuthenticatedUser: async (token) => people.find((p) => p.login === token)!,
    listUserInstallationIds: async (token) => (listedFor(token).length > 0 ? [installationId] : []),
    listUserInstallationRepositories: async (_id, token) => listedFor(token),
    getInstallation: async () => ({
      id: installationId,
      accountType: 'Organization',
      accountId: 1,
      accountLogin: 'acme',
    }),
    getUserRepositoryPermission: async (_owner, name, login) => {
      permissionChecks += 1;
      if (outage.error) throw outage.error;
      return {
        permission: access.get(login)?.[name] ?? 'none',
        userId: people.find((p) => p.login === login)?.id ?? null,
      };
    },
  });

  return {
    installationId,
    member,
    admin,
    people,
    access,
    outage,
    client,
    permissionChecks: () => permissionChecks,
  };
}

function cookiesFrom(setCookie: string | string[] | undefined): string {
  return [setCookie ?? []]
    .flat()
    .map((header) => header.split(';')[0])
    .join('; ');
}

// Requires a reachable, migrated PostgreSQL instance (see docs/testing.md).
describe('repository access follows GitHub (real database)', () => {
  const env = loadEnv();
  const db: DbClient = createDbClient(env.DATABASE_URL);
  let org: ReturnType<typeof createOrganization>;
  let app: FastifyInstance;

  beforeEach(() => {
    org = createOrganization();
    app = buildApp(testAppDeps({ db, githubClient: org.client }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    const repositories = await db.db
      .select({ id: schema.repositories.id })
      .from(schema.repositories)
      .innerJoin(
        schema.githubInstallations,
        eq(schema.repositories.installationId, schema.githubInstallations.id),
      )
      .where(eq(schema.githubInstallations.githubInstallationId, org.installationId));
    for (const { id } of repositories) {
      const snapshots = await db.db
        .select({ id: schema.repositorySnapshots.id })
        .from(schema.repositorySnapshots)
        .where(eq(schema.repositorySnapshots.repositoryId, id));
      for (const snapshot of snapshots) {
        const runs = await db.db
          .select({ id: schema.analysisRuns.id })
          .from(schema.analysisRuns)
          .where(eq(schema.analysisRuns.repositorySnapshotId, snapshot.id));
        for (const run of runs) {
          await db.db
            .delete(schema.impactAssessments)
            .where(eq(schema.impactAssessments.analysisRunId, run.id));
          await db.db.delete(schema.analysisRuns).where(eq(schema.analysisRuns.id, run.id));
        }
      }
    }
    await db.db
      .delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.githubInstallationId, org.installationId));
    for (const person of org.people) {
      await db.db.delete(schema.users).where(eq(schema.users.githubUserId, person.id));
    }
  });

  afterAll(async () => {
    await db.close();
  });

  /** A real sign-in through both OAuth endpoints; returns the session cookie. */
  async function signIn(person: GitHubUserProfile): Promise<string> {
    const login = await app.inject({ method: 'GET', url: '/auth/github/login' });
    const state = new URL(login.headers.location as string).searchParams.get('state');
    const callback = await app.inject({
      method: 'GET',
      url: `/auth/github/callback?code=${person.login}&state=${state}`,
      headers: { cookie: cookiesFrom(login.headers['set-cookie']) },
    });
    expect(callback.headers.location).toBe('http://localhost:3000/repositories');
    return cookiesFrom(callback.headers['set-cookie']).match(/patchwork_session=[^;]+/)![0];
  }

  async function listNames(cookie: string): Promise<string[]> {
    const response = await app.inject({ method: 'GET', url: '/repositories', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const { repositories } = response.json() as { repositories: { name: string }[] };
    return repositories.map((repo) => repo.name).sort();
  }

  async function repositoryId(name: string): Promise<string> {
    const [row] = await db.db
      .select({ id: schema.repositories.id })
      .from(schema.repositories)
      .innerJoin(
        schema.githubInstallations,
        eq(schema.repositories.installationId, schema.githubInstallations.id),
      )
      .where(
        and(
          eq(schema.githubInstallations.githubInstallationId, org.installationId),
          eq(schema.repositories.name, name),
        ),
      );
    return row!.id;
  }

  async function userId(person: GitHubUserProfile): Promise<string> {
    const [row] = await db.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.githubUserId, person.id));
    return row!.id;
  }

  /** Ages the last yes from GitHub past the cache window. */
  async function expireCache(person: GitHubUserProfile): Promise<void> {
    await db.db
      .update(schema.repositoryAccess)
      .set({ confirmedAt: new Date(Date.now() - ACCESS_CACHE_MS - 1000) })
      .where(eq(schema.repositoryAccess.userId, await userId(person)));
  }

  /** One stored record of every kind for a repository, and every route that takes one of their ids. */
  async function seedEveryRoute(
    name: string,
    triggeredBy: GitHubUserProfile,
  ): Promise<{ method: 'GET' | 'POST'; url: string; payload?: object }[]> {
    const repoId = await repositoryId(name);
    const insert = async <T>(rows: Promise<T[]>): Promise<T> => (await rows)[0]!;
    const snapshot = await insert(
      db.db
        .insert(schema.repositorySnapshots)
        .values({
          repositoryId: repoId,
          commitSha: 'a'.repeat(40),
          ref: 'main',
          acquisitionMethod: 'test',
        })
        .returning(),
    );
    const run = await insert(
      db.db
        .insert(schema.analysisRuns)
        .values({
          repositorySnapshotId: snapshot.id,
          triggeredByUserId: await userId(triggeredBy),
          analyzerVersion: 'v1',
          status: 'completed',
        })
        .returning(),
    );
    const change = await insert(
      db.db
        .insert(schema.providerChanges)
        .values({
          provider: 'stripe',
          externalId: 'repository-access-test',
          title: 'Test change',
          sourceUrl: 'https://example.com',
        })
        .onConflictDoUpdate({
          target: schema.providerChanges.externalId,
          set: { title: 'Test change' },
        })
        .returning(),
    );
    const rule = await insert(
      db.db
        .insert(schema.ruleVersions)
        .values({
          providerChangeId: change.id,
          version: 'v1',
          predicateKind: 'test',
          migrationRequirement: 'none',
        })
        .onConflictDoUpdate({
          target: [schema.ruleVersions.providerChangeId, schema.ruleVersions.version],
          set: { predicateKind: 'test' },
        })
        .returning(),
    );
    const assessment = await insert(
      db.db
        .insert(schema.impactAssessments)
        .values({
          analysisRunId: run.id,
          ruleVersionId: rule.id,
          status: 'AFFECTED',
          reason: 'test',
          coverage: {},
        })
        .returning(),
    );
    const patch = await insert(
      db.db
        .insert(schema.patchAttempts)
        .values({
          impactAssessmentId: assessment.id,
          transformationKind: 'test',
          transformationVersion: 'v1',
          status: 'GENERATED',
        })
        .returning(),
    );
    const verification = await insert(
      db.db
        .insert(schema.verificationRuns)
        .values({ patchAttemptId: patch.id, status: 'FAILED' })
        .returning(),
    );
    const pullRequest = await insert(
      db.db
        .insert(schema.pullRequestAttempts)
        .values({
          patchAttemptId: patch.id,
          verificationRunId: verification.id,
          status: 'FAILED',
        })
        .returning(),
    );

    return [
      { method: 'POST', url: `/repositories/${repoId}/analyses` },
      { method: 'GET', url: `/analysis-runs/${run.id}` },
      { method: 'POST', url: `/analysis-runs/${run.id}/impact-assessments` },
      { method: 'POST', url: `/impact-assessments/${assessment.id}/explanation` },
      {
        method: 'POST',
        url: `/impact-assessments/${assessment.id}/explanation/follow-ups`,
        payload: { history: [], question: 'Why?' },
      },
      { method: 'POST', url: `/impact-assessments/${assessment.id}/patch-attempts` },
      { method: 'POST', url: `/patch-attempts/${patch.id}/verification-runs` },
      { method: 'GET', url: `/verification-runs/${verification.id}` },
      { method: 'POST', url: `/verification-runs/${verification.id}/pull-requests` },
      { method: 'GET', url: `/pull-request-attempts/${pullRequest.id}` },
    ];
  }

  async function statusesOf(
    routes: Awaited<ReturnType<typeof seedEveryRoute>>,
    cookie: string,
  ): Promise<Record<string, number>> {
    const statuses: Record<string, number> = {};
    for (const route of routes) {
      const response = await app.inject({ ...route, headers: { cookie } });
      statuses[`${route.method} ${route.url}`] = response.statusCode;
    }
    return statuses;
  }

  const all = (routes: { method: string; url: string }[], status: number) =>
    Object.fromEntries(routes.map((route) => [`${route.method} ${route.url}`, status]));

  it('a member with partial access sees and can act on only the repositories they can read', async () => {
    const adminCookie = await signIn(org.admin);
    const memberCookie = await signIn(org.member);

    expect(await listNames(memberCookie)).toEqual(['widgets']);

    // The admin's records for the other repository exist, so a 404 here is a
    // refusal, not an empty table.
    const payments = await seedEveryRoute('payments', org.admin);
    expect(await statusesOf(payments, memberCookie)).toEqual(all(payments, 404));

    const [openPayments] = payments.filter((r) => r.url.startsWith('/analysis-runs/'));
    const asAdmin = await app.inject({ ...openPayments!, headers: { cookie: adminCookie } });
    expect(asAdmin.statusCode).toBe(200);
  });

  it('a member who connects first only stores the repositories they can read', async () => {
    await signIn(org.member);

    const stored = await db.db
      .select({ name: schema.repositories.name })
      .from(schema.repositories)
      .innerJoin(
        schema.githubInstallations,
        eq(schema.repositories.installationId, schema.githubInstallations.id),
      )
      .where(eq(schema.githubInstallations.githubInstallationId, org.installationId));
    expect(stored).toEqual([{ name: 'widgets' }]);
  });

  it('an admin arriving second gets full access, and the member keeps only their own', async () => {
    const memberCookie = await signIn(org.member);
    const adminCookie = await signIn(org.admin);

    expect(await listNames(adminCookie)).toEqual(['payments', 'widgets']);
    expect(await listNames(memberCookie)).toEqual(['widgets']);

    // The admin can also open what the member already produced.
    const widgets = await seedEveryRoute('widgets', org.member);
    const report = widgets.find((route) => route.method === 'GET')!;
    const response = await app.inject({ ...report, headers: { cookie: adminCookie } });
    expect(response.statusCode).toBe(200);
  });

  it('a member who loses access is refused everywhere once the short cache expires', async () => {
    const cookie = await signIn(org.member);
    const widgets = await seedEveryRoute('widgets', org.member);
    const report = widgets.find((route) => route.method === 'GET')!;

    org.access.set(org.member.login, {});

    // Within the window the last yes is reused without asking GitHub.
    expect((await app.inject({ ...report, headers: { cookie } })).statusCode).toBe(200);
    expect(org.permissionChecks()).toBe(0);

    await expireCache(org.member);
    expect(await statusesOf(widgets, cookie)).toEqual(all(widgets, 404));
    expect(await listNames(cookie)).toEqual([]);

    // A no is never cached: access comes back with the next request.
    org.access.set(org.member.login, { widgets: 'read' });
    expect((await app.inject({ ...report, headers: { cookie } })).statusCode).toBe(200);
  });

  it('signing in again drops repositories GitHub no longer lists', async () => {
    const adminCookie = await signIn(org.admin);
    expect(await listNames(adminCookie)).toEqual(['payments', 'widgets']);

    org.access.set(org.admin.login, { widgets: 'admin' });
    expect(await listNames(await signIn(org.admin))).toEqual(['widgets']);
  });

  it('a yes from GitHub is reused, so one page does not ask twice', async () => {
    const cookie = await signIn(org.member);
    await expireCache(org.member);

    await listNames(cookie);
    await listNames(cookie);

    expect(org.permissionChecks()).toBe(1);
  });

  it('refuses everything with 503 while GitHub is down, and does no work', async () => {
    const cookie = await signIn(org.member);
    const widgets = await seedEveryRoute('widgets', org.member);
    await expireCache(org.member);
    org.outage.error = new TypeError('fetch failed');

    expect(await statusesOf(widgets, cookie)).toEqual(all(widgets, 503));
    const list = await app.inject({ method: 'GET', url: '/repositories', headers: { cookie } });
    expect(list.statusCode).toBe(503);

    // Only the seeded verification run exists: nothing new was queued.
    const queued = await db.db
      .select({ id: schema.verificationRuns.id })
      .from(schema.verificationRuns)
      .innerJoin(
        schema.patchAttempts,
        eq(schema.verificationRuns.patchAttemptId, schema.patchAttempts.id),
      )
      .innerJoin(
        schema.impactAssessments,
        eq(schema.patchAttempts.impactAssessmentId, schema.impactAssessments.id),
      )
      .innerJoin(
        schema.analysisRuns,
        eq(schema.impactAssessments.analysisRunId, schema.analysisRuns.id),
      )
      .where(eq(schema.analysisRuns.triggeredByUserId, await userId(org.member)));
    expect(queued).toHaveLength(1);

    org.outage.error = null;
    expect(await listNames(cookie)).toEqual(['widgets']);
  });

  describe('acting needs write access; looking needs only read', () => {
    const WRITE_ROUTES = [
      /\/impact-assessments\/[^/]+\/patch-attempts$/,
      /\/patch-attempts\/[^/]+\/verification-runs$/,
      /\/verification-runs\/[^/]+\/pull-requests$/,
    ];
    const isWrite = (route: { url: string }) => WRITE_ROUTES.some((p) => p.test(route.url));

    /** Everything the three actions could have queued or stored for this person's runs. */
    async function storedWork(person: GitHubUserProfile): Promise<number> {
      const patches = await db.db
        .select({ id: schema.patchAttempts.id })
        .from(schema.patchAttempts)
        .innerJoin(
          schema.impactAssessments,
          eq(schema.patchAttempts.impactAssessmentId, schema.impactAssessments.id),
        )
        .innerJoin(
          schema.analysisRuns,
          eq(schema.impactAssessments.analysisRunId, schema.analysisRuns.id),
        )
        .where(eq(schema.analysisRuns.triggeredByUserId, await userId(person)));
      let count = patches.length;
      for (const { id } of patches) {
        count += (
          await db.db
            .select({ id: schema.verificationRuns.id })
            .from(schema.verificationRuns)
            .where(eq(schema.verificationRuns.patchAttemptId, id))
        ).length;
        count += (
          await db.db
            .select({ id: schema.pullRequestAttempts.id })
            .from(schema.pullRequestAttempts)
            .where(eq(schema.pullRequestAttempts.patchAttemptId, id))
        ).length;
      }
      return count;
    }

    async function canWriteAccordingToReport(
      routes: Awaited<ReturnType<typeof seedEveryRoute>>,
      cookie: string,
    ): Promise<unknown> {
      const report = routes.find((route) => route.url.startsWith('/analysis-runs/'))!;
      const response = await app.inject({ ...report, headers: { cookie } });
      expect(response.statusCode).toBe(200);
      return (response.json() as { analysisRun: { viewerCanWrite?: unknown } }).analysisRun
        .viewerCanWrite;
    }

    it('a read-only member can look, analyse and explain, but every action is refused with the reason', async () => {
      const cookie = await signIn(org.member);
      const widgets = await seedEveryRoute('widgets', org.member);
      const before = await storedWork(org.member);

      for (const route of widgets.filter(isWrite)) {
        const response = await app.inject({ ...route, headers: { cookie } });
        expect([route.url, response.statusCode]).toEqual([route.url, 403]);
        expect((response.json() as { message: string }).message).toMatch(/write access/i);
      }
      expect(await storedWork(org.member)).toBe(before);

      const reading = await statusesOf(
        widgets.filter((route) => !isWrite(route)),
        cookie,
      );
      for (const [route, status] of Object.entries(reading)) {
        // Some of these fail later for want of real evidence; none may be an access refusal.
        expect([route, [403, 404, 503].includes(status)]).toEqual([route, false]);
      }
      expect(await canWriteAccordingToReport(widgets, cookie)).toBe(false);
    });

    it.each(['write', 'admin'] as const)('a member with %s access can act', async (permission) => {
      org.access.set(org.member.login, { widgets: permission });
      const cookie = await signIn(org.member);
      const widgets = await seedEveryRoute('widgets', org.member);

      // Already in flight, so "verify" answers with it instead of queueing a
      // row the worker's own tests, on this same database, could claim.
      const [prepare, verify, publish] = widgets.filter(isWrite);
      await db.db.insert(schema.verificationRuns).values({
        patchAttemptId: verify!.url.split('/')[2]!,
        status: 'RUNNING',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const send = (route: typeof prepare) => app.inject({ ...route!, headers: { cookie } });
      expect((await send(prepare)).statusCode).toBe(201);
      expect((await send(verify)).statusCode).toBe(200);
      // Past the access check: refused only because the seeded run did not pass.
      expect((await send(publish)).statusCode).toBe(409);
      expect(await canWriteAccordingToReport(widgets, cookie)).toBe(true);
    });

    it('losing write access stops actions at once, even while a recent yes is still cached', async () => {
      org.access.set(org.member.login, { widgets: 'write' });
      const cookie = await signIn(org.member);
      const widgets = await seedEveryRoute('widgets', org.member);
      expect(await canWriteAccordingToReport(widgets, cookie)).toBe(true);

      org.access.set(org.member.login, { widgets: 'read' });
      const actions = widgets.filter(isWrite);
      expect(await statusesOf(actions, cookie)).toEqual(all(actions, 403));

      // The refusal also corrects what the report says, so it stops offering the action.
      expect(await canWriteAccordingToReport(widgets, cookie)).toBe(false);
    });

    it('losing all access while a yes is cached also ends viewing as soon as an action is refused', async () => {
      org.access.set(org.member.login, { widgets: 'write' });
      const cookie = await signIn(org.member);
      const widgets = await seedEveryRoute('widgets', org.member);

      org.access.set(org.member.login, {});
      const actions = widgets.filter(isWrite);
      expect(await statusesOf(actions, cookie)).toEqual(all(actions, 404));
      expect(await statusesOf(widgets, cookie)).toEqual(all(widgets, 404));
    });

    it('refuses actions while GitHub is down, even when viewing still works from the cache', async () => {
      org.access.set(org.member.login, { widgets: 'write' });
      const cookie = await signIn(org.member);
      const widgets = await seedEveryRoute('widgets', org.member);
      const before = await storedWork(org.member);
      org.outage.error = new TypeError('fetch failed');

      const actions = widgets.filter(isWrite);
      expect(await statusesOf(actions, cookie)).toEqual(all(actions, 503));
      expect(await storedWork(org.member)).toBe(before);
      expect(await canWriteAccordingToReport(widgets, cookie)).toBe(true);
    });
  });

  describe('what counts as a yes', () => {
    async function check(
      client: Partial<GitHubClient> = {},
      appAuth = fakeGitHubAppAuth(),
    ): Promise<string | undefined> {
      await signIn(org.member);
      await expireCache(org.member);
      const id = await repositoryId('widgets');
      const results = await checkRepositoryAccess(
        { db: db.db, githubClient: { ...org.client, ...client }, githubAppAuth: appAuth },
        await userId(org.member),
        [id],
      );
      return results.get(id);
    }
    const failing = (error: Error) => ({
      getUserRepositoryPermission: async () => {
        throw error;
      },
    });

    it.each([
      ['read', 'read'],
      ['write', 'write'],
      ['admin', 'write'],
      ['none', 'denied'],
    ] as const)('GitHub answering %s for the same account means %s', async (permission, access) => {
      expect(
        await check({
          getUserRepositoryPermission: async () => ({ permission, userId: org.member.id }),
        }),
      ).toBe(access);
    });

    it('denies when the login now belongs to a different GitHub account', async () => {
      expect(
        await check({
          getUserRepositoryPermission: async () => ({ permission: 'admin', userId: 1 }),
        }),
      ).toBe('denied');
    });

    it('denies when GitHub no longer knows the user or the repository', async () => {
      expect(await check({ getUserRepositoryPermission: async () => null })).toBe('denied');
    });

    it('is unavailable when GitHub is rate limiting, and denied when the installation is suspended', async () => {
      const forbidden = (details: string) => new GitHubApiError('forbidden', 403, details);
      expect(await check(failing(forbidden('API rate limit exceeded')))).toBe('unavailable');
      expect(await check(failing(forbidden('This installation has been suspended')))).toBe(
        'denied',
      );
    });

    it('denies when the App was uninstalled', async () => {
      const appAuth = fakeGitHubAppAuth({
        getInstallationToken: async () => {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      });
      expect(await check({}, appAuth)).toBe('denied');
    });

    it('is unavailable when GitHub never answers', async () => {
      await signIn(org.member);
      await expireCache(org.member);
      const id = await repositoryId('widgets');
      const user = await userId(org.member);
      let asked = () => {};
      const askedGitHub = new Promise<void>((resolve) => (asked = resolve));

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = checkRepositoryAccess(
        {
          db: db.db,
          githubClient: {
            ...org.client,
            getUserRepositoryPermission: () => {
              asked();
              return new Promise(() => {});
            },
          },
          githubAppAuth: fakeGitHubAppAuth(),
        },
        user,
        [id],
      );
      await askedGitHub;
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();

      expect((await pending).get(id)).toBe('unavailable');
    });
  });
});
