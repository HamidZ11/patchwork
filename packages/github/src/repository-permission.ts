import type { GitHubAppAuth } from './auth.js';
import { GitHubApiError, type GitHubClient } from './client.js';
import type { InstallationToken } from './tokens.js';

/** GitHub not answering in this long counts as GitHub being unreachable. */
const GITHUB_ANSWER_TIMEOUT_MS = 8_000;

/**
 * What one person may do on one repository, as GitHub answers right now.
 * 'write' includes admin and maintain. 'denied' is GitHub saying no;
 * 'unavailable' is GitHub giving no usable answer. Both refuse; they are kept
 * apart only so the caller can say which one happened.
 */
export type RepositoryPermission = 'write' | 'read' | 'denied' | 'unavailable';

export interface RepositoryPermissionQuestion {
  owner: string;
  name: string;
  githubInstallationId: number;
  /** The account the answer must be about. */
  githubUserId: number;
  /** Only how GitHub is asked: logins can be renamed and reused. */
  githubLogin: string;
}

/**
 * Asks GitHub, with the App's own installation token, so no user token has
 * to be kept for it. Never cached here, and never throws for a GitHub
 * failure: anything but a clear yes refuses.
 */
export async function askRepositoryPermission(
  deps: {
    githubClient: GitHubClient;
    getInstallationToken: GitHubAppAuth['getInstallationToken'];
  },
  question: RepositoryPermissionQuestion,
): Promise<RepositoryPermission> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RepositoryPermission>((resolve) => {
    timer = setTimeout(() => resolve('unavailable'), GITHUB_ANSWER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ask(deps, question), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function ask(
  deps: Parameters<typeof askRepositoryPermission>[0],
  question: RepositoryPermissionQuestion,
): Promise<RepositoryPermission> {
  let token: InstallationToken;
  try {
    token = await deps.getInstallationToken(question.githubInstallationId);
  } catch (error) {
    // 404: the App was uninstalled. That is an answer, not an outage.
    return errorStatus(error) === 404 || isSuspended(error) ? 'denied' : 'unavailable';
  }

  try {
    const answer = await deps.githubClient.getUserRepositoryPermission(
      question.owner,
      question.name,
      question.githubLogin,
      token,
    );
    // The login is a cached display name that may since belong to someone
    // else, so the answer only counts if it is about the same account id.
    if (answer === null || answer.userId !== question.githubUserId) return 'denied';
    if (answer.permission === 'admin' || answer.permission === 'write') return 'write';
    return answer.permission === 'read' ? 'read' : 'denied';
  } catch (error) {
    // 401: the installation token was revoked, which is what an uninstall
    // looks like while a token issued before it is still in memory.
    return errorStatus(error) === 401 || isSuspended(error) ? 'denied' : 'unavailable';
  }
}

function errorStatus(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'status' in error
    ? error.status
    : undefined;
}

/** GitHub answers 403 both for a suspended installation and for a rate limit; only the first is a "no". */
function isSuspended(error: unknown): boolean {
  if (errorStatus(error) !== 403) return false;
  const text = error instanceof GitHubApiError ? error.details : (error as Error).message;
  return /suspended/i.test(text ?? '');
}
