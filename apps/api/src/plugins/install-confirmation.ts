import type { FastifyReply, FastifyRequest } from 'fastify';
import { clearCookie, getCookie, setCookie, type CookiePolicy } from './cookies.js';
import { generateAndSetState, STATE_MAX_AGE_SECONDS, stateMatches } from './oauth-state.js';

const CONFIRM_STATE_COOKIE = 'gh_install_confirm_state';
const PENDING_INSTALLATION_COOKIE = 'gh_pending_installation';

/**
 * Carries an installation the browser has asked to connect across one
 * GitHub authorization round trip, so the callback that receives the user's
 * fresh OAuth code knows which installation to check that user against.
 *
 * The pending installation id sits in a cookie, which the browser controls.
 * That is deliberate and safe: the id was caller-supplied to begin with, and
 * nothing here trusts it -- the only thing that decides whether it gets
 * connected is GitHub's answer for the signed-in user's own token (see
 * github/installations.ts's userCanAccessInstallation). The state cookie
 * does the usual job: it proves the callback is completing a round trip this
 * same browser started.
 */
export function beginInstallConfirmation(
  reply: FastifyReply,
  installationId: number,
  policy: CookiePolicy,
): string {
  setCookie(reply, PENDING_INSTALLATION_COOKIE, String(installationId), {
    maxAgeSeconds: STATE_MAX_AGE_SECONDS,
    ...policy,
  });
  return generateAndSetState(reply, CONFIRM_STATE_COOKIE, policy);
}

export type InstallConfirmation =
  { kind: 'not_a_confirmation' } | { kind: 'confirmation'; installationId: number | null };

/**
 * Decides whether an OAuth callback is the second leg of an install
 * confirmation (its `state` is the one issued by beginInstallConfirmation)
 * or an ordinary sign-in. A sign-in is left completely alone -- including a
 * leftover pending-installation cookie from an abandoned attempt, which then
 * simply expires. A confirmation is single-use: both cookies are cleared
 * whatever happens next. `installationId` is null if the pending cookie is
 * missing or not a plausible id; the caller fails closed on that.
 */
export function consumeInstallConfirmation(
  request: FastifyRequest,
  reply: FastifyReply,
  providedState: string | undefined,
  policy: CookiePolicy,
): InstallConfirmation {
  if (!stateMatches(getCookie(request, CONFIRM_STATE_COOKIE), providedState)) {
    return { kind: 'not_a_confirmation' };
  }

  const pending = getCookie(request, PENDING_INSTALLATION_COOKIE);
  clearCookie(reply, CONFIRM_STATE_COOKIE, policy);
  clearCookie(reply, PENDING_INSTALLATION_COOKIE, policy);

  const installationId = pending && /^\d+$/.test(pending) ? Number(pending) : Number.NaN;
  return {
    kind: 'confirmation',
    installationId: Number.isSafeInteger(installationId) ? installationId : null,
  };
}
