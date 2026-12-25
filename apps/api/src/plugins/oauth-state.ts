import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { clearCookie, getCookie, setCookie, type CookiePolicy } from './cookies.js';

export const STATE_MAX_AGE_SECONDS = 10 * 60; // 10 minutes

/** Where the browser is sent to authorize as a GitHub user. No `redirect_uri`: GitHub then returns to the App's first registered callback URL, `/auth/github/callback`. */
export function githubAuthorizeUrl(clientId: string, state: string): string {
  const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
  authorizeUrl.searchParams.set('client_id', clientId);
  authorizeUrl.searchParams.set('state', state);
  return authorizeUrl.toString();
}

/** Constant-time comparison of a returned `state` against the value issued for it. Either one missing is a mismatch. */
export function stateMatches(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected || !provided) return false;

  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length) return false;

  return timingSafeEqual(expectedBuf, providedBuf);
}

export function generateAndSetState(
  reply: FastifyReply,
  cookieName: string,
  policy: CookiePolicy,
): string {
  const state = randomBytes(32).toString('base64url');
  setCookie(reply, cookieName, state, { maxAgeSeconds: STATE_MAX_AGE_SECONDS, ...policy });
  return state;
}

/**
 * Validates a returned `state` against the cookie set when the flow was
 * initiated, then clears the cookie regardless of outcome (single-use, not
 * just time-boxed — a state value is only ever good for one callback).
 */
export function validateAndConsumeState(
  request: FastifyRequest,
  reply: FastifyReply,
  cookieName: string,
  providedState: string | undefined,
  policy: CookiePolicy,
): boolean {
  const expected = getCookie(request, cookieName);
  clearCookie(reply, cookieName, policy);

  return stateMatches(expected, providedState);
}
