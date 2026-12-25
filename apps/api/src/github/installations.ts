import type {
  GitHubAppAuth,
  GitHubClient,
  GitHubInstallationInfo,
  GitHubRepository,
} from '@patchwork/github';

export interface InstallationSyncResult {
  installation: GitHubInstallationInfo;
  /** Only those the user behind the token can access, not everything the installation covers. */
  repositories: GitHubRepository[];
}

/**
 * Does GitHub confirm that this specific person can access this
 * installation? Asked with the person's own user access token, because that
 * is the only credential whose answer depends on who is asking:
 *
 *   1. the token must belong to the GitHub account the Patchwork session
 *      belongs to (`expectedGitHubUserId`) -- otherwise a browser signed in
 *      to GitHub as someone else would be vouching for the wrong person;
 *   2. the installation must be in the list GitHub returns for that token.
 *
 * The token goes out of scope with the caller. It is never returned, persisted or logged.
 */
export async function userCanAccessInstallation(
  params: { installationId: number; userAccessToken: string; expectedGitHubUserId: number },
  deps: { client: GitHubClient },
): Promise<boolean> {
  const profile = await deps.client.getAuthenticatedUser(params.userAccessToken);
  if (profile.id !== params.expectedGitHubUserId) return false;

  const accessibleInstallationIds = await deps.client.listUserInstallationIds(
    params.userAccessToken,
  );
  return accessibleInstallationIds.includes(params.installationId);
}

/**
 * Fetches an installation's account details and the repositories in it that
 * this user can access. Callers must already know GitHub lists the
 * installation for this user: the App-JWT lookup here succeeds for any
 * installation of the App. Orchestration only — no DB access, no HTTP
 * request/response shaping.
 */
export async function syncInstallation(
  params: { installationId: number; userAccessToken: string },
  deps: { client: GitHubClient; appAuth: GitHubAppAuth },
): Promise<InstallationSyncResult> {
  const appToken = await deps.appAuth.getAppToken();
  const installation = await deps.client.getInstallation(params.installationId, appToken);
  const repositories = await deps.client.listUserInstallationRepositories(
    params.installationId,
    params.userAccessToken,
  );

  return { installation, repositories };
}
