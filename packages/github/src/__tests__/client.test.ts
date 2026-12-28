import { describe, expect, it } from 'vitest';
import { createGitHubClient, GitHubApiError } from '../client.js';
import type { AppToken, InstallationToken, UserAccessToken } from '../tokens.js';

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

describe('listUserInstallationRepositories', () => {
  it('follows pagination until a short page is returned', async () => {
    const pageOne = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      owner: { login: 'octocat' },
      name: `repo-${i}`,
      full_name: `octocat/repo-${i}`,
      private: false,
      default_branch: 'main',
    }));
    const pageTwo = [
      {
        id: 999,
        owner: { login: 'octocat' },
        name: 'last-repo',
        full_name: 'octocat/last-repo',
        private: true,
        default_branch: 'main',
        permissions: { admin: false, push: true, pull: true },
      },
    ];

    const requestedPages: number[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const parsed = new URL(url.toString());
      expect(parsed.pathname).toBe('/user/installations/55/repositories');
      const page = Number(parsed.searchParams.get('page'));
      requestedPages.push(page);
      return jsonResponse({ repositories: page === 1 ? pageOne : pageTwo });
    }) as typeof fetch;

    const client = createGitHubClient(fetchImpl);
    const repositories = await client.listUserInstallationRepositories(
      55,
      'fake-token' as UserAccessToken,
    );

    expect(requestedPages).toEqual([1, 2]);
    expect(repositories).toHaveLength(101);
    expect(repositories[100]).toEqual({
      id: 999,
      owner: 'octocat',
      name: 'last-repo',
      fullName: 'octocat/last-repo',
      isPrivate: true,
      defaultBranch: 'main',
      userCanWrite: true,
    });
    // No permissions in the answer is not a yes.
    expect(repositories[0]?.userCanWrite).toBe(false);
  });

  it('does not paginate further when the first page is short', async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        repositories: [
          {
            id: 1,
            owner: { login: 'octocat' },
            name: 'only-repo',
            full_name: 'octocat/only-repo',
            private: false,
            default_branch: 'main',
          },
        ],
      })) as typeof fetch;
    let callCount = 0;
    const countingFetch = (async (...args: Parameters<typeof fetch>) => {
      callCount += 1;
      return fetchImpl(...args);
    }) as typeof fetch;

    const client = createGitHubClient(countingFetch);
    const repositories = await client.listUserInstallationRepositories(
      55,
      'fake-token' as UserAccessToken,
    );

    expect(callCount).toBe(1);
    expect(repositories).toHaveLength(1);
  });

  it('throws a GitHubApiError when GitHub responds with a failure status', async () => {
    const fetchImpl = (async () => jsonResponse({}, false, 401)) as typeof fetch;
    const client = createGitHubClient(fetchImpl);

    await expect(
      client.listUserInstallationRepositories(55, 'bad-token' as UserAccessToken),
    ).rejects.toBeInstanceOf(GitHubApiError);
  });
});

describe('listUserInstallationIds', () => {
  it("asks GitHub with the user's own token and returns the installation ids", async () => {
    const requests: { url: string; authorization: string | undefined }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      requests.push({ url: url.toString(), authorization: headers?.Authorization });
      return jsonResponse({ total_count: 2, installations: [{ id: 11 }, { id: 22 }] });
    }) as typeof fetch;

    const client = createGitHubClient(fetchImpl);
    const ids = await client.listUserInstallationIds('user-token' as UserAccessToken);

    expect(ids).toEqual([11, 22]);
    expect(requests).toEqual([
      {
        url: 'https://api.github.com/user/installations?per_page=100&page=1',
        authorization: 'Bearer user-token',
      },
    ]);
  });

  it('follows pagination until a short page is returned', async () => {
    const requestedPages: number[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const page = Number(new URL(url.toString()).searchParams.get('page'));
      requestedPages.push(page);
      const installations =
        page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) : [{ id: 999 }];
      return jsonResponse({ total_count: 101, installations });
    }) as typeof fetch;

    const client = createGitHubClient(fetchImpl);
    const ids = await client.listUserInstallationIds('user-token' as UserAccessToken);

    expect(requestedPages).toEqual([1, 2]);
    expect(ids).toHaveLength(101);
    expect(ids.at(-1)).toBe(999);
  });

  it('throws a GitHubApiError when GitHub rejects the token, rather than returning an empty list', async () => {
    const fetchImpl = (async () => jsonResponse({}, false, 401)) as typeof fetch;
    const client = createGitHubClient(fetchImpl);

    await expect(
      client.listUserInstallationIds('bad-token' as UserAccessToken),
    ).rejects.toBeInstanceOf(GitHubApiError);
  });
});

describe('getUserRepositoryPermission', () => {
  it('asks about the given login and returns the permission with the account id it is about', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      urls.push(url.toString());
      return jsonResponse({ permission: 'read', role_name: 'read', user: { id: 7 } });
    }) as typeof fetch;

    const permission = await createGitHubClient(fetchImpl).getUserRepositoryPermission(
      'acme',
      'widgets',
      'octocat',
      'installation-token' as InstallationToken,
    );

    expect(urls).toEqual([
      'https://api.github.com/repos/acme/widgets/collaborators/octocat/permission',
    ]);
    expect(permission).toEqual({ permission: 'read', userId: 7 });
  });

  it('returns null for a 404, and throws for any other failure', async () => {
    const answering = (status: number) =>
      createGitHubClient(
        (async () => new Response(JSON.stringify({ message: 'nope' }), { status })) as typeof fetch,
      );

    await expect(
      answering(404).getUserRepositoryPermission(
        'acme',
        'widgets',
        'octocat',
        't' as InstallationToken,
      ),
    ).resolves.toBeNull();
    await expect(
      answering(503).getUserRepositoryPermission(
        'acme',
        'widgets',
        'octocat',
        't' as InstallationToken,
      ),
    ).rejects.toMatchObject({ status: 503, details: 'nope' });
  });
});

describe('getInstallation', () => {
  it('maps GitHub account.type to our accountType union', async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        id: 55,
        account: { id: 7, login: 'acme', type: 'Organization' },
      })) as typeof fetch;
    const client = createGitHubClient(fetchImpl);

    const installation = await client.getInstallation(55, 'app-token' as AppToken);

    expect(installation).toEqual({
      id: 55,
      accountType: 'Organization',
      accountId: 7,
      accountLogin: 'acme',
    });
  });

  it('throws when the installation has no account (should never happen, fail closed)', async () => {
    const fetchImpl = (async () => jsonResponse({ id: 55, account: null })) as typeof fetch;
    const client = createGitHubClient(fetchImpl);

    await expect(client.getInstallation(55, 'app-token' as AppToken)).rejects.toBeInstanceOf(
      GitHubApiError,
    );
  });
});
