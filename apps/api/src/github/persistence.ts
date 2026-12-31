import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { schema, type Database } from '@patchwork/db';
import { repositoryAccessibleTo } from './repository-access.js';
import type { GitHubInstallationInfo, GitHubRepository } from '@patchwork/github';

export interface StoredRepository {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
}

/**
 * Idempotently persists an installation, the repositories in it that GitHub
 * lists for this user, and this user's access to exactly those, in one
 * transaction. Access to repositories in this installation that GitHub no
 * longer lists is removed. Nobody else's access is touched, so the order in
 * which people connect does not matter; connected_by_user_id only records who
 * was first.
 */
export async function upsertInstallationAndRepositories(
  db: Database,
  params: {
    installation: GitHubInstallationInfo;
    repositories: GitHubRepository[];
    connectedByUserId: string;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const [installationRow] = await tx
      .insert(schema.githubInstallations)
      .values({
        githubInstallationId: params.installation.id,
        accountType: params.installation.accountType,
        accountId: params.installation.accountId,
        accountLogin: params.installation.accountLogin,
        connectedByUserId: params.connectedByUserId,
      })
      .onConflictDoUpdate({
        target: schema.githubInstallations.githubInstallationId,
        set: {
          accountType: params.installation.accountType,
          accountId: params.installation.accountId,
          accountLogin: params.installation.accountLogin,
          updatedAt: new Date(),
        },
      })
      .returning({ id: schema.githubInstallations.id });

    if (!installationRow) throw new Error('failed to upsert installation');

    const confirmedAt = new Date();
    const repositoryIds: string[] = [];
    for (const repo of params.repositories) {
      const [repositoryRow] = await tx
        .insert(schema.repositories)
        .values({
          githubRepositoryId: repo.id,
          installationId: installationRow.id,
          owner: repo.owner,
          name: repo.name,
          fullName: repo.fullName,
          isPrivate: repo.isPrivate,
          defaultBranch: repo.defaultBranch,
        })
        .onConflictDoUpdate({
          target: schema.repositories.githubRepositoryId,
          set: {
            installationId: installationRow.id,
            owner: repo.owner,
            name: repo.name,
            fullName: repo.fullName,
            isPrivate: repo.isPrivate,
            defaultBranch: repo.defaultBranch,
            updatedAt: new Date(),
          },
        })
        .returning({ id: schema.repositories.id });
      if (!repositoryRow) throw new Error('failed to upsert repository');
      repositoryIds.push(repositoryRow.id);

      await tx
        .insert(schema.repositoryAccess)
        .values({
          userId: params.connectedByUserId,
          repositoryId: repositoryRow.id,
          confirmedAt,
          canWrite: repo.userCanWrite,
        })
        .onConflictDoUpdate({
          target: [schema.repositoryAccess.userId, schema.repositoryAccess.repositoryId],
          set: { confirmedAt, canWrite: repo.userCanWrite },
        });
    }

    await tx
      .delete(schema.repositoryAccess)
      .where(
        and(
          eq(schema.repositoryAccess.userId, params.connectedByUserId),
          notInArray(schema.repositoryAccess.repositoryId, repositoryIds),
          inArray(
            schema.repositoryAccess.repositoryId,
            tx
              .select({ id: schema.repositories.id })
              .from(schema.repositories)
              .where(eq(schema.repositories.installationId, installationRow.id)),
          ),
        ),
      );
  });
}

export async function getRepositoriesForUser(
  db: Database,
  userId: string,
): Promise<StoredRepository[]> {
  return db
    .select({
      id: schema.repositories.id,
      owner: schema.repositories.owner,
      name: schema.repositories.name,
      fullName: schema.repositories.fullName,
      isPrivate: schema.repositories.isPrivate,
      defaultBranch: schema.repositories.defaultBranch,
    })
    .from(schema.repositories)
    .where(repositoryAccessibleTo(db, userId));
}
