import type { FastifyInstance } from 'fastify';
import type { DbClient } from '@patchwork/db';

interface ReadyDeps {
  db: DbClient;
}

export function registerReadyRoutes(app: FastifyInstance, deps: ReadyDeps): void {
  app.get('/ready', async (request, reply) => {
    try {
      await deps.db.ping();
    } catch (error) {
      request.log.error({ err: error }, 'readiness check failed: database unreachable');
      return reply.status(503).send({
        status: 'unavailable',
        reason: 'database unreachable',
      });
    }

    // Without them most routes fail, although the database itself answers.
    const missing = await deps.db.missingMigrations();
    if (missing.length > 0) {
      request.log.error({ missing }, 'readiness check failed: run pnpm db:migrate');
      return reply.status(503).send({
        status: 'unavailable',
        reason: 'database migrations missing',
      });
    }
    return { status: 'ok' };
  });
}
