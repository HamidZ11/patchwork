import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { loadEnv } from '@patchwork/config';
import { createDbClient, schema, type DbClient } from '@patchwork/db';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { createSession } from '../auth/sessions.js';
import { findOrCreateUserByGitHubProfile } from '../auth/users.js';
import type {
  GitHubClient,
  GitHubInstallationInfo,
  GitHubRepository,
  GitHubUserProfile,
  UserAccessToken,
} from '@patchwork/github';
import { fakeGitHubAppAuth, fakeGitHubClient, testAppDeps, uniqueGithubId } from './fixtures.js';

function extractCookie(setCookieHeader: string | string[] | undefined, name: string): string {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = headers.find((h) => h.startsWith(`${name}=`));
  if (!match) throw new Error(`cookie ${name} not set`);
  return match.split(';')[0]!.slice(name.length + 1);
}

// Requires a reachable, migrated PostgreSQL instance (see docs/testing.md).
// Each test uses unique GitHub ids and cleans up exactly the rows it created.
describe('github install flow (real database)', () => {
  const env = loadEnv();
  const db: DbClient = createDbClient(env.DATABASE_URL);

  afterAll(async () => {
    await db.close();
  });

  async function createAuthenticatedSessionCookie(): Promise<{
    cookie: string;
    userId: string;
    githubProfile: GitHubUserProfile;
  }> {
    const githubUserId = uniqueGithubId();
    const githubProfile: GitHubUserProfile = {
      id: githubUserId,
      login: `test-user-${githubUserId}`,
      avatarUrl: null,
    };
    const user = await findOrCreateUserByGitHubProfile(db.db, githubProfile);
    const { token } = await createSession(db.db, user.id);
    return { cookie: `patchwork_session=${token}`, userId: user.id, githubProfile };
  }

  /**
   * A fake GitHub for the confirmation leg: the OAuth code exchanges for a
   * token belonging to `profile`, and that token can access exactly
   * `accessibleInstallationIds` -- the two answers the real GitHub gives for
   * a user access token.
   */
  function githubAnsweringFor(
    profile: GitHubUserProfile,
    accessibleInstallationIds: number[],
    overrides: Partial<GitHubClient> = {},
  ): GitHubClient {
    return fakeGitHubClient({
      exchangeOAuthCode: async () => 'fake-user-access-token' as UserAccessToken,
      getAuthenticatedUser: async () => profile,
      listUserInstallationIds: async () => accessibleInstallationIds,
      ...overrides,
    });
  }

  /**
   * Drives the whole install flow the way a browser would, keeping a cookie
   * jar across requests: `/github/install`, then GitHub's Setup URL redirect
   * to `/github/install/callback` carrying `installationId`, then -- when
   * Patchwork sends the browser to GitHub to confirm who is asking -- the
   * OAuth round trip back to `/auth/github/callback` with `oauthCode`.
   * Returns the last response of the flow.
   */
  async function completeInstallFlow(
    app: FastifyInstance,
    sessionCookie: string,
    installationId: number,
    oauthCode: string,
  ) {
    const jar = new Map<string, string>();
    const [sessionName, sessionValue] = sessionCookie.split('=') as [string, string];
    jar.set(sessionName, sessionValue);
    const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const absorb = (setCookie: string | string[] | undefined) => {
      for (const header of [setCookie ?? []].flat()) {
        const [pair] = header.split(';') as [string];
        const name = pair.slice(0, pair.indexOf('='));
        if (/Max-Age=0(;|$)/.test(header)) jar.delete(name);
        else jar.set(name, pair.slice(name.length + 1));
      }
    };

    const start = await app.inject({
      method: 'GET',
      url: '/github/install',
      headers: { cookie: cookieHeader() },
    });
    absorb(start.headers['set-cookie']);
    const installState = new URL(start.headers.location as string).searchParams.get('state');

    const setupCallback = await app.inject({
      method: 'GET',
      url: `/github/install/callback?installation_id=${installationId}&setup_action=install&state=${installState}`,
      headers: { cookie: cookieHeader() },
    });
    absorb(setupCallback.headers['set-cookie']);

    const next = String(setupCallback.headers.location ?? '');
    if (!next.startsWith('https://github.com/login/oauth/authorize')) return setupCallback;

    const oauthState = new URL(next).searchParams.get('state');
    return app.inject({
      method: 'GET',
      url: `/auth/github/callback?code=${oauthCode}&state=${oauthState}`,
      headers: { cookie: cookieHeader() },
    });
  }

  // Installations reference the connecting user with ON DELETE RESTRICT (see
  // packages/db/src/schema.ts), so installations/repositories (cascaded) must
  // be deleted before the user; deleting the user also cascades its sessions.
  async function cleanupUser(userId: string): Promise<void> {
    await db.db
      .delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.connectedByUserId, userId));
    await db.db.delete(schema.users).where(eq(schema.users.id, userId));
  }

  it('returns 401 for /github/install without a session', async () => {
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({ method: 'GET', url: '/github/install' });
    expect(response.statusCode).toBe(401);
  });

  it('returns 401 for /github/install/callback without a session', async () => {
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({ method: 'GET', url: '/github/install/callback' });
    expect(response.statusCode).toBe(401);
  });

  it('returns 401 for /repositories without a session', async () => {
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({ method: 'GET', url: '/repositories' });
    expect(response.statusCode).toBe(401);
  });

  it('returns an empty list for an authenticated user with no connected repositories', async () => {
    const app = buildApp(testAppDeps({ db }));
    const { cookie, userId } = await createAuthenticatedSessionCookie();

    const response = await app.inject({ method: 'GET', url: '/repositories', headers: { cookie } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ repositories: [] });

    await cleanupUser(userId);
  });

  it('redirects to the GitHub install URL with a state parameter', async () => {
    const app = buildApp(testAppDeps({ db, githubAppSlug: 'my-test-app' }));
    const { cookie, userId } = await createAuthenticatedSessionCookie();

    const response = await app.inject({
      method: 'GET',
      url: '/github/install',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(302);
    const location = new URL(response.headers.location as string);
    expect(location.origin + location.pathname).toBe(
      'https://github.com/apps/my-test-app/installations/new',
    );
    expect(location.searchParams.get('state')).toBeTruthy();

    await cleanupUser(userId);
  });

  // Regression coverage: the install flow's state cookie is a separate
  // setCookie() call site from the login flow's -- both must thread
  // cookiePolicy through, not just one of them.
  it('does not mark the install state cookie Secure under a development-like cookie policy', async () => {
    const app = buildApp(testAppDeps({ db, cookiePolicy: { domain: undefined, secure: false } }));
    const { cookie, userId } = await createAuthenticatedSessionCookie();

    const response = await app.inject({
      method: 'GET',
      url: '/github/install',
      headers: { cookie },
    });

    const cookies = response.headers['set-cookie'] as string[];
    const stateCookie = cookies.find((h) => h.startsWith('gh_install_state='));
    expect(stateCookie).not.toContain('Secure');

    await cleanupUser(userId);
  });

  it('marks the install state cookie Secure under a production-like cookie policy', async () => {
    const app = buildApp(testAppDeps({ db, cookiePolicy: { domain: undefined, secure: true } }));
    const { cookie, userId } = await createAuthenticatedSessionCookie();

    const response = await app.inject({
      method: 'GET',
      url: '/github/install',
      headers: { cookie },
    });

    const cookies = response.headers['set-cookie'] as string[];
    const stateCookie = cookies.find((h) => h.startsWith('gh_install_state='));
    expect(stateCookie).toContain('Secure');

    await cleanupUser(userId);
  });

  it('redirects with install_pending_approval and writes nothing for setup_action=request', async () => {
    const app = buildApp(testAppDeps({ db }));
    const { cookie, userId } = await createAuthenticatedSessionCookie();

    const response = await app.inject({
      method: 'GET',
      url: '/github/install/callback?setup_action=request',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain('error=install_pending_approval');

    await cleanupUser(userId);
  });

  it('fails closed with no writes when state is invalid', async () => {
    const app = buildApp(testAppDeps({ db }));
    const { cookie, userId } = await createAuthenticatedSessionCookie();

    const response = await app.inject({
      method: 'GET',
      url: `/github/install/callback?installation_id=${uniqueGithubId()}&setup_action=install&state=bogus`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain('error=install_state_invalid');

    await cleanupUser(userId);
  });

  it('fails closed with no writes when GitHub validation of the installation fails', async () => {
    const installationId = uniqueGithubId();
    const { cookie, userId, githubProfile } = await createAuthenticatedSessionCookie();
    // The user check passes, so what fails is the App-level lookup after it.
    const githubClient = githubAnsweringFor(githubProfile, [installationId], {
      getInstallation: async () => {
        throw new Error('installation not found');
      },
    });
    const app = buildApp(testAppDeps({ db, githubClient }));

    const response = await completeInstallFlow(app, cookie, installationId, 'code');

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain('error=install_failed');

    const rows = await db.db
      .select()
      .from(schema.githubInstallations)
      .where(eq(schema.githubInstallations.githubInstallationId, installationId));
    expect(rows).toHaveLength(0);

    await cleanupUser(userId);
  });

  it('persists the installation and repositories on a valid callback, translated (not raw GitHub shape)', async () => {
    const installationId = uniqueGithubId();
    const repositoryId = uniqueGithubId();
    const installationInfo: GitHubInstallationInfo = {
      id: installationId,
      accountType: 'User',
      accountId: uniqueGithubId(),
      accountLogin: 'octocat',
    };
    const repository: GitHubRepository = {
      id: repositoryId,
      owner: 'octocat',
      name: 'hello-world',
      fullName: 'octocat/hello-world',
      isPrivate: false,
      defaultBranch: 'main',
      userCanWrite: true,
    };
    const { cookie, userId, githubProfile } = await createAuthenticatedSessionCookie();
    const githubClient = githubAnsweringFor(githubProfile, [installationId], {
      getInstallation: async () => installationInfo,
      listUserInstallationRepositories: async () => [repository],
    });
    const app = buildApp(testAppDeps({ db, githubClient, githubAppAuth: fakeGitHubAppAuth() }));

    const callback = await completeInstallFlow(app, cookie, installationId, 'code');

    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe('http://localhost:3000/repositories');

    const list = await app.inject({ method: 'GET', url: '/repositories', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { repositories: unknown[] };
    expect(body.repositories).toHaveLength(1);
    expect(body.repositories[0]).toEqual({
      id: expect.any(String),
      owner: 'octocat',
      name: 'hello-world',
      fullName: 'octocat/hello-world',
      isPrivate: false,
      defaultBranch: 'main',
      latestAnalysis: null,
    });

    await cleanupUser(userId);
  });

  it('is idempotent: syncing the same installation and repository twice yields one row each', async () => {
    const installationId = uniqueGithubId();
    const repositoryId = uniqueGithubId();
    const installationInfo: GitHubInstallationInfo = {
      id: installationId,
      accountType: 'Organization',
      accountId: uniqueGithubId(),
      accountLogin: 'acme-corp',
    };
    const repository: GitHubRepository = {
      id: repositoryId,
      owner: 'acme-corp',
      name: 'widgets',
      fullName: 'acme-corp/widgets',
      isPrivate: true,
      defaultBranch: 'main',
      userCanWrite: true,
    };
    const { cookie, userId, githubProfile } = await createAuthenticatedSessionCookie();
    const githubClient = githubAnsweringFor(githubProfile, [installationId], {
      getInstallation: async () => installationInfo,
      listUserInstallationRepositories: async () => [repository],
    });
    const app = buildApp(testAppDeps({ db, githubClient }));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const callback = await completeInstallFlow(app, cookie, installationId, 'code');
      expect(callback.statusCode).toBe(302);
      // The failure redirect is also a 302: only the destination tells a
      // second sync that worked apart from one that errored.
      expect(callback.headers.location).toBe('http://localhost:3000/repositories');
    }

    const installations = await db.db
      .select()
      .from(schema.githubInstallations)
      .where(eq(schema.githubInstallations.githubInstallationId, installationId));
    expect(installations).toHaveLength(1);

    const repositories = await db.db
      .select()
      .from(schema.repositories)
      .where(eq(schema.repositories.githubRepositoryId, repositoryId));
    expect(repositories).toHaveLength(1);

    await cleanupUser(userId);
  });

  // The App-JWT lookup only proves an installation exists for this App; it
  // says nothing about who is asking. Here GitHub knows the victim's
  // installation (so that lookup succeeds), but the signed-in user's own
  // token cannot see it.
  it("refuses to connect someone else's installation, even with a valid state", async () => {
    const victimInstallationId = uniqueGithubId();
    const victimRepositoryId = uniqueGithubId();
    const attacker = await createAuthenticatedSessionCookie();

    const githubClient = fakeGitHubClient({
      getInstallation: async () => ({
        id: victimInstallationId,
        accountType: 'Organization',
        accountId: uniqueGithubId(),
        accountLogin: 'victim-org',
      }),
      listUserInstallationRepositories: async () => [
        {
          id: victimRepositoryId,
          owner: 'victim-org',
          name: 'payments',
          fullName: 'victim-org/payments',
          isPrivate: true,
          defaultBranch: 'main',
          userCanWrite: true,
        },
      ],
      exchangeOAuthCode: async () => 'attacker-user-token' as UserAccessToken,
      getAuthenticatedUser: async () => attacker.githubProfile,
      // What GitHub answers for the attacker's own token: they can access
      // no installation of this App.
      listUserInstallationIds: async () => [],
    });
    const app = buildApp(testAppDeps({ db, githubClient }));

    try {
      const last = await completeInstallFlow(
        app,
        attacker.cookie,
        victimInstallationId,
        'attacker-code',
      );

      const claimed = await db.db
        .select({ connectedByUserId: schema.githubInstallations.connectedByUserId })
        .from(schema.githubInstallations)
        .where(eq(schema.githubInstallations.githubInstallationId, victimInstallationId));
      expect(claimed).toEqual([]);

      const list = await app.inject({
        method: 'GET',
        url: '/repositories',
        headers: { cookie: attacker.cookie },
      });
      expect(list.json()).toEqual({ repositories: [] });

      expect(last.statusCode).toBe(302);
      expect(last.headers.location).toContain('error=install_not_permitted');
    } finally {
      await cleanupUser(attacker.userId);
    }
  });

  it('connects nothing on the Setup URL callback itself: it sends the browser to GitHub to confirm the user', async () => {
    const installationId = uniqueGithubId();
    const { cookie, userId, githubProfile } = await createAuthenticatedSessionCookie();
    const githubClient = githubAnsweringFor(githubProfile, [installationId], {
      getInstallation: async () => ({
        id: installationId,
        accountType: 'User',
        accountId: githubProfile.id,
        accountLogin: githubProfile.login,
      }),
      listUserInstallationRepositories: async () => [],
    });
    const app = buildApp(testAppDeps({ db, githubClient, githubClientId: 'the-client-id' }));

    try {
      const start = await app.inject({
        method: 'GET',
        url: '/github/install',
        headers: { cookie },
      });
      const stateCookie = extractCookie(start.headers['set-cookie'], 'gh_install_state');
      const state = new URL(start.headers.location as string).searchParams.get('state');

      const setupCallback = await app.inject({
        method: 'GET',
        url: `/github/install/callback?installation_id=${installationId}&setup_action=install&state=${state}`,
        headers: { cookie: `${cookie}; gh_install_state=${stateCookie}` },
      });

      expect(setupCallback.statusCode).toBe(302);
      const location = new URL(setupCallback.headers.location as string);
      expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
      expect(location.searchParams.get('client_id')).toBe('the-client-id');
      expect(location.searchParams.get('state')).toBe(
        extractCookie(setupCallback.headers['set-cookie'], 'gh_install_confirm_state'),
      );

      const rows = await db.db
        .select()
        .from(schema.githubInstallations)
        .where(eq(schema.githubInstallations.githubInstallationId, installationId));
      expect(rows).toEqual([]);
    } finally {
      await cleanupUser(userId);
    }
  });

  it('refuses when the GitHub account that authorized is not the signed-in user', async () => {
    const installationId = uniqueGithubId();
    const { cookie, userId } = await createAuthenticatedSessionCookie();
    // The browser is signed in to github.com as someone who CAN access the
    // installation, but that someone is not the Patchwork user in this session.
    const someoneElse: GitHubUserProfile = {
      id: uniqueGithubId(),
      login: 'someone-else',
      avatarUrl: null,
    };
    const githubClient = githubAnsweringFor(someoneElse, [installationId], {
      getInstallation: async () => ({
        id: installationId,
        accountType: 'User',
        accountId: someoneElse.id,
        accountLogin: someoneElse.login,
      }),
      listUserInstallationRepositories: async () => [],
    });
    const app = buildApp(testAppDeps({ db, githubClient }));

    try {
      const last = await completeInstallFlow(app, cookie, installationId, 'code');

      expect(last.statusCode).toBe(302);
      expect(last.headers.location).toContain('error=install_not_permitted');
      const rows = await db.db
        .select()
        .from(schema.githubInstallations)
        .where(eq(schema.githubInstallations.githubInstallationId, installationId));
      expect(rows).toEqual([]);
    } finally {
      await cleanupUser(userId);
    }
  });

  it('refuses the confirmation leg when the session is gone, without creating one', async () => {
    const installationId = uniqueGithubId();
    const { cookie, userId, githubProfile } = await createAuthenticatedSessionCookie();
    const githubClient = githubAnsweringFor(githubProfile, [installationId], {
      getInstallation: async () => ({
        id: installationId,
        accountType: 'User',
        accountId: githubProfile.id,
        accountLogin: githubProfile.login,
      }),
      listUserInstallationRepositories: async () => [],
    });
    const app = buildApp(testAppDeps({ db, githubClient }));

    try {
      const start = await app.inject({
        method: 'GET',
        url: '/github/install',
        headers: { cookie },
      });
      const stateCookie = extractCookie(start.headers['set-cookie'], 'gh_install_state');
      const state = new URL(start.headers.location as string).searchParams.get('state');
      const setupCallback = await app.inject({
        method: 'GET',
        url: `/github/install/callback?installation_id=${installationId}&setup_action=install&state=${state}`,
        headers: { cookie: `${cookie}; gh_install_state=${stateCookie}` },
      });
      const confirmState = extractCookie(
        setupCallback.headers['set-cookie'],
        'gh_install_confirm_state',
      );
      const pending = extractCookie(setupCallback.headers['set-cookie'], 'gh_pending_installation');

      // Same browser cookies for the confirmation, minus the session.
      const last = await app.inject({
        method: 'GET',
        url: `/auth/github/callback?code=code&state=${confirmState}`,
        headers: {
          cookie: `gh_install_confirm_state=${confirmState}; gh_pending_installation=${pending}`,
        },
      });

      expect(last.statusCode).toBe(302);
      expect(last.headers.location).toContain('error=install_failed');
      const setCookies = [last.headers['set-cookie'] ?? []].flat();
      expect(setCookies.some((header) => header.startsWith('patchwork_session='))).toBe(false);
      const rows = await db.db
        .select()
        .from(schema.githubInstallations)
        .where(eq(schema.githubInstallations.githubInstallationId, installationId));
      expect(rows).toEqual([]);
    } finally {
      await cleanupUser(userId);
    }
  });
});
