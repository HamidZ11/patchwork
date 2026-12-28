import type {
  GitHubAppAuth,
  GitHubClient,
  GitHubInstallationInfo,
  GitHubRepository,
  UserAccessToken,
} from '@patchwork/github';

export interface InstallationSyncResult {
  installation: GitHubInstallationInfo;
  /** Only those the user behind the token can access, not everything the installation covers. */
  repositories: GitHubRepository[];
}

declare const confirmed: unique symbol;

/**
 * An installation id that GitHub itself listed for the person connecting it.
 * syncInstallation takes nothing else, so an id read from a request cannot
 * be connected without going through one of the two functions below.
 */
export type ConfirmedInstallationId = number & { readonly [confirmed]: true };

/** Every installation GitHub lists for the person behind this token. */
export async function listConfirmedInstallationIds(
  userAccessToken: UserAccessToken,
  deps: { client: GitHubClient },
): Promise<ConfirmedInstallationId[]> {
  return (await deps.client.listUserInstallationIds(userAccessToken)) as ConfirmedInstallationId[];
}

/**
 * The installation id, if GitHub confirms that this specific person can
 * access this installation; otherwise null. Asked with the person's own user
 * access token, because that is the only credential whose answer depends on
 * who is asking:
 *
 *   1. the token must belong to the GitHub account the Patchwork session
 *      belongs to (`expectedGitHubUserId`) -- otherwise a browser signed in
 *      to GitHub as someone else would be vouching for the wrong person;
 *   2. the installation must be in the list GitHub returns for that token.
 *
 * The token goes out of scope with the caller. It is never returned, persisted or logged.
 */
export async function confirmInstallationAccess(
  params: {
    installationId: number;
    userAccessToken: UserAccessToken;
    expectedGitHubUserId: number;
  },
  deps: { client: GitHubClient },
): Promise<ConfirmedInstallationId | null> {
  const profile = await deps.client.getAuthenticatedUser(params.userAccessToken);
  if (profile.id !== params.expectedGitHubUserId) return null;

  const accessible = await listConfirmedInstallationIds(params.userAccessToken, deps);
  return accessible.find((id) => id === params.installationId) ?? null;
}

/**
 * Fetches an installation's account details and the repositories in it that
 * this user can access. Only for an installation GitHub lists for this user,
 * which is what ConfirmedInstallationId means: the App-JWT lookup here
 * succeeds for any installation of the App. Orchestration only — no DB
 * access, no HTTP request/response shaping.
 */
export async function syncInstallation(
  params: { installationId: ConfirmedInstallationId; userAccessToken: UserAccessToken },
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
