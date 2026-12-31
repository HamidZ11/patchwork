import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '@patchwork/db';
import type { GitHubAppAuth, GitHubClient, UserAccessToken } from '@patchwork/github';
import { getGitHubUserIdForUser } from '../auth/users.js';
import {
  confirmInstallationAccess,
  listConfirmedInstallationIds,
  syncInstallation,
  type ConfirmedInstallationId,
} from '../github/installations.js';
import { checkRepositoryAccess } from '../github/repository-access.js';
import {
  getRepositoriesForUser,
  upsertInstallationAndRepositories,
} from '../github/persistence.js';
import { getLatestAnalysisForRepositories } from '../analysis/persistence.js';
import { getImpactAssessmentsForAnalysisRuns } from '../analysis/impact-persistence.js';
import type { CookiePolicy } from '../plugins/cookies.js';
import { beginInstallConfirmation } from '../plugins/install-confirmation.js';
import {
  generateAndSetState,
  githubAuthorizeUrl,
  validateAndConsumeState,
} from '../plugins/oauth-state.js';
import { sendAccessUnavailable } from '../plugins/repository-access.js';
import { requireAuth } from '../plugins/session.js';

const INSTALL_STATE_COOKIE = 'gh_install_state';

export interface GitHubRoutesDeps {
  db: Database;
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
  githubAppSlug: string;
  githubClientId: string;
  cookiePolicy: CookiePolicy;
  webAppUrl: string;
}

export interface InstallConfirmationDeps {
  db: Database;
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
  githubClientId: string;
  githubClientSecret: string;
  webAppUrl: string;
}

async function connectInstallation(
  deps: Pick<InstallConfirmationDeps, 'db' | 'githubClient' | 'githubAppAuth'>,
  params: {
    installationId: ConfirmedInstallationId;
    userAccessToken: UserAccessToken;
    userId: string;
  },
): Promise<void> {
  const { installation, repositories } = await syncInstallation(params, {
    client: deps.githubClient,
    appAuth: deps.githubAppAuth,
  });
  await upsertInstallationAndRepositories(deps.db, {
    installation,
    repositories,
    connectedByUserId: params.userId,
  });
}

/**
 * Run on every sign-in, with the token that sign-in just produced: connects
 * the user to each installation GitHub lists for them. This is how someone
 * who arrives after an installation is connected gets in. The install flow
 * cannot be relied on for that, because GitHub only sends the browser back
 * when an existing installation is changed, not when it is just viewed.
 *
 * Best effort: signing in must not depend on it. Whatever could not be
 * refreshed keeps its old access rows, which are still re-checked with
 * GitHub on every use.
 */
export async function refreshInstallationsForUser(
  request: FastifyRequest,
  deps: Pick<InstallConfirmationDeps, 'db' | 'githubClient' | 'githubAppAuth'>,
  params: { userAccessToken: UserAccessToken; userId: string },
): Promise<void> {
  try {
    const ids = await listConfirmedInstallationIds(params.userAccessToken, {
      client: deps.githubClient,
    });
    for (const installationId of ids) {
      try {
        await connectInstallation(deps, { installationId, ...params });
      } catch (error) {
        request.log.error({ err: error, installationId }, 'could not refresh an installation');
      }
    }
  } catch (error) {
    request.log.error({ err: error }, 'could not list installations at sign-in');
  }
}

/**
 * Second and final leg of connecting an installation, run from the OAuth
 * callback (routes/auth.ts) once GitHub has returned a fresh code for the
 * person at the browser. Nothing is written unless GitHub confirms, for
 * that person's own token, that they are the signed-in Patchwork user and
 * can access this installation.
 *
 * The user access token exists only inside this function: it is used for the
 * check and then goes out of scope. It is never persisted, never logged, and
 * never sent anywhere but GitHub.
 */
export async function completeInstallConfirmation(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: InstallConfirmationDeps,
  params: { installationId: number | null; code: string | undefined },
): Promise<FastifyReply> {
  const errorRedirect = (code: string) => reply.redirect(withError(deps.webAppUrl, code));

  // The OAuth callback cannot sit behind requireAuth (it is also how a
  // signed-out user signs in), so the session is enforced here instead.
  if (!request.user || params.installationId === null || !params.code) {
    return errorRedirect('install_failed');
  }
  const { installationId, code } = params;

  try {
    const sessionGitHubUserId = await getGitHubUserIdForUser(deps.db, request.user.id);
    if (sessionGitHubUserId === null) return errorRedirect('install_failed');

    const userAccessToken = await deps.githubClient.exchangeOAuthCode({
      clientId: deps.githubClientId,
      clientSecret: deps.githubClientSecret,
      code,
    });
    const confirmedInstallationId = await confirmInstallationAccess(
      { installationId, userAccessToken, expectedGitHubUserId: sessionGitHubUserId },
      { client: deps.githubClient },
    );
    if (confirmedInstallationId === null) {
      request.log.warn(
        { installationId, userId: request.user.id },
        'refused to connect an installation GitHub does not confirm this user can access',
      );
      return errorRedirect('install_not_permitted');
    }

    await connectInstallation(deps, {
      installationId: confirmedInstallationId,
      userAccessToken,
      userId: request.user.id,
    });

    return reply.redirect(new URL('/repositories', deps.webAppUrl).toString());
  } catch (error) {
    request.log.error({ err: error }, 'github install confirmation failed');
    return errorRedirect('install_failed');
  }
}

export function registerGitHubRoutes(app: FastifyInstance, deps: GitHubRoutesDeps): void {
  app.get('/github/install', { preHandler: requireAuth }, async (_request, reply) => {
    const state = generateAndSetState(reply, INSTALL_STATE_COOKIE, deps.cookiePolicy);
    const installUrl = new URL(`https://github.com/apps/${deps.githubAppSlug}/installations/new`);
    installUrl.searchParams.set('state', state);
    return reply.redirect(installUrl.toString());
  });

  app.get<{ Querystring: { installation_id?: string; setup_action?: string; state?: string } }>(
    '/github/install/callback',
    { preHandler: requireAuth },
    async (request, reply) => {
      const errorRedirect = (code: string) => reply.redirect(withError(deps.webAppUrl, code));

      // Pending org-admin approval: GitHub grants no installation yet.
      if (request.query.setup_action === 'request') {
        return errorRedirect('install_pending_approval');
      }

      const stateValid = validateAndConsumeState(
        request,
        reply,
        INSTALL_STATE_COOKIE,
        request.query.state,
        deps.cookiePolicy,
      );
      if (!stateValid) return errorRedirect('install_state_invalid');

      const installationId = Number(request.query.installation_id);
      if (!request.query.installation_id || !Number.isSafeInteger(installationId)) {
        return errorRedirect('install_failed');
      }

      // installation_id is whatever the caller put in the query string, and
      // nothing GitHub sends to this URL proves who is asking: anyone signed
      // in to Patchwork can request it with any id. So nothing is connected
      // here. The browser is sent to GitHub to authorize as a user, and the
      // installation is connected only if GitHub then confirms -- for that
      // user's own token -- that they can access it. See
      // completeInstallConfirmation above.
      const confirmationState = beginInstallConfirmation(reply, installationId, deps.cookiePolicy);
      return reply.redirect(githubAuthorizeUrl(deps.githubClientId, confirmationState));
    },
  );

  app.get('/repositories', { preHandler: requireAuth }, async (request, reply) => {
    const listed = await getRepositoriesForUser(deps.db, request.user!.id);
    // The list carries verdicts and finding locations, so each repository in
    // it is re-checked like an opened one. Any missing answer refuses the
    // whole list: a silently shorter list would read as "not connected".
    const access = await checkRepositoryAccess(
      deps,
      request.user!.id,
      listed.map((repo) => repo.id),
    );
    if ([...access.values()].includes('unavailable')) return sendAccessUnavailable(reply);
    const repositories = listed.filter((repo) => access.get(repo.id) !== 'denied');

    const latestAnalysisByRepo = await getLatestAnalysisForRepositories(
      deps.db,
      repositories.map((repo) => repo.id),
    );
    const latestAnalyses = [...latestAnalysisByRepo.values()];
    const unreadableRunIds = new Set<string>();
    for (const { analysisRunId, unreadableEvidenceFields } of latestAnalyses) {
      if (!unreadableEvidenceFields) continue;
      unreadableRunIds.add(analysisRunId);
      request.log.error(
        { analysisRunId, unreadableFields: unreadableEvidenceFields },
        'saved stripe evidence could not be read',
      );
    }
    const latestImpactAssessmentByRun = await getImpactAssessmentsForAnalysisRuns(
      deps.db,
      latestAnalyses.map((analysis) => analysis.analysisRunId),
      unreadableRunIds,
    );

    return {
      repositories: repositories.map((repo) => {
        const latest = latestAnalysisByRepo.get(repo.id);
        if (!latest) return { ...repo, latestAnalysis: null };
        const { unreadableEvidenceFields, ...latestAnalysis } = latest;
        return {
          ...repo,
          latestAnalysis: {
            ...latestAnalysis,
            evidenceUnreadable: unreadableEvidenceFields !== null,
            latestImpactAssessments:
              latestImpactAssessmentByRun.get(latestAnalysis.analysisRunId) ?? [],
          },
        };
      }),
    };
  });
}

function withError(webAppUrl: string, code: string): string {
  const url = new URL('/', webAppUrl);
  url.searchParams.set('error', code);
  return url.toString();
}
