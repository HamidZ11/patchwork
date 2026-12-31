import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { DbClient } from '@patchwork/db';
import type { GitHubAppAuth, GitHubClient } from '@patchwork/github';
import type { ExplanationModel } from './explanations/types.js';
import type { CookiePolicy } from './plugins/cookies.js';
import { createRequireRepositoryAccess } from './plugins/repository-access.js';
import { registerSessionPlugin } from './plugins/session.js';
import { registerAnalysesRoutes } from './routes/analyses.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerExplanationsRoutes } from './routes/explanations.js';
import { registerGitHubRoutes } from './routes/github.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerImpactAssessmentsRoutes } from './routes/impact-assessments.js';
import { registerPatchAttemptsRoutes } from './routes/patch-attempts.js';
import { registerPullRequestAttemptsRoutes } from './routes/pull-request-attempts.js';
import { registerReadyRoutes } from './routes/ready.js';
import { registerVerificationRunsRoutes } from './routes/verification-runs.js';

export interface AppDeps {
  db: DbClient;
  logLevel: string;
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
  githubClientId: string;
  githubClientSecret: string;
  githubAppSlug: string;
  cookiePolicy: CookiePolicy;
  webAppUrl: string;
  explanationModel: ExplanationModel;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: { level: deps.logLevel },
    genReqId: (request) => (request.headers['x-request-id'] as string | undefined) ?? randomUUID(),
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error({ err: error }, 'unhandled request error');

    const statusCode = error.statusCode ?? 500;
    reply.status(statusCode).send({
      error: statusCode === 500 ? 'Internal Server Error' : error.name,
      message: statusCode === 500 ? 'An unexpected error occurred.' : error.message,
      requestId: request.id,
    });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: 'Not Found',
      message: `Route ${request.method} ${request.url} not found.`,
      requestId: request.id,
    });
  });

  registerSessionPlugin(app, { db: deps.db.db });
  app.decorateRequest('canWriteRepository', false);
  const requireRepositoryAccess = createRequireRepositoryAccess({
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
  });

  registerHealthRoutes(app);
  registerReadyRoutes(app, { db: deps.db });
  registerAuthRoutes(app, {
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
    githubClientId: deps.githubClientId,
    githubClientSecret: deps.githubClientSecret,
    cookiePolicy: deps.cookiePolicy,
    webAppUrl: deps.webAppUrl,
  });
  registerGitHubRoutes(app, {
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
    githubAppSlug: deps.githubAppSlug,
    githubClientId: deps.githubClientId,
    cookiePolicy: deps.cookiePolicy,
    webAppUrl: deps.webAppUrl,
  });
  registerAnalysesRoutes(app, {
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
    requireRepositoryAccess,
  });
  registerImpactAssessmentsRoutes(app, {
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
    requireRepositoryAccess,
  });
  registerPatchAttemptsRoutes(app, {
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
    requireRepositoryAccess,
  });
  registerExplanationsRoutes(app, {
    db: deps.db.db,
    explanationModel: deps.explanationModel,
    requireRepositoryAccess,
  });
  registerVerificationRunsRoutes(app, { db: deps.db.db, requireRepositoryAccess });
  registerPullRequestAttemptsRoutes(app, {
    db: deps.db.db,
    githubClient: deps.githubClient,
    githubAppAuth: deps.githubAppAuth,
    requireRepositoryAccess,
  });

  return app;
}
