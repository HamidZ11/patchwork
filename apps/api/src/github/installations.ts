import type {
  GitHubAppAuth,
  GitHubClient,
  GitHubInstallationInfo,
  GitHubRepository,
} from '@patchwork/github';

export interface InstallationSyncResult {
  installation: GitHubInstallationInfo;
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
 * The token is used for these two reads and goes out of scope with the
 * caller. It is never returned, persisted or logged.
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
 * Checks an installation exists for this App and fetches the repositories it
 * currently has access to. This proves nothing about WHO may connect it --
 * an App JWT can look up any installation of the App -- so callers must have
 * already established that with `userCanAccessInstallation`. Orchestration
 * only — no DB access, no HTTP request/response shaping.
 */
export async function syncInstallation(
  installationId: number,
  deps: { client: GitHubClient; appAuth: GitHubAppAuth },
): Promise<InstallationSyncResult> {
  const appToken = await deps.appAuth.getAppToken();
  const installation = await deps.client.getInstallation(installationId, appToken);

  const installationToken = await deps.appAuth.getInstallationToken(installationId);
  const repositories = await deps.client.listInstallationRepositories(installationToken);

  return { installation, repositories };
}
