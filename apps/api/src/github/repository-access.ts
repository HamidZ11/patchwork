import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { schema, type Database } from '@patchwork/db';
import { GitHubApiError, type GitHubAppAuth, type GitHubClient } from '@patchwork/github';

/** How long one "yes" from GitHub is reused. Also the longest someone keeps access after losing it on GitHub. */
export const ACCESS_CACHE_MS = 2 * 60 * 1000;

/** GitHub not answering in this long counts as GitHub being unreachable. */
const GITHUB_ANSWER_TIMEOUT_MS = 8_000;

/** How many repositories are checked against GitHub at once, for the repository list. */
const CHECK_CONCURRENCY = 10;

const READABLE_PERMISSIONS = new Set(['admin', 'write', 'read']);

/**
 * 'denied': GitHub said no, or this user was never granted the repository.
 * 'unavailable': GitHub gave no usable answer. Both refuse access; they are
 * kept apart only so the caller can say which one happened.
 */
export type RepositoryAccess = 'granted' | 'denied' | 'unavailable';

/**
 * The condition every user-scoped query uses to limit itself to repositories
 * GitHub has listed for this user. The query must join `repositories`.
 */
export function repositoryAccessibleTo(db: Database, userId: string): SQL {
  return inArray(
    schema.repositories.id,
    db
      .select({ id: schema.repositoryAccess.repositoryId })
      .from(schema.repositoryAccess)
      .where(eq(schema.repositoryAccess.userId, userId)),
  );
}

/**
 * Can this user access these repositories right now? Reuses a yes that is
 * under ACCESS_CACHE_MS old; otherwise asks GitHub, using the App's own
 * installation token, so no user token has to be kept for it. A no or a
 * failure is never cached, so access comes back as soon as GitHub says yes.
 *
 * Never throws for a GitHub failure: anything but a clear yes refuses.
 */
export async function checkRepositoryAccess(
  deps: { db: Database; githubClient: GitHubClient; githubAppAuth: GitHubAppAuth },
  userId: string,
  repositoryIds: string[],
): Promise<Map<string, RepositoryAccess>> {
  const results = new Map<string, RepositoryAccess>(repositoryIds.map((id) => [id, 'denied']));
  if (repositoryIds.length === 0) return results;

  const rows = await deps.db
    .select({
      repositoryId: schema.repositories.id,
      owner: schema.repositories.owner,
      name: schema.repositories.name,
      githubInstallationId: schema.githubInstallations.githubInstallationId,
      githubUserId: schema.users.githubUserId,
      githubLogin: schema.users.githubLogin,
      confirmedAt: schema.repositoryAccess.confirmedAt,
    })
    .from(schema.repositoryAccess)
    .innerJoin(schema.users, eq(schema.repositoryAccess.userId, schema.users.id))
    .innerJoin(
      schema.repositories,
      eq(schema.repositoryAccess.repositoryId, schema.repositories.id),
    )
    .innerJoin(
      schema.githubInstallations,
      eq(schema.repositories.installationId, schema.githubInstallations.id),
    )
    .where(
      and(
        eq(schema.repositoryAccess.userId, userId),
        inArray(schema.repositoryAccess.repositoryId, repositoryIds),
      ),
    );

  const askedAt = new Date();
  const toCheck = [];
  for (const row of rows) {
    if (row.confirmedAt && askedAt.getTime() - row.confirmedAt.getTime() < ACCESS_CACHE_MS) {
      results.set(row.repositoryId, 'granted');
    } else {
      toCheck.push(row);
    }
  }

  // One installation token per installation, however many repositories.
  const tokens = new Map<number, Promise<string>>();
  const installationToken = (id: number): Promise<string> => {
    const token = tokens.get(id) ?? deps.githubAppAuth.getInstallationToken(id);
    tokens.set(id, token);
    return token;
  };

  for (let i = 0; i < toCheck.length; i += CHECK_CONCURRENCY) {
    await Promise.all(
      toCheck.slice(i, i + CHECK_CONCURRENCY).map(async (row) => {
        const answer = await withTimeout(askGitHub(deps.githubClient, installationToken, row));
        results.set(row.repositoryId, answer);
      }),
    );
  }

  const confirmed = toCheck
    .map((row) => row.repositoryId)
    .filter((id) => results.get(id) === 'granted');
  if (confirmed.length > 0) {
    await deps.db
      .update(schema.repositoryAccess)
      .set({ confirmedAt: askedAt })
      .where(
        and(
          eq(schema.repositoryAccess.userId, userId),
          inArray(schema.repositoryAccess.repositoryId, confirmed),
        ),
      );
  }

  return results;
}

async function askGitHub(
  client: GitHubClient,
  installationToken: (githubInstallationId: number) => Promise<string>,
  row: {
    owner: string;
    name: string;
    githubInstallationId: number;
    githubUserId: number;
    githubLogin: string;
  },
): Promise<RepositoryAccess> {
  let token: string;
  try {
    token = await installationToken(row.githubInstallationId);
  } catch (error) {
    // 404: the App was uninstalled. That is an answer, not an outage.
    return errorStatus(error) === 404 || isSuspended(error) ? 'denied' : 'unavailable';
  }

  try {
    const permission = await client.getUserRepositoryPermission(
      row.owner,
      row.name,
      row.githubLogin,
      token,
    );
    // The login is a cached display name that may since belong to someone
    // else, so the answer only counts if it is about the same account id.
    return permission !== null &&
      permission.userId === row.githubUserId &&
      READABLE_PERMISSIONS.has(permission.permission)
      ? 'granted'
      : 'denied';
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

async function withTimeout(answer: Promise<RepositoryAccess>): Promise<RepositoryAccess> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<RepositoryAccess>((resolve) => {
    timer = setTimeout(() => resolve('unavailable'), GITHUB_ANSWER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export type RepositoryResource =
  | 'repository'
  | 'analysisRun'
  | 'impactAssessment'
  | 'patchAttempt'
  | 'verificationRun'
  | 'pullRequestAttempt';

/** The repository a stored record belongs to, or null if there is no such record. Not user-scoped: callers must check access to the result. */
export async function repositoryIdOf(
  db: Database,
  resource: RepositoryResource,
  id: string,
): Promise<string | null> {
  switch (resource) {
    case 'repository':
      return id;
    case 'analysisRun': {
      const [row] = await db
        .select({ parentId: schema.repositorySnapshots.repositoryId })
        .from(schema.analysisRuns)
        .innerJoin(
          schema.repositorySnapshots,
          eq(schema.analysisRuns.repositorySnapshotId, schema.repositorySnapshots.id),
        )
        .where(eq(schema.analysisRuns.id, id));
      return row?.parentId ?? null;
    }
    case 'impactAssessment': {
      const [row] = await db
        .select({ parentId: schema.impactAssessments.analysisRunId })
        .from(schema.impactAssessments)
        .where(eq(schema.impactAssessments.id, id));
      return row ? repositoryIdOf(db, 'analysisRun', row.parentId) : null;
    }
    case 'patchAttempt': {
      const [row] = await db
        .select({ parentId: schema.patchAttempts.impactAssessmentId })
        .from(schema.patchAttempts)
        .where(eq(schema.patchAttempts.id, id));
      return row ? repositoryIdOf(db, 'impactAssessment', row.parentId) : null;
    }
    case 'verificationRun': {
      const [row] = await db
        .select({ parentId: schema.verificationRuns.patchAttemptId })
        .from(schema.verificationRuns)
        .where(eq(schema.verificationRuns.id, id));
      return row ? repositoryIdOf(db, 'patchAttempt', row.parentId) : null;
    }
    case 'pullRequestAttempt': {
      const [row] = await db
        .select({ parentId: schema.pullRequestAttempts.patchAttemptId })
        .from(schema.pullRequestAttempts)
        .where(eq(schema.pullRequestAttempts.id, id));
      return row ? repositoryIdOf(db, 'patchAttempt', row.parentId) : null;
    }
  }
}
