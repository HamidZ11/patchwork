import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { schema, type Database } from '@patchwork/db';
import {
  askRepositoryPermission,
  type GitHubAppAuth,
  type GitHubClient,
  type InstallationToken,
  type RepositoryPermission,
} from '@patchwork/github';

/** How long one "yes" from GitHub is reused. Also the longest someone keeps access after losing it on GitHub. */
export const ACCESS_CACHE_MS = 2 * 60 * 1000;

/** How many repositories are checked against GitHub at once, for the repository list. */
const CHECK_CONCURRENCY = 10;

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
 * What may this user do on these repositories right now? A user GitHub never
 * listed the repository for is 'denied' without asking. Reuses a yes that is
 * under ACCESS_CACHE_MS old, unless `fresh`; otherwise asks GitHub (see
 * askRepositoryPermission). A no is never cached, and clears the cached yes
 * it contradicts; a failure to answer leaves things as they were.
 */
export async function checkRepositoryAccess(
  deps: { db: Database; githubClient: GitHubClient; githubAppAuth: GitHubAppAuth },
  userId: string,
  repositoryIds: string[],
  { fresh = false }: { fresh?: boolean } = {},
): Promise<Map<string, RepositoryPermission>> {
  const results = new Map<string, RepositoryPermission>(repositoryIds.map((id) => [id, 'denied']));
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
      canWrite: schema.repositoryAccess.canWrite,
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
  const toCheck: typeof rows = [];
  for (const row of rows) {
    const isRecent =
      row.confirmedAt !== null && askedAt.getTime() - row.confirmedAt.getTime() < ACCESS_CACHE_MS;
    if (isRecent && !fresh) {
      results.set(row.repositoryId, row.canWrite ? 'write' : 'read');
    } else {
      toCheck.push(row);
    }
  }

  // One installation token per installation, however many repositories.
  const tokens = new Map<number, Promise<InstallationToken>>();
  const getInstallationToken = (id: number): Promise<InstallationToken> => {
    const token = tokens.get(id) ?? deps.githubAppAuth.getInstallationToken(id);
    tokens.set(id, token);
    return token;
  };

  for (let i = 0; i < toCheck.length; i += CHECK_CONCURRENCY) {
    await Promise.all(
      toCheck.slice(i, i + CHECK_CONCURRENCY).map(async (row) => {
        const answer = await askRepositoryPermission(
          { githubClient: deps.githubClient, getInstallationToken },
          row,
        );
        results.set(row.repositoryId, answer);
      }),
    );
  }

  const remember = async (
    answer: RepositoryPermission,
    values: { confirmedAt: Date | null; canWrite: boolean },
  ): Promise<void> => {
    const ids = toCheck.map((row) => row.repositoryId).filter((id) => results.get(id) === answer);
    if (ids.length === 0) return;
    await deps.db
      .update(schema.repositoryAccess)
      .set(values)
      .where(
        and(
          eq(schema.repositoryAccess.userId, userId),
          inArray(schema.repositoryAccess.repositoryId, ids),
        ),
      );
  };
  await remember('write', { confirmedAt: askedAt, canWrite: true });
  await remember('read', { confirmedAt: askedAt, canWrite: false });
  await remember('denied', { confirmedAt: null, canWrite: false });

  return results;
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
