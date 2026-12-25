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

/** Builds a preHandler for a route whose `:id` names a record of the given kind. */
export type RequireRepositoryAccess = (
  resource: RepositoryResource,
) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Every route that opens or acts on a repository, or on anything derived
 * from one, runs this after `requireAuth`: GitHub must confirm the signed-in
 * user can access that repository now (see checkRepositoryAccess for the
 * short cache). A no is the same 404 as an unknown id, so nothing is
 * revealed; no usable answer from GitHub is a 503.
 */
export function createRequireRepositoryAccess(deps: {
  db: Database;
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
}): RequireRepositoryAccess {
  return (resource) => async (request, reply) => {
    const { id } = request.params as { id: string };
    const repositoryId = await repositoryIdOf(deps.db, resource, id);
    const access = repositoryId
      ? (await checkRepositoryAccess(deps, request.user!.id, [repositoryId])).get(repositoryId)
      : 'denied';

    if (access === 'unavailable') {
      request.log.warn({ repositoryId }, 'refused access: GitHub did not confirm it');
      return sendAccessUnavailable(reply);
    }
    if (access !== 'granted') {
      return reply
        .status(404)
        .send({ error: 'Not Found', message: `${RESOURCE_LABEL[resource]} not found.` });
    }
  };
}

export function sendAccessUnavailable(reply: FastifyReply): FastifyReply {
  return reply.status(503).send({
    error: 'Service Unavailable',
    message: 'GitHub could not confirm your access to this repository just now. Try again shortly.',
  });
}
