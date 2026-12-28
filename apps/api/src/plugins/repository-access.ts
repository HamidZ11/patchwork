import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '@patchwork/db';
import type { GitHubAppAuth, GitHubClient } from '@patchwork/github';
import {
  checkRepositoryAccess,
  repositoryIdOf,
  type RepositoryResource,
} from '../github/repository-access.js';

const RESOURCE_LABEL: Record<RepositoryResource, string> = {
  repository: 'Repository',
  analysisRun: 'Analysis run',
  impactAssessment: 'Impact assessment',
  patchAttempt: 'Patch attempt',
  verificationRun: 'Verification run',
  pullRequestAttempt: 'Pull request attempt',
};

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireRepositoryAccess: whether GitHub's latest answer includes write access. */
    canWriteRepository: boolean;
  }
}

/**
 * Builds a preHandler for a route whose `:id` names a record of the given
 * kind. The level has no default, so a route that acts on a repository cannot
 * end up asking only for read access by leaving it out.
 */
export type RequireRepositoryAccess = (
  resource: RepositoryResource,
  level: 'read' | 'write',
) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Every route that opens or acts on a repository, or on anything derived
 * from one, runs this after `requireAuth`: GitHub must confirm the signed-in
 * user can access that repository now.
 *
 * 'read' is for viewing, analysing and explaining, and may reuse a yes from
 * the short cache (see checkRepositoryAccess). 'write' is for anything that
 * leads to a change in the repository -- preparing a fix, running its
 * verification, opening its pull request -- and always asks GitHub.
 *
 * No access is the same 404 as an unknown id, so nothing is revealed. Read
 * but not write is a 403 that says so. No usable answer is a 503.
 */
export function createRequireRepositoryAccess(deps: {
  db: Database;
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
}): RequireRepositoryAccess {
  return (resource, level) => async (request, reply) => {
    const { id } = request.params as { id: string };
    const repositoryId = await repositoryIdOf(deps.db, resource, id);
    const access = repositoryId
      ? (
          await checkRepositoryAccess(deps, request.user!.id, [repositoryId], {
            fresh: level === 'write',
          })
        ).get(repositoryId)
      : 'denied';

    if (access === 'unavailable') {
      request.log.warn({ repositoryId }, 'refused access: GitHub did not confirm it');
      return sendAccessUnavailable(reply);
    }
    if (access !== 'write' && access !== 'read') {
      return reply
        .status(404)
        .send({ error: 'Not Found', message: `${RESOURCE_LABEL[resource]} not found.` });
    }
    if (level === 'write' && access !== 'write') {
      return reply.status(403).send({
        error: 'Forbidden',
        message:
          'This needs write access to the repository on GitHub. You have read access, so you can view, analyse and explain it.',
      });
    }
    request.canWriteRepository = access === 'write';
  };
}

export function sendAccessUnavailable(reply: FastifyReply): FastifyReply {
  return reply.status(503).send({
    error: 'Service Unavailable',
    message: 'GitHub could not confirm your access to this repository just now. Try again shortly.',
  });
}
