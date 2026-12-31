import type { FastifyInstance } from 'fastify';
import type { Database } from '@patchwork/db';
import type { GitHubAppAuth, GitHubClient } from '@patchwork/github';
import { findOrCreateUserByGitHubProfile } from '../auth/users.js';
import { createSession, deleteSession } from '../auth/sessions.js';
import { clearCookie, getCookie, setCookie, type CookiePolicy } from '../plugins/cookies.js';
import { consumeInstallConfirmation } from '../plugins/install-confirmation.js';
import {
  generateAndSetState,
  githubAuthorizeUrl,
  validateAndConsumeState,
} from '../plugins/oauth-state.js';
import { requireAuth, SESSION_COOKIE_NAME } from '../plugins/session.js';
import { completeInstallConfirmation, refreshInstallationsForUser } from './github.js';

const OAUTH_STATE_COOKIE = 'gh_oauth_state';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

export interface AuthRoutesDeps {
  db: Database;
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
  githubClientId: string;
  githubClientSecret: string;
  cookiePolicy: CookiePolicy;
  webAppUrl: string;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  app.get('/auth/github/login', async (_request, reply) => {
    const state = generateAndSetState(reply, OAUTH_STATE_COOKIE, deps.cookiePolicy);
    return reply.redirect(githubAuthorizeUrl(deps.githubClientId, state));
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/auth/github/callback',
    async (request, reply) => {
      const errorRedirect = (code: string) => reply.redirect(withError(deps.webAppUrl, code));

      if (request.query.error) return errorRedirect('oauth_denied');

      // This URL is the App's one OAuth callback, so it is also where GitHub
      // returns after the install flow asks the user to authorize again (see
      // routes/github.ts). Which of the two this is, is decided by which
      // issued `state` came back -- never by anything else in the request.
      const confirmation = consumeInstallConfirmation(
        request,
        reply,
        request.query.state,
        deps.cookiePolicy,
      );
      if (confirmation.kind === 'confirmation') {
        return completeInstallConfirmation(request, reply, deps, {
          installationId: confirmation.installationId,
          code: request.query.code,
        });
      }

      const stateValid = validateAndConsumeState(
        request,
        reply,
        OAUTH_STATE_COOKIE,
        request.query.state,
        deps.cookiePolicy,
      );
      if (!stateValid || !request.query.code) return errorRedirect('oauth_failed');

      try {
        const userAccessToken = await deps.githubClient.exchangeOAuthCode({
          clientId: deps.githubClientId,
          clientSecret: deps.githubClientSecret,
          code: request.query.code,
        });
        const profile = await deps.githubClient.getAuthenticatedUser(userAccessToken);
        const user = await findOrCreateUserByGitHubProfile(deps.db, profile);
        await refreshInstallationsForUser(request, deps, { userAccessToken, userId: user.id });
        // The user access token is never persisted or logged -- it goes out
        // of scope here and is discarded.

        const { token } = await createSession(deps.db, user.id);

        setCookie(reply, SESSION_COOKIE_NAME, token, {
          maxAgeSeconds: SESSION_MAX_AGE_SECONDS,
          ...deps.cookiePolicy,
        });

        return reply.redirect(new URL('/repositories', deps.webAppUrl).toString());
      } catch (error) {
        request.log.error({ err: error }, 'github oauth callback failed');
        return errorRedirect('oauth_failed');
      }
    },
  );

  app.get('/auth/me', { preHandler: requireAuth }, async (request) => {
    return { user: request.user };
  });

  app.post('/auth/logout', async (request, reply) => {
    const token = getCookie(request, SESSION_COOKIE_NAME);
    if (token) await deleteSession(deps.db, token);
    clearCookie(reply, SESSION_COOKIE_NAME, deps.cookiePolicy);
    return reply.status(204).send();
  });
}

function withError(webAppUrl: string, code: string): string {
  const url = new URL('/', webAppUrl);
  url.searchParams.set('error', code);
  return url.toString();
}
